import fs from 'node:fs/promises'
import path from 'node:path'
import {
  CURSOR_MARKER,
  Editor,
  decodePrintableKey,
  fuzzyFilter,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  type EditorOptions,
  type EditorTheme,
  type TUI,
} from '@earendil-works/pi-tui'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import type { QuoteCaptureSource } from './clipboard.js'
import type { ImagePathRewriteResult } from './image-input.js'
import { BUILTINS, getBuiltinDescriptions, isShellCommandDraft } from './input-parser.js'
import { getQuoteCopy, quotePreviewLine } from './quote-copy.js'
import { quoteHeaderIndex } from './quote-draft.js'
import {
  BRAND_PRIMARY_HEX,
  akiraMagenta,
  paint,
  paintTruecolor,
  semantic,
  type AppAppearance,
} from './theme.js'

// Type-only guard: SkillCatalogEntry lives in protocol/types, not pi-tui.
export interface SkillSuggestionSource {
  name: string
  description?: string
}

export interface DshAutocompleteProviderOptions {
  cwd: string
  skills: Iterable<string | SkillSuggestionSource>
  locale?: UiLocale
  maxFiles?: number
  maxSuggestions?: number
  cacheTtlMs?: number
  presetFiles?: string[]
}

export interface DshEditorRenderLimits {
  maxEditorRows: number
  maxAutocompleteRows: number
  maxTotalRows: number
}

interface DshAutocompleteItem extends AutocompleteItem {
  kind?: 'file' | 'cmd' | 'skill'
}

interface SelectableItemLike {
  value: string
  label: string
  description?: string
  kind?: 'file' | 'cmd' | 'skill'
}

const BUILTIN_SET: ReadonlySet<string> = new Set<string>(BUILTINS)

function inferItemKind(item: SelectableItemLike): 'file' | 'cmd' | 'skill' {
  if (item.kind) return item.kind
  if (!item.value.startsWith('/')) return 'file'
  const cmdName = item.value.slice(1)
  return BUILTIN_SET.has(cmdName) ? 'cmd' : 'skill'
}

interface EditorSegmentLike {
  segment: string
  index: number
  isWordLike?: boolean
}

interface EditorLayoutLine {
  text: string
  hasCursor?: boolean
  cursorPos?: number
}

interface EditorInternals {
  state: { lines: string[]; cursorLine: number; cursorCol: number }
  autocompleteList?: { getSelectedItem(): SelectableItemLike | null }
  renderedAutocompleteHeight: number
  preferredVisualCol: number | null
  snappedFromCursorCol: number | null
  lastAction: string | null
  scrollOffset: number
  segment(text: string, mode?: 'grapheme' | 'word'): Iterable<EditorSegmentLike>
  layoutText(contentWidth: number): EditorLayoutLine[]
  applySelectedCompletion(): boolean
  cancelAutocomplete(): void
  pushUndoSnapshot(): void
  exitHistoryBrowsing(): void
  setCursorCol(col: number): void
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.tmp', 'dist', '.pnpm-store', '.next', 'coverage'])

export async function scanWorkspaceFiles(
  root: string,
  options: { maxFiles?: number; signal?: AbortSignal } = {},
): Promise<string[]> {
  const maxFiles = Math.max(1, options.maxFiles ?? 5_000)
  const signal = options.signal
  const result: string[] = []
  const queue: string[] = [root]

  while (queue.length > 0 && result.length < maxFiles) {
    if (signal?.aborted) break
    const dir = queue.shift()
    if (!dir) break
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (signal?.aborted || result.length >= maxFiles) break
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) queue.push(full)
      } else if (entry.isFile()) {
        result.push(path.relative(root, full).split(path.sep).join('/'))
      }
    }
  }
  return result.sort()
}

export class DshAutocompleteProvider implements AutocompleteProvider {
  readonly triggerCharacters = ['@']
  cwd: string
  readonly maxFiles: number
  readonly maxSuggestions: number
  readonly cacheTtlMs: number
  private readonly locale?: UiLocale
  private readonly hasPresetFiles: boolean
  private skills: SkillSuggestionSource[] = []
  private fileIndex: string[] | null
  private fileIndexLoadedAt = 0
  private scanPromise: Promise<string[]> | null = null

  constructor(options: DshAutocompleteProviderOptions) {
    this.cwd = options.cwd
    this.maxFiles = Math.max(1, options.maxFiles ?? 5_000)
    this.maxSuggestions = Math.max(1, options.maxSuggestions ?? 8)
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? 15_000)
    this.locale = options.locale
    this.hasPresetFiles = options.presetFiles !== undefined
    this.fileIndex = options.presetFiles ? [...options.presetFiles] : null
    this.fileIndexLoadedAt = options.presetFiles ? Date.now() : 0
    this.setSkills(options.skills)
  }

  setCwd(cwd: string): void {
    if (!cwd || cwd === this.cwd) return
    this.cwd = cwd
    if (!this.hasPresetFiles) {
      this.fileIndex = null
      this.fileIndexLoadedAt = 0
      this.scanPromise = null
    }
  }

  setSkills(skills: Iterable<string | SkillSuggestionSource>): void {
    const map = new Map<string, SkillSuggestionSource>()
    for (const item of skills) {
      const entry: SkillSuggestionSource = typeof item === 'string' ? { name: item } : item
      if (entry.name && !map.has(entry.name)) map.set(entry.name, entry)
    }
    this.skills = [...map.values()]
  }

  setFileIndex(files: string[]): void {
    this.fileIndex = [...files]
    this.fileIndexLoadedAt = Date.now()
  }

  async refreshFiles(signal?: AbortSignal): Promise<string[]> {
    if (!this.scanPromise) {
      const promise = scanWorkspaceFiles(this.cwd, { maxFiles: this.maxFiles, signal })
        .then((files) => {
          if (!signal?.aborted) {
            this.fileIndex = files
            this.fileIndexLoadedAt = Date.now()
          }
          return this.fileIndex ? [...this.fileIndex] : files
        })
        .finally(() => {
          this.scanPromise = null
        })
      this.scanPromise = promise
    }
    return this.scanPromise
  }

  private async getFiles(signal: AbortSignal): Promise<string[]> {
    if (this.fileIndex) {
      if (this.hasPresetFiles || this.cacheTtlMs === 0 || Date.now() - this.fileIndexLoadedAt <= this.cacheTtlMs) {
        return this.fileIndex
      }
    }
    return this.refreshFiles(signal)
  }

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    const line = lines[cursorLine] ?? ''
    const before = line.slice(0, cursorCol)

    const atMatch = /(?:^|\s)(@(?:"[^"]*|[^\s]*))$/.exec(before)
    if (atMatch && atMatch[1]) {
      const query = atMatch[1].slice(1).replace(/^"/, '')
      const files = await this.getFiles(options.signal)
      if (options.signal.aborted) return null
      const matched = fuzzyFilter(files, query, (f) => f).slice(0, this.maxSuggestions)
      if (matched.length === 0) return null
      return {
        items: matched.map((f): DshAutocompleteItem => ({ value: f, label: f, kind: 'file' })),
        prefix: query,
      }
    }

    const slashMatch = /(?:^|\s)(\/[^/\s]*)$/.exec(before)
    if (slashMatch && slashMatch[1]) {
      const fullPrefix = slashMatch[1]
      const query = fullPrefix.slice(1)
      const beforeToken = line.slice(0, cursorCol - fullPrefix.length)
      const atLineStart = beforeToken.trim() === ''

      const descriptions = getBuiltinDescriptions(this.locale ?? detectTerminalLocale())
      const cmdItems: DshAutocompleteItem[] = atLineStart
        ? fuzzyFilter(
            BUILTINS.map((name) => ({ name, description: descriptions[name] })),
            query,
            (c) => c.name,
          ).map((c) => ({ value: `/${c.name}`, label: `/${c.name}`, description: c.description, kind: 'cmd' }))
        : []

      const skillItems: DshAutocompleteItem[] = fuzzyFilter(
        this.skills,
        query,
        (s) => s.name,
      )
        .slice(0, this.maxSuggestions)
        .map((s) => ({
          value: `/${s.name}`,
          label: `/${s.name}`,
          description: s.description ? `skill: ${s.description}` : 'skill',
          kind: 'skill',
        }))

      const items = [...cmdItems, ...skillItems]
      if (items.length === 0) return null
      return { items, prefix: query }
    }

    if (options.force) {
      const token = before.split(/\s+/).pop() ?? ''
      if (token.includes('/')) return null
      const files = await this.getFiles(options.signal)
      if (options.signal.aborted) return null
      const matched = fuzzyFilter(files, token, (f) => f).slice(0, this.maxSuggestions)
      if (matched.length === 0) return null
      return {
        items: matched.map((f): DshAutocompleteItem => ({ value: f, label: f, kind: 'file' })),
        prefix: token,
      }
    }

    return null
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    const currentLine = lines[cursorLine] ?? ''
    const beforeToken = currentLine.slice(0, Math.max(0, cursorCol - prefix.length))
    const afterCursor = currentLine.slice(cursorCol)

    let insert: string
    if (inferItemKind(item as SelectableItemLike) === 'file') {
      const body = item.value.replace(/^@/, '')
      const suffix = body.endsWith('/') ? '' : ' '
      insert = `${beforeToken.endsWith('@') ? '' : '@'}${body}${suffix}`
    } else {
      const name = item.value.replace(/^\/+/, '')
      const suffix = item.value.endsWith('/') ? '' : ' '
      insert = `${beforeToken.endsWith('/') ? '' : '/'}${name}${suffix}`
    }

    const newLine = beforeToken + insert + afterCursor
    const next = [...lines]
    next[cursorLine] = newLine
    return { lines: next, cursorLine, cursorCol: (beforeToken + insert).length }
  }

  shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
    const before = (lines[cursorLine] ?? '').slice(0, cursorCol)
    return !/(?:^|\s)\/[^/\s]*$/.test(before)
  }
}

export interface DshEditorOptions extends EditorOptions {
  /** Map raw image paths in editor text to placeholders while preserving cursor position and undo state. */
  rewriteImagePaths?: (text: string) => ImagePathRewriteResult
  /** Terminal color scheme used by the shell input frame palette. */
  appearance?: AppAppearance
  /** Global interface locale for editor chrome copy. */
  locale?: UiLocale
  /** Look up original quote text for session-scoped `[quote-N]` previews. */
  getQuoteText?: (index: number) => string | undefined
}

export interface QuoteEditorMode {
  quoteText: string
  source: QuoteCaptureSource
  nextId: number
  reusedLastClipboard?: boolean
}

const PLACEHOLDER_TOKEN_RE = /\[(?:image|quote)-[1-9]\d*\]/g

function mergePlaceholderSegments(
  text: string,
  segments: Iterable<EditorSegmentLike>,
): Iterable<EditorSegmentLike> {
  if (!text.includes('[image-') && !text.includes('[quote-')) return segments
  const markers: Array<{ start: number; end: number; text: string }> = []
  for (const match of text.matchAll(PLACEHOLDER_TOKEN_RE)) {
    const start = match.index
    if (start === undefined) continue
    markers.push({ start, end: start + match[0].length, text: match[0] })
  }
  if (markers.length === 0) return segments
  const merged: EditorSegmentLike[] = []
  let markerIndex = 0
  for (const segment of segments) {
    while (markerIndex < markers.length && (markers[markerIndex]?.end ?? 0) <= segment.index) {
      markerIndex += 1
    }
    const marker = markers[markerIndex]
    if (marker !== undefined && segment.index >= marker.start && segment.index < marker.end) {
      if (segment.index === marker.start) {
        // Atomic like a paste marker, while word navigation treats it as one punctuation-run unit.
        merged.push({ segment: marker.text, index: marker.start, isWordLike: false })
      }
      continue
    }
    merged.push(segment)
  }
  return merged
}

function mapCursorOffsetThroughImageEdits(
  cursorOffset: number,
  edits: ImagePathRewriteResult['edits'],
): number {
  let mapped = cursorOffset
  let shift = 0
  for (const edit of edits) {
    const delta = edit.replacement.length - (edit.end - edit.start)
    if (cursorOffset >= edit.end) {
      mapped += delta
    } else if (cursorOffset > edit.start) {
      mapped = edit.start + shift + edit.replacement.length
    }
    shift += delta
  }
  return mapped
}

// 使用 DSH CLI 品牌主色调 (#3377ff) + 终端默认背景 + 反色，浅色/深色终端一致清晰
const QUOTE_PRIMARY_HEX = BRAND_PRIMARY_HEX

function padVisibleRight(str: string, width: number): string {
  if (width <= 0) return ''
  const clipped = visibleWidth(str) > width ? truncateToWidth(str, width, '') : str
  const pad = Math.max(0, width - visibleWidth(clipped))
  return clipped + ' '.repeat(pad)
}

export class DshEditor extends Editor {
  private maxEditorRows: number
  private maxAutocompleteRows: number
  private maxTotalRows: number
  private quoteMode: QuoteEditorMode | null = null
  private shellFrameAppearance: AppAppearance
  private readonly rewriteImagePaths?: (text: string) => ImagePathRewriteResult
  private readonly getQuoteText?: (index: number) => string | undefined
  private readonly locale: UiLocale
  onBeforeRender?: () => void

  constructor(tui: TUI, theme: EditorTheme, options?: DshEditorOptions) {
    super(tui, theme, options)
    this.rewriteImagePaths = options?.rewriteImagePaths
    this.getQuoteText = options?.getQuoteText
    this.shellFrameAppearance = options?.appearance ?? 'dark'
    this.locale = options?.locale ?? detectTerminalLocale()
    this.maxEditorRows = 8
    this.maxAutocompleteRows = 5
    this.maxTotalRows = 13
    const internals = this as unknown as EditorInternals
    const baseSegment = internals.segment.bind(this)
    internals.segment = (text, mode) => mergePlaceholderSegments(text, baseSegment(text, mode))
    const baseLayoutText = internals.layoutText.bind(this)
    internals.layoutText = (contentWidth) =>
      this.decorateQuoteLayoutLines(baseLayoutText(contentWidth), contentWidth)
  }

  override handleInput(data: string): void {
    if (this.handleQuoteHeaderBoundaryDelete(data)) return
    if (this.isQuoteHeaderInsertion(data)) return
    const before = this.getText()
    super.handleInput(data)
    if (this.getText() !== before) this.rewriteImagePlaceholdersInState()
  }

  private isBackwardDeleteKey(data: string): boolean {
    return (
      data === '\x7f' ||
      data === '\x08' ||
      data === '\x1b\x7f' ||
      data === '\x17' ||
      data === '\x15' ||
      matchesKey(data, 'backspace') ||
      matchesKey(data, 'shift+backspace') ||
      matchesKey(data, 'alt+backspace') ||
      matchesKey(data, 'ctrl+w') ||
      matchesKey(data, 'ctrl+u')
    )
  }

  private isForwardDeleteKey(data: string): boolean {
    return (
      data === '\x1b[3~' ||
      data === '\x04' ||
      data === '\x0b' ||
      matchesKey(data, 'delete') ||
      matchesKey(data, 'ctrl+d') ||
      matchesKey(data, 'alt+d') ||
      matchesKey(data, 'alt+delete') ||
      matchesKey(data, 'ctrl+k')
    )
  }

  private handleQuoteHeaderBoundaryDelete(data: string): boolean {
    const state = this.internals.state
    const line = state.lines[state.cursorLine] ?? ''
    const currentIsHeader = quoteHeaderIndex(line) !== null
    if (this.isBackwardDeleteKey(data)) {
      if (currentIsHeader) {
        this.removeQuoteHeaderLine(state.cursorLine)
        return true
      }
      if (state.cursorLine > 0 && state.cursorCol === 0) {
        const previous = state.lines[state.cursorLine - 1] ?? ''
        if (quoteHeaderIndex(previous) !== null) {
          this.removeQuoteHeaderLine(state.cursorLine - 1)
          return true
        }
      }
      return false
    }
    if (this.isForwardDeleteKey(data)) {
      if (currentIsHeader) {
        this.removeQuoteHeaderLine(state.cursorLine)
        return true
      }
      if (state.cursorLine < state.lines.length - 1 && state.cursorCol >= line.length) {
        const next = state.lines[state.cursorLine + 1] ?? ''
        if (quoteHeaderIndex(next) !== null) {
          this.removeQuoteHeaderLine(state.cursorLine + 1, {
            line: state.cursorLine,
            col: line.length,
          })
          return true
        }
      }
    }
    return false
  }

  private isQuoteHeaderInsertion(data: string): boolean {
    const state = this.internals.state
    const line = state.lines[state.cursorLine] ?? ''
    if (quoteHeaderIndex(line) === null) return false
    if (data.includes('\x1b[200~') || data.includes('\x1b[201~')) return true
    if (data === '\n' || data === '\x1b\r' || data === '\x1b[13;2~') return true
    if (decodePrintableKey(data) !== undefined) return true
    return data.length > 0 && !data.startsWith('\x1b') && data.charCodeAt(0) >= 32
  }

  private removeQuoteHeaderLine(
    lineIndex: number,
    cursor?: { line: number; col: number },
  ): void {
    const internals = this.internals
    const state = internals.state
    if (lineIndex < 0 || lineIndex >= state.lines.length) return
    internals.exitHistoryBrowsing()
    internals.lastAction = null
    internals.pushUndoSnapshot()
    state.lines.splice(lineIndex, 1)
    if (state.lines.length === 0) state.lines = ['']
    const targetLine = cursor ? cursor.line : lineIndex
    state.cursorLine = Math.max(0, Math.min(state.lines.length - 1, targetLine))
    const maxCol = (state.lines[state.cursorLine] ?? '').length
    internals.setCursorCol(cursor ? Math.max(0, Math.min(maxCol, cursor.col)) : 0)
    this.onChange?.(this.getText())
    this.tui.requestRender()
  }

  private decorateQuoteLayoutLines(
    lines: EditorLayoutLine[],
    contentWidth: number,
  ): EditorLayoutLine[] {
    if (this.getQuoteText === undefined) return lines
    for (const line of lines) {
      const index = quoteHeaderIndex(line.text)
      if (index === null) continue
      const token = `[quote-${index}]`
      if (line.text !== token) continue
      const fullText = this.getQuoteText(index)
      if (fullText === undefined) continue
      const budget = contentWidth - visibleWidth(token) - 1
      if (budget < 2) {
        if (!line.hasCursor) line.text = semantic.accentBold(token)
        continue
      }
      const preview = quotePreviewLine(fullText, budget)
      if (preview.length === 0) continue
      const styledPreview = semantic.muted(preview)
      line.text = line.hasCursor
        ? `${token} ${styledPreview}`
        : `${semantic.accentBold(token)} ${styledPreview}`
    }
    return lines
  }

  setCursorPosition(line: number, col: number): void {
    const internals = this.internals
    const lines = internals.state.lines
    const targetLine = Math.max(0, Math.min(lines.length - 1, Math.floor(line)))
    const maxCol = (lines[targetLine] ?? '').length
    internals.state.cursorLine = targetLine
    internals.state.cursorCol = Math.max(0, Math.min(maxCol, Math.floor(col)))
    internals.preferredVisualCol = null
    internals.snappedFromCursorCol = null
    internals.scrollOffset = 0
    this.tui.requestRender()
  }

  override setText(text: string): void {
    super.setText(text)
    this.rewriteImagePlaceholdersInState()
  }

  override insertTextAtCursor(text: string): void {
    super.insertTextAtCursor(text)
    this.rewriteImagePlaceholdersInState()
  }

  private rewriteImagePlaceholdersInState(): void {
    if (this.rewriteImagePaths === undefined || this.quoteMode !== null) return
    const before = this.getText()
    if (before.length === 0) return
    const result = this.rewriteImagePaths(before)
    if (result.edits.length === 0 || result.text === before) return
    const internals = this as unknown as EditorInternals
    const state = internals.state
    let cursorOffset = state.cursorCol
    for (let line = 0; line < state.cursorLine; line += 1) {
      cursorOffset += (state.lines[line] ?? '').length + 1
    }
    cursorOffset = mapCursorOffsetThroughImageEdits(cursorOffset, result.edits)
    const lines = result.text.split('\n')
    let cursorLine = 0
    let cursorCol = Math.max(0, cursorOffset)
    while (cursorLine < lines.length - 1 && cursorCol > (lines[cursorLine] ?? '').length) {
      cursorCol -= (lines[cursorLine] ?? '').length + 1
      cursorLine += 1
    }
    state.lines = lines
    state.cursorLine = cursorLine
    state.cursorCol = Math.min(cursorCol, (lines[cursorLine] ?? '').length)
    internals.preferredVisualCol = null
    internals.snappedFromCursorCol = null
    if (this.isShowingAutocomplete()) this.closeAutocomplete()
    this.onChange?.(this.getText())
    this.tui.requestRender()
  }

  setQuoteMode(mode: QuoteEditorMode | null): void {
    this.quoteMode = mode
  }

  getQuoteMode(): QuoteEditorMode | null {
    return this.quoteMode
  }

  isQuoteMode(): boolean {
    return this.quoteMode !== null
  }

  /** True when the editor draft is a local `!` shell command (Quote Mode takes precedence). */
  isShellInputMode(): boolean {
    if (this.quoteMode !== null) return false
    return isShellCommandDraft(this.getText())
  }

  setAppearance(appearance: AppAppearance): void {
    if (this.shellFrameAppearance === appearance) return
    this.shellFrameAppearance = appearance
    this.tui.requestRender()
  }

  private get internals(): EditorInternals {
    return this as unknown as EditorInternals
  }

  setRenderLimits(limits: Partial<DshEditorRenderLimits>): void {
    if (limits.maxEditorRows !== undefined) {
      this.maxEditorRows = Math.max(0, Math.floor(limits.maxEditorRows))
    }
    if (limits.maxAutocompleteRows !== undefined) {
      this.maxAutocompleteRows = Math.max(0, Math.floor(limits.maxAutocompleteRows))
      this.setAutocompleteMaxVisible(Math.max(1, this.maxAutocompleteRows))
    }
    if (limits.maxTotalRows !== undefined) {
      this.maxTotalRows = Math.max(0, Math.floor(limits.maxTotalRows))
    }
  }

  setMaxEditorRows(rows: number): void {
    this.setRenderLimits({ maxEditorRows: rows })
  }

  setMaxAutocompleteRows(rows: number): void {
    this.setRenderLimits({ maxAutocompleteRows: rows })
  }

  getRenderLimits(): DshEditorRenderLimits {
    return {
      maxEditorRows: this.maxEditorRows,
      maxAutocompleteRows: this.maxAutocompleteRows,
      maxTotalRows: this.maxTotalRows,
    }
  }

  closeAutocomplete(): void {
    this.internals.cancelAutocomplete()
    this.tui.requestRender()
  }

  protected override confirmAutocomplete(): 'none' | 'applied' | 'submit' {
    const selected = this.internals.autocompleteList?.getSelectedItem()
    if (!selected) return 'none'
    if (!this.internals.applySelectedCompletion()) return 'none'
    this.onChange?.(this.getText())
    return inferItemKind(selected) === 'cmd' ? 'submit' : 'applied'
  }

  private renderShellBox(width: number): string[] {
    const w = Math.max(1, Math.floor(width))
    const palette = akiraMagenta[this.shellFrameAppearance]
    const border = (s: string) => paintTruecolor(s, { color: palette.border })
    const innerW = Math.max(1, w - 2)
    const bodyLimit = Math.min(this.maxEditorRows, this.maxTotalRows)

    const titleFitted = truncateToWidth(' Shell ', Math.max(1, innerW - 2), '…')
    const titleStyled = paintTruecolor(titleFitted, {
      color: palette.titleFg,
      bg: palette.titleBg,
      bold: true,
    })
    const topRightDashes = Math.max(0, innerW - 1 - visibleWidth(titleFitted))
    const topLine = `${border('╭─')}${titleStyled}${border(`${'─'.repeat(topRightDashes)}╮`)}`

    const bottomLine = border(`╰${'─'.repeat(innerW)}╯`)

    // Keep at least 2 layout columns inside the frame; pi-tui's word wrap
    // recurses on a single wide grapheme when the available width is 1.
    const safeRenderWidth = Math.max(innerW, this.getPaddingX() * 2 + 2)
    const all = [...super.render(safeRenderWidth)]
    const autoCount = this.isShowingAutocomplete()
      ? Math.max(0, Math.min(this.internals.renderedAutocompleteHeight, all.length))
      : 0
    const rawBody = autoCount > 0 ? all.slice(0, all.length - autoCount) : all
    const autoLines = autoCount > 0 ? all.slice(all.length - autoCount) : []
    const editorInner = rawBody.length >= 2 ? rawBody.slice(1, -1) : rawBody

    let boxRows: string[]
    if (bodyLimit <= 1) {
      boxRows = [truncateToWidth(topLine, w, '')]
    } else if (bodyLimit === 2) {
      boxRows = [truncateToWidth(topLine, w, ''), truncateToWidth(bottomLine, w, '')]
    } else {
      const editorBudget = Math.max(1, bodyLimit - 2)
      let chosenEditor = editorInner
      if (editorInner.length > editorBudget) {
        let cursorIdx = editorInner.findIndex((l) => l.includes(CURSOR_MARKER))
        if (cursorIdx === -1) cursorIdx = editorInner.length - 1
        const maxStart = Math.max(0, editorInner.length - editorBudget)
        const start = Math.max(0, Math.min(maxStart, cursorIdx - Math.floor(editorBudget / 2)))
        chosenEditor = editorInner.slice(start, start + editorBudget)
      }
      const wrappedRows = chosenEditor.map(
        (line) => `${border('│')}${padVisibleRight(line, innerW)}${border('│')}`,
      )
      boxRows = [topLine, ...wrappedRows, bottomLine].slice(0, this.maxTotalRows)
    }

    const result = [...boxRows]
    const autoAllowed = Math.max(0, Math.min(this.maxAutocompleteRows, this.maxTotalRows - result.length))
    if (autoAllowed > 0 && autoLines.length > 0) {
      result.push(...autoLines.slice(0, autoAllowed))
    }
    return result.map((l) => truncateToWidth(l, w, ''))
  }

  private renderQuoteBox(width: number): string[] {
    const mode = this.quoteMode!
    const copy = getQuoteCopy(this.locale)
    const w = Math.max(1, Math.floor(width))
    const border = (s: string) => paintTruecolor(s, { color: QUOTE_PRIMARY_HEX })
    const innerW = Math.max(1, w - 2)
    const bodyLimit = Math.min(this.maxEditorRows, this.maxTotalRows)

    const sourceTag =
      mode.source === 'clipboard'
        ? copy('quoteBoxSourceClipboard')
        : mode.source === 'snippet'
          ? copy('quoteBoxSourceSnippet')
          : mode.source === 'empty'
            ? copy('quoteBoxSourceEmpty')
            : ''
    const titleRaw = ` Quote #${mode.nextId}${sourceTag} `
    const titleFitted = truncateToWidth(titleRaw, Math.max(1, innerW - 2), '…')
    const titleStyled = paintTruecolor(titleFitted, {
      color: QUOTE_PRIMARY_HEX,
      bold: true,
      inverse: true,
    })
    const topRightDashes = Math.max(0, innerW - 1 - visibleWidth(titleFitted))
    const topLine = `${border('╭─')}${titleStyled}${border(`${'─'.repeat(topRightDashes)}╮`)}`

    const footerRaw =
      w >= 48
        ? copy('quoteBoxFooterWide')
        : w >= 30
          ? copy('quoteBoxFooterNarrow')
          : ''
    const footerFitted = footerRaw ? truncateToWidth(footerRaw, Math.max(0, innerW - 2), '') : ''
    const footerW = visibleWidth(footerFitted)
    const bottomLeftDashes = Math.max(0, innerW - footerW - (footerW > 0 ? 1 : 0))
    const bottomLine =
      footerW > 0
        ? `${border(`╰${'─'.repeat(bottomLeftDashes)}`)}${paint(footerFitted, { color: 8 })}${border('─╯')}`
        : `${border(`╰${'─'.repeat(innerW)}╯`)}`

    if (bodyLimit <= 1) return [truncateToWidth(topLine, w, '')]
    if (bodyLimit === 2) return [truncateToWidth(topLine, w, ''), truncateToWidth(bottomLine, w, '')]

    const all = [...super.render(innerW)]
    const autoCount = this.isShowingAutocomplete()
      ? Math.max(0, Math.min(this.internals.renderedAutocompleteHeight, all.length))
      : 0
    const rawBody = autoCount > 0 ? all.slice(0, all.length - autoCount) : all
    const editorInner = rawBody.length >= 2 ? rawBody.slice(1, -1) : rawBody

    const previewLines: string[] = []
    const previewBudget = Math.max(1, innerW - 4)
    if (mode.quoteText.trim().length > 0) {
      const compact = mode.quoteText.replace(/\s+/g, ' ').trim()
      const bar = paintTruecolor('▌', { color: QUOTE_PRIMARY_HEX })
      const previewText = paint(truncateToWidth(compact, previewBudget, '…'), { color: 8 })
      previewLines.push(` ${bar} ${previewText}`)
    } else {
      const hint = mode.reusedLastClipboard
        ? copy('quoteBoxReusedHint')
        : copy('quoteBoxEmptyHint')
      const bar = paintTruecolor('▌', { color: QUOTE_PRIMARY_HEX })
      previewLines.push(` ${bar} ${paint(truncateToWidth(hint, previewBudget, '…'), { color: 3 })}`)
    }

    const innerBudget = Math.max(1, bodyLimit - 2)
    const showPreview = innerBudget >= 2 ? previewLines : []
    const editorBudget = Math.max(1, innerBudget - showPreview.length)

    let chosenEditor = editorInner
    if (editorInner.length > editorBudget) {
      let cursorIdx = editorInner.findIndex((l) => l.includes(CURSOR_MARKER))
      if (cursorIdx === -1) cursorIdx = editorInner.length - 1
      const maxStart = Math.max(0, editorInner.length - editorBudget)
      const start = Math.max(0, Math.min(maxStart, cursorIdx - Math.floor(editorBudget / 2)))
      chosenEditor = editorInner.slice(start, start + editorBudget)
    }

    const wrappedRows = [...showPreview, ...chosenEditor].map(
      (line) => `${border('│')}${padVisibleRight(line, innerW)}${border('│')}`,
    )

    return [topLine, ...wrappedRows, bottomLine]
      .slice(0, this.maxTotalRows)
      .map((l) => truncateToWidth(l, w, ''))
  }

  override render(width: number): string[] {
    this.onBeforeRender?.()
    const w = Math.max(1, Math.floor(width))
    if (this.maxEditorRows <= 0 || this.maxTotalRows <= 0) return []
    if (this.quoteMode !== null) return this.renderQuoteBox(w)
    if (this.isShellInputMode()) return this.renderShellBox(w)

    const all = [...super.render(width)]
    const autoCount = this.isShowingAutocomplete()
      ? Math.max(0, Math.min(this.internals.renderedAutocompleteHeight, all.length))
      : 0
    const body = autoCount > 0 ? all.slice(0, all.length - autoCount) : all
    const autoLines = autoCount > 0 ? all.slice(all.length - autoCount) : []
    const bodyLimit = Math.min(this.maxEditorRows, this.maxTotalRows)

    let bodyOut: string[]
    if (body.length <= bodyLimit) {
      bodyOut = body
    } else if (bodyLimit === 1) {
      bodyOut = body[0] !== undefined ? [body[0]] : []
    } else if (bodyLimit === 2) {
      bodyOut = body.length >= 2 ? [body[0] ?? '', body[body.length - 1] ?? ''] : body
    } else {
      const top = body[0] ?? ''
      const bottom = body[body.length - 1] ?? ''
      const inner = body.slice(1, -1)
      const budgetInner = Math.max(0, bodyLimit - 2)
      let cursorIdx = inner.findIndex((l) => l.includes(CURSOR_MARKER))
      if (cursorIdx === -1) cursorIdx = inner.length - 1
      const maxStart = Math.max(0, inner.length - budgetInner)
      const start = Math.max(0, Math.min(maxStart, cursorIdx - Math.floor(budgetInner / 2)))
      bodyOut = [top, ...inner.slice(start, start + budgetInner), bottom]
    }

    const result = bodyOut.slice(0, this.maxTotalRows)
    const autoAllowed = Math.max(0, Math.min(this.maxAutocompleteRows, this.maxTotalRows - result.length))
    if (autoAllowed > 0 && autoLines.length > 0) {
      result.push(...autoLines.slice(0, autoAllowed))
    }
    return result.map((l) => truncateToWidth(l, w, ''))
  }
}

function isSlashMenuAllowedImpl(this: EditorInternals): boolean {
  return true
}

function isAtStartOfMessageImpl(this: EditorInternals): boolean {
  const line = this.state.lines[this.state.cursorLine] ?? ''
  return /(?:^|\s)\/$/.test(line.slice(0, this.state.cursorCol))
}

function isInSlashCommandContextImpl(this: EditorInternals, textBeforeCursor: string): boolean {
  return /(?:^|\s)\/[^/\s]*$/.test(textBeforeCursor)
}

function isInSlashCommandNameContextImpl(): boolean {
  return false
}

// Editor marks these helpers private, so install prototype overrides without redeclaring private slots.
Object.defineProperties(DshEditor.prototype, {
  isSlashMenuAllowed: { value: isSlashMenuAllowedImpl, writable: true, configurable: true },
  isAtStartOfMessage: { value: isAtStartOfMessageImpl, writable: true, configurable: true },
  isInSlashCommandContext: { value: isInSlashCommandContextImpl, writable: true, configurable: true },
  isInSlashCommandNameContext: {
    value: isInSlashCommandNameContextImpl,
    writable: true,
    configurable: true,
  },
})
