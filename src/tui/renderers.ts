import {
  Container,
  Markdown,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import type { FileDiff, HistoryToolEntry, ImageReference, QuoteReference } from '../protocol/types.js'
import type { BannerHeader } from './banner.js'
import { formatQuoteSourceLabel, getQuoteCopy, quotePreviewLine } from './quote-copy.js'
import { countDiffStats } from './diff-lines.js'
import {
  foldProcessStepsForDisplay,
  subagentStatusLabel,
  type ProcessPhaseBlock,
  type ProcessStep,
  type ProcessTurnRecord,
} from './process-store.js'
import {
  advanceWavePhase,
  classifyToolActivity,
  extractThinkingHeadline,
  renderBeachSurfWaveAtPhase,
  renderShimmerLabel,
  type ActivityGroup,
} from './activity-wave.js'
import { joinLeftRight, padVisibleRight } from './layout-utils.js'
import { sanitizeProcessText } from './process-tree-model.js'
import { formatTokensPerSecond } from './status-bar.js'
import {
  markdownTheme,
  paint,
  paintRowBackground,
  semantic,
  userMessageBgAnsi,
  userMessageFgAnsi,
  type AppAppearance,
  type TerminalSurfaceColors,
} from './theme.js'
import { createTuiCopy, type TuiCopyKey } from './tui-copy.js'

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

export function renderScrollToEndIndicator(locale: UiLocale = detectTerminalLocale()): string {
  return paint(createTuiCopy(locale)('render.scrollToEnd'), { inverse: true, bold: true })
}

export interface TranscriptGrid {
  readonly width: number
  readonly padX: number
  readonly bleed: number
  readonly innerWidth: number
  line(content: string, ellipsis?: string): string
  band(content: string, bgAnsi: string): string
}

/**
 * Shared horizontal grid for the main transcript (aligned with BannerHeader and SidebarPanel):
 * `padX = 2` for wide terminals (>= 40 cols), `1` for 20..39 cols, `0` below 20 cols.
 * Soft background bands bleed symmetrically by 1 col on each side when `padX >= 2`.
 */
export function createTranscriptGrid(width: number): TranscriptGrid {
  const w = Math.max(1, safeFloor(width, 1))
  const padX = w >= 40 ? 2 : w >= 20 ? 1 : 0
  const bleed = padX >= 2 ? 1 : 0
  const innerWidth = Math.max(1, w - padX * 2)
  const leftMargin = ' '.repeat(padX)
  const bandMargin = ' '.repeat(padX - bleed)
  const bandPad = ' '.repeat(bleed)
  return {
    width: w,
    padX,
    bleed,
    innerWidth,
    line(content: string, ellipsis = ''): string {
      return truncateToWidth(`${leftMargin}${truncateToWidth(content, innerWidth, ellipsis)}`, w, '')
    },
    band(content: string, bgAnsi: string): string {
      const clipped = truncateToWidth(content, innerWidth, '')
      const inner = `${bandPad}${padVisibleRight(clipped, innerWidth)}${bandPad}`
      return `${bandMargin}${paintRowBackground(inner, bgAnsi)}${bandMargin}`
    },
  }
}

const SGR_BOLD = '\x1b[1m'
const SGR_DIM = '\x1b[2m'
const SGR_NORMAL = '\x1b[22m'
const SGR_FG_DEFAULT = '\x1b[39m'
const ANSI_MUTED = '\x1b[90m'
const ANSI_GREEN = '\x1b[32m'
const ANSI_RED = '\x1b[31m'
const ANSI_YELLOW = '\x1b[33m'
const ANSI_CYAN = '\x1b[36m'

class ImmutableBlock implements Component {
  private readonly rawLines: readonly string[]
  private readonly wrap: boolean
  private readonly aligned: boolean
  private cachedWidth = -1
  private cached: readonly string[] = []

  constructor(rawLines: readonly string[], wrap = true, aligned = true) {
    this.rawLines = rawLines
    this.wrap = wrap
    this.aligned = aligned
  }

  invalidate(): void {
    this.cachedWidth = -1
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, safeFloor(width, 1))
    if (this.cachedWidth === w) return this.cached
    const grid = this.aligned ? createTranscriptGrid(w) : null
    const contentWidth = grid ? grid.innerWidth : w
    const out: string[] = []
    for (const line of this.rawLines) {
      if (this.wrap && visibleWidth(line) > contentWidth) {
        for (const seg of wrapTextWithAnsi(line, contentWidth)) {
          out.push(grid ? grid.line(seg) : truncateToWidth(seg, w, ''))
        }
      } else {
        out.push(grid ? grid.line(line) : truncateToWidth(line, w, ''))
      }
    }
    if (out.length === 0) out.push('')
    this.cachedWidth = w
    this.cached = out
    return out
  }
}

class BlankSeparatorBlock extends ImmutableBlock {
  constructor(count = 1) {
    super(Array.from({ length: Math.max(1, count) }, () => ''), false, false)
  }
}

function styleUserMessageSegment(segment: string, textFg: string): string {
  const plain = (s: string): string => `${textFg}${s}${SGR_FG_DEFAULT}`
  if (!segment.includes('[image-') && !segment.includes('[quote-')) return plain(segment)
  let out = ''
  let last = 0
  for (const match of segment.matchAll(/\[(?:image|quote)-[1-9]\d*\]/g)) {
    const at = match.index ?? 0
    if (at > last) out += plain(segment.slice(last, at))
    out += semantic.accentBold(match[0])
    last = at + match[0].length
  }
  if (last < segment.length) out += plain(segment.slice(last))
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

const STEER_STATUS_KEY: Record<SteerMessageStatus, TuiCopyKey> = {
  submitting: 'steer.submitting',
  pending: 'steer.pending',
  received: 'steer.received',
  requeued: 'steer.requeued',
  claimed: 'steer.claimed',
  discarded: 'steer.discarded',
  failed: 'steer.failed',
}

export class UserMessageBlock implements Component {
  private readonly textLines: readonly string[]
  private readonly images: readonly ImageReference[]
  private readonly quotes: readonly QuoteReference[]
  private readonly locale: UiLocale
  private expanded: boolean
  private quotesExpanded: boolean
  private steerStatus: SteerMessageStatus | null = null
  private appearance: AppAppearance
  private surfaceColors: TerminalSurfaceColors | undefined
  private cachedWidth = -1
  private cachedThemeKey = ''
  private cached: readonly string[] = []

  constructor(
    text: string,
    images: readonly ImageReference[] = [],
    expanded = false,
    quotes: readonly QuoteReference[] = [],
    quotesExpanded = false,
    locale: UiLocale = 'en',
    appearance: AppAppearance = 'dark',
    surfaceColors?: TerminalSurfaceColors,
  ) {
    this.textLines = text.split('\n').map((line) => line.replace(/\t/g, '   '))
    this.images = images.map((image) => ({ ...image }))
    this.quotes = quotes.map((quote) => ({ ...quote }))
    this.expanded = expanded
    this.quotesExpanded = quotesExpanded
    this.locale = locale
    this.appearance = appearance
    this.surfaceColors = surfaceColors
  }

  invalidate(): void {
    this.cachedWidth = -1
  }

  setSurfaceTheme(appearance: AppAppearance, surfaceColors?: TerminalSurfaceColors): void {
    this.appearance = appearance
    this.surfaceColors = surfaceColors
    this.invalidate()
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

  private pushWrapped(
    out: string[],
    innerW: number,
    text: string,
    firstPrefix: string,
    style: (segment: string) => string,
    continuationPrefix = firstPrefix,
  ): void {
    const width = Math.max(1, innerW - Math.max(visibleWidth(firstPrefix), visibleWidth(continuationPrefix)))
    const wrapped = wrapTextWithAnsi(text, width)
    const segments = wrapped.length > 0 ? wrapped : ['']
    for (let index = 0; index < segments.length; index += 1) {
      const prefix = index === 0 ? firstPrefix : continuationPrefix
      out.push(truncateToWidth(prefix + style(segments[index] ?? ''), innerW, ''))
    }
  }

  private appendImageFooter(out: string[], innerW: number): void {
    if (this.images.length === 0) return
    const copy = createTuiCopy(this.locale)
    if (!this.expanded) {
      const hint = this.images.length === 1
        ? copy('image.collapsedOne')
        : copy('image.collapsedMany', { count: this.images.length })
      this.pushWrapped(out, innerW, hint, '  ', (segment) => semantic.muted(segment))
      return
    }
    for (let index = 0; index < this.images.length; index += 1) {
      const image = this.images[index]
      if (image === undefined) continue
      const prefix = index === 0 ? '  ↳ ' : '    '
      this.pushWrapped(out, innerW, `[image-${image.index}] ${image.path}`, prefix, (segment) => semantic.muted(segment), '    ')
    }
    this.pushWrapped(out, innerW, copy('image.collapseHint'), '    ', (segment) => semantic.processMuted(segment))
  }

  private appendQuoteFooter(out: string[], innerW: number): void {
    if (this.quotes.length === 0) return
    const copy = getQuoteCopy(this.locale)
    if (!this.quotesExpanded) {
      for (const quote of this.quotes) {
        const token = `[quote-${quote.index}]`
        const budget = innerW - 2 - visibleWidth(token) - 1
        const preview = budget > 0 ? quotePreviewLine(quote.text, budget) : ''
        const raw = preview.length > 0 ? `  ${token} ${preview}` : `  ${token}`
        out.push(truncateToWidth(semantic.muted(raw), innerW, '…'))
      }
      const hint =
        this.quotes.length === 1
          ? copy('transcriptCollapsedOne')
          : copy('transcriptCollapsedMany', { count: this.quotes.length })
      this.pushWrapped(out, innerW, hint, '  ', (segment) => semantic.muted(segment))
      return
    }
    for (let index = 0; index < this.quotes.length; index += 1) {
      const quote = this.quotes[index]
      if (quote === undefined) continue
      const header = `[quote-${quote.index}] · ${formatQuoteSourceLabel(quote, this.locale)}`
      this.pushWrapped(out, innerW, header, '  ↳ ', (segment) => semantic.muted(segment), '      ')
      for (const line of quote.text.split('\n')) {
        this.pushWrapped(out, innerW, line.length > 0 ? line : ' ', '    │ ', (segment) => semantic.muted(segment), '    │ ')
      }
    }
    this.pushWrapped(out, innerW, copy('transcriptExpandedHint'), '    ', (segment) => semantic.processMuted(segment))
  }

  private appendSteerStatus(out: string[], innerW: number): void {
    if (this.steerStatus === null) return
    const text = createTuiCopy(this.locale)(STEER_STATUS_KEY[this.steerStatus])
    const failed = this.steerStatus === 'discarded' || this.steerStatus === 'failed'
    const style = failed
      ? (segment: string): string => paint(segment, { color: 1 })
      : (segment: string): string => semantic.muted(segment)
    this.pushWrapped(out, innerW, text, '  ', style)
  }

  render(width: number): readonly string[] {
    const grid = createTranscriptGrid(width)
    const bgAnsi = userMessageBgAnsi(this.appearance, this.surfaceColors)
    const fgAnsi = userMessageFgAnsi(this.appearance)
    const themeKey = `${this.appearance}|${bgAnsi}`
    if (this.cachedWidth === grid.width && this.cachedThemeKey === themeKey) return this.cached

    const innerW = grid.innerWidth
    const contentWidth = Math.max(1, innerW - 2)
    const innerLines: string[] = []
    let firstRow = true
    for (const line of this.textLines) {
      const wrapped = wrapTextWithAnsi(line, contentWidth)
      const segments = wrapped.length > 0 ? wrapped : ['']
      for (const seg of segments) {
        const prefix = innerW <= 2
          ? ''
          : firstRow
            ? `${fgAnsi}${SGR_BOLD}›${SGR_NORMAL}${SGR_FG_DEFAULT} `
            : '  '
        firstRow = false
        innerLines.push(truncateToWidth(prefix + styleUserMessageSegment(seg, fgAnsi), innerW, ''))
      }
    }
    this.appendSteerStatus(innerLines, innerW)
    this.appendQuoteFooter(innerLines, innerW)
    this.appendImageFooter(innerLines, innerW)
    if (innerLines.length === 0) innerLines.push('')

    const breathing = grid.width >= 6
    const out: string[] = []
    if (breathing) out.push(grid.band('', bgAnsi))
    for (const row of innerLines) out.push(grid.band(row, bgAnsi))
    if (breathing) out.push(grid.band('', bgAnsi))

    this.cachedWidth = grid.width
    this.cachedThemeKey = themeKey
    this.cached = out
    return out
  }
}

export class AssistantMarkdownBlock extends Markdown {
  constructor(initialText = '') {
    super(initialText, 0, 0, markdownTheme)
  }

  override render(width: number): readonly string[] {
    const grid = createTranscriptGrid(width)
    return super.render(grid.innerWidth).map((line) => grid.line(line))
  }
}

function compactInline(value: string, maxLength = 180): string {
  const clean = value.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLength) return clean
  return `${clean.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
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
    const grid = createTranscriptGrid(width)
    if (this.cachedWidth === grid.width) return this.cached
    this.cachedWidth = grid.width
    this.cached = this.lines.map((line) => grid.line(line, '…'))
    return this.cached
  }
}

export function formatDurationCompact(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return ''
  if (durationMs < 1000) return '<1s'
  const sec = Math.max(1, Math.round(durationMs / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const remSec = sec % 60
  if (min < 60) return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`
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

export interface SplitTurnSteps {
  readonly processSteps: readonly ProcessStep[]
  readonly finalAssistantSteps: readonly Extract<ProcessStep, { kind: 'assistant' }>[]
}

/**
 * Deterministically partition a turn's steps into process activity (thinking, tools,
 * and intermediate commentary messages followed by more work) vs. trailing final answer.
 */
export function splitTurnProcessSteps(
  turn: ProcessTurnRecord,
  options: { live?: boolean; excludeTrailingAssistant?: boolean } = {},
): SplitTurnSteps {
  if (options.live === true || turn.status === 'running') {
    if (options.excludeTrailingAssistant === true) {
      let end = turn.steps.length
      while (end > 0 && turn.steps[end - 1]?.kind === 'assistant') end -= 1
      return {
        processSteps: turn.steps.slice(0, end),
        finalAssistantSteps: turn.steps
          .slice(end)
          .filter((step): step is Extract<ProcessStep, { kind: 'assistant' }> => step.kind === 'assistant' && step.text !== ''),
      }
    }
    return { processSteps: turn.steps, finalAssistantSteps: [] }
  }

  let lastNonAssistant = -1
  for (let index = 0; index < turn.steps.length; index += 1) {
    if (turn.steps[index]?.kind !== 'assistant') lastNonAssistant = index
  }
  if (lastNonAssistant === -1) {
    return {
      processSteps: [],
      finalAssistantSteps: turn.steps.filter(
        (step): step is Extract<ProcessStep, { kind: 'assistant' }> => step.kind === 'assistant' && step.text !== '',
      ),
    }
  }
  const trailing = turn.steps
    .slice(lastNonAssistant + 1)
    .filter((step): step is Extract<ProcessStep, { kind: 'assistant' }> => step.kind === 'assistant' && step.text !== '')
  if (trailing.length === 0) {
    return { processSteps: turn.steps, finalAssistantSteps: [] }
  }
  return {
    processSteps: turn.steps.slice(0, lastNonAssistant + 1),
    finalAssistantSteps: trailing,
  }
}

function summarizeProcessSteps(
  turn: ProcessTurnRecord,
  steps: readonly ProcessStep[],
  live: boolean,
): {
  hadThinking: boolean
  commands: number
  reads: number
  searches: number
  skills: number
  tools: number
  edits: number
  failed: number
  running: number
  updates: number
} {
  let hadThinking = false
  let commands = 0
  let reads = 0
  let searches = 0
  let skills = 0
  let tools = 0
  let edits = 0
  let failed = 0
  let running = 0
  let updates = 0
  for (const step of steps) {
    if (step.kind === 'thinking') {
      hadThinking = true
      continue
    }
    if (step.kind === 'assistant') {
      if (step.text.trim() !== '') updates += 1
      continue
    }
    const tool = step.tool
    if (tool.finished === false) {
      if (live) running += 1
      else failed += 1
      continue
    }
    if (tool.ok !== true) {
      failed += 1
      continue
    }
    const activity = classifyToolActivity(tool.name, tool.argumentsJson)
    if (activity.verb === 'Editing' && tool.diffs !== undefined && tool.diffs.length > 0) {
      edits += 1
      continue
    }
    const name = tool.name.trim().toLowerCase()
    if (name === 'bash' || name === 'pwsh') commands += 1
    else if (name === 'read' || name === 'read_image') reads += 1
    else if (name === 'glob' || name === 'grep' || name === 'web_search' || name === 'web_fetch') searches += 1
    else if (name === 'skill') skills += 1
    else tools += 1
  }
  return { hadThinking, commands, reads, searches, skills, tools, edits, failed, running, updates }
}

function processStepGlyph(step: ProcessStep): string {
  if (step.kind === 'thinking') return `${ANSI_MUTED}○${SGR_FG_DEFAULT}`
  if (step.kind === 'assistant') return `${ANSI_MUTED}·${SGR_FG_DEFAULT}`
  if (step.subagent !== undefined) {
    const status = step.subagent.status
    if (status === 'running') return `${ANSI_YELLOW}◇${SGR_FG_DEFAULT}`
    if (status === 'error') return `${ANSI_RED}◇${SGR_FG_DEFAULT}`
    if (status === 'cancelled') return `${ANSI_MUTED}◇${SGR_FG_DEFAULT}`
    return `${ANSI_CYAN}◇${SGR_FG_DEFAULT}`
  }
  const tool = step.tool
  if (tool.finished === false) return `${ANSI_YELLOW}◌${SGR_FG_DEFAULT}`
  if (tool.ok === false) return `${ANSI_RED}✕${SGR_FG_DEFAULT}`
  return `${ANSI_GREEN}✓${SGR_FG_DEFAULT}`
}

function renderProcessRailLines(
  turn: ProcessTurnRecord,
  steps: readonly ProcessStep[],
  grid: TranscriptGrid,
): string[] {
  const rail = `${SGR_DIM}│${SGR_NORMAL} `
  const contentW = Math.max(4, grid.innerWidth - 2)
  const out: string[] = []

  for (const step of steps) {
    if (step.kind === 'thinking') {
      const clean = sanitizeProcessText(step.text)
      const headline = extractThinkingHeadline(clean) ?? compactInline(clean, 80)
      const dur = step.durationMs > 0 ? formatDurationCompact(step.durationMs) : ''
      const left = `${processStepGlyph(step)} ${ANSI_MUTED}Thought${SGR_FG_DEFAULT}${headline === '' ? '' : ` ${SGR_DIM}· ${headline}${SGR_NORMAL}`}`
      const right = dur === '' ? '' : `${ANSI_MUTED}${dur}${SGR_FG_DEFAULT}`
      out.push(grid.line(`${rail}${joinLeftRight(left, right, contentW, 2)}`, '…'))
      continue
    }

    if (step.kind === 'assistant') {
      const clean = sanitizeProcessText(step.text).trim()
      if (clean === '') continue
      const wrapW = Math.max(4, contentW - 2)
      const wrapped = wrapTextWithAnsi(clean, wrapW)
      wrapped.forEach((seg, idx) => {
        const prefix = idx === 0 ? `${ANSI_MUTED}· ${SGR_FG_DEFAULT}` : '  '
        out.push(grid.line(`${rail}${prefix}${ANSI_MUTED}${seg}${SGR_FG_DEFAULT}`, '…'))
      })
      continue
    }

    const tool = step.tool
    if (step.subagent !== undefined) {
      const sub = step.subagent
      const statusLabel = subagentStatusLabel(sub.status)
      const statusStyled = sub.status === 'running'
        ? `${ANSI_YELLOW}${statusLabel}${SGR_FG_DEFAULT}`
        : sub.status === 'error'
          ? `${ANSI_RED}${statusLabel}${SGR_FG_DEFAULT}`
          : `${ANSI_MUTED}${statusLabel}${SGR_FG_DEFAULT}`
      const toolCount = sub.tools.length
      const right = toolCount > 0
        ? `${SGR_DIM}${formatCount(toolCount, 'tool', 'tools')}${SGR_NORMAL}`
        : ''
      const name = compactInline(sanitizeProcessText(sub.name), 40) || 'subagent'
      const left = `${processStepGlyph(step)} Subagent · ${SGR_BOLD}${name}${SGR_NORMAL} ${SGR_DIM}·${SGR_NORMAL} ${statusStyled}`
      out.push(grid.line(`${rail}${joinLeftRight(left, right, contentW, 2)}`, '…'))
      if (sub.label !== undefined && sub.label.trim() !== '') {
        const label = compactInline(sanitizeProcessText(sub.label), Math.max(8, contentW - 2))
        out.push(grid.line(`${rail}  ${SGR_DIM}${label}${SGR_NORMAL}`, '…'))
      }
      continue
    }

    const activity = classifyToolActivity(tool.name, tool.argumentsJson ?? '')
    const target = activity.target === undefined ? '' : compactInline(sanitizeProcessText(activity.target), 90)
    let metric = ''
    if (tool.diffs !== undefined && tool.diffs.length > 0) {
      let adds = 0
      let dels = 0
      for (const diff of tool.diffs) {
        const stats = countDiffStats(diff)
        adds += stats.adds
        dels += stats.dels
      }
      if (adds > 0 || dels > 0) {
        metric = `${ANSI_GREEN}+${adds}${SGR_FG_DEFAULT} ${ANSI_RED}-${dels}${SGR_FG_DEFAULT}`
      }
    } else if (tool.finished === false) {
      metric = `${ANSI_YELLOW}running${SGR_FG_DEFAULT}`
    } else if (step.durationMs >= 100) {
      const dur = formatDurationCompact(step.durationMs)
      if (dur !== '') metric = `${SGR_DIM}${dur}${SGR_NORMAL}`
    }

    const cleanName = compactInline(sanitizeProcessText(tool.name), 40) || 'tool'
    const nameStyled = tool.finished !== false && tool.ok === false
      ? `${ANSI_RED}${cleanName}${SGR_FG_DEFAULT}`
      : `${ANSI_MUTED}${cleanName}${SGR_FG_DEFAULT}`
    const targetPart = target === '' ? '' : ` ${SGR_DIM}· ${target}${SGR_NORMAL}`
    const left = `${processStepGlyph(step)} ${nameStyled}${targetPart}`
    out.push(grid.line(`${rail}${joinLeftRight(left, metric, contentW, 2)}`, '…'))

    if (tool.finished !== false && tool.ok === false && tool.error !== undefined && tool.error.trim() !== '') {
      const errText = compactInline(sanitizeProcessText(tool.error), Math.max(8, contentW - 2))
      out.push(grid.line(`${rail}  ${ANSI_RED}${errText}${SGR_FG_DEFAULT}`, '…'))
    }
  }

  for (const notice of turn.notices ?? []) {
    const clean = compactInline(sanitizeProcessText(notice), Math.max(8, contentW - 2))
    if (clean !== '') {
      out.push(grid.line(`${rail}${SGR_DIM}ℹ ${clean}${SGR_NORMAL}`, '…'))
    }
  }

  return out
}

export interface TurnProcessBlockOptions {
  live?: boolean
  expanded?: boolean
  onToggle?: () => void
  getLiveThinking?: () => { text: string; startedAt: number } | null
}

/**
 * Turn-scoped hierarchical process block matching the Sidebar visual language:
 * renders a live │-rail tree while running, collapses into a single clickable
 * summary header on completion, and expands in-place on summary click without
 * intercepting selection on body lines.
 */
export class TurnProcessBlock implements Component {
  private readonly turn: ProcessTurnRecord
  private readonly locale: UiLocale
  private readonly onToggle: (() => void) | undefined
  private readonly getLiveThinking: (() => { text: string; startedAt: number } | null) | undefined
  private live: boolean
  private expanded: boolean
  private excludeTrailingAssistant = false
  private revision = 0
  private cachedKey = ''
  private cached: readonly string[] = []

  constructor(
    turn: ProcessTurnRecord,
    locale: UiLocale = detectTerminalLocale(),
    options: TurnProcessBlockOptions = {},
  ) {
    this.turn = turn
    this.locale = locale
    this.live = options.live ?? turn.status === 'running'
    this.expanded = options.expanded ?? this.live
    this.onToggle = options.onToggle
    this.getLiveThinking = options.getLiveThinking
  }

  get isExpanded(): boolean {
    return this.expanded
  }

  get isLive(): boolean {
    return this.live
  }

  setLive(live: boolean): void {
    if (this.live === live) return
    this.live = live
    if (!live) {
      this.expanded = false
      this.excludeTrailingAssistant = false
    }
    this.markDirty()
  }

  setExpanded(expanded: boolean): void {
    if (this.expanded === expanded) return
    this.expanded = expanded
    this.markDirty()
  }

  setExcludeTrailingAssistant(exclude: boolean): void {
    if (this.excludeTrailingAssistant === exclude) return
    this.excludeTrailingAssistant = exclude
    this.markDirty()
  }

  markDirty(): void {
    this.revision += 1
    this.cachedKey = ''
  }

  invalidate(): void {
    this.cachedKey = ''
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.live || event.y !== 0) return undefined
    if (event.type === 'press' && event.button === 'left') {
      return { handled: true, render: false }
    }
    if (event.type === 'click' && event.button === 'left') {
      this.expanded = !this.expanded
      this.markDirty()
      this.onToggle?.()
      return { handled: true, render: true }
    }
    return undefined
  }

  private buildSummaryHeader(
    grid: TranscriptGrid,
    processSteps: readonly ProcessStep[],
  ): string {
    const copy = createTuiCopy(this.locale)
    const s = summarizeProcessSteps(this.turn, processSteps, this.live)
    const totalOps = s.commands + s.reads + s.searches + s.skills + s.tools + s.edits + s.failed + s.running
    const countParts: string[] = []
    if (totalOps > 0) countParts.push(formatCount(totalOps, 'step', 'steps'))
    if (s.edits > 0) countParts.push(formatCount(s.edits, 'edit', 'edits'))
    if (s.updates > 0) countParts.push(formatCount(s.updates, 'update', 'updates'))
    if (s.running > 0) countParts.push(`${s.running} running`)

    const durationMs = !this.live && this.turn.endedAt !== undefined && this.turn.startedAt > 0
      ? Math.max(0, this.turn.endedAt - this.turn.startedAt)
      : undefined
    const duration = formatDurationCompact(durationMs)
    const speed = !this.live ? this.turn.metrics?.tokensPerSecond : undefined
    const speedPart = typeof speed === 'number' && Number.isFinite(speed) && speed > 0
      ? `${formatTokensPerSecond(speed)} tok/s`
      : ''

    const metaParts: string[] = []
    if (speedPart !== '') metaParts.push(speedPart)
    metaParts.push(...countParts)

    const chevron = this.expanded ? '▾' : '▸'
    const hasWork = totalOps > 0 || s.updates > 0 || (this.turn.notices?.length ?? 0) > 0
    const statusLabel = this.live
      ? `${ANSI_YELLOW}Working${SGR_FG_DEFAULT}`
      : s.hadThinking && !hasWork
        ? `${ANSI_MUTED}Thought${duration === '' ? '' : ` ${duration}`}${SGR_FG_DEFAULT}`
        : `${ANSI_MUTED}Worked${duration === '' ? '' : ` ${duration}`}${SGR_FG_DEFAULT}`
    const meta = metaParts.length > 0 ? `${ANSI_MUTED} · ${metaParts.join(' · ')}${SGR_FG_DEFAULT}` : ''
    const failedPart = s.failed > 0 ? ` · ${ANSI_RED}${s.failed} failed${SGR_FG_DEFAULT}` : ''
    const left = `${ANSI_MUTED}${chevron}${SGR_FG_DEFAULT} ${statusLabel}${meta}${failedPart}`

    const fullHint = this.live
      ? copy('render.summaryLiveHint')
      : this.expanded
        ? copy('render.summaryCollapseHint')
        : copy('render.summaryExpandHint')
    const compactHint = copy('render.summaryDrawerHint')
    const chosenHint = visibleWidth(left) + visibleWidth(fullHint) + 2 <= grid.innerWidth
      ? fullHint
      : visibleWidth(left) + visibleWidth(compactHint) + 2 <= grid.innerWidth
        ? compactHint
        : ''
    const right = chosenHint === '' ? '' : `${SGR_DIM}${chosenHint}${SGR_NORMAL}`
    return grid.line(joinLeftRight(left, right, grid.innerWidth, 2), '…')
  }

  render(width: number): readonly string[] {
    const grid = createTranscriptGrid(width)
    const { processSteps } = splitTurnProcessSteps(this.turn, {
      live: this.live,
      excludeTrailingAssistant: this.live && this.excludeTrailingAssistant,
    })
    const liveThinking = this.live ? this.getLiveThinking?.() ?? null : null
    const liveThinkingHeadline = liveThinking === null
      ? ''
      : extractThinkingHeadline(sanitizeProcessText(liveThinking.text)) ?? compactInline(sanitizeProcessText(liveThinking.text), 80)
    const key = `${grid.width}|${this.revision}|${this.live ? 1 : 0}|${this.expanded ? 1 : 0}|${processSteps.length}|${this.turn.notices?.length ?? 0}|${liveThinking === null ? 0 : 1}|${liveThinkingHeadline}`
    if (key === this.cachedKey) return this.cached

    if (processSteps.length === 0 && (this.turn.notices?.length ?? 0) === 0 && liveThinking === null) {
      this.cachedKey = key
      this.cached = []
      return this.cached
    }

    const lines: string[] = [this.buildSummaryHeader(grid, processSteps)]
    if (this.expanded) {
      lines.push(...renderProcessRailLines(this.turn, processSteps, grid))
      if (liveThinking !== null) {
        const rail = `${SGR_DIM}│${SGR_NORMAL} `
        const contentW = Math.max(4, grid.innerWidth - 2)
        const suffix = liveThinkingHeadline === '' ? '' : ` ${SGR_DIM}· ${liveThinkingHeadline}${SGR_NORMAL}`
        const left = `${ANSI_MUTED}○ Thinking…${SGR_FG_DEFAULT}${suffix}`
        lines.push(grid.line(`${rail}${truncateToWidth(left, contentW, '…')}`, '…'))
      }
    }
    this.cachedKey = key
    this.cached = lines
    return lines
  }
}

/** Single collapsed summary row for a completed turn (expandable via the Shift+→ drawer). */
export function formatTurnSummaryLine(turn: ProcessTurnRecord, locale: UiLocale = detectTerminalLocale()): string {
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
  return `▸ ${label}${duration === '' ? '' : ` ${duration}`}${speedPart}${details} · ${createTuiCopy(locale)('render.summaryDrawerHint')}`
}

export function createTurnSummaryView(turn: ProcessTurnRecord, locale: UiLocale = detectTerminalLocale()): Component {
  return new ImmutableBlock([semantic.processMuted(formatTurnSummaryLine(turn, locale))], false)
}

export class TranscriptContainer extends Container {
  private logicalBlocks = 0
  private lastLogicalKind: 'user' | 'content' | 'process' | null = null
  private logicalEntries: Array<{ view: Component; kind: 'user' | 'content' | 'process' }> = []
  private imagePathsExpanded = false
  private quotePathsExpanded = false
  private readonly userBlocks = new Set<UserMessageBlock>()
  private readonly userImageBlocks = new Set<UserMessageBlock>()
  private readonly userQuoteBlocks = new Set<UserMessageBlock>()
  private readonly locale: UiLocale
  private appearance: AppAppearance = 'dark'
  private surfaceColors: TerminalSurfaceColors | undefined

  constructor(locale: UiLocale = 'en', appearance: AppAppearance = 'dark', surfaceColors?: TerminalSurfaceColors) {
    super()
    this.locale = locale
    this.appearance = appearance
    this.surfaceColors = surfaceColors
  }

  get blockCount(): number {
    return this.logicalBlocks
  }

  setSurfaceTheme(appearance: AppAppearance, surfaceColors?: TerminalSurfaceColors): void {
    this.appearance = appearance
    this.surfaceColors = surfaceColors
    for (const block of this.userBlocks) block.setSurfaceTheme(appearance, surfaceColors)
    this.invalidate()
  }

  private separatorLinesBefore(
    index: number,
    prevKind: 'user' | 'content' | 'process' | null,
    nextKind: 'user' | 'content' | 'process',
  ): number {
    if (prevKind === null) return 0
    if (prevKind === 'process' && nextKind === 'process') return 0
    // Give subsequent user turns extra vertical breathing room to separate turns clearly.
    if (nextKind === 'user' && index > 1) return 2
    return 1
  }

  private rebuild(): void {
    super.clear()
    let lastKind: 'user' | 'content' | 'process' | null = null
    for (let index = 0; index < this.logicalEntries.length; index += 1) {
      const entry = this.logicalEntries[index]!
      const gap = this.separatorLinesBefore(index, lastKind, entry.kind)
      if (gap > 0) this.addChild(new BlankSeparatorBlock(gap))
      this.addChild(entry.view)
      lastKind = entry.kind
    }
    this.logicalBlocks = this.logicalEntries.length
    this.lastLogicalKind = lastKind
  }

  private appendLogical(view: Component, kind: 'user' | 'content' | 'process' = 'content'): void {
    const gap = this.separatorLinesBefore(this.logicalEntries.length, this.lastLogicalKind, kind)
    if (gap > 0) super.addChild(new BlankSeparatorBlock(gap))
    super.addChild(view)
    this.logicalEntries.push({ view, kind })
    this.logicalBlocks = this.logicalEntries.length
    this.lastLogicalKind = kind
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
    this.userBlocks.clear()
    this.userImageBlocks.clear()
    this.userQuoteBlocks.clear()
    super.clear()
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
    const removed = this.logicalEntries[index]?.view
    if (removed instanceof UserMessageBlock) {
      this.userBlocks.delete(removed)
      this.userImageBlocks.delete(removed)
      this.userQuoteBlocks.delete(removed)
    }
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
    const nextEntries: Array<{ view: Component; kind: 'user' | 'content' | 'process' }> = []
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
      this.appearance,
      this.surfaceColors,
    )
    this.userBlocks.add(block)
    if (images.length > 0) this.userImageBlocks.add(block)
    if (quotes.length > 0) this.userQuoteBlocks.add(block)
    this.appendLogical(block, 'user')
    return block
  }

  appendAssistantMarkdown(initialText = ''): Markdown {
    const md = new AssistantMarkdownBlock(initialText)
    this.appendLogical(md)
    return md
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
