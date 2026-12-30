import {
  Box,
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
import { formatFullDiffLines } from './diff-lines.js'
import {
  buildProcessTreeNodes,
  computeProcessViewportScroll,
  inlineProcessText,
  processTreeNodeTitle,
  sanitizeProcessText,
  type ProcessTreeNode,
} from './process-tree-model.js'
import { classifyToolActivity } from './activity-wave.js'
import { subagentStatusLabel, type ProcessTurnRecord, type SubagentActivityRecord } from './process-store.js'
import {
  BRAND_PRIMARY_HEX,
  drawerBackgroundAnsi,
  drawerHeaderTones,
  paintDrawerBackground,
  semantic,
  type AppAppearance,
} from './theme.js'

export const DRAWER_WIDTH_RATIO = 0.3
export const DRAWER_MIN_WIDTH = 30
export const DRAWER_MAX_WIDTH = 60
export const DRAWER_FULL_WIDTH_BELOW_COLS = 72

const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'

function fgHex(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `\x1b[38;2;${r};${g};${b}m`
}

function bgHex(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `\x1b[48;2;${r};${g};${b}m`
}

const PRIMARY = fgHex(BRAND_PRIMARY_HEX)
const PILL_FG = fgHex('#ffffff')

// 品牌主色调 (#3377ff) + 终端默认背景，确保浅色/深色终端原生一致
const theme = {
  border: '\x1b[90m',
  muted: '\x1b[90m',
  accent: PRIMARY,
  accentBold: BOLD + PRIMARY,
  amber: '\x1b[33m',
  amberBold: BOLD + '\x1b[33m',
  red: '\x1b[31m',
}

interface HeaderHitRange {
  start: number
  end: number
}

interface HeaderHitMap {
  close: HeaderHitRange | null
}

function emptyHeaderHits(): HeaderHitMap {
  return { close: null }
}

function clipHitRange(start: number, width: number, totalWidth: number): HeaderHitRange | null {
  const x0 = Math.max(0, start)
  const x1 = Math.min(totalWidth, start + width)
  if (x1 <= x0) return null
  return { start: x0, end: x1 - 1 }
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
  requestRender: () => void
  onRequestClose: () => void
  onToggleZoom: () => void
  /** Deliver one user message to the focused subagent's inbox. */
  onSubagentPrompt?: (record: SubagentActivityRecord, text: string) => Promise<void> | void
  /** Ask the focused subagent to stop its current execution. */
  onSubagentInterrupt?: (record: SubagentActivityRecord) => Promise<void> | void
  appearance?: AppAppearance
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
}

function padRight(str: string, width: number): string {
  if (width <= 0) return ''
  const truncated = visibleWidth(str) > width ? truncateToWidth(str, width, '') : str
  const pad = Math.max(0, width - visibleWidth(truncated))
  return truncated + ' '.repeat(pad)
}

function countVisible(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 1
}

function singleLineText(text: string): string {
  return sanitizeProcessText(text).replace(/\n/g, ' ')
}

function appendWrappedText(
  lines: string[],
  text: string,
  cols: number,
  indent = '    ',
): void {
  const clean = sanitizeProcessText(text)
  const wrapWidth = Math.max(1, cols - visibleWidth(indent))
  for (const line of wrapTextWithAnsi(clean, wrapWidth)) lines.push(`${indent}${line}`)
}

function appendField(lines: string[], label: string, text: string, cols: number): void {
  lines.push(semantic.muted(`    ${label}`))
  appendWrappedText(lines, text === '' ? '(empty)' : text, cols)
}

function toolState(tool: HistoryToolEntry): { label: string; styled: string } {
  if (tool.finished === false) {
    return { label: 'interrupted/pending', styled: semantic.warning('◌ interrupted/pending') }
  }
  if (tool.ok === false) return { label: 'failed', styled: semantic.error('✗ failed') }
  return { label: 'done', styled: semantic.success('✓ done') }
}

function subagentNodeState(node: ProcessTreeNode): { label: string; styled: string } {
  const status = node.subagent?.status ?? 'running'
  if (status === 'running') return { label: 'running', styled: semantic.warning('◌ running') }
  if (status === 'completed') return { label: 'done', styled: semantic.success('✓ done') }
  if (status === 'cancelled') return { label: 'cancelled', styled: semantic.muted('⨯ cancelled') }
  return { label: 'failed', styled: semantic.error('✗ failed') }
}

/** Footer hint candidates for a focused subagent, widest first; firstFitting picks one. */
function subagentActionHints(record: SubagentActivityRecord, canPrompt: boolean): string[] {
  const actions: string[] = [canPrompt ? 'i 插话' : '不可插话']
  if (record.status === 'running') actions.push('x 中断')
  const prefix = actions.join(' · ')
  return [
    `${theme.muted}${prefix} · ↑↓ Enter · e/c · f 全屏 · Esc 关闭${RESET}`,
    `${theme.muted}${prefix} · e/c · f${RESET}`,
    `${theme.muted}${prefix}${RESET}`,
  ]
}

export class SidebarPanel implements Component {
  private _focused = false
  active = false
  zoomed = false
  toast = ''

  private readonly options: SidebarPanelOptions
  private readonly box: Box
  private bodyLines: string[] = []
  private cache: {
    width: number
    height: number
    zoomed: boolean
    focused: boolean
    lines: readonly string[]
  } | null = null
  private dirty = true
  private appearance: AppAppearance
  private bgAnsi: string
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

  constructor(options: SidebarPanelOptions) {
    this.options = options
    this.appearance = options.appearance ?? 'dark'
    this.bgAnsi = drawerBackgroundAnsi(this.appearance)
    this.box = new Box(0, 0, (line) => paintDrawerBackground(line, this.bgAnsi))
    this.box.addChild({
      render: () => this.bodyLines,
      invalidate: () => {},
    })
  }

  setAppearance(appearance: AppAppearance): void {
    if (this.appearance === appearance) return
    this.appearance = appearance
    this.bgAnsi = drawerBackgroundAnsi(appearance)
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
    this.box.invalidate()
  }

  open(): void {
    this.active = true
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

  private renderHeader(width: number): string {
    const tones = drawerHeaderTones[this.appearance]
    const compact = width < 36
    const closePlain = compact ? 'Esc 关闭' : ' Esc 关闭 '
    const processPlain = compact ? ' Proc ' : ' Process '
    const dividerPad = compact ? 1 : 2
    const close = `${bgHex(tones.keycapBg)}${fgHex(tones.keycapFg)}${closePlain}${RESET}`
    const process = `${BOLD}${bgHex(BRAND_PRIMARY_HEX)}${PILL_FG}${processPlain}${RESET}`
    const header = `${close}${' '.repeat(dividerPad)}${theme.border}│${RESET}${' '.repeat(dividerPad)}${process}`
    this.headerHits.close = clipHitRange(0, visibleWidth(closePlain), width)
    return padRight(header, width)
  }

  private buildProcessLines(width: number): {
    lines: string[]
    ranges: Map<string, { start: number; end: number }>
  } {
    const turns = this.options.getTurns()
    const nodes = buildProcessTreeNodes(turns)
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
        const userPreview = turn ? inlineProcessText(turn.userText) : ''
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
      const title = processTreeNodeTitle(node)
      const rowText = `${marker}${caret} ${focused ? theme.accentBold + title + RESET : title}`
      lines.push(truncateToWidth(rowText, width, '…'))

      if (expanded) {
        const innerW = Math.max(8, width - 4)
        if (node.kind === 'thinking') {
          const body = sanitizeProcessText(node.thinkingText ?? '') || '(empty)'
          for (const l of wrapTextWithAnsi(body, innerW)) {
            lines.push(`    ${theme.muted}${l}${RESET}`)
          }
        } else if (node.kind === 'assistant') {
          const body = sanitizeProcessText(node.assistantText ?? '') || '(empty)'
          for (const l of wrapTextWithAnsi(body, innerW)) {
            lines.push(`    ${l}`)
          }
        } else if (node.kind === 'subagent' && node.subagent !== undefined) {
          const activity = node.subagent
          lines.push(`    ${theme.muted}${subagentStatusLabel(activity.status)}${RESET}`)
          if (activity.text !== '') {
            for (const l of wrapTextWithAnsi(sanitizeProcessText(activity.text), innerW)) {
              lines.push(`    ${l}`)
            }
          }
          for (const tool of activity.tools) {
            const target = classifyToolActivity(tool.name, tool.argumentsJson).target
            const label = `${tool.name}${target === undefined ? '' : ` · ${inlineProcessText(target)}`}`
            lines.push(truncateToWidth(`    ${theme.muted}${label}${RESET}`, width, '…'))
          }
          if (activity.closingText !== undefined) {
            for (const l of wrapTextWithAnsi(sanitizeProcessText(activity.closingText), innerW)) {
              lines.push(`    ${theme.muted}${l}${RESET}`)
            }
          }
        } else if (node.tool) {
          const t = node.tool
          if (t.summary) {
            for (const l of wrapTextWithAnsi(sanitizeProcessText(t.summary), innerW)) {
              lines.push(`    ${theme.muted}${l}${RESET}`)
            }
          }
          if (t.error) {
            for (const l of wrapTextWithAnsi(sanitizeProcessText(t.error), innerW)) {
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

  private buildBodyLines(width: number, height: number): string[] {
    const H = Math.max(1, height)
    if (this.zoomed) {
      return this.buildZoomProcessLines(width, H)
    }

    const bodyH = Math.max(1, H - 2)
    const sideInnerW = Math.max(4, width - 2)
    const sideBodyRows: string[] = []

    const pBodyH = Math.max(1, bodyH - 2)
    this.lastProcessBodyH = pBodyH
    const built = this.buildProcessLines(sideInnerW)
    const focusedRange = this.processFocusId ? built.ranges.get(this.processFocusId) : undefined
    const viewport = computeProcessViewportScroll({
      scroll: this.processScroll,
      bodyHeight: pBodyH,
      lineCount: built.lines.length,
      focusRange: focusedRange,
      revealFocus: this.processRevealFocus,
    })
    this.processScroll = viewport.scroll
    this.processMaxScroll = viewport.maxScroll
    this.processRevealFocus = false

    const focusedSubagent = this.processInputMode ? undefined : this.focusedSubagentRecord()
    const procHint = firstFitting(sideInnerW, [
      ...(this.processInputMode
        ? [this.buildSubagentPromptLine(sideInnerW)]
        : focusedSubagent !== undefined && this.processInterruptConfirm
          ? [this.buildSubagentInterruptLine(focusedSubagent, sideInnerW)]
          : this.toast !== ''
            ? [truncateToWidth(`${theme.amber}${this.toast}${RESET}`, sideInnerW, '…')]
            : focusedSubagent !== undefined
              ? subagentActionHints(
                  focusedSubagent,
                  this.canPromptFocusedSubagent(focusedSubagent),
                )
              : []),
      `${theme.muted}↑↓ 移动 · Enter 展开 · e/c · f 全屏 · Esc 关闭${RESET}`,
      `${theme.muted}↑↓ Enter · e/c · f 全屏 · Esc 关闭${RESET}`,
      `${theme.muted}↑↓/Enter · f 全屏 · Esc 关闭${RESET}`,
    ])
    for (let y = 0; y < bodyH; y++) {
      if (y < pBodyH) {
        const line = built.lines[this.processScroll + y] ?? ''
        sideBodyRows.push(` ${padRight(line, sideInnerW)} `)
      } else if (y === pBodyH) {
        sideBodyRows.push(`${theme.border}${'─'.repeat(width)}${RESET}`)
      } else {
        sideBodyRows.push(` ${padRight(procHint, sideInnerW)} `)
      }
    }

    const lines: string[] = []
    lines.push(this.renderHeader(width))
    lines.push(`${theme.border}${'─'.repeat(width)}${RESET}`)
    for (let y = 0; y < bodyH; y++) {
      lines.push(sideBodyRows[y] ?? ' '.repeat(width))
    }
    while (lines.length < H) lines.push(' '.repeat(width))
    return lines.slice(0, H).map((line) => truncateToWidth(line, width, ''))
  }

  private buildZoomProcessLines(width: number, height: number): string[] {
    this.headerHits = emptyHeaderHits()
    const rows = Math.max(1, height)
    const turns = this.options.getTurns()
    const nodes = buildProcessTreeNodes(turns)
    this.processNodes = nodes
    if (!this.processFocusId || !nodes.some((node) => node.id === this.processFocusId)) {
      this.processFocusId = nodes[nodes.length - 1]?.id
    }
    if (nodes.length === 0) this.processFocusId = undefined
    const content = this.buildZoomContent(nodes, turns, width)
    const header = this.buildZoomHeader(nodes, width)
    const footer = this.buildZoomFooter(width)
    const bodyHeight = Math.max(0, rows - 2)
    this.lastProcessBodyH = Math.max(1, bodyHeight)
    const focusedRange = this.processFocusId === undefined ? undefined : content.ranges.get(this.processFocusId)
    const viewport = computeProcessViewportScroll({
      scroll: this.processScroll,
      bodyHeight,
      lineCount: content.lines.length,
      focusRange: focusedRange,
      revealFocus: this.processRevealFocus,
    })
    this.processScroll = viewport.scroll
    this.processMaxScroll = viewport.maxScroll
    this.processRevealFocus = false
    const lines: string[] = []
    if (rows === 1) {
      lines.push(header)
    } else {
      lines.push(header)
      for (let row = 0; row < bodyHeight; row += 1) {
        lines.push(content.lines[this.processScroll + row] ?? '')
      }
      lines.push(footer)
    }
    while (lines.length < rows) lines.push('')
    return lines.slice(0, rows).map((line) => truncateToWidth(line, width, ''))
  }

  private buildZoomHeader(nodes: readonly ProcessTreeNode[], cols: number): string {
    const focusIndex =
      this.processFocusId === undefined ? -1 : nodes.findIndex((node) => node.id === this.processFocusId)
    const focus = focusIndex >= 0 ? `${focusIndex + 1}/${nodes.length}` : `0/${nodes.length}`
    const running = this.options.isRunning() ? semantic.warning(' ● running') : semantic.muted(' ○ idle')
    return truncateToWidth(
      `${semantic.accentBold('Process Inspector')} ${semantic.muted(`nodes ${focus}`)}${running}`,
      cols,
      '',
    )
  }

  private buildZoomFooter(cols: number): string {
    if (this.processInputMode) return truncateToWidth(this.buildSubagentPromptLine(cols), cols, '')
    const focusedSubagent = this.focusedSubagentRecord()
    if (focusedSubagent !== undefined && this.processInterruptConfirm) {
      return this.buildSubagentInterruptLine(focusedSubagent, cols)
    }
    if (this.toast !== '') return truncateToWidth(`${theme.amber}${this.toast}${RESET}`, cols, '')
    if (focusedSubagent !== undefined) {
      return firstFitting(cols, subagentActionHints(focusedSubagent, this.canPromptFocusedSubagent(focusedSubagent)))
    }
    const text = this.options.isRunning()
      ? '↑↓/jk move · Space/Enter expand · e/c all · PgUp/PgDn scroll · Ctrl+C cancel · f drawer · Esc close'
      : '↑↓/jk move · Space/Enter expand · e/c all · PgUp/PgDn scroll · f drawer · Esc close'
    return truncateToWidth(semantic.muted(text), cols, '')
  }

  private buildZoomContent(
    nodes: readonly ProcessTreeNode[],
    turns: readonly ProcessTurnRecord[],
    cols: number,
  ): { lines: string[]; ranges: Map<string, { start: number; end: number }> } {
    const lines: string[] = []
    const ranges = new Map<string, { start: number; end: number }>()
    if (nodes.length === 0) {
      lines.push(semantic.muted('暂无过程记录 · Run a turn to see process details.'))
      return { lines, ranges }
    }

    let previousTurnIndex = -1
    for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
      const turn = turns[turnIndex]
      if (turn === undefined) continue
      const turnNodes = nodes.filter((node) => node.turnIndex === turnIndex)
      if (turnIndex !== previousTurnIndex && previousTurnIndex >= 0) lines.push('')
      previousTurnIndex = turnIndex
      const user = turn.userText.trim()
      lines.push(
        `${semantic.accentBold(`Turn ${turnIndex + 1}`)} ${semantic.muted(inlineProcessText(turn.turnId))} · ${inlineProcessText(turn.status)}${user === '' ? '' : ` · ${inlineProcessText(user)}`}`,
      )
      for (const notice of turn.notices ?? []) {
        lines.push(semantic.muted(`  ${inlineProcessText(notice)}`))
      }
      if (turnNodes.length === 0) {
        lines.push(semantic.muted('  (no process nodes)'))
        continue
      }
      for (const node of turnNodes) this.appendZoomNode(lines, ranges, node, cols)
    }
    return { lines, ranges }
  }

  private appendZoomNode(
    lines: string[],
    ranges: Map<string, { start: number; end: number }>,
    node: ProcessTreeNode,
    cols: number,
  ): void {
    const start = lines.length
    const focused = node.id === this.processFocusId
    const expanded = this.processExpanded.has(node.id)
    const disclosure = expanded ? '▾' : '▸'
    let state: string
    if (node.kind === 'tool' && node.tool !== undefined) {
      state = toolState(node.tool).styled
    } else if (node.kind === 'subagent') {
      state = subagentNodeState(node).styled
    } else if (node.kind === 'thinking') {
      state = semantic.accent('●')
    } else {
      state = semantic.accent('•')
    }
    const marker = focused ? semantic.accentBold('›') : ' '
    const title = truncateToWidth(sanitizeProcessText(processTreeNodeTitle(node)), Math.max(1, cols - 8), '')
    lines.push(`${marker} ${disclosure} ${state} ${focused ? semantic.bold(title) : title}`)

    if (expanded) this.appendZoomNodeDetails(lines, node, cols)
    ranges.set(node.id, { start, end: Math.max(start, lines.length - 1) })
  }

  private appendZoomNodeDetails(lines: string[], node: ProcessTreeNode, cols: number): void {
    if (node.kind === 'thinking') {
      lines.push(semantic.muted('    thinking:'))
      appendWrappedText(lines, node.thinkingText ?? '', cols)
      return
    }
    if (node.kind === 'assistant') {
      lines.push(semantic.muted('    assistant:'))
      appendWrappedText(lines, node.assistantText ?? '', cols)
      return
    }
    if (node.kind === 'subagent') {
      this.appendZoomSubagentDetails(lines, node, cols)
      return
    }
    const tool = node.tool
    if (tool === undefined) return
    const state = toolState(tool)
    lines.push(`${semantic.muted('    status:')} ${state.styled}`)
    appendField(
      lines,
      'argumentsJson:',
      tool.argumentsJson === undefined || tool.argumentsJson.trim() === '' ? '(未记录)' : tool.argumentsJson,
      cols,
    )
    appendField(lines, 'summary:', tool.summary, cols)
    if (tool.error !== undefined) appendField(lines, 'error:', tool.error, cols)
    if (tool.diffs !== undefined && tool.diffs.length > 0) {
      lines.push(semantic.muted('    diff:'))
      const diffWidth = Math.max(1, cols - 4)
      for (const line of formatFullDiffLines(tool.diffs, diffWidth)) {
        lines.push(`    ${singleLineText(line)}`)
      }
    }
  }

  private appendZoomSubagentDetails(lines: string[], node: ProcessTreeNode, cols: number): void {
    const activity = node.subagent
    if (activity === undefined) return
    const state = subagentNodeState(node)
    lines.push(`${semantic.muted('    status:')} ${state.styled}`)
    const meta: string[] = [`depth ${activity.depth}`]
    if (activity.label !== undefined) meta.push(`label ${inlineProcessText(activity.label)}`)
    lines.push(semantic.muted(`    ${meta.join(' · ')}`))
    if (activity.text !== '') {
      lines.push(semantic.muted('    output:'))
      appendWrappedText(lines, activity.text, cols)
    }
    if (activity.thinking !== undefined && activity.thinking !== '') {
      lines.push(semantic.muted('    thinking:'))
      appendWrappedText(lines, activity.thinking, cols)
    }
    if (activity.tools.length > 0) {
      lines.push(semantic.muted('    tools:'))
      for (const tool of activity.tools) {
        const target = classifyToolActivity(tool.name, tool.argumentsJson).target
        const icon = tool.finished === false
          ? semantic.warning('◌')
          : tool.ok ? semantic.success('✓') : semantic.error('✗')
        const label = `${tool.name}${target === undefined ? '' : ` · ${inlineProcessText(target)}`}`
        lines.push(`    ${icon} ${truncateToWidth(label, Math.max(1, cols - 10), '')}`)
      }
    }
    if (activity.closingText !== undefined) {
      lines.push(semantic.muted('    closing:'))
      appendWrappedText(lines, activity.closingText, cols)
    }
  }

  render(width: number): readonly string[] {
    const w = countVisible(width)
    const rows = countVisible(this.options.getRows())
    const height = rows
    const cache = this.cache
    if (
      !this.dirty &&
      cache &&
      cache.width === w &&
      cache.height === height &&
      cache.focused === this.focused &&
      cache.zoomed === this.zoomed
    ) {
      return cache.lines
    }
    this.dirty = false
    this.bodyLines = this.buildBodyLines(w, height)
    const lines = this.box.render(w)
    this.cache = { width: w, height, zoomed: this.zoomed, focused: this.focused, lines }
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
    if (event.type === 'click' && event.button === 'left' && event.y === 0) {
      const hit = this.headerHits.close
      if (hit !== null && event.x >= hit.start && event.x <= hit.end) {
        this.options.onRequestClose()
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
      this.showToast('已取消中断')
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
    const isEnter = key === '\r' || key === '\n' || matchesKey(data, 'enter') || key === ' '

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
    if (isEnter) {
      const id = this.processFocusId
      if (id) {
        if (this.processExpanded.has(id)) this.processExpanded.delete(id)
        else this.processExpanded.add(id)
        this.processRevealFocus = true
        this.repaint()
      }
      return
    }
    if (key === 'e') {
      for (const n of this.processNodes) this.processExpanded.add(n.id)
      this.processRevealFocus = true
      this.repaint()
      return
    }
    if (key === 'c') {
      this.processExpanded.clear()
      this.processRevealFocus = true
      this.repaint()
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
        () => this.showToast(`已发送至 Subagent ${record.name}`),
        (error: unknown) => this.showToast(`发送失败：${error instanceof Error ? error.message : String(error)}`),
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
      () => this.showToast(`已请求中断 ${record.name}`),
      (error: unknown) => this.showToast(`中断失败：${error instanceof Error ? error.message : String(error)}`),
    )
    this.repaint()
  }

  private buildSubagentPromptLine(width: number): string {
    const record = this.focusedSubagentRecord()
    const name = record?.name ?? 'subagent'
    return truncateToWidth(
      `${theme.accentBold}插话 ${name}${RESET} > ${this.processInputText}▏ Enter 发送 · Esc 取消`,
      width,
      '…',
    )
  }

  private buildSubagentInterruptLine(record: SubagentActivityRecord, width: number): string {
    return truncateToWidth(
      `${theme.amberBold}再次按 x 中断 Subagent ${record.name}${RESET} · Esc 取消`,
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
      requestRender: options.requestRender,
      ...(options.appearance === undefined ? {} : { appearance: options.appearance }),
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
