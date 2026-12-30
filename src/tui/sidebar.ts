import {
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type OverlayBounds,
  type OverlayHandle,
  type OverlayOptions,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../protocol/types.js'
import { countDiffStats, formatFullDiffLines } from './diff-lines.js'
import {
  buildProcessTreeNodes,
  computeProcessViewportScroll,
  inlineProcessText,
  processTreeNodeTitle,
  sanitizeProcessText,
  type ProcessTreeNode,
} from './process-tree-model.js'
import { classifyToolActivity, extractThinkingHeadline } from './activity-wave.js'
import { subagentStatusLabel, type ProcessTurnRecord, type SubagentActivityRecord } from './process-store.js'
import {
  BRAND_PRIMARY_HEX,
  drawerSelectionBgAnsi,
  paintRowBackground,
  semantic,
  type AppAppearance,
  type TerminalSurfaceColors,
} from './theme.js'

export const DRAWER_WIDTH_RATIO = 0.3
export const DRAWER_MIN_WIDTH = 30
export const DRAWER_MAX_WIDTH = 60
export const DRAWER_FULL_WIDTH_BELOW_COLS = 72

const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'
const NORMAL_INTENSITY = '\x1b[22m'
const FG_DEFAULT = '\x1b[39m'
const BG_DEFAULT = '\x1b[49m'

// Terminal-native ANSI 16 colors so neutral chrome and status glyphs adapt to every terminal theme.
const ANSI_MUTED = '\x1b[90m'
const ANSI_GREEN = '\x1b[32m'
const ANSI_RED = '\x1b[31m'
const ANSI_YELLOW = '\x1b[33m'
const ANSI_CYAN = '\x1b[36m'

function fgHex(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `\x1b[38;2;${r};${g};${b}m`
}

const BRAND_RAIL_FG = fgHex(BRAND_PRIMARY_HEX)

export interface SidebarNavTab {
  id: string
  label: string
  shortLabel?: string
  count?: number
}

interface TabHitRange {
  id: string
  start: number
  end: number
}

interface HeaderHitMap {
  tabs: TabHitRange[]
}

function emptyHeaderHits(): HeaderHitMap {
  return { tabs: [] }
}

interface RenderableRow {
  text: string
  highlighted?: boolean
}

function firstFitting(width: number, candidates: readonly string[]): string {
  for (const candidate of candidates) {
    if (visibleWidth(candidate) <= width) return candidate
  }
  return candidates[candidates.length - 1] ?? ''
}

export function drawerWidthFor(cols: number): number {
  const c = Math.max(1, Math.floor(Number.isFinite(cols) ? cols : 1))
  if (c < DRAWER_FULL_WIDTH_BELOW_COLS) return c
  return Math.max(DRAWER_MIN_WIDTH, Math.min(DRAWER_MAX_WIDTH, Math.floor(c * DRAWER_WIDTH_RATIO)))
}

export function isSidebarOpenKey(data: string): boolean {
  if (data === '\x1b[1;2C') return true
  if (matchesKey(data, 'shift+right')) return true
  return false
}

export function isSidebarCloseKey(data: string): boolean {
  if (data === '\x1b[1;2D') return true
  if (matchesKey(data, 'shift+left')) return true
  return false
}

export interface SidebarPanelOptions {
  getTurns: () => readonly ProcessTurnRecord[]
  isRunning: () => boolean
  getRows: () => number
  getCols?: () => number
  requestRender: () => void
  onRequestClose: () => void
  onToggleZoom: () => void
  /** Deliver one user message to the focused subagent's inbox. */
  onSubagentPrompt?: (record: SubagentActivityRecord, text: string) => Promise<void> | void
  /** Ask the focused subagent to stop its current execution. */
  onSubagentInterrupt?: (record: SubagentActivityRecord) => Promise<void> | void
  appearance?: AppAppearance
  surfaceColors?: TerminalSurfaceColors
}

export interface DrawerOptions {
  getTurns: () => readonly ProcessTurnRecord[]
  isRunning: () => boolean
  getRows: () => number
  getCols: () => number
  requestRender: () => void
  onClosed: () => void
  onSubagentPrompt?: (record: SubagentActivityRecord, text: string) => Promise<void> | void
  onSubagentInterrupt?: (record: SubagentActivityRecord) => Promise<void> | void
  appearance?: AppAppearance
  surfaceColors?: TerminalSurfaceColors
}

function padRight(str: string, width: number): string {
  if (width <= 0) return ''
  const truncated = visibleWidth(str) > width ? truncateToWidth(str, width, '') : str
  const pad = Math.max(0, width - visibleWidth(truncated))
  return truncated + ' '.repeat(pad)
}

function joinLeftRight(left: string, right: string, width: number, minGap = 2): string {
  if (width <= 0) return ''
  const rw = visibleWidth(right)
  if (rw === 0 || rw + minGap >= width) return padRight(truncateToWidth(left, width, '…'), width)
  const leftBudget = width - rw - minGap
  const clippedLeft = visibleWidth(left) > leftBudget ? truncateToWidth(left, leftBudget, '…') : left
  const gap = Math.max(minGap, width - visibleWidth(clippedLeft) - rw)
  return clippedLeft + ' '.repeat(gap) + right
}

function countVisible(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 1
}

function firstNonEmptyLine(text: string): string {
  return text.split('\n').find((line) => line.trim() !== '')?.trim() ?? ''
}

function formatCompactDuration(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return ''
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  return `${(durationMs / 1000).toFixed(durationMs < 10_000 ? 1 : 0)}s`
}

function singleLineText(text: string): string {
  return sanitizeProcessText(text).replace(/\n/g, ' ')
}

function formatKeyHint(pairs: ReadonlyArray<readonly [string, string]>): string {
  return pairs
    .map(([key, label]) => (label === '' ? key : `${key} ${ANSI_MUTED}${label}${FG_DEFAULT}`))
    .join(`${DIM} · ${NORMAL_INTENSITY}`)
}

function toolState(tool: HistoryToolEntry): { label: string; styled: string } {
  if (tool.finished === false) {
    return { label: 'interrupted/pending', styled: semantic.warning('◌ interrupted/pending') }
  }
  if (tool.ok === false) return { label: 'failed', styled: semantic.error('✕ failed') }
  return { label: 'done', styled: semantic.success('✓ done') }
}

function subagentNodeState(node: ProcessTreeNode): { label: string; styled: string } {
  const status = node.subagent?.status ?? 'running'
  if (status === 'running') return { label: 'running', styled: semantic.warning('◌ running') }
  if (status === 'completed') return { label: 'done', styled: semantic.success('✓ done') }
  if (status === 'cancelled') return { label: 'cancelled', styled: semantic.muted('⨯ cancelled') }
  return { label: 'failed', styled: semantic.error('✕ failed') }
}

function nodeGlyph(node: ProcessTreeNode): string {
  if (node.kind === 'thinking') return `${ANSI_MUTED}○${FG_DEFAULT}`
  if (node.kind === 'assistant') return `${ANSI_MUTED}·${FG_DEFAULT}`
  if (node.kind === 'subagent') {
    const status = node.subagent?.status ?? 'running'
    if (status === 'running') return `${ANSI_YELLOW}◇${FG_DEFAULT}`
    if (status === 'error') return `${ANSI_RED}◇${FG_DEFAULT}`
    if (status === 'cancelled') return `${ANSI_MUTED}◇${FG_DEFAULT}`
    return `${ANSI_CYAN}◇${FG_DEFAULT}`
  }
  const tool = node.tool
  if (!tool) return `${ANSI_MUTED}·${FG_DEFAULT}`
  if (tool.finished === false) return `${ANSI_YELLOW}◌${FG_DEFAULT}`
  if (tool.ok === false) return `${ANSI_RED}✕${FG_DEFAULT}`
  return `${ANSI_GREEN}✓${FG_DEFAULT}`
}

/** Footer hint candidates for a focused subagent, widest first; firstFitting picks one. */
function subagentActionHints(
  record: SubagentActivityRecord,
  canPrompt: boolean,
  zoomed: boolean,
): string[] {
  const zoomLabel = zoomed ? 'drawer' : 'full'
  const base: Array<readonly [string, string]> = []
  if (canPrompt) base.push(['i', 'prompt'])
  else base.push(['read-only', ''])
  if (record.status === 'running') base.push(['x', 'stop'])
  return [
    formatKeyHint([...base, ['space', 'expand'], ['f', zoomLabel], ['esc', 'close']]),
    formatKeyHint([...base, ['space', ''], ['f', ''], ['esc', '']]),
    formatKeyHint(base),
  ]
}

export class SidebarPanel implements Component {
  private _focused = false
  active = false
  zoomed = false
  toast = ''

  private readonly options: SidebarPanelOptions
  private cache: {
    width: number
    height: number
    zoomed: boolean
    focused: boolean
    selectionBgAnsi: string
    lines: readonly string[]
  } | null = null
  private dirty = true
  private appearance: AppAppearance
  private surfaceColors: TerminalSurfaceColors | undefined
  private selectionBgAnsi: string
  private activeTabId = 'process'
  private toastTimer: ReturnType<typeof setTimeout> | null = null

  private processNodes: ProcessTreeNode[] = []
  private processExpanded = new Set<string>()
  private processFocusId: string | undefined
  private processScroll = 0
  private processMaxScroll = 0
  private processRevealFocus = true
  private lastProcessBodyH = 1
  private processInputMode = false
  private processInputText = ''
  private processInterruptConfirm = false
  private headerHits: HeaderHitMap = emptyHeaderHits()
  private headerRowY = 0

  constructor(options: SidebarPanelOptions) {
    this.options = options
    this.appearance = options.appearance ?? 'dark'
    this.surfaceColors = options.surfaceColors
    this.selectionBgAnsi = drawerSelectionBgAnsi(this.appearance, this.surfaceColors)
  }

  setAppearance(appearance: AppAppearance): void {
    if (this.appearance === appearance) return
    this.appearance = appearance
    this.selectionBgAnsi = drawerSelectionBgAnsi(this.appearance, this.surfaceColors)
    this.markDirty()
  }

  setSurfaceColors(surfaceColors: TerminalSurfaceColors | undefined): void {
    const nextBg = drawerSelectionBgAnsi(this.appearance, surfaceColors)
    this.surfaceColors = surfaceColors
    if (nextBg === this.selectionBgAnsi) return
    this.selectionBgAnsi = nextBg
    this.markDirty()
  }

  setZoomed(zoomed: boolean): void {
    if (this.zoomed === zoomed) return
    this.zoomed = zoomed
    this.processRevealFocus = true
    this.markDirty()
  }

  get focused(): boolean {
    return this._focused
  }

  set focused(value: boolean) {
    if (this._focused === value) return
    this._focused = value
    if (!value && this.capturesEscape()) {
      this.resetProcessModal()
      this.markDirty()
    }
  }

  get focusedNodeId(): string | undefined {
    return this.processFocusId
  }

  get expandedNodeIds(): ReadonlySet<string> {
    return this.processExpanded
  }

  get scrollOffset(): number {
    return this.processScroll
  }

  markDirty(): void {
    this.dirty = true
  }

  invalidate(): void {
    this.dirty = true
  }

  open(): void {
    this.active = true
    this.activeTabId = 'process'
    this.headerHits = emptyHeaderHits()
    this.toast = ''
    this.resetProcessModal()
    this.processScroll = 0
    this.processMaxScroll = 0
    this.processRevealFocus = true
    this.processNodes = buildProcessTreeNodes(this.options.getTurns())
    this.processFocusId = this.processNodes[this.processNodes.length - 1]?.id
    this.clearTimers()
    this.markDirty()
  }

  closeState(): void {
    this.active = false
    this.headerHits = emptyHeaderHits()
    this.resetProcessModal()
    this.clearTimers()
    this.markDirty()
  }

  /** Drop any in-flight subagent prompt draft or interrupt confirmation. */
  private resetProcessModal(): void {
    this.processInputMode = false
    this.processInputText = ''
    this.processInterruptConfirm = false
  }

  private clearTimers(): void {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer)
      this.toastTimer = null
    }
  }

  private repaint(): void {
    this.markDirty()
    this.options.requestRender()
  }

  private showToast(msg: string, ms = 2200): void {
    this.toast = msg
    if (this.toastTimer) clearTimeout(this.toastTimer)
    this.toastTimer = setTimeout(() => {
      this.toastTimer = null
      if (!this.active) return
      this.toast = ''
      this.repaint()
    }, ms)
    this.toastTimer.unref()
    this.repaint()
  }

  private getNavTabs(nodeCount: number): readonly SidebarNavTab[] {
    return [
      {
        id: 'process',
        label: 'Process',
        shortLabel: 'Proc',
        ...(nodeCount > 0 ? { count: nodeCount } : {}),
      },
    ]
  }

  private renderNavHeader(
    contentW: number,
    tabs: readonly SidebarNavTab[],
    contentLeftCol: number,
    compact: boolean,
    rightAccessory = '',
  ): { headerLine: string; railLine: string } {
    const tabGap = compact ? 2 : 3
    const rightWidth = visibleWidth(rightAccessory)
    const tabsBudget = rightWidth > 0 ? Math.max(4, contentW - rightWidth - 2) : contentW
    let tabRow = ''
    let cursor = 0
    let activeSpan = { start: 0, len: 0 }
    const hits: TabHitRange[] = []

    for (let i = 0; i < tabs.length; i += 1) {
      const tab = tabs[i]
      if (!tab) continue
      const active = tab.id === this.activeTabId
      const useShort = compact && tabs.length > 1
      const label = useShort && tab.shortLabel ? tab.shortLabel : tab.label
      const countText = (!compact || tabs.length === 1) && tab.count !== undefined ? ` ${tab.count}` : ''
      const segPlain = `${label}${countText}`
      const segWidth = visibleWidth(segPlain)
      if (i > 0) {
        if (cursor + tabGap + segWidth > tabsBudget) break
        tabRow += ' '.repeat(tabGap)
        cursor += tabGap
      }
      const segStyled = active
        ? `${BOLD}${label}${NORMAL_INTENSITY}${countText ? `${ANSI_MUTED}${countText}${FG_DEFAULT}` : ''}`
        : `${ANSI_MUTED}${label}${countText ? `${DIM}${countText}${NORMAL_INTENSITY}` : ''}${FG_DEFAULT}`
      if (active) activeSpan = { start: cursor, len: Math.min(segWidth, tabsBudget - cursor) }
      if (segWidth > 0) {
        hits.push({
          id: tab.id,
          start: contentLeftCol + cursor,
          end: contentLeftCol + Math.min(tabsBudget, cursor + segWidth) - 1,
        })
      }
      tabRow += segStyled
      cursor += segWidth
    }

    this.headerHits = { tabs: hits }
    const headerLine = rightAccessory === ''
      ? padRight(truncateToWidth(tabRow, contentW, ''), contentW)
      : joinLeftRight(tabRow, rightAccessory, contentW, 2)

    const railPre = Math.min(contentW, activeSpan.start)
    const railMid = Math.max(0, Math.min(contentW - railPre, activeSpan.len))
    const railPost = Math.max(0, contentW - railPre - railMid)
    const railLine =
      (railPre > 0 ? `${DIM}${'─'.repeat(railPre)}${NORMAL_INTENSITY}` : '') +
      (railMid > 0 ? `${BRAND_RAIL_FG}${'━'.repeat(railMid)}${FG_DEFAULT}` : '') +
      (railPost > 0 ? `${DIM}${'─'.repeat(railPost)}${NORMAL_INTENSITY}` : '')

    return { headerLine, railLine }
  }

  private buildDrawerProcessRows(contentW: number): {
    rows: RenderableRow[]
    ranges: Map<string, { start: number; end: number; headerEnd: number }>
  } {
    const turns = this.options.getTurns()
    const nodes = buildProcessTreeNodes(turns)
    this.processNodes = nodes
    const ranges = new Map<string, { start: number; end: number; headerEnd: number }>()
    const rows: RenderableRow[] = []

    if (nodes.length === 0) {
      this.processFocusId = undefined
      rows.push({ text: '' })
      rows.push({ text: '' })
      rows.push({ text: `  ${DIM}○${NORMAL_INTENSITY}  ${ANSI_MUTED}No process activity yet${FG_DEFAULT}` })
      const wrapW = Math.max(8, contentW - 5)
      for (const line of wrapTextWithAnsi('Thinking, tool calls and subagents will stream here live.', wrapW)) {
        rows.push({ text: `     ${DIM}${line}${NORMAL_INTENSITY}` })
      }
      return { rows, ranges }
    }

    if (!this.processFocusId || !nodes.some((n) => n.id === this.processFocusId)) {
      this.processFocusId = nodes[nodes.length - 1]?.id
    }

    const turnNodeCounts = new Map<number, number>()
    for (const node of nodes) {
      turnNodeCounts.set(node.turnIndex, (turnNodeCounts.get(node.turnIndex) ?? 0) + 1)
    }

    rows.push({ text: '' })
    let lastTurn = -1
    for (const node of nodes) {
      if (node.turnIndex !== lastTurn) {
        if (lastTurn !== -1) rows.push({ text: '' })
        const turn = turns[node.turnIndex]
        const userPreview = turn ? inlineProcessText(turn.userText) : ''
        const turnTitle = `${ANSI_MUTED}Turn ${node.turnIndex + 1}${userPreview ? ` · ${userPreview}` : ''}${FG_DEFAULT}`
        const count = turnNodeCounts.get(node.turnIndex) ?? 0
        const countBadge = `${DIM}${count}${NORMAL_INTENSITY}`
        rows.push({ text: joinLeftRight(turnTitle, countBadge, contentW, 2) })
        lastTurn = node.turnIndex
      }

      const start = rows.length
      const focused = node.id === this.processFocusId
      const expanded = this.processExpanded.has(node.id)
      const { title, subtitle, metric } = this.drawerNodeCopy(node, turns, focused)
      const gutter = focused ? `${BOLD}›${NORMAL_INTENSITY} ` : '  '
      const glyph = nodeGlyph(node)
      const styledTitle = focused ? `${BOLD}${title}${NORMAL_INTENSITY}` : title
      const expandCue = expanded ? ` ${DIM}▾${NORMAL_INTENSITY}` : ''
      const line1 = joinLeftRight(`${gutter}${glyph} ${styledTitle}${expandCue}`, metric, contentW, 2)
      rows.push({ text: line1, highlighted: focused })

      if (subtitle !== '') {
        const subBudget = Math.max(4, contentW - 4)
        const clippedSub = truncateToWidth(subtitle, subBudget, '…')
        const subLine = focused
          ? `    ${DIM}${clippedSub}${NORMAL_INTENSITY}`
          : `    ${ANSI_MUTED}${clippedSub}${FG_DEFAULT}`
        rows.push({ text: subLine, highlighted: focused })
      }
      const headerEnd = rows.length - 1

      if (expanded) {
        this.appendDrawerExpandedDetails(rows, node, contentW)
      }
      ranges.set(node.id, { start, end: Math.max(start, rows.length - 1), headerEnd })
    }

    return { rows, ranges }
  }

  private drawerNodeCopy(
    node: ProcessTreeNode,
    turns: readonly ProcessTurnRecord[],
    focused: boolean,
  ): { title: string; subtitle: string; metric: string } {
    if (node.kind === 'thinking') {
      const text = sanitizeProcessText(node.thinkingText ?? '')
      const subtitle = extractThinkingHeadline(text) ?? firstNonEmptyLine(text)
      const duration = formatCompactDuration(node.thinkingDurationMs)
      const metric = duration === ''
        ? ''
        : focused
          ? `${DIM}${duration}${NORMAL_INTENSITY}`
          : `${ANSI_MUTED}${duration}${FG_DEFAULT}`
      return { title: 'Thought', subtitle, metric }
    }
    if (node.kind === 'assistant') {
      const subtitle = firstNonEmptyLine(sanitizeProcessText(node.assistantText ?? ''))
      return { title: 'Assistant', subtitle, metric: '' }
    }
    if (node.kind === 'subagent') {
      const record = node.subagent
      const name = inlineProcessText(record?.name ?? '') || 'subagent'
      const status = subagentStatusLabel(record?.status)
      const continuable = record !== undefined && this.canPromptFocusedSubagent(record)
      const subtitle = continuable ? `${status} · continuable` : status
      const toolCount = record?.tools.length ?? 0
      const metricText = toolCount > 0 ? `${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}` : ''
      const metric = metricText === ''
        ? ''
        : focused
          ? `${DIM}${metricText}${NORMAL_INTENSITY}`
          : `${ANSI_MUTED}${metricText}${FG_DEFAULT}`
      return { title: `Subagent · ${name}`, subtitle, metric }
    }
    const tool = node.tool
    if (!tool) return { title: 'Tool', subtitle: '', metric: '' }
    const title = inlineProcessText(tool.name) || 'Tool'
    const target = classifyToolActivity(tool.name, tool.argumentsJson).target
    const subtitle = target !== undefined
      ? inlineProcessText(target)
      : tool.error !== undefined && tool.error.trim() !== ''
        ? firstNonEmptyLine(sanitizeProcessText(tool.error))
        : ''
    let metric = ''
    if (tool.diffs && tool.diffs.length > 0) {
      let adds = 0
      let dels = 0
      for (const diff of tool.diffs) {
        const stats = countDiffStats(diff)
        adds += stats.adds
        dels += stats.dels
      }
      if (adds > 0 || dels > 0) {
        metric = `${ANSI_GREEN}+${adds}${FG_DEFAULT} ${ANSI_RED}-${dels}${FG_DEFAULT}`
      }
    } else {
      const step = turns[node.turnIndex]?.steps[node.stepIndex]
      const durationMs = step && step.kind === 'tool' ? step.durationMs : undefined
      if (durationMs !== undefined && durationMs >= 100) {
        const dur = formatCompactDuration(durationMs)
        metric = focused ? `${DIM}${dur}${NORMAL_INTENSITY}` : `${ANSI_MUTED}${dur}${FG_DEFAULT}`
      }
    }
    return { title, subtitle, metric }
  }

  private appendDrawerExpandedDetails(rows: RenderableRow[], node: ProcessTreeNode, contentW: number): void {
    const rail = `  ${DIM}│${NORMAL_INTENSITY} `
    const detailW = Math.max(8, contentW - 4)
    if (node.kind === 'thinking') {
      const body = sanitizeProcessText(node.thinkingText ?? '') || '(empty)'
      for (const l of wrapTextWithAnsi(body, detailW)) {
        rows.push({ text: `${rail}${ANSI_MUTED}${l}${FG_DEFAULT}` })
      }
      return
    }
    if (node.kind === 'assistant') {
      const body = sanitizeProcessText(node.assistantText ?? '') || '(empty)'
      for (const l of wrapTextWithAnsi(body, detailW)) {
        rows.push({ text: `${rail}${l}` })
      }
      return
    }
    if (node.kind === 'subagent' && node.subagent !== undefined) {
      const activity = node.subagent
      if (activity.text !== '') {
        for (const l of wrapTextWithAnsi(sanitizeProcessText(activity.text), detailW)) {
          rows.push({ text: `${rail}${l}` })
        }
      }
      for (const tool of activity.tools) {
        const target = classifyToolActivity(tool.name, tool.argumentsJson).target
        const label = `${tool.name}${target === undefined ? '' : ` · ${inlineProcessText(target)}`}`
        rows.push({ text: `${rail}${DIM}· ${truncateToWidth(label, Math.max(4, detailW - 2), '…')}${NORMAL_INTENSITY}` })
      }
      if (activity.closingText !== undefined) {
        for (const l of wrapTextWithAnsi(sanitizeProcessText(activity.closingText), detailW)) {
          rows.push({ text: `${rail}${ANSI_MUTED}${l}${FG_DEFAULT}` })
        }
      }
      return
    }
    const t = node.tool
    if (!t) return
    if (t.summary) {
      for (const l of wrapTextWithAnsi(sanitizeProcessText(t.summary), detailW)) {
        rows.push({ text: `${rail}${ANSI_MUTED}${l}${FG_DEFAULT}` })
      }
    }
    if (t.error) {
      for (const l of wrapTextWithAnsi(sanitizeProcessText(t.error), detailW)) {
        rows.push({ text: `${rail}${ANSI_RED}${l}${FG_DEFAULT}` })
      }
    }
    if (t.diffs && t.diffs.length > 0) {
      for (const dl of formatFullDiffLines(t.diffs, detailW)) {
        rows.push({ text: `${rail}${truncateToWidth(dl, detailW, '…')}` })
      }
    }
  }

  private buildFooterHint(contentW: number): string {
    if (this.processInputMode) return this.buildSubagentPromptLine(contentW)
    const focusedSubagent = this.focusedSubagentRecord()
    if (focusedSubagent !== undefined && this.processInterruptConfirm) {
      return this.buildSubagentInterruptLine(focusedSubagent, contentW)
    }
    if (this.toast !== '') {
      return truncateToWidth(`${ANSI_YELLOW}${this.toast}${FG_DEFAULT}`, contentW, '…')
    }
    if (focusedSubagent !== undefined) {
      return firstFitting(
        contentW,
        subagentActionHints(focusedSubagent, this.canPromptFocusedSubagent(focusedSubagent), this.zoomed),
      )
    }
    const zoomLabel = this.zoomed ? 'drawer' : 'full'
    if (this.processNodes.length === 0) {
      return firstFitting(contentW, [
        formatKeyHint([
          ['f', zoomLabel],
          ['esc', 'close'],
        ]),
        formatKeyHint([
          ['f', ''],
          ['esc', ''],
        ]),
      ])
    }
    return firstFitting(contentW, [
      formatKeyHint([
        ['↑↓', 'move'],
        ['space', 'expand'],
        ...(this.zoomed ? ([['pgup/dn', 'scroll']] as const) : []),
        ['f', zoomLabel],
        ['esc', 'close'],
      ]),
      formatKeyHint([
        ['↑↓', 'move'],
        ['space', 'expand'],
        ['f', zoomLabel],
        ['esc', ''],
      ]),
      formatKeyHint([
        ['↑↓/space', ''],
        ['f', ''],
        ['esc', ''],
      ]),
    ])
  }

  private buildZoomProcessRows(contentW: number): {
    rows: RenderableRow[]
    ranges: Map<string, { start: number; end: number; headerEnd: number }>
  } {
    const turns = this.options.getTurns()
    const nodes = buildProcessTreeNodes(turns)
    this.processNodes = nodes
    const rows: RenderableRow[] = []
    const ranges = new Map<string, { start: number; end: number; headerEnd: number }>()

    if (nodes.length === 0) {
      this.processFocusId = undefined
      rows.push({ text: '' })
      rows.push({ text: `  ${DIM}○${NORMAL_INTENSITY}  ${ANSI_MUTED}No process activity yet${FG_DEFAULT}` })
      rows.push({ text: `     ${DIM}Run a turn to inspect thinking, tools and subagents.${NORMAL_INTENSITY}` })
      return { rows, ranges }
    }

    if (!this.processFocusId || !nodes.some((node) => node.id === this.processFocusId)) {
      this.processFocusId = nodes[nodes.length - 1]?.id
    }

    rows.push({ text: '' })
    let previousTurnIndex = -1
    for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
      const turn = turns[turnIndex]
      if (turn === undefined) continue
      const turnNodes = nodes.filter((node) => node.turnIndex === turnIndex)
      if (turnIndex !== previousTurnIndex && previousTurnIndex >= 0) rows.push({ text: '' })
      previousTurnIndex = turnIndex
      const user = turn.userText.trim()
      const left = `${ANSI_MUTED}Turn ${turnIndex + 1} · ${inlineProcessText(turn.turnId)} · ${inlineProcessText(turn.status)}${user === '' ? '' : ` · ${inlineProcessText(user)}`}${FG_DEFAULT}`
      const right = `${DIM}${turnNodes.length}${NORMAL_INTENSITY}`
      rows.push({ text: joinLeftRight(left, right, contentW, 2) })
      for (const notice of turn.notices ?? []) {
        rows.push({ text: `${ANSI_MUTED}  ${inlineProcessText(notice)}${FG_DEFAULT}` })
      }
      if (turnNodes.length === 0) {
        rows.push({ text: `${DIM}  (no process nodes)${NORMAL_INTENSITY}` })
        continue
      }
      for (const node of turnNodes) {
        this.appendZoomNode(rows, ranges, node, contentW)
      }
    }
    return { rows, ranges }
  }

  private appendZoomNode(
    rows: RenderableRow[],
    ranges: Map<string, { start: number; end: number; headerEnd: number }>,
    node: ProcessTreeNode,
    contentW: number,
  ): void {
    const start = rows.length
    const focused = node.id === this.processFocusId
    const expanded = this.processExpanded.has(node.id)
    const gutter = focused ? `${BOLD}›${NORMAL_INTENSITY} ` : '  '
    const glyph = nodeGlyph(node)
    let stateBadge = ''
    if (node.kind === 'tool' && node.tool !== undefined) {
      stateBadge = toolState(node.tool).styled
    } else if (node.kind === 'subagent') {
      stateBadge = subagentNodeState(node).styled
    }
    const rawTitle = sanitizeProcessText(processTreeNodeTitle(node))
    const title = focused ? `${BOLD}${rawTitle}${NORMAL_INTENSITY}` : rawTitle
    const expandCue = expanded ? ` ${DIM}▾${NORMAL_INTENSITY}` : ''
    const left = `${gutter}${glyph} ${title}${expandCue}`
    rows.push({ text: joinLeftRight(left, stateBadge, contentW, 2), highlighted: focused })
    const headerEnd = rows.length - 1

    if (expanded) this.appendZoomNodeDetails(rows, node, contentW)
    ranges.set(node.id, { start, end: Math.max(start, rows.length - 1), headerEnd })
  }

  private appendZoomWrapped(rows: RenderableRow[], text: string, contentW: number, muted = false): void {
    const rail = `  ${DIM}│${NORMAL_INTENSITY}   `
    const wrapWidth = Math.max(4, contentW - 6)
    const clean = sanitizeProcessText(text)
    for (const line of wrapTextWithAnsi(clean, wrapWidth)) {
      rows.push({ text: muted ? `${rail}${ANSI_MUTED}${line}${FG_DEFAULT}` : `${rail}${line}` })
    }
  }

  private appendZoomField(rows: RenderableRow[], label: string, text: string, contentW: number): void {
    const rail = `  ${DIM}│${NORMAL_INTENSITY} `
    rows.push({ text: `${rail}${ANSI_MUTED}${label}${FG_DEFAULT}` })
    this.appendZoomWrapped(rows, text === '' ? '(empty)' : text, contentW)
  }

  private appendZoomNodeDetails(rows: RenderableRow[], node: ProcessTreeNode, contentW: number): void {
    const rail = `  ${DIM}│${NORMAL_INTENSITY} `
    if (node.kind === 'thinking') {
      rows.push({ text: `${rail}${ANSI_MUTED}thinking:${FG_DEFAULT}` })
      this.appendZoomWrapped(rows, node.thinkingText ?? '', contentW, true)
      return
    }
    if (node.kind === 'assistant') {
      rows.push({ text: `${rail}${ANSI_MUTED}assistant:${FG_DEFAULT}` })
      this.appendZoomWrapped(rows, node.assistantText ?? '', contentW)
      return
    }
    if (node.kind === 'subagent') {
      this.appendZoomSubagentDetails(rows, node, contentW)
      return
    }
    const tool = node.tool
    if (tool === undefined) return
    const state = toolState(tool)
    rows.push({ text: `${rail}${ANSI_MUTED}status:${FG_DEFAULT} ${state.styled}` })
    this.appendZoomField(
      rows,
      'argumentsJson:',
      tool.argumentsJson === undefined || tool.argumentsJson.trim() === '' ? '(未记录)' : tool.argumentsJson,
      contentW,
    )
    this.appendZoomField(rows, 'summary:', tool.summary, contentW)
    if (tool.error !== undefined) this.appendZoomField(rows, 'error:', tool.error, contentW)
    if (tool.diffs !== undefined && tool.diffs.length > 0) {
      rows.push({ text: `${rail}${ANSI_MUTED}diff:${FG_DEFAULT}` })
      const diffWidth = Math.max(4, contentW - 6)
      for (const line of formatFullDiffLines(tool.diffs, diffWidth)) {
        rows.push({ text: `${rail}  ${singleLineText(line)}` })
      }
    }
  }

  private appendZoomSubagentDetails(rows: RenderableRow[], node: ProcessTreeNode, contentW: number): void {
    const activity = node.subagent
    if (activity === undefined) return
    const rail = `  ${DIM}│${NORMAL_INTENSITY} `
    const state = subagentNodeState(node)
    rows.push({ text: `${rail}${ANSI_MUTED}status:${FG_DEFAULT} ${state.styled}` })
    const meta: string[] = [`depth ${activity.depth}`]
    if (activity.label !== undefined) meta.push(`label ${inlineProcessText(activity.label)}`)
    rows.push({ text: `${rail}${ANSI_MUTED}${meta.join(' · ')}${FG_DEFAULT}` })
    if (activity.text !== '') {
      rows.push({ text: `${rail}${ANSI_MUTED}output:${FG_DEFAULT}` })
      this.appendZoomWrapped(rows, activity.text, contentW)
    }
    if (activity.thinking !== undefined && activity.thinking !== '') {
      rows.push({ text: `${rail}${ANSI_MUTED}thinking:${FG_DEFAULT}` })
      this.appendZoomWrapped(rows, activity.thinking, contentW, true)
    }
    if (activity.tools.length > 0) {
      rows.push({ text: `${rail}${ANSI_MUTED}tools:${FG_DEFAULT}` })
      for (const tool of activity.tools) {
        const target = classifyToolActivity(tool.name, tool.argumentsJson).target
        const icon = tool.finished === false
          ? semantic.warning('◌')
          : tool.ok ? semantic.success('✓') : semantic.error('✕')
        const label = `${tool.name}${target === undefined ? '' : ` · ${inlineProcessText(target)}`}`
        rows.push({ text: `${rail}  ${icon} ${truncateToWidth(label, Math.max(4, contentW - 10), '')}` })
      }
    }
    if (activity.closingText !== undefined) {
      rows.push({ text: `${rail}${ANSI_MUTED}closing:${FG_DEFAULT}` })
      this.appendZoomWrapped(rows, activity.closingText, contentW, true)
    }
  }

  private renderPanelLines(width: number, height: number): string[] {
    const H = Math.max(1, height)
    const totalCols = this.options.getCols?.()
    const hasLeftDivider = !this.zoomed && (totalCols === undefined || width < totalCols)
    const compact = width < 36
    const padL = compact ? 1 : 2
    const padR = compact ? 1 : 2
    const dividerCols = hasLeftDivider ? 1 : 0
    const leftEdge = hasLeftDivider ? `${DIM}│${NORMAL_INTENSITY}` : ''
    const contentW = Math.max(4, width - dividerCols - padL - padR)
    const bleedL = padL >= 2 ? 1 : 0
    const bleedR = padR >= 2 ? 1 : 0

    const frameRow = (row: RenderableRow | string): string => {
      if (typeof row !== 'string' && row.highlighted) {
        const inner = `${' '.repeat(bleedL)}${padRight(row.text, contentW)}${' '.repeat(bleedR)}`
        const painted = paintRowBackground(inner, this.selectionBgAnsi)
        const line = `${leftEdge}${' '.repeat(padL - bleedL)}${painted}${' '.repeat(padR - bleedR)}`
        return BG_DEFAULT + truncateToWidth(line, width, '') + RESET
      }
      const text = typeof row === 'string' ? row : row.text
      const line = `${leftEdge}${' '.repeat(padL)}${padRight(text, contentW)}${' '.repeat(padR)}`
      return BG_DEFAULT + truncateToWidth(line, width, '') + RESET
    }

    const built = this.zoomed
      ? this.buildZoomProcessRows(contentW)
      : this.buildDrawerProcessRows(contentW)

    const topBreathing = H >= 12 ? 1 : 0
    this.headerRowY = topBreathing
    const tabs = this.getNavTabs(this.processNodes.length)
    let rightAccessory = ''
    if (this.zoomed) {
      const focusIndex =
        this.processFocusId === undefined
          ? -1
          : this.processNodes.findIndex((node) => node.id === this.processFocusId)
      const focus = focusIndex >= 0 ? `${focusIndex + 1}/${this.processNodes.length}` : `0/${this.processNodes.length}`
      rightAccessory = `${ANSI_MUTED}nodes ${focus}${FG_DEFAULT}`
    }
    const { headerLine, railLine } = this.renderNavHeader(
      contentW,
      tabs,
      dividerCols + padL,
      compact,
      rightAccessory,
    )

    if (H === 1) return [frameRow(headerLine)]
    if (H === 2) return [frameRow(headerLine), frameRow(railLine)]

    const footerBreathing = H >= 6 ? 1 : 0
    const headerRows = topBreathing + 2
    const footerRows = footerBreathing + 1
    const bodyH = Math.max(0, H - headerRows - footerRows)
    this.lastProcessBodyH = Math.max(1, bodyH)

    const focusedRange = this.processFocusId === undefined ? undefined : built.ranges.get(this.processFocusId)
    const reveal = this.processRevealFocus
    const viewport = computeProcessViewportScroll({
      scroll: this.processScroll,
      bodyHeight: bodyH,
      lineCount: built.rows.length,
      focusRange: focusedRange,
      revealFocus: reveal,
    })
    let scroll = viewport.scroll
    // Keep a two-line focused row pair together in view when revealing focus.
    if (reveal && focusedRange !== undefined && bodyH >= 2 && focusedRange.headerEnd >= scroll + bodyH) {
      scroll = Math.min(viewport.maxScroll, focusedRange.headerEnd - bodyH + 1)
    }
    this.processScroll = scroll
    this.processMaxScroll = viewport.maxScroll
    this.processRevealFocus = false

    const footerLine = this.buildFooterHint(contentW)
    const out: string[] = []
    if (topBreathing > 0) out.push(frameRow(''))
    out.push(frameRow(headerLine))
    out.push(frameRow(railLine))
    for (let y = 0; y < bodyH; y += 1) {
      out.push(frameRow(built.rows[scroll + y] ?? ''))
    }
    if (footerBreathing > 0) out.push(frameRow(''))
    out.push(frameRow(footerLine))
    while (out.length < H) out.push(frameRow(''))
    return out.slice(0, H)
  }

  render(width: number): readonly string[] {
    const w = countVisible(width)
    const height = countVisible(this.options.getRows())
    const cache = this.cache
    if (
      !this.dirty &&
      cache &&
      cache.width === w &&
      cache.height === height &&
      cache.focused === this.focused &&
      cache.zoomed === this.zoomed &&
      cache.selectionBgAnsi === this.selectionBgAnsi
    ) {
      return cache.lines
    }
    this.dirty = false
    const lines = this.renderPanelLines(w, height)
    this.cache = {
      width: w,
      height,
      zoomed: this.zoomed,
      focused: this.focused,
      selectionBgAnsi: this.selectionBgAnsi,
      lines,
    }
    return lines
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.active) return undefined
    // Register the press target so the terminal can synthesize the click on release.
    if (event.type === 'press' && event.button === 'left') return { handled: true, render: false }
    if (event.type === 'wheel') {
      const raw = event.wheelDelta ?? 0
      if (raw === 0) return undefined
      const delta = raw < 0 ? -3 : 3
      this.processScroll = Math.max(0, Math.min(this.processMaxScroll, this.processScroll + delta))
      this.processRevealFocus = false
      this.markDirty()
      return { handled: true, render: true }
    }
    if (event.type === 'click' && event.button === 'left' && event.y === this.headerRowY) {
      const hit = this.headerHits.tabs.find((tab) => event.x >= tab.start && event.x <= tab.end)
      if (hit !== undefined && hit.id !== this.activeTabId) {
        this.activeTabId = hit.id
        this.markDirty()
        return { handled: true, render: true }
      }
    }
    return undefined
  }

  handleInput(data: string): void {
    if (!this.active || data === '' || isKeyRelease(data)) return

    if (this.processInputMode) {
      this.handleSubagentPromptKey(data)
      return
    }

    if (this.processInterruptConfirm) {
      const decoded = decodePrintableKey(data) ?? data
      if (decoded === 'x' || decoded === 'X') {
        this.requestSubagentInterrupt()
        return
      }
      this.processInterruptConfirm = false
      this.showToast('Interrupt cancelled')
      this.repaint()
      return
    }

    if (isSidebarCloseKey(data) || data === '\x1b' || matchesKey(data, 'escape')) {
      this.options.onRequestClose()
      return
    }

    const printable = decodePrintableKey(data)
    const key = printable ?? data

    if (key === 'f' || key === 'F') {
      this.options.onToggleZoom()
      return
    }

    this.handleProcessKey(data, key)
  }

  private handleProcessKey(data: string, key: string): void {
    const isUp = key === '\x1b[A' || matchesKey(data, 'up') || key === 'k'
    const isDown = key === '\x1b[B' || matchesKey(data, 'down') || key === 'j'
    const isSpace = key === ' '

    if (data === '\x1b[5~' || matchesKey(data, 'pageUp')) {
      this.processScroll = Math.max(0, this.processScroll - Math.max(1, this.lastProcessBodyH - 1))
      this.processRevealFocus = false
      this.repaint()
      return
    }
    if (data === '\x1b[6~' || matchesKey(data, 'pageDown')) {
      this.processScroll = Math.max(
        0,
        Math.min(this.processMaxScroll, this.processScroll + Math.max(1, this.lastProcessBodyH - 1)),
      )
      this.processRevealFocus = false
      this.repaint()
      return
    }

    if (this.processNodes.length === 0) return
    const curIdx = this.processNodes.findIndex((n) => n.id === this.processFocusId)
    const idx = curIdx >= 0 ? curIdx : this.processNodes.length - 1

    if (isUp) {
      const next = Math.max(0, idx - 1)
      this.processFocusId = this.processNodes[next]?.id
      this.processRevealFocus = true
      this.repaint()
      return
    }
    if (isDown) {
      const next = Math.min(this.processNodes.length - 1, idx + 1)
      this.processFocusId = this.processNodes[next]?.id
      this.processRevealFocus = true
      this.repaint()
      return
    }
    if (isSpace) {
      const id = this.processFocusId
      if (id) {
        if (this.processExpanded.has(id)) this.processExpanded.delete(id)
        else this.processExpanded.add(id)
        this.processRevealFocus = true
        this.repaint()
      }
      return
    }
    if (key === 'i') {
      this.beginSubagentPrompt()
      return
    }
    if (key === 'x') {
      this.requestSubagentInterrupt()
      return
    }
  }

  /** The focused node's live subagent activity, when focus is on a subagent node. */
  private focusedSubagentRecord(): SubagentActivityRecord | undefined {
    const node = this.processNodes.find((n) => n.id === this.processFocusId)
    return node?.kind === 'subagent' ? node.subagent : undefined
  }

  /** Whether a subagent modal (prompt editor or interrupt confirm) owns the next Escape. */
  capturesEscape(): boolean {
    return this.processInputMode || this.processInterruptConfirm
  }

  private canPromptFocusedSubagent(record: SubagentActivityRecord): boolean {
    return this.options.onSubagentPrompt !== undefined && record.mode === 'continuable'
  }

  private beginSubagentPrompt(): void {
    const record = this.focusedSubagentRecord()
    if (record === undefined || !this.canPromptFocusedSubagent(record)) return
    this.processInterruptConfirm = false
    this.processInputMode = true
    this.processInputText = ''
    this.repaint()
  }

  private handleSubagentPromptKey(data: string): void {
    if (data === '\x1b' || matchesKey(data, 'escape')) {
      this.processInputMode = false
      this.processInputText = ''
      this.repaint()
      return
    }
    if (data === '\r' || data === '\n' || matchesKey(data, 'enter')) {
      const record = this.focusedSubagentRecord()
      const text = this.processInputText.trim()
      this.processInputMode = false
      this.processInputText = ''
      this.repaint()
      if (record === undefined || text === '') return
      void Promise.resolve(this.options.onSubagentPrompt?.(record, text)).then(
        () => this.showToast(`Sent to ${record.name}`),
        (error: unknown) => this.showToast(`Send failed: ${error instanceof Error ? error.message : String(error)}`),
      )
      return
    }
    if (data === '\x7f' || data === '\b' || matchesKey(data, 'backspace')) {
      this.processInputText = [...this.processInputText].slice(0, -1).join('')
      this.repaint()
      return
    }
    const decoded = decodePrintableKey(data)
    const input = decoded ?? (!data.startsWith('\x1b') && !/[\x00-\x1f\x7f]/.test(data) ? data : '')
    if (input) {
      this.processInputText += input
      this.repaint()
    }
  }

  private requestSubagentInterrupt(): void {
    const record = this.focusedSubagentRecord()
    if (record === undefined || record.status !== 'running' || this.options.onSubagentInterrupt === undefined) {
      this.processInterruptConfirm = false
      return
    }
    if (!this.processInterruptConfirm) {
      this.processInterruptConfirm = true
      this.repaint()
      return
    }
    this.processInterruptConfirm = false
    void Promise.resolve(this.options.onSubagentInterrupt(record)).then(
      () => this.showToast(`Interrupt requested for ${record.name}`),
      (error: unknown) => this.showToast(`Interrupt failed: ${error instanceof Error ? error.message : String(error)}`),
    )
    this.repaint()
  }

  private buildSubagentPromptLine(width: number): string {
    const record = this.focusedSubagentRecord()
    const name = record?.name ?? 'subagent'
    return truncateToWidth(
      `${BOLD}Prompt ${name}${NORMAL_INTENSITY} › ${this.processInputText}▏ ${ANSI_MUTED}↵ send · esc${FG_DEFAULT}`,
      width,
      '…',
    )
  }

  private buildSubagentInterruptLine(record: SubagentActivityRecord, width: number): string {
    return truncateToWidth(
      `${ANSI_YELLOW}${BOLD}Press x again to stop ${record.name}${RESET} ${ANSI_MUTED}· esc${FG_DEFAULT}`,
      width,
      '…',
    )
  }
}

export class DrawerController {
  readonly panel: SidebarPanel
  private readonly tui: TUI
  private readonly options: DrawerOptions
  private handle: OverlayHandle | null = null
  private shownCols = 0
  private zoomed = false

  constructor(tui: TUI, options: DrawerOptions) {
    this.tui = tui
    this.options = options
    this.panel = new SidebarPanel({
      getTurns: options.getTurns,
      isRunning: options.isRunning,
      getRows: options.getRows,
      getCols: options.getCols,
      requestRender: options.requestRender,
      ...(options.appearance === undefined ? {} : { appearance: options.appearance }),
      ...(options.surfaceColors === undefined ? {} : { surfaceColors: options.surfaceColors }),
      ...(options.onSubagentPrompt === undefined ? {} : { onSubagentPrompt: options.onSubagentPrompt }),
      ...(options.onSubagentInterrupt === undefined ? {} : { onSubagentInterrupt: options.onSubagentInterrupt }),
      onRequestClose: () => this.close(),
      onToggleZoom: () => this.toggleZoom(),
    })
  }

  get active(): boolean {
    return this.handle !== null
  }

  get isZoomed(): boolean {
    return this.zoomed
  }

  isFocused(): boolean {
    return this.handle?.isFocused() ?? false
  }

  /** Whether the panel has a modal state that should handle Escape itself and keep the drawer open. */
  panelCapturesEscape(): boolean {
    return this.panel.capturesEscape()
  }

  getBounds(): OverlayBounds | undefined {
    return this.handle?.getBounds()
  }

  markDirty(): void {
    this.panel.markDirty()
  }

  setAppearance(appearance: AppAppearance): void {
    this.panel.setAppearance(appearance)
  }

  setSurfaceColors(surfaceColors: TerminalSurfaceColors | undefined): void {
    this.panel.setSurfaceColors(surfaceColors)
  }

  open(): void {
    if (this.handle) {
      if (!this.handle.isFocused()) this.handle.focus()
      return
    }
    this.zoomed = false
    this.panel.setZoomed(false)
    this.panel.open()
    this.showOverlay(true)
  }

  focus(): void {
    if (this.handle && !this.handle.isFocused()) this.handle.focus()
  }

  toggleZoom(): void {
    if (!this.handle) return
    const focused = this.handle.isFocused()
    this.zoomed = !this.zoomed
    this.panel.setZoomed(this.zoomed)
    this.hideOverlay()
    this.showOverlay(focused)
    this.options.requestRender()
  }

  private overlayOptions(): OverlayOptions {
    if (this.zoomed) {
      return {
        anchor: 'top-left',
        width: '100%',
        margin: 0,
        nonCapturing: true,
      }
    }
    const cols = countVisible(this.options.getCols())
    this.shownCols = cols
    return {
      anchor: 'right-center',
      width: drawerWidthFor(cols),
      nonCapturing: true,
    }
  }

  private showOverlay(focus: boolean): void {
    this.handle = this.tui.showOverlay(this.panel, this.overlayOptions())
    if (focus) this.handle.focus()
  }

  private hideOverlay(): boolean {
    const handle = this.handle
    if (!handle) return false
    const focused = handle.isFocused()
    this.handle = null
    handle.hide()
    return focused
  }

  reflow(): void {
    if (!this.handle || this.zoomed) return
    const cols = countVisible(this.options.getCols())
    if (cols === this.shownCols) return
    const focused = this.handle.isFocused()
    this.hideOverlay()
    this.showOverlay(focused)
    this.options.requestRender()
  }

  close(): void {
    if (!this.handle) return
    this.hideOverlay()
    this.panel.closeState()
    this.zoomed = false
    this.panel.setZoomed(false)
    this.options.onClosed()
  }

  dispose(): void {
    this.panel.closeState()
    this.zoomed = false
    this.panel.setZoomed(false)
    const handle = this.handle
    this.handle = null
    handle?.hide()
  }
}
