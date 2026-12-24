import {
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Terminal,
} from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../protocol/types.js'
import { classifyToolActivity, extractThinkingHeadline } from './activity-wave.js'
import { formatFullDiffLines } from './diff-lines.js'
import type { ProcessStep, ProcessTurnRecord } from './process-store.js'
import type { QuoteHistoryMessage, QuoteItem, QuoteStore } from './quote-store.js'
import { BRAND_PRIMARY_HEX, semantic } from './theme.js'

export type SidebarTab = 'quotes' | 'process'
export type SidebarLayoutMode = 'split' | 'overlay'
export type QuoteFocusZone = 'tabs' | 'list' | 'actions'
export type QuoteActionKind = 'select' | 'all'

export const SIDEBAR_SPLIT_MIN_COLS = 100
export const SIDEBAR_MIN_WIDTH = 36
export const SIDEBAR_MIN_MAIN_WIDTH = 52
export const SIDEBAR_COMPACT_COLS = 60

const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'
const UNDERLINE = '\x1b[4m'
const REVERSE = '\x1b[7m'
const ENTER_ALT_SCREEN = '\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h'
const LEAVE_ALT_SCREEN = '\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l'
const ENTER_SHARED_SCREEN = '\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h'
const LEAVE_SHARED_SCREEN = '\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h'
const SGR_MOUSE_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g

function fgHex(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `\x1b[38;2;${r};${g};${b}m`
}

const PRIMARY = fgHex(BRAND_PRIMARY_HEX)

// 品牌主色调 (#3377ff) + 终端默认背景 + 反色(7m)，确保浅色/深色终端原生一致
const theme = {
  border: '\x1b[90m',
  borderFocus: PRIMARY,
  muted: '\x1b[90m',
  subtle: DIM,
  accent: PRIMARY,
  accentBold: BOLD + PRIMARY,
  amber: '\x1b[33m',
  amberBold: BOLD + '\x1b[33m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  tabActive: BOLD + UNDERLINE + PRIMARY,
  tabFocus: REVERSE + BOLD + PRIMARY,
  btnFocus: REVERSE + BOLD + PRIMARY,
  btnIdle: PRIMARY,
  btnDisabled: DIM,
  cardBg: '',
  cardEditBg: '',
  quoteBg: UNDERLINE + PRIMARY,
  quoteActiveBg: REVERSE + PRIMARY,
  userPrompt: BOLD + PRIMARY,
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

export interface SidebarOptions {
  initialTab?: SidebarTab
  history: readonly QuoteHistoryMessage[]
  getTurns?: () => readonly ProcessTurnRecord[]
  isRunning?: () => boolean
  onCancelTurn?: () => void
  onBack?: (remainingQuotes: number) => void
  onSendQuotes?: (items: QuoteItem[]) => void
  manageAltScreen?: boolean
}

export type SidebarControllerOptions = SidebarOptions

interface LeftVisualLine {
  text: string
  role: 'user' | 'assistant' | 'sep'
  isHeading?: boolean
}

interface RightVisualLine {
  text: string
  cardIdx: number
}

interface SidebarLayout {
  cols: number
  rows: number
  mode: SidebarLayoutMode
  leftW: number
  sideW: number
  bodyH: number
  listBodyH: number
  sideLeftCol: number
  bodyTop: number
  cardRanges: { startRow: number; endRow: number }[]
  rightLines: RightVisualLine[]
}

interface ProcessNode {
  id: string
  turnIndex: number
  stepIndex: number
  kind: ProcessStep['kind']
  thinkingText?: string
  thinkingDurationMs?: number
  tool?: HistoryToolEntry
  assistantText?: string
}

function charWidth(ch: string): number {
  return visibleWidth(ch)
}

function wrapPlain(text: string, width: number): string[] {
  const w = Math.max(1, Math.floor(width))
  const result: string[] = []
  for (const rawLine of text.split('\n')) {
    if (rawLine.length === 0) {
      result.push('')
      continue
    }
    let line = ''
    let lineWidth = 0
    for (const ch of rawLine) {
      const cw = charWidth(ch)
      if (lineWidth + cw > w && line.length > 0) {
        result.push(line)
        line = ch
        lineWidth = cw
      } else {
        line += ch
        lineWidth += cw
      }
    }
    if (line.length > 0) result.push(line)
  }
  return result.length > 0 ? result : ['']
}

function padRight(str: string, width: number): string {
  if (width <= 0) return ''
  const truncated = visibleWidth(str) > width ? truncateToWidth(str, width, '') : str
  const pad = Math.max(0, width - visibleWidth(truncated))
  return truncated + ' '.repeat(pad)
}

function sanitize(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => replaceControlCharacters(stripTerminalSequences(line)))
    .join('\n')
}

function inlineText(text: string): string {
  return sanitize(text).replace(/\s+/g, ' ').trim()
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim() !== '')?.trim() ?? ''
}

function formatDuration(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return '0s'
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  return `${(durationMs / 1000).toFixed(durationMs < 10_000 ? 1 : 0)}s`
}

function buildLeftVisualLines(
  history: readonly QuoteHistoryMessage[],
  contentWidth: number,
): { lines: LeftVisualLine[]; lastAssistantStartRow: number } {
  const lines: LeftVisualLine[] = []
  let lastAssistantStartRow = 0
  history.forEach((msg, idx) => {
    if (idx > 0) lines.push({ text: '', role: 'sep' })
    if (msg.role === 'user') {
      const wrapped = wrapPlain(msg.text, Math.max(1, contentWidth - 2))
      wrapped.forEach((w, i) => {
        lines.push({ text: (i === 0 ? '❯ ' : '  ') + w, role: 'user' })
      })
    } else {
      lastAssistantStartRow = lines.length
      for (const raw of msg.text.split('\n')) {
        if (raw.trim() === '') {
          lines.push({ text: '', role: 'assistant' })
          continue
        }
        const isHeading = raw.startsWith('## ')
        const clean = isHeading ? raw.slice(3) : raw.replace(/\*\*/g, '')
        for (const w of wrapPlain(clean, contentWidth)) {
          lines.push({ text: w, role: 'assistant', isHeading })
        }
      }
    }
  })
  return { lines, lastAssistantStartRow }
}

function buildProcessNodes(turns: readonly ProcessTurnRecord[]): ProcessNode[] {
  const nodes: ProcessNode[] = []
  turns.forEach((turn, turnIndex) => {
    turn.steps.forEach((step, stepIndex) => {
      if (step.kind === 'assistant') {
        const previous = nodes[nodes.length - 1]
        if (previous?.turnIndex === turnIndex && previous.kind === 'assistant') {
          previous.assistantText = `${previous.assistantText ?? ''}${step.text}`
          return
        }
        nodes.push({
          id: `${turnIndex}:${turn.turnId}:${stepIndex}`,
          turnIndex,
          stepIndex,
          kind: 'assistant',
          assistantText: step.text,
        })
        return
      }
      if (step.kind === 'thinking') {
        nodes.push({
          id: `${turnIndex}:${turn.turnId}:${stepIndex}`,
          turnIndex,
          stepIndex,
          kind: 'thinking',
          thinkingText: step.text,
          thinkingDurationMs: step.durationMs,
        })
        return
      }
      nodes.push({
        id: `${turnIndex}:${turn.turnId}:${stepIndex}`,
        turnIndex,
        stepIndex,
        kind: 'tool',
        tool: step.tool,
      })
    })
  })
  return nodes
}

function processNodeTitle(node: ProcessNode): string {
  if (node.kind === 'thinking') {
    const text = sanitize(node.thinkingText ?? '')
    const headline = extractThinkingHeadline(text) ?? firstLine(text)
    return headline === ''
      ? `Thought · ${formatDuration(node.thinkingDurationMs)}`
      : `Thought · ${formatDuration(node.thinkingDurationMs)} · ${headline}`
  }
  if (node.kind === 'assistant') {
    const preview = firstLine(sanitize(node.assistantText ?? ''))
    return preview === '' ? 'Assistant' : `Assistant · ${preview}`
  }
  const tool = node.tool
  if (!tool) return 'Tool'
  const target = classifyToolActivity(tool.name, tool.argumentsJson).target
  return target === undefined ? inlineText(tool.name) : `${inlineText(tool.name)} · ${inlineText(target)}`
}

export class SidebarController {
  private readonly terminal: Terminal
  private readonly store: QuoteStore
  private readonly history: readonly QuoteHistoryMessage[]
  private readonly options: SidebarOptions

  active = false
  activeTab: SidebarTab = 'quotes'
  layoutMode: SidebarLayoutMode = 'split'
  quoteZone: QuoteFocusZone = 'list'
  activeCardIdx = 0
  activeAction: QuoteActionKind = 'select'
  editingCard = false
  private editOriginalComment = ''
  private expandedQuoteIds = new Set<number>()
  private lastDeleted: { quoteText: string; comment: string; selected: boolean } | null = null
  clearConfirm = false
  toast = ''

  leftScroll = 0
  rightScroll = 0
  private leftVisualLines: LeftVisualLine[] = []
  private layout: SidebarLayout | null = null
  private frameLines: string[] = []
  private toastTimer: ReturnType<typeof setTimeout> | null = null
  private clearConfirmTimer: ReturnType<typeof setTimeout> | null = null

  // Process tab state
  private processNodes: ProcessNode[] = []
  private processExpanded = new Set<string>()
  private processFocusId: string | undefined
  private processScroll = 0
  private processMaxScroll = 0
  private processRevealFocus = true

  constructor(terminal: Terminal, store: QuoteStore, options: SidebarOptions) {
    this.terminal = terminal
    this.store = store
    this.options = options
    this.history = options.history
    this.activeTab = options.initialTab ?? 'quotes'
  }

  getScreenLines(): readonly string[] {
    return this.frameLines
  }

  open(tab?: SidebarTab): void {
    if (this.active) {
      if (tab && tab !== this.activeTab) {
        this.switchTab(tab)
      }
      return
    }
    this.active = true
    if (tab) this.activeTab = tab
    this.quoteZone = this.store.size > 0 ? 'list' : 'tabs'
    this.activeCardIdx = Math.max(0, Math.min(this.activeCardIdx, Math.max(0, this.store.size - 1)))
    this.activeAction = 'select'
    this.editingCard = false
    this.clearConfirm = false
    this.lastDeleted = null
    this.toast = ''
    this.rightScroll = 0
    this.processScroll = 0
    this.processRevealFocus = true
    this.processNodes = buildProcessNodes(this.options.getTurns?.() ?? [])
    this.processFocusId = this.processNodes[this.processNodes.length - 1]?.id
    this.clearTimers()

    this.terminal.write(this.options.manageAltScreen === false ? ENTER_SHARED_SCREEN : ENTER_ALT_SCREEN)
    this.terminal.start(
      (data) => this.handleInput(data),
      () => this.render(),
    )
    this.positionLeftOnLatest()
    this.render()
  }

  refresh(): void {
    if (this.active) this.render()
  }

  dispose(): void {
    this.clearTimers()
    if (!this.active) return
    this.active = false
    this.editingCard = false
    this.terminal.write(this.options.manageAltScreen === false ? LEAVE_SHARED_SCREEN : LEAVE_ALT_SCREEN)
    this.terminal.stop()
  }

  private finish(kind: 'back' | 'send', items?: QuoteItem[]): void {
    if (!this.active) return
    this.active = false
    this.editingCard = false
    this.clearTimers()
    this.terminal.write(this.options.manageAltScreen === false ? LEAVE_SHARED_SCREEN : LEAVE_ALT_SCREEN)
    this.terminal.stop()
    if (kind === 'send' && items) {
      this.options.onSendQuotes?.(items)
    } else {
      this.options.onBack?.(this.store.size)
    }
  }

  private clearTimers(): void {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer)
      this.toastTimer = null
    }
    if (this.clearConfirmTimer) {
      clearTimeout(this.clearConfirmTimer)
      this.clearConfirmTimer = null
    }
  }

  private showToast(msg: string, ms = 2200): void {
    this.toast = msg
    if (this.toastTimer) clearTimeout(this.toastTimer)
    this.toastTimer = setTimeout(() => {
      this.toastTimer = null
      if (!this.active) return
      this.toast = ''
      this.render()
    }, ms)
    this.toastTimer.unref()
  }

  private cancelClearConfirm(): void {
    this.clearConfirm = false
    if (this.clearConfirmTimer) {
      clearTimeout(this.clearConfirmTimer)
      this.clearConfirmTimer = null
    }
  }

  private switchTab(tab: SidebarTab): void {
    if (this.activeTab === tab) return
    this.editingCard = false
    this.cancelClearConfirm()
    this.activeTab = tab
    if (tab === 'quotes') {
      this.quoteZone = this.store.size > 0 ? 'list' : 'tabs'
    } else {
      this.processRevealFocus = true
    }
    this.render()
  }

  private computeDims(): Omit<SidebarLayout, 'cardRanges' | 'rightLines'> {
    const cols = Math.max(20, Math.floor(this.terminal.columns || 100))
    const rows = Math.max(6, Math.floor(this.terminal.rows || 30))
    const canSplit = cols >= SIDEBAR_SPLIT_MIN_COLS && cols - 1 >= SIDEBAR_MIN_MAIN_WIDTH + SIDEBAR_MIN_WIDTH
    const mode: SidebarLayoutMode = canSplit ? 'split' : 'overlay'
    this.layoutMode = mode

    let leftW = 0
    let sideW = cols
    if (mode === 'split') {
      sideW = Math.max(SIDEBAR_MIN_WIDTH, Math.floor((cols - 1) * 0.4))
      leftW = cols - 1 - sideW
      if (leftW < SIDEBAR_MIN_MAIN_WIDTH) {
        leftW = SIDEBAR_MIN_MAIN_WIDTH
        sideW = Math.max(SIDEBAR_MIN_WIDTH, cols - 1 - leftW)
      }
    }

    const bodyH = Math.max(1, rows - 2)
    // Quotes tab reserves 3 rows at bottom of sidebar for divider + action buttons + hint line
    const listBodyH = Math.max(1, bodyH - 3)
    return {
      cols,
      rows,
      mode,
      leftW,
      sideW,
      bodyH,
      listBodyH,
      sideLeftCol: mode === 'split' ? leftW + 1 : 0,
      bodyTop: 2,
    }
  }

  private positionLeftOnLatest(): void {
    const dims = this.computeDims()
    if (dims.mode !== 'split') return
    const leftContentW = Math.max(1, dims.leftW - 2)
    const { lines, lastAssistantStartRow } = buildLeftVisualLines(this.history, leftContentW)
    this.leftVisualLines = lines
    this.leftScroll = Math.max(0, lastAssistantStartRow - 1)
  }

  private findQuoteAnchors(lines: readonly LeftVisualLine[]): Map<number, { row: number; needle: string }> {
    const anchors = new Map<number, { row: number; needle: string }>()
    for (const q of this.store.items) {
      const needle = q.quoteText.split('\n')[0]?.trim().slice(0, 14) ?? ''
      if (!needle) continue
      const rowIdx = lines.findIndex((l) => l.text.includes(needle))
      if (rowIdx >= 0) anchors.set(q.id, { row: rowIdx, needle })
    }
    return anchors
  }

  private syncLeftToActiveCard(): void {
    if (this.layoutMode !== 'split' || !this.layout) return
    const q = this.store.items[this.activeCardIdx]
    if (!q) return
    const anchors = this.findQuoteAnchors(this.leftVisualLines)
    const info = anchors.get(q.id)
    if (!info) return
    const h = this.layout.bodyH
    if (info.row < this.leftScroll || info.row >= this.leftScroll + h) {
      this.leftScroll = Math.max(0, info.row - Math.floor(h / 3))
    }
  }

  private renderTabBar(width: number, mode: SidebarLayoutMode): string {
    const compact = width < 34
    const qLabel = ` Quotes (${this.store.size}) `
    const pLabel = compact ? ' Proc ' : ' Process '

    const quotesStyle =
      this.activeTab === 'quotes'
        ? this.quoteZone === 'tabs'
          ? theme.tabFocus
          : theme.tabActive
        : theme.muted
    const processStyle =
      this.activeTab === 'process'
        ? this.quoteZone === 'tabs'
          ? theme.tabFocus
          : theme.tabActive
        : theme.muted

    const tabs = `${quotesStyle}${qLabel}${RESET} ${processStyle}${pLabel}${RESET}`
    const backHint =
      mode === 'overlay'
        ? compact
          ? `${theme.muted}← ⇧←${RESET} `
          : `${theme.muted}← 返回 (⇧←/Esc)${RESET} ${theme.border}│${RESET} `
        : ''
    const rightHint =
      mode === 'split' && width >= 44
        ? `${theme.subtle}⇧← 返回${RESET}`
        : ''

    const leftPart = `${backHint}${tabs}`
    if (!rightHint) return padRight(` ${leftPart}`, width)
    const lw = visibleWidth(leftPart)
    const rw = visibleWidth(rightHint)
    if (lw + rw + 3 <= width) {
      return ` ${leftPart}${' '.repeat(width - lw - rw - 2)}${rightHint} `
    }
    return padRight(` ${leftPart}`, width)
  }

  private renderLeftLine(
    line: LeftVisualLine,
    rowIdx: number,
    width: number,
    anchors: Map<number, { row: number; needle: string }>,
    activeQuoteId: number | null,
  ): string {
    const plain = line.text
    let matchedQuote: { id: number; needle: string } | null = null
    for (const [qid, info] of anchors.entries()) {
      if (info.row === rowIdx) {
        matchedQuote = { id: qid, needle: info.needle }
        if (qid === activeQuoteId) break
      }
    }
    if (matchedQuote) {
      const isActive = matchedQuote.id === activeQuoteId
      const bg = isActive ? theme.quoteActiveBg : theme.quoteBg
      const badge = isActive
        ? `${theme.amberBold}[#${matchedQuote.id}]${RESET} `
        : `${theme.amber}[#${matchedQuote.id}]${RESET} `
      const idx = plain.indexOf(matchedQuote.needle)
      if (idx >= 0) {
        const before = plain.slice(0, idx)
        const hit = plain.slice(idx, idx + matchedQuote.needle.length)
        const after = plain.slice(idx + matchedQuote.needle.length)
        return padRight(`${before}${badge}${bg}${hit}${RESET}${after}`, width)
      }
      return padRight(`${badge}${bg}${plain}${RESET}`, width)
    }

    let styled = plain
    if (line.role === 'user') {
      styled = plain.startsWith('❯ ')
        ? `${theme.userPrompt}❯ ${RESET}${BOLD}${plain.slice(2)}${RESET}`
        : `${BOLD}${plain}${RESET}`
    } else if (line.isHeading) {
      styled = `${theme.accentBold}${plain}${RESET}`
    }
    return padRight(styled, width)
  }

  private buildQuoteCardLines(width: number): {
    lines: RightVisualLine[]
    cardRanges: { startRow: number; endRow: number }[]
  } {
    const lines: RightVisualLine[] = []
    if (this.store.size === 0) {
      lines.push({ text: '', cardIdx: -1 })
      lines.push({ text: `${theme.muted}  还没有引用卡${RESET}`, cardIdx: -1 })
      lines.push({ text: '', cardIdx: -1 })
      lines.push({ text: `${theme.subtle}  在主对话中复制文本后按 Ctrl+L 添加评论${RESET}`, cardIdx: -1 })
      lines.push({ text: `${theme.subtle}  按 ⇧← 或 Esc 返回主对话${RESET}`, cardIdx: -1 })
      return { lines, cardRanges: [] }
    }

    const cardRanges: { startRow: number; endRow: number }[] = []
    const innerW = Math.max(4, width - 3)

    this.store.items.forEach((q, idx) => {
      const startRow = lines.length
      const isActive = this.quoteZone === 'list' && idx === this.activeCardIdx
      const isEditing = isActive && this.editingCard
      const indicator = isActive ? `${theme.accentBold}▸${RESET}` : ' '

      const check = q.selected ? `${theme.green}[✓]${RESET}` : `${theme.muted}[ ]${RESET}`
      const idLabel = isActive ? `${theme.accentBold}#${q.id}${RESET}` : `${theme.accent}#${q.id}${RESET}`
      const editTag = isEditing ? ` ${REVERSE}${theme.accent} 编辑中 ${RESET}` : ''
      const expanded = this.expandedQuoteIds.has(q.id)
      const headerLeft = `${indicator}${check} ${idLabel}${editTag} `
      const dashLen = Math.max(0, width - visibleWidth(headerLeft) - 1)
      const headerBorder = isActive ? theme.borderFocus : theme.border
      lines.push({
        text: `${headerLeft}${headerBorder}${'─'.repeat(dashLen)}${RESET}`,
        cardIdx: idx,
      })

      const quoteOneLine = expanded ? q.quoteText : q.quoteText.replace(/\s+/g, ' ').trim()
      const qWrapped = wrapPlain(quoteOneLine, Math.max(1, innerW - 2))
      const qShown = expanded ? qWrapped : qWrapped.slice(0, 2)
      if (!expanded && qWrapped.length > 2) {
        qShown[1] = truncateToWidth(qShown[1] ?? '', Math.max(1, innerW - 3), '…')
      }
      const rail = isActive ? `${theme.accent}▌${RESET}` : `${theme.muted}▌${RESET}`
      for (const ql of qShown) {
        lines.push({
          text: ` ${rail} ${theme.muted}${padRight(ql, Math.max(1, innerW - 2))}${RESET}`,
          cardIdx: idx,
        })
      }

      const commentText = q.comment
      if (!commentText && !isEditing) {
        lines.push({
          text: `   ${theme.subtle}(Enter 编辑评论)${RESET}`,
          cardIdx: idx,
        })
      } else {
        const display = isEditing ? `${commentText}█` : commentText
        for (const cl of wrapPlain(display, Math.max(1, innerW - 2))) {
          const lineStr = isEditing ? `${theme.accent}${cl}${RESET}` : cl
          lines.push({
            text: `   ${padRight(lineStr, Math.max(1, innerW - 2))}`,
            cardIdx: idx,
          })
        }
      }

      lines.push({ text: '', cardIdx: idx })
      cardRanges.push({ startRow, endRow: lines.length - 1 })
    })

    return { lines, cardRanges }
  }

  private buildQuoteFooter(width: number): { line1: string; line2: string } {
    const selectedCount = this.store.selectedCount
    const totalCount = this.store.size
    const unselectedCount = totalCount - selectedCount
    const compact = width < 46

    if (this.editingCard) {
      const q = this.store.items[this.activeCardIdx]
      return {
        line1: `${theme.accent}[Enter]${RESET} 保存评论  ${theme.muted}[Esc] 取消还原${RESET}`,
        line2: `${theme.subtle}正在编辑 #${q?.id ?? ''}${RESET}`,
      }
    }

    if (this.clearConfirm) {
      return {
        line1: `${theme.red}${BOLD}确认清理?${RESET} ${theme.amber}[x]${RESET} 全清(${totalCount})${unselectedCount > 0 ? ` · ${theme.accent}[u]${RESET} 清未选(${unselectedCount})` : ''}`,
        line2: `${theme.muted}按 Esc 取消${RESET}`,
      }
    }

    const inActions = this.quoteZone === 'actions'
    const selBtnText = ` send select (${selectedCount}) `
    const allBtnText = ` send all (${totalCount}) `

    const selStyled =
      selectedCount === 0
        ? inActions && this.activeAction === 'select'
          ? `${theme.border}[${selBtnText}]${RESET}`
          : `${theme.btnDisabled}[${selBtnText}]${RESET}`
        : inActions && this.activeAction === 'select'
          ? `${theme.btnFocus}[${selBtnText}]${RESET}`
          : `${theme.btnIdle}[${selBtnText}]${RESET}`

    const allStyled =
      totalCount === 0
        ? `${theme.btnDisabled}[${allBtnText}]${RESET}`
        : inActions && this.activeAction === 'all'
          ? `${theme.btnFocus}[${allBtnText}]${RESET}`
          : `${theme.btnIdle}[${allBtnText}]${RESET}`

    const line1 = `${selStyled}  ${allStyled}`
    const line2 = this.toast
      ? `${theme.amber}${this.toast}${RESET}`
      : inActions
        ? `${theme.muted}←→ 切换按钮 · Enter 确认发送 · ↑ 返回列表${RESET}`
        : compact
          ? `${theme.muted}Space 选 · Enter 改 · d 删 · ↓ 发送${RESET}`
          : `${theme.muted}space · select | enter · edit | d · delete | x · clear all${RESET}`

    return { line1, line2 }
  }

  private buildProcessLines(width: number): {
    lines: string[]
    ranges: Map<string, { start: number; end: number }>
  } {
    const turns = this.options.getTurns?.() ?? []
    const nodes = buildProcessNodes(turns)
    this.processNodes = nodes
    const ranges = new Map<string, { start: number; end: number }>()
    const lines: string[] = []

    if (nodes.length === 0) {
      lines.push('')
      lines.push(`  ${theme.muted}暂无过程明细（思考 / 工具调用）${RESET}`)
      return { lines, ranges }
    }

    if (!this.processFocusId || !nodes.some((n) => n.id === this.processFocusId)) {
      this.processFocusId = nodes[nodes.length - 1]?.id
    }

    let lastTurn = -1
    for (const node of nodes) {
      if (node.turnIndex !== lastTurn) {
        if (lastTurn !== -1) lines.push('')
        const turn = turns[node.turnIndex]
        const userPreview = turn ? inlineText(turn.userText) : ''
        lines.push(
          truncateToWidth(
            `  ${semantic.bold(`Turn ${node.turnIndex + 1}`)}${userPreview ? ` · ${semantic.muted(userPreview)}` : ''}`,
            width,
            '…',
          ),
        )
        lastTurn = node.turnIndex
      }
      const start = lines.length
      const focused = node.id === this.processFocusId
      const expanded = this.processExpanded.has(node.id)
      const marker = focused ? theme.amberBold + '▸ ' + RESET : '  '
      const caret = expanded ? '▾' : '▸'
      const title = processNodeTitle(node)
      const rowText = `${marker}${caret} ${focused ? theme.accentBold + title + RESET : title}`
      lines.push(truncateToWidth(rowText, width, '…'))

      if (expanded) {
        const innerW = Math.max(8, width - 4)
        if (node.kind === 'thinking') {
          const body = sanitize(node.thinkingText ?? '') || '(empty)'
          for (const l of wrapTextWithAnsi(body, innerW)) {
            lines.push(`    ${theme.muted}${l}${RESET}`)
          }
        } else if (node.kind === 'assistant') {
          const body = sanitize(node.assistantText ?? '') || '(empty)'
          for (const l of wrapTextWithAnsi(body, innerW)) {
            lines.push(`    ${l}`)
          }
        } else if (node.tool) {
          const t = node.tool
          if (t.summary) {
            for (const l of wrapTextWithAnsi(sanitize(t.summary), innerW)) {
              lines.push(`    ${theme.muted}${l}${RESET}`)
            }
          }
          if (t.error) {
            for (const l of wrapTextWithAnsi(sanitize(t.error), innerW)) {
              lines.push(`    ${theme.red}${l}${RESET}`)
            }
          }
          if (t.diffs && t.diffs.length > 0) {
            for (const dl of formatFullDiffLines(t.diffs, innerW)) {
              lines.push(truncateToWidth(`    ${dl}`, width, '…'))
            }
          }
        }
      }
      ranges.set(node.id, { start, end: Math.max(start, lines.length - 1) })
    }
    return { lines, ranges }
  }

  render(): void {
    if (!this.active) return
    const dims = this.computeDims()
    const { cols, rows, mode, leftW, sideW, bodyH, listBodyH } = dims

    const leftContentW = Math.max(1, leftW - 2)
    let leftLines: LeftVisualLine[] = []
    if (mode === 'split') {
      leftLines = buildLeftVisualLines(this.history, leftContentW).lines
      this.leftVisualLines = leftLines
      const maxLeftScroll = Math.max(0, leftLines.length - bodyH)
      this.leftScroll = Math.max(0, Math.min(this.leftScroll, maxLeftScroll))
    }

    if (this.store.size === 0) {
      this.activeCardIdx = 0
      this.editingCard = false
      this.clearConfirm = false
      if (this.quoteZone === 'list') this.quoteZone = 'tabs'
    } else {
      this.activeCardIdx = Math.max(0, Math.min(this.activeCardIdx, this.store.size - 1))
    }

    const anchors = mode === 'split' ? this.findQuoteAnchors(leftLines) : new Map()
    const activeQuoteId = this.activeTab === 'quotes' ? (this.store.items[this.activeCardIdx]?.id ?? null) : null

    const sideInnerW = Math.max(4, sideW - 2)
    let rightLines: RightVisualLine[] = []
    let cardRanges: { startRow: number; endRow: number }[] = []
    let sideBodyRows: string[] = []

    if (this.activeTab === 'quotes') {
      const built = this.buildQuoteCardLines(sideInnerW)
      rightLines = built.lines
      cardRanges = built.cardRanges
      if (this.quoteZone === 'list' && cardRanges[this.activeCardIdx]) {
        const r = cardRanges[this.activeCardIdx]!
        if (r.startRow < this.rightScroll) this.rightScroll = r.startRow
        if (r.endRow >= this.rightScroll + listBodyH) {
          this.rightScroll = Math.max(0, r.endRow - listBodyH + 1)
        }
      }
      const maxRightScroll = Math.max(0, rightLines.length - listBodyH)
      this.rightScroll = Math.max(0, Math.min(this.rightScroll, maxRightScroll))

      const footer = this.buildQuoteFooter(sideInnerW)
      for (let y = 0; y < bodyH; y++) {
        if (y < listBodyH) {
          const rIdx = this.rightScroll + y
          sideBodyRows.push(
            rIdx < rightLines.length
              ? ` ${padRight(rightLines[rIdx]!.text, sideInnerW)} `
              : ' '.repeat(sideW),
          )
        } else if (y === listBodyH) {
          const borderColor = this.quoteZone === 'actions' ? theme.borderFocus : theme.border
          sideBodyRows.push(`${borderColor}${'─'.repeat(sideW)}${RESET}`)
        } else if (y === listBodyH + 1) {
          sideBodyRows.push(` ${padRight(footer.line1, sideInnerW)} `)
        } else if (y === listBodyH + 2) {
          sideBodyRows.push(` ${padRight(footer.line2, sideInnerW)} `)
        } else {
          sideBodyRows.push(' '.repeat(sideW))
        }
      }
    } else {
      const pBodyH = Math.max(1, bodyH - 2)
      const built = this.buildProcessLines(sideInnerW)
      this.processMaxScroll = Math.max(0, built.lines.length - pBodyH)
      const focusedRange = this.processFocusId ? built.ranges.get(this.processFocusId) : undefined
      if (this.processRevealFocus && focusedRange && pBodyH > 0) {
        if (focusedRange.start < this.processScroll) this.processScroll = focusedRange.start
        if (focusedRange.start >= this.processScroll + pBodyH) {
          this.processScroll = focusedRange.start - pBodyH + 1
        }
      }
      this.processRevealFocus = false
      this.processScroll = Math.max(0, Math.min(this.processScroll, this.processMaxScroll))

      const procHint = this.options.isRunning?.()
        ? `${theme.muted}↑↓ 移动 · Enter 展开 · Ctrl+C 取消本轮 · ⇧←/Esc 返回${RESET}`
        : `${theme.muted}↑↓ 移动 · Enter 展开 · e/c 全展/收 · ⇧←/Esc 返回${RESET}`
      for (let y = 0; y < bodyH; y++) {
        if (y < pBodyH) {
          const line = built.lines[this.processScroll + y] ?? ''
          sideBodyRows.push(` ${padRight(line, sideInnerW)} `)
        } else if (y === pBodyH) {
          sideBodyRows.push(`${theme.border}${'─'.repeat(sideW)}${RESET}`)
        } else {
          sideBodyRows.push(` ${padRight(procHint, sideInnerW)} `)
        }
      }
    }

    this.layout = {
      ...dims,
      cardRanges,
      rightLines,
    }

    const screenRows: string[] = []
    const tabHeader = this.renderTabBar(sideW, mode)

    if (mode === 'split') {
      const sep = `${theme.border}│${RESET}`
      const leftTitle = ` ${theme.muted}对话上下文 (${cols}×${rows})${RESET}`
      screenRows.push(`${padRight(leftTitle, leftW)}${sep}${tabHeader}`)
      screenRows.push(
        `${theme.border}${'─'.repeat(leftW)}┼${this.quoteZone === 'tabs' ? theme.borderFocus : theme.border}${'─'.repeat(sideW)}${RESET}`,
      )
      for (let y = 0; y < bodyH; y++) {
        const lIdx = this.leftScroll + y
        const lStr =
          lIdx < leftLines.length
            ? ` ${this.renderLeftLine(leftLines[lIdx]!, lIdx, leftContentW, anchors, activeQuoteId)} `
            : ' '.repeat(leftW)
        screenRows.push(`${lStr}${sep}${sideBodyRows[y] ?? ' '.repeat(sideW)}`)
      }
    } else {
      screenRows.push(tabHeader)
      screenRows.push(
        `${this.quoteZone === 'tabs' ? theme.borderFocus : theme.border}${'─'.repeat(sideW)}${RESET}`,
      )
      for (let y = 0; y < bodyH; y++) {
        screenRows.push(sideBodyRows[y] ?? ' '.repeat(sideW))
      }
    }

    const actualCols = Math.max(1, Math.floor(Number.isFinite(this.terminal.columns) ? this.terminal.columns : 1))
    const actualRows = Math.max(1, Math.floor(Number.isFinite(this.terminal.rows) ? this.terminal.rows : 1))
    const emitCols = Math.min(cols, actualCols)
    const emitRows = Math.min(rows, actualRows)
    const frame: string[] = []
    for (let i = 0; i < emitRows; i++) {
      frame.push(truncateToWidth(screenRows[i] ?? '', emitCols, ''))
    }
    this.frameLines = frame

    let buf = '\x1b[?2026h\x1b[H'
    for (let i = 0; i < emitRows; i++) {
      buf += `\x1b[${i + 1};1H\x1b[2K${frame[i] ?? ''}`
    }
    buf += '\x1b[?2026l'
    this.terminal.write(buf)
  }

  private triggerActionSend(): void {
    const mode = this.activeAction
    const items = mode === 'all' ? this.store.takeAll() : this.store.takeSelected()
    if (items.length === 0) {
      this.showToast(mode === 'all' ? '没有引用卡可发送' : '请先勾选至少一条引用')
      this.render()
      return
    }
    this.activeCardIdx = Math.max(0, Math.min(this.activeCardIdx, Math.max(0, this.store.size - 1)))
    this.finish('send', items)
  }

  handleInput(data: string): void {
    if (!this.active || data === '' || isKeyRelease(data)) return

    if (data.startsWith('\x1b[<')) {
      const re = new RegExp(SGR_MOUSE_RE.source, 'g')
      let m: RegExpExecArray | null
      while ((m = re.exec(data)) !== null) {
        this.handleSgrMouse(Number(m[1]), Number(m[2]), Number(m[3]), m[4] === 'm')
      }
      return
    }

    if (data === '\x03' || matchesKey(data, 'ctrl+c')) {
      if (this.editingCard) {
        this.cancelEdit()
        return
      }
      if (this.activeTab === 'process' && this.options.isRunning?.()) {
        this.options.onCancelTurn?.()
        return
      }
      this.finish('back')
      return
    }

    if (this.editingCard) {
      this.handleEditingKey(data)
      return
    }

    if (this.clearConfirm) {
      const decoded = decodePrintableKey(data) ?? data
      if (decoded === 'x' || decoded === 'X') {
        const count = this.store.clearAll()
        this.cancelClearConfirm()
        this.activeCardIdx = 0
        this.quoteZone = 'tabs'
        this.showToast(`已清空全部 ${count} 条引用卡`)
        this.render()
        return
      }
      if (decoded === 'u' || decoded === 'U') {
        const removed = this.store.clearUnselected()
        this.cancelClearConfirm()
        this.activeCardIdx = Math.max(0, Math.min(this.activeCardIdx, Math.max(0, this.store.size - 1)))
        if (this.store.size === 0) this.quoteZone = 'tabs'
        this.showToast(`已清理 ${removed} 条未勾选卡片`)
        this.render()
        return
      }
      this.cancelClearConfirm()
      this.showToast('已取消清理')
      this.render()
      return
    }

    if (isSidebarCloseKey(data) || data === '\x1b' || matchesKey(data, 'escape')) {
      this.finish('back')
      return
    }

    if (matchesKey(data, 'ctrl+t') || data === '\x14') {
      if (this.activeTab === 'process') {
        this.finish('back')
      } else {
        this.switchTab('process')
      }
      return
    }

    const printable = decodePrintableKey(data)
    const key = printable ?? data

    if (key === '[' || key === '1') {
      this.switchTab('quotes')
      return
    }
    if (key === ']' || key === '2') {
      this.switchTab('process')
      return
    }

    if (this.activeTab === 'process') {
      this.handleProcessKey(data, key)
      return
    }

    this.handleQuotesKey(data, key)
  }

  private handleQuotesKey(data: string, key: string): void {
    const isUp = key === '\x1b[A' || matchesKey(data, 'up') || key === 'k'
    const isDown = key === '\x1b[B' || matchesKey(data, 'down') || key === 'j'
    const isLeft = key === '\x1b[D' || matchesKey(data, 'left') || key === 'h'
    const isRight = key === '\x1b[C' || matchesKey(data, 'right') || key === 'l'
    const isEnter = key === '\r' || key === '\n' || matchesKey(data, 'enter')

    if (data === '\t' || matchesKey(data, 'tab')) {
      if (this.quoteZone === 'tabs') {
        this.quoteZone = this.store.size > 0 ? 'list' : 'actions'
      } else if (this.quoteZone === 'list') {
        this.quoteZone = 'actions'
      } else {
        this.quoteZone = 'tabs'
      }
      this.render()
      return
    }

    if (this.quoteZone === 'tabs') {
      if (isLeft || isRight) {
        this.switchTab(this.activeTab === 'quotes' ? 'process' : 'quotes')
        return
      }
      if (isDown) {
        if (this.store.size > 0) {
          this.quoteZone = 'list'
          this.activeCardIdx = 0
          this.syncLeftToActiveCard()
        } else {
          this.quoteZone = 'actions'
        }
        this.render()
        return
      }
      return
    }

    if (this.quoteZone === 'actions') {
      if (isLeft || isRight) {
        this.activeAction = this.activeAction === 'select' ? 'all' : 'select'
        this.render()
        return
      }
      if (isUp) {
        if (this.store.size > 0) {
          this.quoteZone = 'list'
          this.activeCardIdx = this.store.size - 1
          this.syncLeftToActiveCard()
        } else {
          this.quoteZone = 'tabs'
        }
        this.render()
        return
      }
      if (isEnter) {
        this.triggerActionSend()
        return
      }
      return
    }

    // quoteZone === 'list'
    if (isUp) {
      if (this.activeCardIdx > 0) {
        this.activeCardIdx -= 1
        this.syncLeftToActiveCard()
      } else {
        this.quoteZone = 'tabs'
      }
      this.render()
      return
    }
    if (isDown) {
      if (this.activeCardIdx < this.store.size - 1) {
        this.activeCardIdx += 1
        this.syncLeftToActiveCard()
      } else {
        this.quoteZone = 'actions'
      }
      this.render()
      return
    }
    if (key === ' ') {
      const q = this.store.items[this.activeCardIdx]
      if (q) {
        this.store.toggle(q.id)
        this.render()
      }
      return
    }
    if (isEnter || key === 'i') {
      const q = this.store.items[this.activeCardIdx]
      if (q) {
        this.editOriginalComment = q.comment
        this.editingCard = true
        this.render()
      }
      return
    }
    if (key === 'a') {
      if (this.store.size === 0) return
      const nextSelected = this.store.selectedCount < this.store.size
      for (const item of this.store.items) {
        this.store.setSelected(item.id, nextSelected)
      }
      this.showToast(nextSelected ? '已全选所有引用' : '已取消全选')
      this.render()
      return
    }
    if (key === 'v') {
      const q = this.store.items[this.activeCardIdx]
      if (q) {
        if (this.expandedQuoteIds.has(q.id)) this.expandedQuoteIds.delete(q.id)
        else this.expandedQuoteIds.add(q.id)
        this.render()
      }
      return
    }
    if (key === 'd' || data === '\x7f' || matchesKey(data, 'backspace')) {
      const q = this.store.items[this.activeCardIdx]
      if (q) {
        this.lastDeleted = { quoteText: q.quoteText, comment: q.comment, selected: q.selected }
        this.store.remove(q.id)
        this.activeCardIdx = Math.max(0, Math.min(this.activeCardIdx, Math.max(0, this.store.size - 1)))
        if (this.store.size === 0) this.quoteZone = 'tabs'
        this.showToast(`已删除 #${q.id}（按 u 撤销）`)
        this.render()
      }
      return
    }
    if (key === 'u' && this.lastDeleted) {
      const restored = this.store.add(this.lastDeleted.quoteText, {
        comment: this.lastDeleted.comment,
        selected: this.lastDeleted.selected,
      })
      this.lastDeleted = null
      this.activeCardIdx = this.store.size - 1
      this.quoteZone = 'list'
      this.showToast(`已恢复引用 #${restored.id}`)
      this.render()
      return
    }
    if (key === 'x') {
      if (this.store.size === 0) return
      this.clearConfirm = true
      if (this.clearConfirmTimer) clearTimeout(this.clearConfirmTimer)
      this.clearConfirmTimer = setTimeout(() => {
        this.clearConfirmTimer = null
        if (!this.active) return
        this.cancelClearConfirm()
        this.render()
      }, 3500)
      this.clearConfirmTimer.unref()
      this.render()
      return
    }
  }

  private handleProcessKey(data: string, key: string): void {
    const isUp = key === '\x1b[A' || matchesKey(data, 'up') || key === 'k'
    const isDown = key === '\x1b[B' || matchesKey(data, 'down') || key === 'j'
    const isLeft = key === '\x1b[D' || matchesKey(data, 'left')
    const isRight = key === '\x1b[C' || matchesKey(data, 'right')
    const isEnter = key === '\r' || key === '\n' || matchesKey(data, 'enter') || key === ' '

    if (isLeft) {
      this.switchTab('quotes')
      return
    }
    if (isRight) return

    if (this.processNodes.length === 0) return
    const curIdx = this.processNodes.findIndex((n) => n.id === this.processFocusId)
    const idx = curIdx >= 0 ? curIdx : this.processNodes.length - 1

    if (isUp) {
      const next = Math.max(0, idx - 1)
      this.processFocusId = this.processNodes[next]?.id
      this.processRevealFocus = true
      this.render()
      return
    }
    if (isDown) {
      const next = Math.min(this.processNodes.length - 1, idx + 1)
      this.processFocusId = this.processNodes[next]?.id
      this.processRevealFocus = true
      this.render()
      return
    }
    if (isEnter) {
      const id = this.processFocusId
      if (id) {
        if (this.processExpanded.has(id)) this.processExpanded.delete(id)
        else this.processExpanded.add(id)
        this.processRevealFocus = true
        this.render()
      }
      return
    }
    if (key === 'e') {
      for (const n of this.processNodes) this.processExpanded.add(n.id)
      this.processRevealFocus = true
      this.render()
      return
    }
    if (key === 'c') {
      this.processExpanded.clear()
      this.processRevealFocus = true
      this.render()
      return
    }
  }

  private cancelEdit(): void {
    const item = this.store.items[this.activeCardIdx]
    if (item) {
      this.store.updateComment(item.id, this.editOriginalComment)
    }
    this.editingCard = false
    this.render()
  }

  private handleEditingKey(data: string): void {
    const item = this.store.items[this.activeCardIdx]
    if (!item) {
      this.editingCard = false
      this.render()
      return
    }
    if (data === '\x1b' || matchesKey(data, 'escape')) {
      this.cancelEdit()
      return
    }
    if (data === '\r' || data === '\n' || matchesKey(data, 'enter')) {
      this.editingCard = false
      this.render()
      return
    }
    if (data === '\x7f' || data === '\b' || matchesKey(data, 'backspace')) {
      this.store.updateComment(item.id, [...item.comment].slice(0, -1).join(''))
      this.render()
      return
    }
    const decoded = decodePrintableKey(data)
    const input = decoded ?? (!data.startsWith('\x1b') && !/[\x00-\x1f\x7f]/.test(data) ? data : '')
    if (input) {
      this.store.updateComment(item.id, item.comment + input)
      this.render()
    }
  }

  private handleSgrMouse(btn: number, col1: number, row1: number, release: boolean): void {
    if (!this.active || !this.layout || release) return
    const L = this.layout
    const x = col1 - 1
    const y = row1 - 1

    const inLeft = L.mode === 'split' && x >= 0 && x < L.leftW && y >= L.bodyTop
    const inSide = x >= L.sideLeftCol && x < L.sideLeftCol + L.sideW && y >= L.bodyTop

    if (btn === 64 || btn === 65) {
      const delta = btn === 64 ? -3 : 3
      if (inLeft) {
        this.leftScroll = Math.max(0, this.leftScroll + delta)
      } else if (this.activeTab === 'quotes') {
        this.rightScroll = Math.max(0, this.rightScroll + delta)
      } else {
        this.processScroll = Math.max(0, Math.min(this.processMaxScroll, this.processScroll + delta))
      }
      this.render()
      return
    }

    if (btn === 0 && inSide && this.activeTab === 'quotes') {
      const rRow = this.rightScroll + (y - L.bodyTop)
      const hit = L.rightLines[rRow]
      if (hit && hit.cardIdx >= 0) {
        this.quoteZone = 'list'
        this.activeCardIdx = hit.cardIdx
        this.syncLeftToActiveCard()
        this.render()
      }
    }
  }
}
