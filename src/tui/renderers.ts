import {
  Container,
  Markdown,
  stripTerminalSequences,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from '@earendil-works/pi-tui'
import type { UiLocale } from '../protocol/locale.js'
import type { FileDiff, HistoryToolEntry, ImageReference, QuoteReference } from '../protocol/types.js'
import type { BannerHeader } from './banner.js'
import { formatQuoteSourceLabel, getQuoteCopy, quotePreviewLine } from './quote-copy.js'
import { countDiffStats, computeLineChanges } from './diff-lines.js'
import { foldProcessStepsForDisplay, type ProcessPhaseBlock, type ProcessTurnRecord } from './process-store.js'
import {
  advanceWavePhase,
  classifyToolActivity,
  extractThinkingHeadline,
  renderBeachSurfWaveAtPhase,
  renderShimmerLabel,
  type ActivityGroup,
} from './activity-wave.js'
import { formatTokensPerSecond } from './status-bar.js'
import { markdownTheme, paint, semantic } from './theme.js'

export { computeLineChanges, type DiffLine } from './diff-lines.js'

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

function safeFloor(value: number, fallback = 1): number {
  return Math.floor(Number.isFinite(value) ? value : fallback)
}

export function computeMutableBandBudget(
  terminalRows: number,
  state: MutableBandBudgetState = {},
): MutableBandBudget {
  const rows = safeFloor(terminalRows, 1)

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
    const desiredCardRows = Math.max(2, safeFloor(state.desiredCardRows ?? 6, 6))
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

  const statusBarRows = rows >= 10 ? 2 : 1
  const bodyBudgetRows = Math.max(1, rows - 1 - statusBarRows)
  const editorMaxRows = Math.min(8, bodyBudgetRows, Math.max(1, Math.floor(bodyBudgetRows * 0.45)))
  const autocompleteMaxRows = Math.min(6, Math.max(0, bodyBudgetRows - editorMaxRows))
  const editorCapacity = editorMaxRows + autocompleteMaxRows
  const fallbackOccupied = Math.min(3, editorMaxRows)
  const editorOccupiedRows = Math.min(
    editorCapacity,
    bodyBudgetRows,
    Math.max(0, safeFloor(state.editorOccupiedRows ?? fallbackOccupied, fallbackOccupied)),
  )
  const toolBoxMaxRows =
    rows < 10 ? 0 : Math.min(10, Math.max(0, bodyBudgetRows - editorOccupiedRows))

  return {
    mode: 'normal',
    terminalRows: rows,
    statusBarRows,
    editorMaxRows,
    autocompleteMaxRows,
    editorOccupiedRows,
    toolBoxMaxRows,
    cardMaxRows: 0,
    totalMutableRows: statusBarRows + editorOccupiedRows + toolBoxMaxRows,
  }
}

export function renderScrollToEndIndicator(): string {
  return paint(' ↓ 回到最新 ', { inverse: true, bold: true })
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
    const w = Math.max(1, safeFloor(width, 1))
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

class BlankSeparatorBlock extends ImmutableBlock {
  constructor() {
    super([''], false)
  }
}

function styleUserMessageSegment(segment: string): string {
  if (!segment.includes('[image-') && !segment.includes('[quote-')) return semantic.bold(segment)
  let out = ''
  let last = 0
  for (const match of segment.matchAll(/\[(?:image|quote)-[1-9]\d*\]/g)) {
    const at = match.index ?? 0
    if (at > last) out += semantic.bold(segment.slice(last, at))
    out += semantic.accentBold(match[0])
    last = at + match[0].length
  }
  if (last < segment.length) out += semantic.bold(segment.slice(last))
  return out
}

export type SteerMessageStatus =
  | 'submitting'
  | 'pending'
  | 'received'
  | 'requeued'
  | 'claimed'
  | 'discarded'
  | 'failed'

const STEER_STATUS_TEXT: Record<SteerMessageStatus, string> = {
  submitting: '插话提交中…',
  pending: '插话已提交 · 当前步骤结束后生效',
  received: '插话已接收 · 准备进入下一步',
  requeued: '插话已退回队列 · 等待下一步',
  claimed: '插话已读取',
  discarded: '插话未读取 · 已取消',
  failed: '插话发送失败',
}

export class UserMessageBlock implements Component {
  private readonly textLines: readonly string[]
  private readonly images: readonly ImageReference[]
  private readonly quotes: readonly QuoteReference[]
  private readonly locale: UiLocale
  private expanded: boolean
  private quotesExpanded: boolean
  private steerStatus: SteerMessageStatus | null = null
  private cachedWidth = -1
  private cached: readonly string[] = []

  constructor(
    text: string,
    images: readonly ImageReference[] = [],
    expanded = false,
    quotes: readonly QuoteReference[] = [],
    quotesExpanded = false,
    locale: UiLocale = 'en',
  ) {
    this.textLines = text.split('\n').map((line) => line.replace(/\t/g, '   '))
    this.images = images.map((image) => ({ ...image }))
    this.quotes = quotes.map((quote) => ({ ...quote }))
    this.expanded = expanded
    this.quotesExpanded = quotesExpanded
    this.locale = locale
  }

  invalidate(): void {
    this.cachedWidth = -1
  }

  setSteerStatus(status: SteerMessageStatus): void {
    if (this.steerStatus === status) return
    this.steerStatus = status
    this.invalidate()
  }

  setImagesExpanded(expanded: boolean): void {
    if (this.expanded === expanded) return
    this.expanded = expanded
    this.invalidate()
  }

  setQuotePathsExpanded(expanded: boolean): void {
    if (this.quotesExpanded === expanded) return
    this.quotesExpanded = expanded
    this.invalidate()
  }

  private appendImageFooter(out: string[], w: number): void {
    if (this.images.length === 0) return
    const pushWrapped = (
      text: string,
      firstPrefix: string,
      style: (segment: string) => string,
      continuationPrefix = firstPrefix,
    ): void => {
      const width = Math.max(1, w - Math.max(visibleWidth(firstPrefix), visibleWidth(continuationPrefix)))
      const wrapped = wrapTextWithAnsi(text, width)
      const segments = wrapped.length > 0 ? wrapped : ['']
      for (let index = 0; index < segments.length; index += 1) {
        const prefix = index === 0 ? firstPrefix : continuationPrefix
        out.push(truncateToWidth(prefix + style(segments[index] ?? ''), w, ''))
      }
    }
    if (!this.expanded) {
      const hint = `${this.images.length} 张图片路径已收起 · Ctrl+O 展开`
      pushWrapped(hint, '  ', (segment) => semantic.muted(segment))
      return
    }
    for (let index = 0; index < this.images.length; index += 1) {
      const image = this.images[index]
      if (image === undefined) continue
      const prefix = index === 0 ? '  ↳ ' : '    '
      pushWrapped(`[image-${image.index}] ${image.path}`, prefix, (segment) => semantic.muted(segment), '    ')
    }
    pushWrapped('Ctrl+O 收起图片路径', '    ', (segment) => semantic.processMuted(segment))
  }

  private appendQuoteFooter(out: string[], w: number): void {
    if (this.quotes.length === 0) return
    const copy = getQuoteCopy(this.locale)
    const pushWrapped = (
      text: string,
      firstPrefix: string,
      style: (segment: string) => string,
      continuationPrefix = firstPrefix,
    ): void => {
      const width = Math.max(1, w - Math.max(visibleWidth(firstPrefix), visibleWidth(continuationPrefix)))
      const wrapped = wrapTextWithAnsi(text, width)
      const segments = wrapped.length > 0 ? wrapped : ['']
      for (let index = 0; index < segments.length; index += 1) {
        const prefix = index === 0 ? firstPrefix : continuationPrefix
        out.push(truncateToWidth(prefix + style(segments[index] ?? ''), w, ''))
      }
    }
    if (!this.quotesExpanded) {
      for (const quote of this.quotes) {
        const token = `[quote-${quote.index}]`
        const budget = w - 2 - visibleWidth(token) - 1
        const preview = budget > 0 ? quotePreviewLine(quote.text, budget) : ''
        const raw = preview.length > 0 ? `  ${token} ${preview}` : `  ${token}`
        out.push(truncateToWidth(semantic.muted(raw), w, '…'))
      }
      const hint =
        this.quotes.length === 1
          ? copy('transcriptCollapsedOne')
          : copy('transcriptCollapsedMany', { count: this.quotes.length })
      pushWrapped(hint, '  ', (segment) => semantic.muted(segment))
      return
    }
    for (let index = 0; index < this.quotes.length; index += 1) {
      const quote = this.quotes[index]
      if (quote === undefined) continue
      const header = `[quote-${quote.index}] · ${formatQuoteSourceLabel(quote, this.locale)}`
      pushWrapped(header, '  ↳ ', (segment) => semantic.muted(segment), '      ')
      for (const line of quote.text.split('\n')) {
        pushWrapped(line.length > 0 ? line : ' ', '    │ ', (segment) => semantic.muted(segment), '    │ ')
      }
    }
    pushWrapped(copy('transcriptExpandedHint'), '    ', (segment) => semantic.processMuted(segment))
  }

  private appendSteerStatus(out: string[], w: number): void {
    if (this.steerStatus === null) return
    const text = STEER_STATUS_TEXT[this.steerStatus]
    const width = Math.max(1, w - 2)
    const wrapped = wrapTextWithAnsi(text, width)
    const failed = this.steerStatus === 'discarded' || this.steerStatus === 'failed'
    const style = failed
      ? (segment: string): string => paint(segment, { color: 1 })
      : (segment: string): string => semantic.muted(segment)
    for (const segment of wrapped.length > 0 ? wrapped : ['']) {
      out.push(truncateToWidth(`  ${style(segment)}`, w, ''))
    }
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, safeFloor(width, 1))
    if (this.cachedWidth === w) return this.cached
    const contentWidth = Math.max(1, w - 2)
    const out: string[] = []
    let firstRow = true
    for (const line of this.textLines) {
      const wrapped = wrapTextWithAnsi(line, contentWidth)
      const segments = wrapped.length > 0 ? wrapped : ['']
      for (const seg of segments) {
        const prefix = firstRow ? semantic.userPrefix('› ') : '  '
        firstRow = false
        out.push(truncateToWidth(prefix + styleUserMessageSegment(seg), w, ''))
      }
    }
    this.appendSteerStatus(out, w)
    this.appendQuoteFooter(out, w)
    this.appendImageFooter(out, w)
    if (out.length === 0) out.push('')
    this.cachedWidth = w
    this.cached = out
    return out
  }
}

export class AssistantMarkdownBlock extends Markdown {
  constructor(initialText = '') {
    super(initialText, 0, 0, markdownTheme)
  }

  override render(width: number): readonly string[] {
    const w = Math.max(1, safeFloor(width, 1))
    if (w <= 2) {
      return super.render(w).map((line) => truncateToWidth(line, w, ''))
    }
    return super
      .render(w - 2)
      .map((line, idx) => truncateToWidth((idx === 0 ? '• ' : '  ') + line, w, ''))
  }
}

function basenameOf(p: string): string {
  const clean = p.replace(/\/+$/, '')
  const parts = clean.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? clean ?? p
}

function compactInline(value: string, maxLength = 180): string {
  const clean = value.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLength) return clean
  return `${clean.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

function formatPhaseDuration(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs)) return ''
  if (durationMs < 1000) return ' for <1s'
  return ` for ${Math.max(1, Math.round(durationMs / 1000))}s`
}

function formatCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`
}

function formatEditedLines(diffs: readonly FileDiff[]): string[] {
  return diffs.map((diff) => {
    const { adds, dels } = countDiffStats(diff)
    return `${semantic.processMuted('• Edited')} ${diff.path} ${paint(`+${adds}`, { color: 2 })} ${paint(`-${dels}`, { color: 1 })}`
  })
}

function formatPhaseHeadline(block: ProcessPhaseBlock): string {
  const parts: string[] = []
  if (block.counts.commands > 0) parts.push(formatCount(block.counts.commands, 'command', 'commands'))
  if (block.counts.reads > 0) parts.push(formatCount(block.counts.reads, 'read', 'reads'))
  if (block.counts.searches > 0) parts.push(formatCount(block.counts.searches, 'search', 'searches'))
  if (block.counts.skills > 0) parts.push(formatCount(block.counts.skills, 'skill', 'skills'))
  if (block.counts.tools > 0) parts.push(formatCount(block.counts.tools, 'tool', 'tools'))
  const hasTools = parts.length > 0 || block.edits.length > 0 || block.failures.length > 0
  const duration = formatPhaseDuration(block.durationMs)
  if (block.hadThinking && !hasTools) return `▸ Thought${duration}`
  const headline = `▸ Worked${duration}`
  return parts.length > 0 ? `${headline} · ${parts.join(' · ')}` : headline
}

function formatFailureDetail(tool: HistoryToolEntry): string {
  const name = tool.name.trim().toLowerCase()
  const rawSummary = compactInline(tool.summary, 100)
  const summary = name === 'skill' && rawSummary.includes('<skill_content') ? '' : rawSummary
  const error = compactInline(tool.error ?? '', 140)
  if ((name === 'bash' || name === 'pwsh') && error !== '') return error
  if (error !== '' && summary !== '' && summary !== error) return compactInline(`${summary} — ${error}`, 180)
  return compactInline(error || summary || (tool.finished === false ? 'interrupted/pending' : 'failed'), 180)
}

function formatToolFailure(tool: HistoryToolEntry): string {
  const name = tool.name.trim() || 'tool'
  const target = classifyToolActivity(name, tool.argumentsJson).target
  const compactTarget = target === undefined ? '' : compactInline(target, 80)
  const head = name.toLowerCase() === 'skill' && compactTarget !== ''
    ? `skill · ${compactTarget}`
    : compactTarget === ''
      ? name
      : `${name} ${compactTarget}`
  return `${head}: ${formatFailureDetail(tool)}`
}

export class ProcessRowView implements Component {
  private lines: readonly string[]
  private cachedWidth = -1
  private cached: readonly string[] = []

  constructor(lines: readonly string[] = []) {
    this.lines = [...lines]
  }

  setLines(lines: readonly string[]): void {
    this.lines = [...lines]
    this.invalidate()
  }

  getLines(): readonly string[] {
    return this.lines
  }

  invalidate(): void {
    this.cachedWidth = -1
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, safeFloor(width, 1))
    if (this.cachedWidth === w) return this.cached
    this.cachedWidth = w
    this.cached = this.lines.map((line) => truncateToWidth(line, w, '…'))
    return this.cached
  }
}

function formatDurationCompact(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs)) return ''
  if (durationMs < 1000) return '<1s'
  return `${Math.max(1, Math.round(durationMs / 1000))}s`
}

function pastTenseVerb(verb: string): string {
  switch (verb) {
    case 'Reading':
      return 'Read'
    case 'Searching':
      return 'Searched'
    case 'Browsing':
      return 'Browsed'
    case 'Editing':
      return 'Edited'
    case 'Running':
      return 'Ran'
    case 'Calling':
      return 'Called'
    case 'Delegating':
      return 'Delegated'
    case 'Waiting':
      return 'Waited'
    default:
      return verb
  }
}

export function formatThinkingRow(active: boolean, durationMs: number | undefined, thinkingText: string): string {
  const headline = extractThinkingHeadline(thinkingText)
  const suffix = headline === undefined ? '' : ` · ${headline}`
  if (active) return semantic.processMuted(`▸ Thinking…${suffix}`)
  const duration = formatDurationCompact(durationMs)
  return semantic.processMuted(`▸ Thought${duration === '' ? '' : ` ${duration}`}${suffix}`)
}

function previewToolOutputLines(tool: HistoryToolEntry, maxLines = 3): string[] {
  const name = tool.name.trim().toLowerCase()
  const raw = tool.summary ?? ''
  if (raw === '') return []
  if (name === 'skill' && raw.includes('<skill_content')) return []
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim() !== '')
  if (lines.length === 0) return []
  const picked = (name === 'bash' || name === 'pwsh' || name === 'run_code')
    ? lines.slice(-maxLines)
    : lines.slice(0, maxLines)
  return picked.map((line) => semantic.processMuted(`  ${line.length > 400 ? `${line.slice(0, 399)}…` : line}`))
}

/** Render one live/expanded tool row plus a bounded output preview. */
export function formatToolRowLines(
  tool: HistoryToolEntry,
  options: { running?: boolean } = {},
): string[] {
  const activity = classifyToolActivity(tool.name, tool.argumentsJson ?? '')
  const target = activity.target === undefined ? undefined : compactInline(activity.target, 160)
  if (options.running === true) {
    const label = target === undefined ? `${activity.verb} ${tool.name}` : `${activity.verb} ${target}`
    return [semantic.processMuted(`• ${label}`)]
  }
  if (tool.finished === false || tool.ok !== true) {
    return [paint(`✗ ${formatToolFailure(tool)}`, { color: 1 })]
  }
  const name = tool.name.trim().toLowerCase()
  if ((name === 'edit' || name === 'write' || name === 'apply_patch' || name === 'str_replace_editor')
    && tool.diffs !== undefined && tool.diffs.length > 0) {
    return formatEditedLines(tool.diffs)
  }
  const verb = pastTenseVerb(activity.verb)
  const header = target === undefined
    ? semantic.processMuted(`• ${verb} ${tool.name}`)
    : semantic.processMuted(`• ${verb} ${target}`)
  return [header, ...previewToolOutputLines(tool)]
}

function aggregateTurnPhase(turn: ProcessTurnRecord): ProcessPhaseBlock {
  const phases = foldProcessStepsForDisplay(turn.steps)
    .filter((block): block is ProcessPhaseBlock => block.kind === 'phase')
  const counts = { commands: 0, reads: 0, searches: 0, skills: 0, tools: 0 }
  const edits: HistoryToolEntry[] = []
  const failures: HistoryToolEntry[] = []
  let hadThinking = false
  for (const phase of phases) {
    hadThinking = hadThinking || phase.hadThinking
    counts.commands += phase.counts.commands
    counts.reads += phase.counts.reads
    counts.searches += phase.counts.searches
    counts.skills += phase.counts.skills
    counts.tools += phase.counts.tools
    edits.push(...phase.edits)
    failures.push(...phase.failures)
  }
  return {
    kind: 'phase',
    hadThinking,
    counts,
    edits,
    failures,
  }
}

/** Single collapsed summary row for a completed turn (expandable via the Shift+→ drawer). */
export function formatTurnSummaryLine(turn: ProcessTurnRecord): string {
  const aggregate = aggregateTurnPhase(turn)
  const countParts: string[] = []
  if (aggregate.counts.commands > 0) countParts.push(formatCount(aggregate.counts.commands, 'command', 'commands'))
  if (aggregate.counts.reads > 0) countParts.push(formatCount(aggregate.counts.reads, 'read', 'reads'))
  if (aggregate.counts.searches > 0) countParts.push(formatCount(aggregate.counts.searches, 'search', 'searches'))
  if (aggregate.counts.skills > 0) countParts.push(formatCount(aggregate.counts.skills, 'skill', 'skills'))
  if (aggregate.counts.tools > 0) countParts.push(formatCount(aggregate.counts.tools, 'tool', 'tools'))
  if (aggregate.edits.length > 0) countParts.push(formatCount(aggregate.edits.length, 'edit', 'edits'))
  if (aggregate.failures.length > 0) countParts.push(`${aggregate.failures.length} failed`)
  const hasTools = countParts.length > 0
  const durationMs = turn.endedAt !== undefined && turn.startedAt > 0
    ? Math.max(0, turn.endedAt - turn.startedAt)
    : undefined
  const duration = formatDurationCompact(durationMs)
  const label = aggregate.hadThinking && !hasTools ? 'Thought' : 'Worked'
  const speed = turn.metrics?.tokensPerSecond
  const speedPart = typeof speed === 'number' && Number.isFinite(speed) && speed > 0
    ? ` · ${formatTokensPerSecond(speed)} tok/s`
    : ''
  const details = countParts.length > 0 ? ` · ${countParts.join(' · ')}` : ''
  return `▸ ${label}${duration === '' ? '' : ` ${duration}`}${speedPart}${details} · ⇧→ 过程`
}

export function createTurnSummaryView(turn: ProcessTurnRecord): Component {
  return new ImmutableBlock([semantic.processMuted(formatTurnSummaryLine(turn))], false)
}

export class TranscriptContainer extends Container {
  private logicalBlocks = 0
  private lastLogicalKind: 'content' | 'process' | null = null
  private logicalEntries: Array<{ view: Component; kind: 'content' | 'process' }> = []
  private imagePathsExpanded = false
  private quotePathsExpanded = false
  private readonly userImageBlocks = new Set<UserMessageBlock>()
  private readonly userQuoteBlocks = new Set<UserMessageBlock>()
  private readonly locale: UiLocale

  constructor(locale: UiLocale = 'en') {
    super()
    this.locale = locale
  }

  get blockCount(): number {
    return this.logicalBlocks
  }

  private rebuild(): void {
    super.clear()
    let lastKind: 'content' | 'process' | null = null
    for (const entry of this.logicalEntries) {
      if (lastKind !== null && !(lastKind === 'process' && entry.kind === 'process')) {
        this.addChild(new BlankSeparatorBlock())
      }
      this.addChild(entry.view)
      lastKind = entry.kind
    }
    this.logicalBlocks = this.logicalEntries.length
    this.lastLogicalKind = lastKind
  }

  private appendLogical(view: Component, kind: 'content' | 'process' = 'content'): void {
    this.logicalEntries.push({ view, kind })
    this.rebuild()
  }

  appendBanner(banner: BannerHeader): void {
    this.appendLogical(banner)
  }

  resetWithBanner(banner: BannerHeader): void {
    this.clear()
    this.appendBanner(banner)
  }

  override clear(): void {
    this.logicalEntries = []
    this.logicalBlocks = 0
    this.lastLogicalKind = null
    this.userImageBlocks.clear()
    this.userQuoteBlocks.clear()
    this.rebuild()
  }

  setImagePathsExpanded(expanded: boolean): void {
    if (this.imagePathsExpanded === expanded) return
    this.imagePathsExpanded = expanded
    for (const block of this.userImageBlocks) block.setImagesExpanded(expanded)
    this.invalidate()
  }

  setQuotePathsExpanded(expanded: boolean): void {
    if (this.quotePathsExpanded === expanded) return
    this.quotePathsExpanded = expanded
    for (const block of this.userQuoteBlocks) block.setQuotePathsExpanded(expanded)
    this.invalidate()
  }

  hasQuoteBlocks(): boolean {
    return this.userQuoteBlocks.size > 0
  }

  removeLogical(view: Component): boolean {
    const index = this.logicalEntries.findIndex((entry) => entry.view === view)
    if (index === -1) return false
    this.logicalEntries.splice(index, 1)
    this.rebuild()
    return true
  }

  removeAssistantMarkdown(block: Component): boolean {
    return this.removeLogical(block)
  }

  collapseProcessViews(views: readonly Component[], replacement: Component): boolean {
    const targets = new Set(views)
    const firstIndex = this.logicalEntries.findIndex((entry) => targets.has(entry.view))
    if (firstIndex === -1) return false
    const nextEntries: Array<{ view: Component; kind: 'content' | 'process' }> = []
    for (let index = 0; index < this.logicalEntries.length; index += 1) {
      const entry = this.logicalEntries[index]!
      if (targets.has(entry.view)) {
        if (index === firstIndex) nextEntries.push({ view: replacement, kind: 'process' })
        continue
      }
      nextEntries.push(entry)
    }
    this.logicalEntries = nextEntries
    this.rebuild()
    return true
  }

  appendView(view: Component): void {
    this.appendLogical(view)
  }

  appendProcessRow(view: Component): Component {
    this.appendLogical(view, 'process')
    return view
  }

  appendUserMessage(
    text: string,
    images: readonly ImageReference[] = [],
    quotes: readonly QuoteReference[] = [],
  ): UserMessageBlock {
    const block = new UserMessageBlock(
      text,
      images,
      this.imagePathsExpanded,
      quotes,
      this.quotePathsExpanded,
      this.locale,
    )
    if (images.length > 0) this.userImageBlocks.add(block)
    if (quotes.length > 0) this.userQuoteBlocks.add(block)
    this.appendLogical(block)
    return block
  }

  appendThinking(text: string): Component {
    const block = new ImmutableBlock([semantic.muted(`思考: ${text}`)], true)
    this.appendLogical(block)
    return block
  }

  appendThinkingFolded(durationMs: number): Component {
    const ms = Number.isFinite(durationMs) ? durationMs : 0
    const block = new ImmutableBlock([semantic.processMuted(`▸ Thought${formatPhaseDuration(ms)}`)], false)
    this.appendLogical(block, 'process')
    return block
  }

  appendPhaseSummary(block: ProcessPhaseBlock): Component {
    const lines = [semantic.processMuted(formatPhaseHeadline(block))]
    for (const tool of block.edits) lines.push(...formatEditedLines(tool.diffs ?? []))
    for (const tool of block.failures) lines.push(paint(`✗ ${formatToolFailure(tool)}`, { color: 1 }))
    const view = new ImmutableBlock(lines, false)
    this.appendLogical(view, 'process')
    return view
  }

  appendAssistantMarkdown(initialText = ''): Markdown {
    const md = new AssistantMarkdownBlock(initialText)
    this.appendLogical(md)
    return md
  }

  appendExploreGroup(group: { kind?: 'explore'; tools: readonly HistoryToolEntry[] } | readonly HistoryToolEntry[]): Component {
    const tools: readonly HistoryToolEntry[] = Array.isArray(group)
      ? group
      : (group as { tools: readonly HistoryToolEntry[] }).tools
    let files = 0
    let searches = 0
    const labels: string[] = []
    for (const tool of tools) {
      const activity = classifyToolActivity(tool.name, tool.argumentsJson)
      if (activity.verb === 'Searching' || activity.verb === 'Browsing') searches += 1
      else files += 1
      const rawTarget = activity.target?.replace(/\s+/g, ' ').trim() ?? ''
      const label = rawTarget
        ? (/^[^\s]+\/[^\s]+$/.test(rawTarget) ? basenameOf(rawTarget) : rawTarget)
        : tool.name
      labels.push(label)
    }
    const headline = semantic.processMuted(`• Explored ${files} files, ${searches} searches`)
    const shown = labels.slice(0, 8).join(', ')
    const more = labels.length > 8 ? `, +${labels.length - 8}` : ''
    const subline = semantic.processMuted(`  ${shown !== '' ? `${shown}${more}` : 'no files or searches'}`)
    const block = new ImmutableBlock([headline, subline], false)
    this.appendLogical(block, 'process')
    return block
  }

  appendEditedSummary(diffs: readonly FileDiff[]): Component {
    const lines = formatEditedLines(diffs)
    const block = new ImmutableBlock(lines, false)
    this.appendLogical(block, 'process')
    return block
  }

  appendToolSummary(summary: string, ok = true, _diffs?: FileDiff[]): void {
    const mark = ok ? paint('✓ ', { color: 2 }) : paint('✗ ', { color: 1 })
    const clean = compactInline(summary)
    const text = ok ? semantic.processMuted(clean) : paint(clean, { color: 1 })
    const block = new ImmutableBlock([`${mark}${text}`], false)
    this.appendLogical(block, 'process')
  }

  appendNotice(text: string): void {
    this.appendLogical(new ImmutableBlock([semantic.muted(text)], true))
  }

  appendError(text: string): void {
    this.appendLogical(new ImmutableBlock([paint(text, { color: 1 })], true))
  }

  appendDivider(label: string): void {
    this.appendLogical(new ImmutableBlock([semantic.accent(`── ${label} ──`)], false))
  }

  appendStaticLines(lines: readonly string[]): Component {
    const block = new ImmutableBlock(lines, true)
    this.appendLogical(block)
    return block
  }

  /**
   * Find the rendered transcript line that contains the quoted source text.
   * Matching normalizes whitespace and Markdown decoration so raw quote text can
   * locate its rendered (styled, wrapped) line. Returns -1 when the source is gone.
   */
  findQuoteLine(quoteText: string, width: number): number {
    const needles = quoteText
      .split('\n')
      .map((line) => normalizeQuoteMatch(line))
      .filter((line) => line.length > 0)
    if (needles.length === 0) return -1
    const primary = Array.from(needles[0]!).slice(0, 24).join('')
    const fallback = Array.from(primary).slice(0, 10).join('')
    const lines = this.render(Math.max(1, Math.floor(width) || 1)).map((line) =>
      normalizeQuoteMatch(stripTerminalSequences(line)),
    )
    let index = lines.findIndex((line) => line.includes(primary))
    if (index < 0 && fallback.length >= 2) index = lines.findIndex((line) => line.includes(fallback))
    return index
  }
}

function normalizeQuoteMatch(text: string): string {
  return text.replace(/[\s`*_#>~•│|]/g, '')
}

export interface ToolProgressEntry {
  callId: string
  name: string
  argsText: string
}

interface ActiveToolState extends ToolProgressEntry {
  startedAt: number
  seq: number
  started: boolean
}

export interface LiveActivityBarOptions {
  now?: () => number
}

function countCodePoints(text: string): number {
  let count = 0
  for (const _char of text) count += 1
  return count
}

function heuristicTokens(text: string): number {
  let tokens = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    tokens += code <= 0x7f ? 0.25 : 0.7
  }
  return tokens
}

/** Smoothed sliding-window output token rate estimate for the live status row. */
export class TokenRateEstimator {
  static readonly WINDOW_MS = 2500
  private samples: Array<{ at: number; tokens: number }> = []
  private tokensPerChar: number | null = null

  resetSamples(): void {
    this.samples = []
  }

  record(text: string, at: number): void {
    if (text === '') return
    const chars = countCodePoints(text)
    const tokens = this.tokensPerChar === null ? heuristicTokens(text) : chars * this.tokensPerChar
    this.samples.push({ at, tokens })
    this.prune(at)
  }

  calibrate(outputTokens: number, totalChars: number): void {
    if (!Number.isFinite(outputTokens) || outputTokens <= 0 || totalChars <= 0) return
    this.tokensPerChar = Math.max(0.05, Math.min(2.5, outputTokens / totalChars))
  }

  rate(at: number): number | undefined {
    this.prune(at)
    if (this.samples.length === 0) return undefined
    const oldest = this.samples[0]?.at ?? at
    const spanMs = Math.max(1000, Math.min(TokenRateEstimator.WINDOW_MS, at - oldest))
    if (spanMs <= 0) return undefined
    let tokens = 0
    for (const sample of this.samples) tokens += sample.tokens
    const rate = tokens / (spanMs / 1000)
    return Number.isFinite(rate) && rate > 0 ? rate : undefined
  }

  private prune(at: number): void {
    const cutoff = at - TokenRateEstimator.WINDOW_MS
    while (this.samples.length > 0 && (this.samples[0]?.at ?? 0) < cutoff) {
      this.samples.shift()
    }
  }
}

export const WAITING_HOLD_MS = 3000
const CALM_MIX_STEP = 0.18

interface HeldActivity {
  group: ActivityGroup
  label: string
  target?: string
  startRef: number
}

interface ResolvedActivity extends HeldActivity {
  extraCount: number
}

function describeToolActivity(name: string, argsText: string): Omit<HeldActivity, 'startRef'> {
  const info = classifyToolActivity(name, argsText)
  const isSkill = name.trim().toLowerCase() === 'skill'
  return {
    group: info.group,
    label: isSkill && info.target !== undefined ? 'skill ·' : info.verb,
    ...(info.target !== undefined ? { target: info.target } : {}),
  }
}

export class LiveActivityBar implements Component {
  private readonly active = new Map<string, ActiveToolState>()
  private readonly now: () => number
  private maxRows = 10
  private seqCounter = 0
  private thinkingActive = false
  private thinkingText = ''
  private thinkingStartedAt = 0
  private assistantOutputSeen = false
  private running = false
  private turnStartedAt = 0
  private heldActivity: HeldActivity | null = null
  private heldToolCallId: string | null = null
  private idleSinceMs: number | null = null
  private wavePhase = 0
  private calmMix = 0
  private readonly rateEstimator = new TokenRateEstimator()
  private turnOutputChars = 0
  private lastAssistantDeltaAt = 0
  private speedCachedAt = Number.NEGATIVE_INFINITY
  private speedCachedRate: number | undefined = undefined

  constructor(options: LiveActivityBarOptions = {}) {
    this.now = options.now ?? Date.now
  }

  get activeCount(): number {
    return this.active.size
  }

  setMaxRows(maxRows: number): void {
    this.maxRows = Math.max(0, safeFloor(maxRows, 0))
  }

  getMaxRows(): number {
    return this.maxRows
  }

  toolCallDelta(callId: string, name: string | undefined, argumentsDelta: string): void {
    if (callId === '') return
    const prev = this.active.get(callId)
    const nowMs = this.now()
    if (prev === undefined) {
      this.rateEstimator.resetSamples()
      this.assistantOutputSeen = false
    }
    const next: ActiveToolState = {
      callId,
      name: name ?? prev?.name ?? 'tool',
      argsText: ((prev?.argsText ?? '') + argumentsDelta).slice(0, 4000),
      startedAt: prev ? Math.min(prev.startedAt, nowMs) : nowMs,
      seq: ++this.seqCounter,
      started: prev?.started ?? false,
    }
    this.active.delete(callId)
    this.active.set(callId, next)
    this.idleSinceMs = null
    this.heldActivity = { ...describeToolActivity(next.name, next.argsText), startRef: next.startedAt }
    this.heldToolCallId = callId
  }

  toolStarted(callId: string, name: string, argumentsJson: string): void {
    if (callId === '') return
    const prev = this.active.get(callId)
    const nowMs = this.now()
    this.rateEstimator.resetSamples()
    this.assistantOutputSeen = false
    const next: ActiveToolState = {
      callId,
      name,
      argsText: argumentsJson !== '' ? argumentsJson.slice(0, 4000) : (prev?.argsText ?? ''),
      startedAt: prev ? Math.min(prev.startedAt, nowMs) : nowMs,
      seq: ++this.seqCounter,
      started: true,
    }
    this.active.delete(callId)
    this.active.set(callId, next)
    this.thinkingActive = false
    this.thinkingText = ''
    this.idleSinceMs = null
    this.heldActivity = { ...describeToolActivity(next.name, next.argsText), startRef: next.startedAt }
    this.heldToolCallId = callId
  }

  toolFinished(callId: string): void {
    const finished = this.active.get(callId)
    if (finished === undefined) return
    this.active.delete(callId)
    if (this.active.size === 0) {
      this.heldActivity = { ...describeToolActivity(finished.name, finished.argsText), startRef: finished.startedAt }
      this.heldToolCallId = callId
      this.idleSinceMs = this.now()
    }
  }

  discardUnstartedToolDeltas(): void {
    let removedHeldTool = false
    for (const [callId, entry] of [...this.active]) {
      if (entry.started) continue
      this.active.delete(callId)
      if (this.heldToolCallId === callId) removedHeldTool = true
    }
    if (removedHeldTool) {
      this.heldActivity = null
      this.heldToolCallId = null
    }
    this.thinkingActive = false
    this.thinkingText = ''
    this.thinkingStartedAt = 0
    if (this.heldActivity?.group === 'thinking') {
      this.heldActivity = null
      this.heldToolCallId = null
    }
    this.assistantOutputSeen = false
  }

  thinkingDelta(text: string): void {
    if (text === '') return
    const nowMs = this.now()
    if (!this.thinkingActive) this.thinkingStartedAt = nowMs
    this.thinkingActive = true
    this.thinkingText = (this.thinkingText + text).slice(-20000)
    this.turnOutputChars += countCodePoints(text)
    this.rateEstimator.record(text, nowMs)
    this.assistantOutputSeen = false
    this.idleSinceMs = nowMs
    const headline = extractThinkingHeadline(this.thinkingText)
    this.heldActivity = {
      group: 'thinking',
      label: 'Thinking…',
      ...(headline !== undefined ? { target: headline } : {}),
      startRef: this.thinkingStartedAt,
    }
    this.heldToolCallId = null
  }

  setThinkingText(text: string): void {
    if (text === '') {
      this.thinkingActive = false
      this.thinkingText = ''
      return
    }
    const nowMs = this.now()
    if (!this.thinkingActive) this.thinkingStartedAt = nowMs
    this.thinkingActive = true
    this.thinkingText = text.slice(-20000)
    this.assistantOutputSeen = false
    this.idleSinceMs = nowMs
    const headline = extractThinkingHeadline(this.thinkingText)
    this.heldActivity = {
      group: 'thinking',
      label: 'Thinking…',
      ...(headline !== undefined ? { target: headline } : {}),
      startRef: this.thinkingStartedAt,
    }
    this.heldToolCallId = null
  }

  assistantDelta(text: string): void {
    if (text === '') return
    const nowMs = this.now()
    this.assistantOutputSeen = true
    this.thinkingActive = false
    this.thinkingText = ''
    this.lastAssistantDeltaAt = nowMs
    this.idleSinceMs = nowMs
    this.heldActivity = null
    this.turnOutputChars += countCodePoints(text)
    this.rateEstimator.record(text, nowMs)
  }

  setAssistantOutput(seen = true): void {
    this.assistantOutputSeen = seen
  }

  /** Calibrate the next turn's live token estimate against exact provider usage. */
  calibrateFromMetrics(outputTokens: number): void {
    this.rateEstimator.calibrate(outputTokens, this.turnOutputChars)
  }

  setRunning(running: boolean): void {
    if (!running) {
      this.clear()
      return
    }
    if (!this.running) {
      this.running = true
      this.turnStartedAt = this.now()
      this.heldActivity = null
      this.heldToolCallId = null
      this.idleSinceMs = null
      this.turnOutputChars = 0
      this.lastAssistantDeltaAt = 0
      this.rateEstimator.resetSamples()
      this.speedCachedAt = Number.NEGATIVE_INFINITY
      this.speedCachedRate = undefined
    }
    this.assistantOutputSeen = false
  }

  clear(): void {
    this.active.clear()
    this.thinkingActive = false
    this.thinkingText = ''
    this.thinkingStartedAt = 0
    this.assistantOutputSeen = false
    this.running = false
    this.turnStartedAt = 0
    this.heldActivity = null
    this.heldToolCallId = null
    this.idleSinceMs = null
    this.wavePhase = 0
    this.calmMix = 0
    this.turnOutputChars = 0
    this.lastAssistantDeltaAt = 0
    this.rateEstimator.resetSamples()
    this.speedCachedAt = Number.NEGATIVE_INFINITY
    this.speedCachedRate = undefined
  }

  invalidate(): void {}

  private currentSpeed(nowMs: number): number | undefined {
    const rate = this.rateEstimator.rate(nowMs)
    if (rate === undefined) {
      this.speedCachedAt = nowMs
      this.speedCachedRate = undefined
      return undefined
    }
    if (
      this.speedCachedAt === Number.NEGATIVE_INFINITY
      || nowMs - this.speedCachedAt >= 250
      || this.speedCachedRate === undefined
    ) {
      this.speedCachedAt = nowMs
      this.speedCachedRate = rate
    }
    return this.speedCachedRate
  }

  private resolveActivity(nowMs: number): ResolvedActivity | null {
    if (this.active.size > 0) {
      let main: ActiveToolState | undefined
      let earliestStart = Infinity
      for (const entry of this.active.values()) {
        if (!main || entry.seq > main.seq) main = entry
        if (entry.startedAt < earliestStart) earliestStart = entry.startedAt
      }
      if (!main) return null
      return {
        ...describeToolActivity(main.name, main.argsText),
        startRef: earliestStart,
        extraCount: this.active.size - 1,
      }
    }

    if (this.assistantOutputSeen) {
      if (!this.running) return null
      if (this.lastAssistantDeltaAt > 0 && nowMs - this.lastAssistantDeltaAt < WAITING_HOLD_MS) {
        return {
          group: 'acting',
          label: 'Responding',
          startRef: this.turnStartedAt > 0 ? this.turnStartedAt : nowMs,
          extraCount: 0,
        }
      }
    }

    if (this.running) {
      if (
        this.heldActivity !== null &&
        this.idleSinceMs !== null &&
        nowMs - this.idleSinceMs < WAITING_HOLD_MS
      ) {
        return { ...this.heldActivity, extraCount: 0 }
      }
      return {
        group: 'waiting',
        label: 'Waiting…',
        startRef: this.turnStartedAt > 0 ? this.turnStartedAt : nowMs,
        extraCount: 0,
      }
    }

    if (this.thinkingActive) {
      const headline = extractThinkingHeadline(this.thinkingText)
      return {
        group: 'thinking',
        label: 'Thinking…',
        ...(headline !== undefined ? { target: headline } : {}),
        startRef: this.thinkingStartedAt,
        extraCount: 0,
      }
    }
    return null
  }

  advanceTick(): void {
    const activity = this.resolveActivity(this.now())
    if (activity === null) return
    this.wavePhase = advanceWavePhase(this.wavePhase, activity.group)
    const targetCalm = activity.group === 'waiting' ? 1 : 0
    if (this.calmMix < targetCalm) this.calmMix = Math.min(targetCalm, this.calmMix + CALM_MIX_STEP)
    else if (this.calmMix > targetCalm) this.calmMix = Math.max(targetCalm, this.calmMix - CALM_MIX_STEP)
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, safeFloor(width, 1))
    if (this.maxRows <= 0) return []

    const nowMs = this.now()
    const activity = this.resolveActivity(nowMs)
    if (activity === null) return []

    const tick = Math.max(0, Math.floor(nowMs / 80))
    const elapsedSec = Math.max(0, Math.floor((nowMs - activity.startRef) / 1000))
    const wave = renderBeachSurfWaveAtPhase(this.wavePhase, activity.group, { calmMix: this.calmMix })
    const label = renderShimmerLabel(activity.label, tick, activity.group)
    const speed = this.active.size === 0 ? this.currentSpeed(nowMs) : undefined
    let base = `${wave} ${label}`
    if (speed !== undefined) base += ` | ${semantic.processMuted(`~${formatTokensPerSecond(speed)} tok/s`)}`

    const cleanTarget = activity.target?.replace(/\s+/g, ' ').trim()
    const extra = activity.extraCount > 0 ? `(+${activity.extraCount})` : ''
    const targetText = [cleanTarget, extra].filter((part): part is string => part !== undefined && part !== '').join(' ')
    const timerStyled = semantic.processMuted(`(${elapsedSec}s · esc to interrupt)`)
    let targetSegment = ''
    if (targetText !== '') {
      const spaceOnly = activity.label.endsWith('·')
      const separator = spaceOnly ? ' ' : ' | '
      const targetBudget = w - visibleWidth(base) - visibleWidth(timerStyled) - separator.length - 2
      if (targetBudget >= 2) {
        targetSegment = `${separator}${semantic.processMuted(truncateToWidth(targetText, targetBudget, '…'))}`
      }
    }
    const line = `${base}${targetSegment} ${timerStyled}`
    return [truncateToWidth(line, w, '')]
  }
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
    const w = Math.max(1, safeFloor(width, 1))
    if (this.cachedWidth === w) return this.cached
    this.cachedWidth = w
    this.cached = this.lines.map((l) => truncateToWidth(l, w, ''))
    return this.cached
  }
}

export function textBlock(text: string): Component {
  return new Text(text)
}
