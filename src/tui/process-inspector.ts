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
import { classifyToolActivity, extractThinkingHeadline } from './activity-wave.js'
import { formatFullDiffLines } from './diff-lines.js'
import type { ProcessStep, ProcessTurnRecord } from './process-store.js'
import { semantic } from './theme.js'
import type { HistoryToolEntry } from '../protocol/types.js'

export interface ProcessInspectorOptions {
  getTurns: () => readonly ProcessTurnRecord[]
  isRunning: () => boolean
  onCancelTurn: () => void
  onClose: () => void
  manageAltScreen?: boolean
}

interface InspectorNode {
  id: string
  turnIndex: number
  stepIndex: number
  kind: ProcessStep['kind']
  thinkingText?: string
  thinkingDurationMs?: number
  tool?: HistoryToolEntry
  assistantText?: string
}

interface NodeRange {
  start: number
  end: number
}

interface ContentLayout {
  lines: string[]
  ranges: Map<string, NodeRange>
}

const ENTER_ALT_SCREEN = '\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h'
const LEAVE_ALT_SCREEN = '\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l'
const ENTER_SHARED_SCREEN = '\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h'
const LEAVE_SHARED_SCREEN = '\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h'
const SGR_MOUSE_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g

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

function singleLineText(text: string): string {
  return sanitize(text).replace(/\n/g, ' ')
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim() !== '')?.trim() ?? ''
}

function formatDuration(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return '0s'
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  return `${(durationMs / 1000).toFixed(durationMs < 10_000 ? 1 : 0)}s`
}

function appendWrappedText(
  lines: string[],
  text: string,
  cols: number,
  indent = '    ',
): void {
  const clean = sanitize(text)
  const wrapWidth = Math.max(1, cols - visibleWidth(indent))
  for (const line of wrapTextWithAnsi(clean, wrapWidth)) lines.push(`${indent}${line}`)
}

function appendField(lines: string[], label: string, text: string, cols: number): void {
  lines.push(semantic.muted(`    ${label}`))
  appendWrappedText(lines, text === '' ? '(empty)' : text, cols)
}

function buildNodes(turns: readonly ProcessTurnRecord[]): InspectorNode[] {
  const nodes: InspectorNode[] = []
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

function toolState(tool: HistoryToolEntry): { label: string; styled: string } {
  if (tool.finished === false) {
    return { label: 'interrupted/pending', styled: semantic.warning('◌ interrupted/pending') }
  }
  if (tool.ok === false) return { label: 'failed', styled: semantic.error('✗ failed') }
  return { label: 'done', styled: semantic.success('✓ done') }
}

function nodeTitle(node: InspectorNode): string {
  if (node.kind === 'thinking') {
    const text = sanitize(node.thinkingText ?? '')
    const headline = extractThinkingHeadline(text) ?? firstLine(text)
    return headline === ''
      ? `Thought · ${formatDuration(node.thinkingDurationMs)}`
      : `Thought · ${formatDuration(node.thinkingDurationMs)} · ${headline}`
  }
  if (node.kind === 'assistant') {
    const text = sanitize(node.assistantText ?? '')
    const preview = firstLine(text)
    return preview === '' ? 'Assistant' : `Assistant · ${preview}`
  }
  const tool = node.tool
  if (tool === undefined) return 'Tool'
  const target = classifyToolActivity(tool.name, tool.argumentsJson).target
  return target === undefined ? inlineText(tool.name) : `${inlineText(tool.name)} · ${inlineText(target)}`
}

export class ProcessInspectorController {
  private readonly terminal: Terminal
  private readonly options: ProcessInspectorOptions
  private readonly expanded = new Set<string>()
  private frameLines: string[] = []
  private nodes: InspectorNode[] = []
  private focusId: string | undefined
  private scroll = 0
  private maxScroll = 0
  private bodyHeight = 1
  private revealFocus = true
  active = false

  constructor(terminal: Terminal, options: ProcessInspectorOptions) {
    this.terminal = terminal
    this.options = options
  }

  get focusedNodeId(): string | undefined {
    return this.focusId
  }

  get expandedNodeIds(): ReadonlySet<string> {
    return this.expanded
  }

  get scrollOffset(): number {
    return this.scroll
  }

  getScreenLines(): readonly string[] {
    return this.frameLines
  }

  open(): void {
    if (this.active) return
    this.active = true
    this.expanded.clear()
    this.scroll = 0
    this.revealFocus = true
    this.nodes = buildNodes(this.options.getTurns())
    this.focusId = this.nodes[this.nodes.length - 1]?.id
    this.terminal.write(this.options.manageAltScreen === false ? ENTER_SHARED_SCREEN : ENTER_ALT_SCREEN)
    this.terminal.start(
      (data) => this.handleInput(data),
      () => this.render(),
    )
    this.render()
  }

  close(): void {
    if (!this.active) return
    this.restoreTerminal()
    this.options.onClose()
  }

  dispose(): void {
    if (!this.active) return
    this.restoreTerminal()
  }

  refresh(): void {
    if (this.active) this.render()
  }

  render(): void {
    if (!this.active) return
    const cols = Math.max(1, Math.floor(this.terminal.columns || 100))
    const rows = Math.max(1, Math.floor(this.terminal.rows || 30))
    const turns = this.options.getTurns()
    const newNodes = buildNodes(turns)
    const previousFocusIndex = this.focusId === undefined
      ? -1
      : this.nodes.findIndex((node) => node.id === this.focusId)
    this.nodes = newNodes

    let focusIndex = this.focusId === undefined
      ? -1
      : newNodes.findIndex((node) => node.id === this.focusId)
    if (focusIndex < 0 && newNodes.length > 0) {
      focusIndex = previousFocusIndex >= 0
        ? Math.min(previousFocusIndex, newNodes.length - 1)
        : newNodes.length - 1
      this.focusId = newNodes[focusIndex]?.id
      this.revealFocus = true
    } else if (newNodes.length === 0) {
      this.focusId = undefined
    }

    const content = this.buildContent(newNodes, turns, cols)
    const header = this.buildHeader(newNodes, cols)
    const footer = this.buildFooter(cols)
    this.bodyHeight = Math.max(0, rows - 2)
    this.maxScroll = Math.max(0, content.lines.length - this.bodyHeight)

    const focusedRange = this.focusId === undefined ? undefined : content.ranges.get(this.focusId)
    if (this.revealFocus && focusedRange !== undefined && this.bodyHeight > 0) {
      if (focusedRange.start < this.scroll) this.scroll = focusedRange.start
      if (focusedRange.start >= this.scroll + this.bodyHeight) {
        this.scroll = focusedRange.start - this.bodyHeight + 1
      }
    }
    this.revealFocus = false
    this.scroll = Math.max(0, Math.min(this.scroll, this.maxScroll))

    const frame: string[] = []
    if (rows === 1) {
      frame.push(header)
    } else {
      frame.push(header)
      for (let row = 0; row < this.bodyHeight; row += 1) {
        frame.push(content.lines[this.scroll + row] ?? '')
      }
      frame.push(footer)
    }
    this.frameLines = frame.slice(0, rows).map((line) => truncateToWidth(line, cols, ''))

    let buffer = '\x1b[?2026h\x1b[H'
    for (let row = 0; row < rows; row += 1) {
      buffer += `\x1b[${row + 1};1H\x1b[2K${this.frameLines[row] ?? ''}`
    }
    buffer += '\x1b[?2026l'
    this.terminal.write(buffer)
  }

  handleInput(data: string): void {
    if (!this.active || data === '' || isKeyRelease(data)) return

    if (data.startsWith('\x1b[<')) {
      const regex = new RegExp(SGR_MOUSE_RE.source, 'g')
      let match: RegExpExecArray | null
      while ((match = regex.exec(data)) !== null) {
        const button = Number(match[1])
        if (button === 64) this.scrollBy(-3)
        else if (button === 65) this.scrollBy(3)
      }
      return
    }

    if (data === '\x03' || matchesKey(data, 'ctrl+c')) {
      if (this.options.isRunning()) {
        this.options.onCancelTurn()
        this.render()
      } else {
        this.close()
      }
      return
    }

    if (
      data === '\x1b'
      || data === '\x14'
      || matchesKey(data, 'escape')
      || matchesKey(data, 'ctrl+t')
    ) {
      this.close()
      return
    }

    const printable = decodePrintableKey(data)
    const key = printable ?? data
    if (key === 'q') {
      this.close()
      return
    }
    if (key === 'j' || data === '\x1b[B' || matchesKey(data, 'down')) {
      this.moveFocus(1)
      return
    }
    if (key === 'k' || data === '\x1b[A' || matchesKey(data, 'up')) {
      this.moveFocus(-1)
      return
    }
    if (key === ' ' || data === ' ' || matchesKey(data, 'space')) {
      this.toggleFocused()
      return
    }
    if (key === '\r' || key === '\n' || matchesKey(data, 'enter')) {
      this.toggleFocused()
      return
    }
    if (key === 'e') {
      for (const node of this.nodes) this.expanded.add(node.id)
      this.revealFocus = true
      this.render()
      return
    }
    if (key === 'c') {
      this.expanded.clear()
      this.revealFocus = true
      this.render()
      return
    }
    if (data === '\x1b[5~' || matchesKey(data, 'pageUp')) {
      this.scrollBy(-Math.max(1, this.bodyHeight - 1))
      return
    }
    if (data === '\x1b[6~' || matchesKey(data, 'pageDown')) {
      this.scrollBy(Math.max(1, this.bodyHeight - 1))
    }
  }

  private restoreTerminal(): void {
    this.active = false
    this.terminal.write(this.options.manageAltScreen === false ? LEAVE_SHARED_SCREEN : LEAVE_ALT_SCREEN)
    this.terminal.stop()
  }

  private moveFocus(delta: number): void {
    if (this.nodes.length === 0) return
    const current = this.focusId === undefined
      ? -1
      : this.nodes.findIndex((node) => node.id === this.focusId)
    const base = current < 0 ? (delta > 0 ? -1 : this.nodes.length) : current
    const next = Math.max(0, Math.min(this.nodes.length - 1, base + delta))
    this.focusId = this.nodes[next]?.id
    this.revealFocus = true
    this.render()
  }

  private toggleFocused(): void {
    const id = this.focusId
    if (id === undefined) return
    if (this.expanded.has(id)) this.expanded.delete(id)
    else this.expanded.add(id)
    this.render()
  }

  private scrollBy(delta: number): void {
    this.scroll = Math.max(0, Math.min(this.maxScroll, this.scroll + delta))
    this.revealFocus = false
    this.render()
  }

  private buildHeader(nodes: readonly InspectorNode[], cols: number): string {
    const focusIndex = this.focusId === undefined
      ? -1
      : nodes.findIndex((node) => node.id === this.focusId)
    const focus = focusIndex >= 0 ? `${focusIndex + 1}/${nodes.length}` : `0/${nodes.length}`
    const running = this.options.isRunning() ? semantic.warning(' ● running') : semantic.muted(' ○ idle')
    return truncateToWidth(
      `${semantic.accentBold('Process Inspector')} ${semantic.muted(`nodes ${focus}`)}${running}`,
      cols,
      '',
    )
  }

  private buildFooter(cols: number): string {
    const text = this.options.isRunning()
      ? '↑↓/jk move · Space/Enter expand · e/c all · PgUp/PgDn scroll · Ctrl+C cancel · Esc/Ctrl+T/q back'
      : '↑↓/jk move · Space/Enter expand · e/c all · PgUp/PgDn scroll · Ctrl+C/Esc/Ctrl+T/q back'
    return truncateToWidth(semantic.muted(text), cols, '')
  }

  private buildContent(
    nodes: readonly InspectorNode[],
    turns: readonly ProcessTurnRecord[],
    cols: number,
  ): ContentLayout {
    const lines: string[] = []
    const ranges = new Map<string, NodeRange>()
    if (nodes.length === 0) {
      lines.push(semantic.muted('暂无过程记录 · Run a turn, then press Ctrl+T again.'))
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
        `${semantic.accentBold(`Turn ${turnIndex + 1}`)} ${semantic.muted(inlineText(turn.turnId))} · ${inlineText(turn.status)}${user === '' ? '' : ` · ${inlineText(user)}`}`,
      )
      if (turnNodes.length === 0) {
        lines.push(semantic.muted('  (no process nodes)'))
        continue
      }
      for (const node of turnNodes) this.appendNode(lines, ranges, node, cols)
    }
    return { lines, ranges }
  }

  private appendNode(
    lines: string[],
    ranges: Map<string, NodeRange>,
    node: InspectorNode,
    cols: number,
  ): void {
    const start = lines.length
    const focused = node.id === this.focusId
    const expanded = this.expanded.has(node.id)
    const disclosure = expanded ? '▾' : '▸'
    let state: string
    if (node.kind === 'tool' && node.tool !== undefined) {
      state = toolState(node.tool).styled
    } else if (node.kind === 'thinking') {
      state = semantic.accent('●')
    } else {
      state = semantic.accent('•')
    }
    const marker = focused ? semantic.accentBold('›') : ' '
    const title = truncateToWidth(sanitize(nodeTitle(node)), Math.max(1, cols - 8), '')
    lines.push(`${marker} ${disclosure} ${state} ${focused ? semantic.bold(title) : title}`)

    if (expanded) this.appendNodeDetails(lines, node, cols)
    ranges.set(node.id, { start, end: Math.max(start, lines.length - 1) })
  }

  private appendNodeDetails(lines: string[], node: InspectorNode, cols: number): void {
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
    const tool = node.tool
    if (tool === undefined) return
    const state = toolState(tool)
    lines.push(`${semantic.muted('    status:')} ${state.styled}`)
    appendField(lines, 'argumentsJson:', tool.argumentsJson === undefined || tool.argumentsJson.trim() === '' ? '(未记录)' : tool.argumentsJson, cols)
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
}
