import {
  Container,
  Markdown,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from '@earendil-works/pi-tui'
import type { FileDiff } from '../protocol/types.js'
import type { BannerHeader } from './banner.js'
import { markdownTheme, paint, semantic } from './theme.js'

export type MutableBandMode = 'tiny' | 'card' | 'normal'

export interface MutableBandBudgetState {
  cardActive?: boolean
  desiredCardRows?: number
  editorOccupiedRows?: number
}

export interface MutableBandBudget {
  mode: MutableBandMode
  terminalRows: number
  statusBarRows: number
  editorMaxRows: number
  autocompleteMaxRows: number
  editorOccupiedRows: number
  toolBoxMaxRows: number
  cardMaxRows: number
  totalMutableRows: number
}

export function computeMutableBandBudget(
  terminalRows: number,
  state: MutableBandBudgetState = {},
): MutableBandBudget {
  const rows = Math.floor(terminalRows)

  if (rows <= 6) {
    return {
      mode: 'tiny',
      terminalRows: rows,
      statusBarRows: 1,
      editorMaxRows: 0,
      autocompleteMaxRows: 0,
      editorOccupiedRows: 0,
      toolBoxMaxRows: 0,
      cardMaxRows: 0,
      totalMutableRows: 1,
    }
  }

  if (state.cardActive) {
    const desiredCardRows = Math.max(2, Math.floor(state.desiredCardRows ?? 6))
    const cardMaxRows = Math.max(2, Math.min(desiredCardRows, rows - 3))
    return {
      mode: 'card',
      terminalRows: rows,
      statusBarRows: 1,
      editorMaxRows: 1,
      autocompleteMaxRows: 0,
      editorOccupiedRows: 1,
      toolBoxMaxRows: 0,
      cardMaxRows,
      totalMutableRows: 1 + 1 + cardMaxRows,
    }
  }

  const editorMaxRows = Math.min(8, Math.max(1, Math.floor((rows - 2) * 0.45)))
  const autocompleteMaxRows = Math.min(6, Math.max(0, rows - 2 - editorMaxRows))
  const editorCapacity = editorMaxRows + autocompleteMaxRows
  const fallbackOccupied = Math.min(3, editorMaxRows)
  const editorOccupiedRows = Math.min(
    editorCapacity,
    Math.max(0, Math.floor(state.editorOccupiedRows ?? fallbackOccupied)),
  )
  const toolBoxMaxRows =
    rows < 10 ? 0 : Math.min(10, Math.max(0, rows - 2 - editorOccupiedRows))

  return {
    mode: 'normal',
    terminalRows: rows,
    statusBarRows: 1,
    editorMaxRows,
    autocompleteMaxRows,
    editorOccupiedRows,
    toolBoxMaxRows,
    cardMaxRows: 0,
    totalMutableRows: 1 + editorOccupiedRows + toolBoxMaxRows,
  }
}

class ImmutableBlock implements Component {
  private readonly rawLines: readonly string[]
  private readonly wrap: boolean
  private cachedWidth = -1
  private cached: readonly string[] = []

  constructor(rawLines: readonly string[], wrap = true) {
    this.rawLines = rawLines
    this.wrap = wrap
  }

  invalidate(): void {
    this.cachedWidth = -1
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, Math.floor(width))
    if (this.cachedWidth === w) return this.cached
    const out: string[] = []
    for (const line of this.rawLines) {
      if (this.wrap && visibleWidth(line) > w) {
        for (const seg of wrapTextWithAnsi(line, w)) out.push(truncateToWidth(seg, w, ''))
      } else {
        out.push(truncateToWidth(line, w, ''))
      }
    }
    if (out.length === 0) out.push('')
    this.cachedWidth = w
    this.cached = out
    return out
  }
}

export function createImmutableBlock(lines: readonly string[], wrap = true): Component {
  return new ImmutableBlock(lines, wrap)
}

export class TranscriptContainer extends Container {
  private logicalBlocks = 0

  get blockCount(): number {
    return this.logicalBlocks
  }

  appendBanner(banner: BannerHeader): void {
    this.addChild(banner)
    this.logicalBlocks += 1
  }

  resetWithBanner(banner: BannerHeader): void {
    this.clear()
    this.logicalBlocks = 0
    this.appendBanner(banner)
  }

  override clear(): void {
    super.clear()
    this.logicalBlocks = 0
  }

  appendView(view: Component): void {
    this.addChild(view)
    this.logicalBlocks += 1
  }

  appendUserMessage(text: string): Component {
    const lines = text.split('\n').map((line, idx) => (idx === 0 ? `${paint('❯ ', { color: 4, bold: true })}${line}` : `  ${line}`))
    const block = new ImmutableBlock(lines, true)
    this.addChild(block)
    this.logicalBlocks += 1
    return block
  }

  appendThinking(text: string): Component {
    const block = new ImmutableBlock([semantic.muted(`思考: ${text}`)], true)
    this.addChild(block)
    this.logicalBlocks += 1
    return block
  }

  appendAssistantMarkdown(initialText = ''): Markdown {
    const md = new Markdown(initialText, 0, 0, markdownTheme)
    this.addChild(md)
    this.logicalBlocks += 1
    return md
  }

  appendToolSummary(summary: string, ok = true, diffs?: FileDiff[]): void {
    const mark = ok ? paint('✓ ', { color: 2 }) : paint('✗ ', { color: 1 })
    const clean = summary.replace(/\s+/g, ' ').trim()
    const block = new ImmutableBlock([`${mark}${clean}`], false)
    this.addChild(block)
    if (diffs && diffs.length > 0) {
      this.addChild(new FileDiffComponent(diffs))
    }
    this.logicalBlocks += 1
  }

  appendNotice(text: string): void {
    const block = new ImmutableBlock([semantic.muted(text)], true)
    this.addChild(block)
    this.logicalBlocks += 1
  }

  appendError(text: string): void {
    const block = new ImmutableBlock([paint(text, { color: 1 })], true)
    this.addChild(block)
    this.logicalBlocks += 1
  }

  appendDivider(label: string): void {
    const block = new ImmutableBlock([semantic.accent(`── ${label} ──`)], false)
    this.addChild(block)
    this.logicalBlocks += 1
  }

  appendStaticLines(lines: readonly string[]): void {
    this.addChild(new ImmutableBlock(lines, true))
    this.logicalBlocks += 1
  }
}

export interface ToolProgressEntry {
  callId: string
  name: string
  argsText: string
}

export class WindowedToolBox implements Component {
  private readonly active = new Map<string, ToolProgressEntry>()
  private maxRows = 10
  private cachedKey = ''
  private cached: readonly string[] = []

  get activeCount(): number {
    return this.active.size
  }

  setMaxRows(maxRows: number): void {
    this.maxRows = Math.max(0, Math.floor(maxRows))
  }

  getMaxRows(): number {
    return this.maxRows
  }

  toolCallDelta(callId: string, name: string | undefined, argumentsDelta: string): void {
    const prev = this.active.get(callId)
    const nextName = name ?? prev?.name ?? 'tool'
    const nextArgs = ((prev?.argsText ?? '') + argumentsDelta).slice(-400)
    this.active.set(callId, { callId, name: nextName, argsText: nextArgs })
  }

  toolStarted(callId: string, name: string, argumentsJson: string): void {
    this.active.set(callId, { callId, name, argsText: argumentsJson.slice(-400) })
  }

  toolFinished(callId: string): void {
    this.active.delete(callId)
  }

  clear(): void {
    this.active.clear()
  }

  invalidate(): void {
    this.cachedKey = ''
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, Math.floor(width))
    if (this.maxRows <= 0 || this.active.size === 0) {
      this.cachedKey = `empty:${this.maxRows}`
      this.cached = []
      return this.cached
    }
    const all: string[] = []
    for (const entry of this.active.values()) {
      const compactArgs = entry.argsText.replace(/\s+/g, ' ').trim()
      all.push(`${semantic.accent('⠋')} ${paint(entry.name, { bold: true })}${compactArgs ? ' ' + semantic.muted(compactArgs) : ''}`)
    }
    const visible = all.slice(-this.maxRows)
    const key = `${this.maxRows}|${w}|${all.join('\n')}`
    if (key === this.cachedKey) return this.cached
    this.cachedKey = key
    this.cached = visible.map((l) => truncateToWidth(l, w, ''))
    return this.cached
  }
}

export interface DiffLine {
  kind: 'add' | 'del' | 'ctx'
  text: string
}

export function computeLineChanges(oldText: string | null, newText: string): DiffLine[] {
  const oldLines = oldText === null || oldText === '' ? [] : oldText.split('\n')
  const newLines = newText === '' ? [] : newText.split('\n')
  if (oldText === null) return newLines.map((t) => ({ kind: 'add' as const, text: t }))

  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }
  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd--
    newEnd--
  }

  const out: DiffLine[] = []
  for (let i = 0; i < prefix; i++) out.push({ kind: 'ctx', text: oldLines[i] ?? '' })
  for (let i = prefix; i < oldEnd; i++) out.push({ kind: 'del', text: oldLines[i] ?? '' })
  for (let i = prefix; i < newEnd; i++) out.push({ kind: 'add', text: newLines[i] ?? '' })
  for (let i = oldEnd; i < oldLines.length; i++) out.push({ kind: 'ctx', text: oldLines[i] ?? '' })
  return out
}

const MAX_DIFF_BODY_LINES = 120

export class FileDiffComponent implements Component {
  private readonly lines: readonly string[]
  private cachedWidth = -1
  private cached: readonly string[] = []

  constructor(diffs: readonly FileDiff[]) {
    const out: string[] = []
    for (const d of diffs) {
      const changes = computeLineChanges(d.oldText, d.newText)
      const adds = changes.filter((c) => c.kind === 'add').length
      const dels = changes.filter((c) => c.kind === 'del').length
      out.push(semantic.accent(`▸ ${d.path}`) + semantic.muted(`  +${adds} -${dels}`))
      const changedOnly = changes.filter((c) => c.kind !== 'ctx')
      const body = changedOnly.length > 0 ? changedOnly : changes.slice(0, 0)
      const shown = body.slice(0, MAX_DIFF_BODY_LINES)
      for (const c of shown) {
        const prefix = c.kind === 'add' ? '+ ' : '- '
        out.push(c.kind === 'add' ? paint(prefix + c.text, { color: 2 }) : paint(prefix + c.text, { color: 1 }))
      }
      if (body.length > shown.length) {
        out.push(semantic.muted(`… 省略其余 ${body.length - shown.length} 行变更`))
      }
    }
    this.lines = out
  }

  invalidate(): void {
    this.cachedWidth = -1
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, Math.floor(width))
    if (this.cachedWidth === w) return this.cached
    this.cachedWidth = w
    this.cached = this.lines.map((l) => truncateToWidth(l, w, ''))
    return this.cached
  }
}

export function textBlock(text: string): Component {
  return new Text(text)
}

/**
 * Dynamic vertical spacer between append-only transcript and bottom-docked input band.
 * Keeps the input area pinned to the bottom of the terminal viewport (like Claude Code / Codex)
 * and shrinks to 0 rows once transcript fills the screen, preserving zero full-screen clears.
 */
export class ViewportSpacer implements Component {
  constructor(
    private readonly getTerminalRows: () => number,
    private readonly getTopRows: (width: number) => number,
    private readonly getBottomRows: (width: number) => number,
  ) {}

  invalidate(): void {}

  render(width: number): readonly string[] {
    const rows = Math.max(0, Math.floor(this.getTerminalRows()))
    if (rows <= 0) return []
    const top = this.getTopRows(width)
    const bottom = this.getBottomRows(width)
    const pad = Math.max(0, rows - top - bottom)
    return pad > 0 ? Array<string>(pad).fill('') : []
  }
}
