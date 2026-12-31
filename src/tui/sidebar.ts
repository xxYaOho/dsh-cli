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
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import type {
  HistoryToolEntry,
  McpServerStatus,
  SkillCatalogEntry,
  StatusSnapshot,
} from '../protocol/types.js'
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
import { joinLeftRight, padVisibleRight } from './layout-utils.js'
import {
  buildContextTabRows,
  buildStatusTabRows,
  classifyMcpServerState,
  clamp01,
  easeOutCubic,
  effectiveContextPercent,
} from './sidebar-telemetry.js'
import { createTuiCopy, type TuiCopy } from './tui-copy.js'
import {
  BRAND_PRIMARY_HEX,
  drawerSelectionBgAnsi,
  paintRowBackground,
  semantic,
  type AppAppearance,
  type TerminalSurfaceColors,
} from './theme.js'

export type SidebarTab = 'process' | 'context' | 'status'

const SIDEBAR_TABS: readonly SidebarTab[] = ['process', 'context', 'status']
const CONTEXT_MOTION_DURATION_MS = 600
const CONTEXT_MOTION_FRAME_MS = 33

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
  /** Current session status snapshot for Context / Status tabs. */
  getStatus?: () => StatusSnapshot
  /** Active session id shown in the Status tab. */
  getSessionId?: () => string
  /** Current MCP server list shown in the Status tab. */
  getMcpServers?: () => readonly McpServerStatus[]
  /** Loaded skills catalog shown in the Status tab. */
  getSkills?: () => readonly SkillCatalogEntry[]
  /** Optional home directory for home-relative path formatting in Status. */
  getHomeDir?: () => string | undefined
  /** Refresh live status/MCP state when the user presses `r`. */
  onRefreshStatus?: () => Promise<void> | void
  /** Reconnect one MCP server when the user presses Enter on its row. */
  onReconnectMcp?: (serverName: string) => Promise<void> | void
  /** Skip entrance animation timer (for deterministic snapshot tests). */
  disableMotion?: boolean
  appearance?: AppAppearance
  surfaceColors?: TerminalSurfaceColors
  locale?: UiLocale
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
  getStatus?: () => StatusSnapshot
  getSessionId?: () => string
  getMcpServers?: () => readonly McpServerStatus[]
  getSkills?: () => readonly SkillCatalogEntry[]
  getHomeDir?: () => string | undefined
  onRefreshStatus?: () => Promise<void> | void
  onReconnectMcp?: (serverName: string) => Promise<void> | void
  disableMotion?: boolean
  appearance?: AppAppearance
  surfaceColors?: TerminalSurfaceColors
  locale?: UiLocale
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
  private tab: SidebarTab = 'process'
  private cache: {
    width: number
    height: number
    zoomed: boolean
    focused: boolean
    selectionBgAnsi: string
    tab: SidebarTab
    motionT: number
    lines: readonly string[]
  } | null = null
  private dirty = true
  private appearance: AppAppearance
  private surfaceColors: TerminalSurfaceColors | undefined
  private selectionBgAnsi: string
  private readonly t: TuiCopy
  private toastTimer: ReturnType<typeof setTimeout> | null = null

  private tabHitBoxes: Array<{ id: SidebarTab; x0: number; x1: number }> = []
  private headerRowY = 0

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

  private contextScroll = 0
  private contextMaxScroll = 0
  private motionT = 1
  private motionFromPct = 0
  private motionStartMs = 0
  private motionTimer: ReturnType<typeof setInterval> | null = null

  private statusScroll = 0
  private statusMaxScroll = 0
  private statusFocusId: string | undefined
  private statusFocusOrder: string[] = []
  private statusExpandedGroups = new Set<string>(['mcp'])
  private statusRevealFocus = false
  private reconnectingMcp = new Set<string>()

  constructor(options: SidebarPanelOptions) {
    this.options = options
    this.t = createTuiCopy(options.locale ?? detectTerminalLocale())
    this.appearance = options.appearance ?? 'dark'
    this.surfaceColors = options.surfaceColors
    this.selectionBgAnsi = drawerSelectionBgAnsi(this.appearance, this.surfaceColors)
  }

  get activeTab(): SidebarTab {
    return this.tab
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
    this.statusRevealFocus = true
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

  get focusedStatusId(): string | undefined {
    return this.statusFocusId
  }

  get expandedNodeIds(): ReadonlySet<string> {
    return this.processExpanded
  }

  get scrollOffset(): number {
    if (this.tab === 'context') return this.contextScroll
    if (this.tab === 'status') return this.statusScroll
    return this.processScroll
  }

  markDirty(): void {
    this.dirty = true
  }

  invalidate(): void {
    this.dirty = true
  }

  setTab(next: SidebarTab): void {
    if (this.tab === next) return
    this.resetProcessModal()
    this.stopMotion()
    this.tab = next
    if (next === 'context') {
      this.contextScroll = 0
      this.startContextMotion(0)
    } else if (next === 'status') {
      this.statusScroll = 0
      this.statusRevealFocus = true
      this.markDirty()
    } else {
      this.processRevealFocus = true
      this.markDirty()
    }
  }

  open(tab: SidebarTab = 'process'): void {
    this.active = true
    this.toast = ''
    this.tab = tab
    this.resetProcessModal()
    this.processScroll = 0
    this.processMaxScroll = 0
    this.processRevealFocus = true
    this.processNodes = buildProcessTreeNodes(this.options.getTurns())
    this.processFocusId = this.processNodes[this.processNodes.length - 1]?.id
    this.contextScroll = 0
    this.contextMaxScroll = 0
    this.statusScroll = 0
    this.statusMaxScroll = 0
    this.statusRevealFocus = true
    this.clearTimers()
    if (tab === 'context') {
      this.startContextMotion(0)
    } else {
      this.motionT = 1
      this.markDirty()
    }
  }

  closeState(): void {
    this.active = false
    this.resetProcessModal()
    this.clearTimers()
    this.markDirty()
  }

  resetForSessionSwitch(): void {
    this.resetProcessModal()
    this.stopMotion()
    this.motionT = 1
    this.motionFromPct = 0
    this.processScroll = 0
    this.processMaxScroll = 0
    this.processRevealFocus = true
    this.contextScroll = 0
    this.contextMaxScroll = 0
    this.statusScroll = 0
    this.statusMaxScroll = 0
    this.statusFocusId = undefined
    this.reconnectingMcp.clear()
    this.markDirty()
  }

  /** Drop any in-flight subagent prompt draft or interrupt confirmation. */
  private resetProcessModal(): void {
    this.processInputMode = false
    this.processInputText = ''
    this.processInterruptConfirm = false
  }

  private stopMotion(): void {
    if (this.motionTimer) {
      clearInterval(this.motionTimer)
      this.motionTimer = null
    }
  }

  private startContextMotion(fromPct: number): void {
    this.stopMotion()
    if (this.options.disableMotion === true) {
      this.motionFromPct = fromPct
      this.motionT = 1
      this.markDirty()
      return
    }
    this.motionFromPct = fromPct
    this.motionStartMs = Date.now()
    this.motionT = 0
    this.motionTimer = setInterval(() => {
      if (!this.active || this.tab !== 'context') {
        this.stopMotion()
        return
      }
      const elapsed = Date.now() - this.motionStartMs
      this.motionT = clamp01(elapsed / CONTEXT_MOTION_DURATION_MS)
      this.repaint()
      if (this.motionT >= 1) {
        this.stopMotion()
      }
    }, CONTEXT_MOTION_FRAME_MS)
    this.motionTimer.unref()
    this.markDirty()
  }

  private clearTimers(): void {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer)
      this.toastTimer = null
    }
    this.stopMotion()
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

  private renderHeader(
    contentW: number,
    nodeCount: number,
    rightAccessory = '',
    padOffset = 0,
  ): { headerLine: string; railLine: string } {
    const status = this.options.getStatus?.()
    const targetPct = effectiveContextPercent(status)
    const shownPct = targetPct === undefined
      ? undefined
      : Math.round(this.motionFromPct + (targetPct - this.motionFromPct) * easeOutCubic(this.motionT))
    const ctxBadge = shownPct !== undefined ? `${shownPct}%` : ''

    const fullTabs: Array<{ id: SidebarTab; full: string; short: string; count: string }> = [
      {
        id: 'process',
        full: this.t('sidebar.tabProcess'),
        short: this.t('sidebar.tabProcessShort'),
        count: nodeCount > 0 ? String(nodeCount) : '',
      },
      {
        id: 'context',
        full: this.t('sidebar.tabContext'),
        short: this.t('sidebar.tabContextShort'),
        count: ctxBadge,
      },
      {
        id: 'status',
        full: this.t('sidebar.tabStatus'),
        short: this.t('sidebar.tabStatusShort'),
        count: '',
      },
    ]

    const measure = (labels: readonly string[], g: number): number =>
      labels.reduce((sum, label, idx) => sum + visibleWidth(label) + (idx > 0 ? g : 0), 0)

    const fullLabels = fullTabs.map((tab) => `${tab.full}${tab.count !== '' ? ` ${tab.count}` : ''}`)
    const activeFullLabels = fullTabs.map((tab) => {
      const name = tab.id === this.tab ? tab.full : tab.short
      return `${name}${tab.count !== '' ? ` ${tab.count}` : ''}`
    })
    const shortLabels = fullTabs.map((tab) => `${tab.short}${tab.count !== '' ? ` ${tab.count}` : ''}`)

    let chosenMode: 'full' | 'active-full' | 'short' = 'short'
    let gap = 1
    if (measure(fullLabels, 3) <= contentW) {
      chosenMode = 'full'
      gap = 3
    } else if (measure(fullLabels, 2) <= contentW) {
      chosenMode = 'full'
      gap = 2
    } else if (measure(fullLabels, 1) <= contentW) {
      chosenMode = 'full'
      gap = 1
    } else if (measure(activeFullLabels, 2) <= contentW) {
      chosenMode = 'active-full'
      gap = 2
    } else if (measure(activeFullLabels, 1) <= contentW) {
      chosenMode = 'active-full'
      gap = 1
    } else if (measure(shortLabels, 2) <= contentW) {
      chosenMode = 'short'
      gap = 2
    }

    let cursor = 0
    const parts: string[] = []
    let activeStart = 0
    let activeLen = 0
    this.tabHitBoxes = []

    for (let i = 0; i < fullTabs.length; i += 1) {
      if (i > 0) {
        parts.push(' '.repeat(gap))
        cursor += gap
      }
      const tab = fullTabs[i]!
      const isActive = this.tab === tab.id
      const label = chosenMode === 'full' || (chosenMode === 'active-full' && isActive) ? tab.full : tab.short
      const countText = tab.count !== '' ? ` ${tab.count}` : ''
      const segW = visibleWidth(`${label}${countText}`)
      this.tabHitBoxes.push({ id: tab.id, x0: padOffset + cursor, x1: padOffset + cursor + segW })
      if (isActive) {
        activeStart = cursor
        activeLen = segW
        parts.push(`${BOLD}${label}${NORMAL_INTENSITY}${countText ? `${ANSI_MUTED}${countText}${FG_DEFAULT}` : ''}`)
      } else {
        parts.push(`${ANSI_MUTED}${label}${countText}${FG_DEFAULT}`)
      }
      cursor += segW
    }

    const tabRow = parts.join('')
    const tabRowW = visibleWidth(tabRow)
    const rightWidth = visibleWidth(rightAccessory)
    const showRight = rightWidth > 0 && tabRowW + rightWidth + 2 <= contentW
    const headerLine = showRight
      ? joinLeftRight(tabRow, rightAccessory, contentW, 2)
      : padVisibleRight(truncateToWidth(tabRow, contentW, ''), contentW)

    const railPre = Math.max(0, Math.min(contentW, activeStart))
    const railMid = Math.max(0, Math.min(contentW - railPre, activeLen))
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
    if (this.tab === 'process') {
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
            ['tab', this.t('sidebar.hintTab')],
            ['f', zoomLabel],
            ['esc', 'close'],
          ]),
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

    if (this.toast !== '') {
      return truncateToWidth(`${ANSI_YELLOW}${this.toast}${FG_DEFAULT}`, contentW, '…')
    }

    const zoomLabel = this.zoomed ? this.t('sidebar.hintDrawer') : this.t('sidebar.hintFull')
    if (this.tab === 'status') {
      const onMcpItem = this.statusFocusId !== undefined && this.statusFocusId.startsWith('mcp:')
      const primaryAction: readonly [string, string] | null = onMcpItem
        ? ['↵', this.t('sidebar.hintReconnect')]
        : !this.zoomed
          ? ['space', this.t('sidebar.hintExpand')]
          : null
      return firstFitting(contentW, [
        formatKeyHint([
          ['tab', this.t('sidebar.hintTab')],
          ...(primaryAction !== null ? [primaryAction] : []),
          ['r', this.t('sidebar.hintRefresh')],
          ['f', zoomLabel],
          ['esc', this.t('sidebar.hintClose')],
        ]),
        formatKeyHint([
          ...(primaryAction !== null ? [primaryAction] : [['tab', this.t('sidebar.hintTab')] as const]),
          ['r', this.t('sidebar.hintRefresh')],
          ['f', zoomLabel],
          ['esc', ''],
        ]),
        formatKeyHint([
          ['tab', ''],
          ...(onMcpItem ? [['↵', ''] as const] : []),
          ['f', ''],
          ['esc', ''],
        ]),
      ])
    }

    return firstFitting(contentW, [
      formatKeyHint([
        ['tab', this.t('sidebar.hintTab')],
        ['r', this.t('sidebar.hintRefresh')],
        ['f', zoomLabel],
        ['esc', this.t('sidebar.hintClose')],
      ]),
      formatKeyHint([
        ['tab', this.t('sidebar.hintTab')],
        ['r', this.t('sidebar.hintRefresh')],
        ['f', zoomLabel],
        ['esc', ''],
      ]),
      formatKeyHint([
        ['tab', ''],
        ['r', ''],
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
      tool.argumentsJson === undefined || tool.argumentsJson.trim() === '' ? this.t('sidebar.argsNotRecorded') : tool.argumentsJson,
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
        const inner = `${' '.repeat(bleedL)}${padVisibleRight(row.text, contentW)}${' '.repeat(bleedR)}`
        const painted = paintRowBackground(inner, this.selectionBgAnsi)
        const line = `${leftEdge}${' '.repeat(padL - bleedL)}${painted}${' '.repeat(padR - bleedR)}`
        return BG_DEFAULT + truncateToWidth(line, width, '') + RESET
      }
      const text = typeof row === 'string' ? row : row.text
      const line = `${leftEdge}${' '.repeat(padL)}${padVisibleRight(text, contentW)}${' '.repeat(padR)}`
      return BG_DEFAULT + truncateToWidth(line, width, '') + RESET
    }

    const topBreathing = H >= 12 ? 1 : 0
    this.headerRowY = topBreathing
    const processNodesNow = buildProcessTreeNodes(this.options.getTurns())
    this.processNodes = processNodesNow

    let rightAccessory = ''
    if (this.tab === 'process' && this.zoomed) {
      if (!this.processFocusId || !processNodesNow.some((n) => n.id === this.processFocusId)) {
        this.processFocusId = processNodesNow[processNodesNow.length - 1]?.id
      }
      const focusIndex =
        this.processFocusId === undefined
          ? -1
          : processNodesNow.findIndex((node) => node.id === this.processFocusId)
      const focus = focusIndex >= 0 ? `${focusIndex + 1}/${processNodesNow.length}` : `0/${processNodesNow.length}`
      rightAccessory = `${ANSI_MUTED}nodes ${focus}${FG_DEFAULT}`
    }
    const { headerLine, railLine } = this.renderHeader(
      contentW,
      processNodesNow.length,
      rightAccessory,
      dividerCols + padL,
    )

    if (H === 1) return [frameRow(headerLine)]
    if (H === 2) return [frameRow(headerLine), frameRow(railLine)]

    const footerBreathing = H >= 6 ? 1 : 0
    const headerRows = topBreathing + 2
    const footerRows = footerBreathing + 1
    const bodyH = Math.max(0, H - headerRows - footerRows)
    this.lastProcessBodyH = Math.max(1, bodyH)

    let rows: RenderableRow[]
    let scroll = 0

    if (this.tab === 'process') {
      const built = this.zoomed
        ? this.buildZoomProcessRows(contentW)
        : this.buildDrawerProcessRows(contentW)
      rows = built.rows
      const focusedRange = this.processFocusId === undefined ? undefined : built.ranges.get(this.processFocusId)
      const reveal = this.processRevealFocus
      const viewport = computeProcessViewportScroll({
        scroll: this.processScroll,
        bodyHeight: bodyH,
        lineCount: built.rows.length,
        focusRange: focusedRange,
        revealFocus: reveal,
      })
      scroll = viewport.scroll
      // Keep a two-line focused row pair together in view when revealing focus.
      if (reveal && focusedRange !== undefined && bodyH >= 2 && focusedRange.headerEnd >= scroll + bodyH) {
        scroll = Math.min(viewport.maxScroll, focusedRange.headerEnd - bodyH + 1)
      }
      this.processScroll = scroll
      this.processMaxScroll = viewport.maxScroll
      this.processRevealFocus = false
    } else if (this.tab === 'context') {
      const built = buildContextTabRows({
        width: contentW,
        zoomed: this.zoomed,
        status: this.options.getStatus?.(),
        appearance: this.appearance,
        t: this.t,
        motionT: this.motionT,
        fromPct: this.motionFromPct,
      })
      rows = built.rows
      this.contextMaxScroll = Math.max(0, rows.length - bodyH)
      this.contextScroll = Math.max(0, Math.min(this.contextMaxScroll, this.contextScroll))
      scroll = this.contextScroll
    } else {
      const mcpServers = this.options.getMcpServers?.() ?? []
      const skills = this.options.getSkills?.() ?? []
      // Pre-resolve default focus onto first errored MCP item when focus is unset or invalid.
      const built = buildStatusTabRows({
        width: contentW,
        zoomed: this.zoomed,
        status: this.options.getStatus?.(),
        sessionId: this.options.getSessionId?.() ?? '',
        mcpServers,
        skills,
        homeDir: this.options.getHomeDir?.(),
        appearance: this.appearance,
        selectionBgAnsi: this.selectionBgAnsi,
        t: this.t,
        focusId: this.statusFocusId,
        expandedGroups: this.statusExpandedGroups,
        reconnectingServers: this.reconnectingMcp,
      })
      this.statusFocusOrder = built.focusOrder
      let resolvedBuilt = built
      if (
        this.statusFocusOrder.length > 0
        && (this.statusFocusId === undefined || !this.statusFocusOrder.includes(this.statusFocusId))
      ) {
        const firstErr = mcpServers.find((s) => classifyMcpServerState(s, this.reconnectingMcp) === 'error')
        const preferred = firstErr !== undefined ? `mcp:${firstErr.name}` : this.statusFocusOrder[0]
        this.statusFocusId = preferred !== undefined && this.statusFocusOrder.includes(preferred)
          ? preferred
          : this.statusFocusOrder[0]
        resolvedBuilt = buildStatusTabRows({
          width: contentW,
          zoomed: this.zoomed,
          status: this.options.getStatus?.(),
          sessionId: this.options.getSessionId?.() ?? '',
          mcpServers,
          skills,
          homeDir: this.options.getHomeDir?.(),
          appearance: this.appearance,
          selectionBgAnsi: this.selectionBgAnsi,
          t: this.t,
          focusId: this.statusFocusId,
          expandedGroups: this.statusExpandedGroups,
          reconnectingServers: this.reconnectingMcp,
        })
      } else if (this.statusFocusOrder.length === 0) {
        this.statusFocusId = undefined
      }
      rows = resolvedBuilt.rows
      const focusedRange = this.statusFocusId === undefined ? undefined : resolvedBuilt.ranges.get(this.statusFocusId)
      const viewport = computeProcessViewportScroll({
        scroll: this.statusScroll,
        bodyHeight: bodyH,
        lineCount: rows.length,
        focusRange: focusedRange,
        revealFocus: this.statusRevealFocus,
      })
      this.statusScroll = viewport.scroll
      this.statusMaxScroll = viewport.maxScroll
      this.statusRevealFocus = false
      scroll = this.statusScroll
    }

    const footerLine = this.buildFooterHint(contentW)
    const out: string[] = []
    if (topBreathing > 0) out.push(frameRow(''))
    out.push(frameRow(headerLine))
    out.push(frameRow(railLine))
    for (let y = 0; y < bodyH; y += 1) {
      out.push(frameRow(rows[scroll + y] ?? ''))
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
      cache.selectionBgAnsi === this.selectionBgAnsi &&
      cache.tab === this.tab &&
      cache.motionT === this.motionT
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
      tab: this.tab,
      motionT: this.motionT,
      lines,
    }
    return lines
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.active) return undefined
    // Register the press target so the terminal can synthesize the click on release.
    if (event.type === 'press' && event.button === 'left') return { handled: true, render: false }
    if (event.type === 'click' && event.button === 'left' && event.y === this.headerRowY) {
      for (const box of this.tabHitBoxes) {
        if (event.x >= box.x0 && event.x < box.x1) {
          if (box.id === this.tab) return undefined
          this.setTab(box.id)
          return { handled: true, render: true }
        }
      }
      return undefined
    }
    if (event.type === 'wheel') {
      const raw = event.wheelDelta ?? 0
      if (raw === 0) return undefined
      const delta = raw < 0 ? -3 : 3
      if (this.tab === 'context') {
        this.contextScroll = Math.max(0, Math.min(this.contextMaxScroll, this.contextScroll + delta))
      } else if (this.tab === 'status') {
        this.statusScroll = Math.max(0, Math.min(this.statusMaxScroll, this.statusScroll + delta))
        this.statusRevealFocus = false
      } else {
        this.processScroll = Math.max(0, Math.min(this.processMaxScroll, this.processScroll + delta))
        this.processRevealFocus = false
      }
      this.markDirty()
      return { handled: true, render: true }
    }
    return undefined
  }

  handleInput(data: string): void {
    if (!this.active || data === '' || isKeyRelease(data)) return

    if (this.tab === 'process') {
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
    }

    if (isSidebarCloseKey(data) || data === '\x1b' || matchesKey(data, 'escape')) {
      this.options.onRequestClose()
      return
    }

    if (data === '\t' || matchesKey(data, 'tab') || data === '\x1b[C' || matchesKey(data, 'right')) {
      const idx = SIDEBAR_TABS.indexOf(this.tab)
      this.setTab(SIDEBAR_TABS[(idx + 1) % SIDEBAR_TABS.length]!)
      this.options.requestRender()
      return
    }
    if (data === '\x1b[Z' || matchesKey(data, 'shift+tab') || data === '\x1b[D' || matchesKey(data, 'left')) {
      const idx = SIDEBAR_TABS.indexOf(this.tab)
      this.setTab(SIDEBAR_TABS[(idx - 1 + SIDEBAR_TABS.length) % SIDEBAR_TABS.length]!)
      this.options.requestRender()
      return
    }

    const printable = decodePrintableKey(data)
    const key = printable ?? data

    if (key === 'f' || key === 'F') {
      this.options.onToggleZoom()
      return
    }

    if (this.tab === 'context') {
      this.handleContextKey(data, key)
      return
    }
    if (this.tab === 'status') {
      this.handleStatusKey(data, key)
      return
    }

    this.handleProcessKey(data, key)
  }

  private triggerRefresh(): void {
    if (this.tab === 'context') this.startContextMotion(0)
    if (this.options.onRefreshStatus === undefined) {
      this.showToast(this.t('sidebar.refreshToast'))
      return
    }
    void Promise.resolve(this.options.onRefreshStatus()).then(
      () => {
        if (!this.active) return
        this.showToast(this.t('sidebar.refreshToast'))
      },
      (error: unknown) => {
        if (!this.active) return
        const message = error instanceof Error ? error.message : String(error)
        this.showToast(this.t('sidebar.refreshFailedToast', { message }))
      },
    )
  }

  private triggerMcpReconnect(serverName: string): void {
    if (this.reconnectingMcp.has(serverName) || this.options.onReconnectMcp === undefined) return
    this.reconnectingMcp.add(serverName)
    this.showToast(this.t('sidebar.reconnectingToast', { name: serverName }), 1800)
    void Promise.resolve(this.options.onReconnectMcp(serverName)).then(
      () => {
        this.reconnectingMcp.delete(serverName)
        if (!this.active) return
        this.showToast(this.t('sidebar.reconnectedToast', { name: serverName }))
      },
      (error: unknown) => {
        this.reconnectingMcp.delete(serverName)
        if (!this.active) return
        const message = error instanceof Error ? error.message : String(error)
        this.showToast(this.t('sidebar.reconnectFailedToast', { name: serverName, message }))
      },
    )
  }

  private handleContextKey(data: string, key: string): void {
    if (key === 'r' || key === 'R') {
      this.triggerRefresh()
      return
    }
    if (data === '\x1b[5~' || matchesKey(data, 'pageUp')) {
      this.contextScroll = Math.max(0, this.contextScroll - Math.max(1, this.lastProcessBodyH - 1))
      this.repaint()
      return
    }
    if (data === '\x1b[6~' || matchesKey(data, 'pageDown')) {
      this.contextScroll = Math.min(this.contextMaxScroll, this.contextScroll + Math.max(1, this.lastProcessBodyH - 1))
      this.repaint()
      return
    }
    if (key === '\x1b[A' || matchesKey(data, 'up') || key === 'k') {
      this.contextScroll = Math.max(0, this.contextScroll - 2)
      this.repaint()
      return
    }
    if (key === '\x1b[B' || matchesKey(data, 'down') || key === 'j') {
      this.contextScroll = Math.min(this.contextMaxScroll, this.contextScroll + 2)
      this.repaint()
    }
  }

  private handleStatusKey(data: string, key: string): void {
    if (key === 'r' || key === 'R') {
      this.triggerRefresh()
      return
    }
    if (data === '\x1b[5~' || matchesKey(data, 'pageUp')) {
      this.statusScroll = Math.max(0, this.statusScroll - Math.max(1, this.lastProcessBodyH - 1))
      this.statusRevealFocus = false
      this.repaint()
      return
    }
    if (data === '\x1b[6~' || matchesKey(data, 'pageDown')) {
      this.statusScroll = Math.min(this.statusMaxScroll, this.statusScroll + Math.max(1, this.lastProcessBodyH - 1))
      this.statusRevealFocus = false
      this.repaint()
      return
    }
    if (key === '\x1b[A' || matchesKey(data, 'up') || key === 'k') {
      if (this.statusFocusOrder.length > 0) {
        const idx = this.statusFocusId === undefined ? -1 : this.statusFocusOrder.indexOf(this.statusFocusId)
        if (idx > 0) {
          this.statusFocusId = this.statusFocusOrder[idx - 1]
          this.statusRevealFocus = true
          this.repaint()
          return
        }
      }
      this.statusScroll = Math.max(0, this.statusScroll - 2)
      this.statusRevealFocus = false
      this.repaint()
      return
    }
    if (key === '\x1b[B' || matchesKey(data, 'down') || key === 'j') {
      if (this.statusFocusOrder.length > 0) {
        const idx = this.statusFocusId === undefined ? -1 : this.statusFocusOrder.indexOf(this.statusFocusId)
        if (idx >= 0 && idx < this.statusFocusOrder.length - 1) {
          this.statusFocusId = this.statusFocusOrder[idx + 1]
          this.statusRevealFocus = true
          this.repaint()
          return
        }
      }
      this.statusScroll = Math.min(this.statusMaxScroll, this.statusScroll + 2)
      this.statusRevealFocus = false
      this.repaint()
      return
    }
    if (key === ' ') {
      if (this.statusFocusId === 'group:mcp' || this.statusFocusId === 'group:skills') {
        const groupKey = this.statusFocusId.slice(6)
        if (this.statusExpandedGroups.has(groupKey)) this.statusExpandedGroups.delete(groupKey)
        else this.statusExpandedGroups.add(groupKey)
        this.statusRevealFocus = true
        this.repaint()
      }
      return
    }
    if (data === '\r' || data === '\n' || matchesKey(data, 'enter')) {
      if (this.statusFocusId !== undefined && this.statusFocusId.startsWith('mcp:')) {
        this.triggerMcpReconnect(this.statusFocusId.slice(4))
        return
      }
      if (this.statusFocusId === 'group:mcp' || this.statusFocusId === 'group:skills') {
        const groupKey = this.statusFocusId.slice(6)
        if (this.statusExpandedGroups.has(groupKey)) this.statusExpandedGroups.delete(groupKey)
        else this.statusExpandedGroups.add(groupKey)
        this.statusRevealFocus = true
        this.repaint()
      }
    }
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
        () => {
          if (!this.active) return
          this.showToast(`Sent to ${record.name}`)
        },
        (error: unknown) => {
          if (!this.active) return
          this.showToast(`Send failed: ${error instanceof Error ? error.message : String(error)}`)
        },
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
      () => {
        if (!this.active) return
        this.showToast(`Interrupt requested for ${record.name}`)
      },
      (error: unknown) => {
        if (!this.active) return
        this.showToast(`Interrupt failed: ${error instanceof Error ? error.message : String(error)}`)
      },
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
      ...(options.locale === undefined ? {} : { locale: options.locale }),
      ...(options.onSubagentPrompt === undefined ? {} : { onSubagentPrompt: options.onSubagentPrompt }),
      ...(options.onSubagentInterrupt === undefined ? {} : { onSubagentInterrupt: options.onSubagentInterrupt }),
      ...(options.getStatus === undefined ? {} : { getStatus: options.getStatus }),
      ...(options.getSessionId === undefined ? {} : { getSessionId: options.getSessionId }),
      ...(options.getMcpServers === undefined ? {} : { getMcpServers: options.getMcpServers }),
      ...(options.getSkills === undefined ? {} : { getSkills: options.getSkills }),
      ...(options.getHomeDir === undefined ? {} : { getHomeDir: options.getHomeDir }),
      ...(options.onRefreshStatus === undefined ? {} : { onRefreshStatus: options.onRefreshStatus }),
      ...(options.onReconnectMcp === undefined ? {} : { onReconnectMcp: options.onReconnectMcp }),
      ...(options.disableMotion === undefined ? {} : { disableMotion: options.disableMotion }),
      onRequestClose: () => this.close(),
      onToggleZoom: () => this.toggleZoom(),
    })
  }

  get active(): boolean {
    return this.handle !== null
  }

  get activeTab(): SidebarTab {
    return this.panel.activeTab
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

  resetForSessionSwitch(): void {
    this.panel.resetForSessionSwitch()
  }

  setAppearance(appearance: AppAppearance): void {
    this.panel.setAppearance(appearance)
  }

  setSurfaceColors(surfaceColors: TerminalSurfaceColors | undefined): void {
    this.panel.setSurfaceColors(surfaceColors)
  }

  open(tab?: SidebarTab): void {
    if (this.handle) {
      if (tab !== undefined && tab !== this.panel.activeTab) {
        this.panel.setTab(tab)
        this.options.requestRender()
      }
      if (!this.handle.isFocused()) this.handle.focus()
      return
    }
    this.zoomed = false
    this.panel.setZoomed(false)
    this.panel.open(tab ?? 'process')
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
