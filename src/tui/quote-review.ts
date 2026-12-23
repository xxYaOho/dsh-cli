import {
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Terminal,
} from '@earendil-works/pi-tui'
import type { QuoteHistoryMessage, QuoteItem, QuoteStore } from './quote-store.js'

const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'

const fg256 = (n: number) => `\x1b[38;5;${n}m`
const bg256 = (n: number) => `\x1b[48;5;${n}m`
const fgHex = (hex: string) => {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `\x1b[38;2;${r};${g};${b}m`
}
const bgHex = (hex: string) => {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `\x1b[48;2;${r};${g};${b}m`
}

const theme = {
  border: fg256(240),
  borderFocus: fgHex('#60a5fa'),
  muted: fg256(245),
  subtle: fg256(242),
  accent: fgHex('#38bdf8'),
  accentBold: BOLD + fgHex('#38bdf8'),
  userPrompt: BOLD + fgHex('#60a5fa'),
  green: fgHex('#4ade80'),
  amber: fgHex('#fbbf24'),
  red: fgHex('#f87171'),
  selBg: bgHex('#1e3a5f') + fgHex('#e0f2fe'),
  quoteBg: bgHex('#2d2a1e') + fgHex('#fde68a'),
  quoteActiveBg: bgHex('#423819') + BOLD + fgHex('#fef08a'),
  cardBg: bgHex('#1f2430'),
  cardEditBg: bgHex('#243044'),
  cursorLineBg: bgHex('#1a1f29'),
}

export interface QuoteReviewOptions {
  history: readonly QuoteHistoryMessage[]
  onBack?: (remaining: number) => void
  onSend?: (items: QuoteItem[]) => void
}

interface LeftVisualLine {
  text: string
  role: 'user' | 'assistant' | 'sep'
  isHeading?: boolean
}

interface RightVisualLine {
  text: string
  cardIdx: number
}

interface Selection {
  startRow: number
  startCol: number
  endRow: number
  endCol: number
}

interface ReviewLayout {
  cols: number
  rows: number
  isHorizontal: boolean
  leftW: number
  rightW: number
  leftBodyH: number
  rightBodyH: number
  leftBodyTop: number
  rightBodyTop: number
  rightLeftCol: number
  cardRanges: { startRow: number; endRow: number }[]
  rightLines: RightVisualLine[]
}

const SGR_MOUSE_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g

export function isQuoteTriggerKey(data: string): boolean {
  if (data === '\x0c') return true
  const match = /^\x1b\[108;(\d+)(?::\d+)?u$/.exec(data)
  if (!match) return false
  const modifier = Number.parseInt(match[1] ?? '', 10) - 1
  if (!Number.isFinite(modifier) || modifier < 0) return false
  return (modifier & 4) !== 0 || (modifier & 8) !== 0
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

function truncateVisible(str: string, maxW: number, ellipsis = '…'): string {
  if (maxW <= 0) return ''
  if (visibleWidth(str) <= maxW) return str
  return truncateToWidth(str, maxW, ellipsis)
}

function padRight(str: string, width: number): string {
  if (width <= 0) return ''
  const truncated = visibleWidth(str) > width ? truncateToWidth(str, width, '') : str
  const pad = Math.max(0, width - visibleWidth(truncated))
  return truncated + ' '.repeat(pad)
}

function sliceByVisualCols(plain: string, startCol: number, endCol: number): string {
  let out = ''
  let col = 0
  for (const ch of plain) {
    const cw = charWidth(ch)
    const chStart = col
    const chEnd = col + cw
    if (chEnd > startCol && chStart < endCol) out += ch
    col = chEnd
  }
  return out
}

function normalizeSelection(sel: Selection | null): Selection | null {
  if (!sel) return null
  if (sel.startRow < sel.endRow || (sel.startRow === sel.endRow && sel.startCol <= sel.endCol)) {
    return sel
  }
  return {
    startRow: sel.endRow,
    startCol: sel.endCol,
    endRow: sel.startRow,
    endCol: sel.startCol,
  }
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
        const wrapped = wrapPlain(clean, contentWidth)
        for (const w of wrapped) {
          lines.push({ text: w, role: 'assistant', isHeading })
        }
      }
    }
  })
  return { lines, lastAssistantStartRow }
}

export class QuoteReviewController {
  private readonly terminal: Terminal
  private readonly store: QuoteStore
  private readonly history: readonly QuoteHistoryMessage[]
  private readonly options: QuoteReviewOptions

  active = false
  focus: 'left' | 'right' = 'left'
  leftScroll = 0
  leftCursorRow = 0
  rightScroll = 0
  activeCardIdx = 0
  editingCard = false
  selection: Selection | null = null
  dragging = false
  kbdSelectAnchor: number | null = null
  clearConfirm = false
  toast = ''

  private leftVisualLines: LeftVisualLine[] = []
  private layout: ReviewLayout | null = null
  private frameLines: string[] = []
  private toastTimer: ReturnType<typeof setTimeout> | null = null
  private clearConfirmTimer: ReturnType<typeof setTimeout> | null = null

  constructor(terminal: Terminal, store: QuoteStore, options: QuoteReviewOptions) {
    this.terminal = terminal
    this.store = store
    this.options = options
    this.history = options.history
  }

  getScreenLines(): string[] {
    return this.frameLines
  }

  open(): void {
    if (this.active) return
    this.active = true
    this.focus = 'left'
    this.leftScroll = 0
    this.leftCursorRow = 0
    this.rightScroll = 0
    this.activeCardIdx = 0
    this.editingCard = false
    this.selection = null
    this.dragging = false
    this.kbdSelectAnchor = null
    this.clearConfirm = false
    this.toast = ''
    this.clearTimers()

    this.terminal.write('\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h')
    this.terminal.start(
      (data) => this.handleInput(data),
      () => this.render(),
    )
    this.positionOnLastAssistant()
    this.render()
  }

  dispose(): void {
    this.clearTimers()
    if (!this.active) return
    this.active = false
    this.editingCard = false
    this.dragging = false
    this.terminal.write('\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l')
    this.terminal.stop()
  }

  private finish(kind: 'back' | 'send', items?: QuoteItem[]): void {
    if (!this.active) return
    this.active = false
    this.editingCard = false
    this.dragging = false
    this.clearTimers()
    this.terminal.write('\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l')
    this.terminal.stop()
    if (kind === 'send' && items) {
      this.options.onSend?.(items)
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

  private computeDims(): Omit<
    ReviewLayout,
    'cardRanges' | 'rightLines'
  > {
    const cols = Math.max(1, this.terminal.columns || 100)
    const rows = Math.max(1, this.terminal.rows || 30)
    const isHorizontal = cols >= 100
    let leftW: number
    let rightW: number
    let leftBodyH: number
    let rightBodyH: number
    if (isHorizontal) {
      leftW = Math.floor((cols - 1) * 0.62)
      rightW = cols - 1 - leftW
      leftBodyH = Math.max(1, rows - 3)
      rightBodyH = Math.max(1, rows - 6)
    } else {
      leftW = cols
      rightW = cols
      leftBodyH = Math.max(1, Math.floor((rows - 5) * 0.58))
      rightBodyH = Math.max(1, rows - 5 - leftBodyH)
    }
    return {
      cols,
      rows,
      isHorizontal,
      leftW,
      rightW,
      leftBodyH,
      rightBodyH,
      leftBodyTop: 2,
      rightBodyTop: isHorizontal ? 2 : 2 + leftBodyH + 1,
      rightLeftCol: isHorizontal ? leftW + 1 : 0,
    }
  }

  private positionOnLastAssistant(): void {
    const dims = this.computeDims()
    const leftContentW = Math.max(1, dims.leftW - 2)
    const { lines, lastAssistantStartRow } = buildLeftVisualLines(this.history, leftContentW)
    this.leftVisualLines = lines
    this.leftScroll = Math.max(0, lastAssistantStartRow - 1)
    this.leftCursorRow = lastAssistantStartRow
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

  private extractSelectedText(): string {
    const sel = normalizeSelection(this.selection)
    if (!sel) {
      const line = this.leftVisualLines[this.leftCursorRow]
      if (!line || !line.text.trim()) return ''
      return line.text.replace(/^❯\s*/, '').trim()
    }
    const parts: string[] = []
    for (let r = sel.startRow; r <= sel.endRow; r++) {
      const line = this.leftVisualLines[r]
      if (!line) continue
      if (sel.startRow === sel.endRow) {
        parts.push(sliceByVisualCols(line.text, sel.startCol, sel.endCol))
      } else if (r === sel.startRow) {
        parts.push(sliceByVisualCols(line.text, sel.startCol, 9999))
      } else if (r === sel.endRow) {
        parts.push(sliceByVisualCols(line.text, 0, sel.endCol))
      } else {
        parts.push(line.text)
      }
    }
    return parts.join('\n').replace(/^❯\s*/, '').trim()
  }

  private addQuoteFromLeft(): void {
    const quoteText = this.extractSelectedText()
    if (!quoteText) {
      this.showToast('请先选中或定位到有文字的行，再按 Ctrl+L')
      this.render()
      return
    }
    const item = this.store.add(quoteText)
    this.activeCardIdx = this.store.size - 1
    this.focus = 'right'
    this.editingCard = true
    this.selection = null
    this.kbdSelectAnchor = null
    this.showToast(`已添加引用 #${item.id}，直接输入评论`)
    this.render()
  }

  private syncLeftToActiveCard(): void {
    const q = this.store.items[this.activeCardIdx]
    if (!q || !this.layout) return
    const anchors = this.findQuoteAnchors(this.leftVisualLines)
    const info = anchors.get(q.id)
    if (!info) return
    const h = this.layout.leftBodyH
    if (info.row < this.leftScroll || info.row >= this.leftScroll + h) {
      this.leftScroll = Math.max(0, info.row - Math.floor(h / 3))
    }
    this.leftCursorRow = info.row
  }

  private sendQuotes(mode: 'selected' | 'all'): void {
    const items = mode === 'all' ? this.store.takeAll() : this.store.takeSelected()
    if (items.length === 0) {
      this.showToast(mode === 'all' ? '没有引用卡可发送' : '没有已勾选的引用卡可发送')
      this.render()
      return
    }
    this.activeCardIdx = Math.max(0, Math.min(this.activeCardIdx, this.store.size - 1))
    this.finish('send', items)
  }

  private renderLeftLine(
    line: LeftVisualLine,
    rowIdx: number,
    width: number,
    normSel: Selection | null,
    anchors: Map<number, { row: number; needle: string }>,
    activeQuoteId: number | null,
  ): string {
    const plain = line.text
    if (normSel && rowIdx >= normSel.startRow && rowIdx <= normSel.endRow) {
      const sCol = rowIdx === normSel.startRow ? normSel.startCol : 0
      const eCol = rowIdx === normSel.endRow ? normSel.endCol : visibleWidth(plain)
      let out = ''
      let col = 0
      for (const ch of plain) {
        const cw = charWidth(ch)
        const inSel = col + cw > sCol && col < eCol
        out += inSel ? `${theme.selBg}${ch}${RESET}` : ch
        col += cw
      }
      return padRight(out, width)
    }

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
        ? `${theme.amber}${BOLD}[#${matchedQuote.id}]${RESET} `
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
      if (plain.startsWith('❯ ')) {
        styled = `${theme.userPrompt}❯ ${RESET}${BOLD}${plain.slice(2)}${RESET}`
      } else {
        styled = `${BOLD}${plain}${RESET}`
      }
    } else if (line.isHeading) {
      styled = `${theme.accentBold}${plain}${RESET}`
    }
    if (this.focus === 'left' && rowIdx === this.leftCursorRow) {
      return `${theme.cursorLineBg}${padRight(styled, width)}${RESET}`
    }
    return padRight(styled, width)
  }

  private buildRightCardLines(width: number): { lines: RightVisualLine[]; cardRanges: { startRow: number; endRow: number }[] } {
    const lines: RightVisualLine[] = []
    if (this.store.size === 0) {
      lines.push({ text: '', cardIdx: -1 })
      lines.push({ text: `${theme.muted}  还没有引用卡${RESET}`, cardIdx: -1 })
      lines.push({ text: '', cardIdx: -1 })
      lines.push({ text: `${theme.subtle}  1. 在左栏拖选或 ↑↓ 定位文本${RESET}`, cardIdx: -1 })
      lines.push({ text: `${theme.subtle}  2. 按 Ctrl+L 添加到右侧引用卡${RESET}`, cardIdx: -1 })
      lines.push({ text: `${theme.subtle}  3. 写完评论后按 s / a 发送${RESET}`, cardIdx: -1 })
      return { lines, cardRanges: [] }
    }
    const cardRanges: { startRow: number; endRow: number }[] = []
    const innerW = Math.max(4, width - 3)

    this.store.items.forEach((q, idx) => {
      const startRow = lines.length
      const isActive = idx === this.activeCardIdx && this.focus === 'right'
      const isEditing = isActive && this.editingCard
      const bg = isEditing ? theme.cardEditBg : isActive ? theme.cardBg : ''

      const check = q.selected ? `${theme.green}[✓]${RESET}` : `${theme.muted}[ ]${RESET}`
      const idLabel = isActive ? `${theme.amber}${BOLD}#${q.id}${RESET}` : `${theme.amber}#${q.id}${RESET}`
      const editTag = isEditing ? ` ${theme.accent}编辑中${RESET}` : ''
      const headerLeft = `${check} ${idLabel}${editTag} `
      const dashLen = Math.max(0, width - visibleWidth(headerLeft) - 1)
      const headerBorder = isActive ? theme.borderFocus : theme.border
      lines.push({
        text: `${headerLeft}${headerBorder}${'─'.repeat(dashLen)}${RESET}`,
        cardIdx: idx,
      })

      const quoteOneLine = q.quoteText.replace(/\s+/g, ' ').trim()
      const qWrapped = wrapPlain(quoteOneLine, Math.max(1, innerW - 2))
      const qShown = qWrapped.slice(0, 2)
      if (qWrapped.length > 2) {
        qShown[1] = truncateVisible(qShown[1] ?? '', Math.max(1, innerW - 3), '…')
      }
      for (const ql of qShown) {
        lines.push({
          text: `${bg} ${theme.green}▌${RESET}${bg} ${theme.muted}${padRight(ql, Math.max(1, innerW - 2))}${RESET}`,
          cardIdx: idx,
        })
      }

      const commentText = q.comment
      if (!commentText && !isEditing) {
        lines.push({
          text: `${bg}   ${theme.subtle}(按 Enter 输入评论...)${RESET}`,
          cardIdx: idx,
        })
      } else {
        const display = isEditing ? `${commentText}█` : commentText
        const cWrapped = wrapPlain(display, Math.max(1, innerW - 2))
        for (const cl of cWrapped) {
          const lineStr = isEditing ? `${theme.accent}${cl}${RESET}` : cl
          lines.push({
            text: `${bg}   ${padRight(lineStr, Math.max(1, innerW - 2))}${RESET}`,
            cardIdx: idx,
          })
        }
      }

      lines.push({ text: '', cardIdx: idx })
      cardRanges.push({ startRow, endRow: lines.length - 1 })
    })

    return { lines, cardRanges }
  }

  render(): void {
    if (!this.active) return
    const dims = this.computeDims()
    const { cols, rows, isHorizontal, leftW, rightW, leftBodyH, rightBodyH } = dims
    const leftContentW = Math.max(1, leftW - 2)

    const { lines: leftLines } = buildLeftVisualLines(this.history, leftContentW)
    this.leftVisualLines = leftLines

    this.leftCursorRow = Math.max(0, Math.min(this.leftCursorRow, Math.max(0, leftLines.length - 1)))
    const maxLeftScroll = Math.max(0, leftLines.length - leftBodyH)
    this.leftScroll = Math.max(0, Math.min(this.leftScroll, maxLeftScroll))

    if (this.store.size === 0) {
      this.activeCardIdx = 0
      this.editingCard = false
      this.clearConfirm = false
    } else {
      this.activeCardIdx = Math.max(0, Math.min(this.activeCardIdx, this.store.size - 1))
    }

    const anchors = this.findQuoteAnchors(leftLines)
    const activeQuoteId = this.store.items[this.activeCardIdx]?.id ?? null
    const normSel = normalizeSelection(this.selection)

    const { lines: rightLines, cardRanges } = this.buildRightCardLines(Math.max(4, rightW - 2))
    if (cardRanges[this.activeCardIdx]) {
      const r = cardRanges[this.activeCardIdx]
      if (r && r.startRow < this.rightScroll) this.rightScroll = r.startRow
      if (r && r.endRow >= this.rightScroll + rightBodyH) {
        this.rightScroll = Math.max(0, r.endRow - rightBodyH + 1)
      }
    }
    const maxRightScroll = Math.max(0, rightLines.length - rightBodyH)
    this.rightScroll = Math.max(0, Math.min(this.rightScroll, maxRightScroll))

    this.layout = {
      ...dims,
      cardRanges,
      rightLines,
    }

    const selectedCount = this.store.selectedCount
    const totalCount = this.store.size
    const unselectedCount = totalCount - selectedCount

    const leftTitle =
      this.focus === 'left'
        ? `${theme.accentBold}● 主内容区${RESET} ${theme.muted}(会话历史 · 拖选后按 Ctrl+L 引用)${RESET}`
        : `${theme.muted}○ 主内容区 (Tab 切回浏览)${RESET}`

    const rightTitle =
      this.focus === 'right'
        ? `${theme.accentBold}● 引用卡${RESET} ${theme.muted}(${selectedCount}/${totalCount} 已选)${RESET}`
        : `${theme.muted}○ 引用卡 (${selectedCount}/${totalCount} 已选)${RESET}`

    let footerLine1 = ''
    let footerLine2 = ''
    if (this.editingCard) {
      footerLine1 = `${theme.accent}[Enter]${RESET} 完成评论  ${theme.muted}[Esc] 退出编辑${RESET}`
      footerLine2 = `${theme.subtle}正在编辑引用卡 #${activeQuoteId}${RESET}`
    } else if (this.clearConfirm) {
      footerLine1 = `${theme.red}${BOLD}确认清理？${RESET} ${theme.amber}[x]${RESET} 全清(${totalCount}) ${unselectedCount > 0 ? `· ${theme.accent}[u]${RESET} 清未选(${unselectedCount})` : ''}`
      footerLine2 = `${theme.muted}按 Esc 取消${RESET}`
    } else {
      const selLabel =
        selectedCount > 0
          ? `${theme.green}${BOLD}[s] select (${selectedCount})${RESET}`
          : `${theme.subtle}[s] select (0)${RESET}`
      const allLabel =
        totalCount > 0
          ? `${theme.accent}${BOLD}[a] send all (${totalCount})${RESET}`
          : `${theme.subtle}[a] send all (0)${RESET}`
      footerLine1 = `${selLabel} ${theme.muted}·${RESET} ${allLabel}`
      footerLine2 = `${theme.muted}[Space]勾选 [Enter]改 [d]删 [x]清理 [Esc]返回${RESET}`
    }

    const screenRows: string[] = []
    const sep = `${theme.border}│${RESET}`

    if (isHorizontal) {
      screenRows.push(` ${padRight(leftTitle, leftW - 1)}${sep} ${padRight(rightTitle, rightW - 1)}`)
      screenRows.push(
        `${this.focus === 'left' ? theme.borderFocus : theme.border}${'─'.repeat(leftW)}${RESET}${theme.border}┼${RESET}${this.focus === 'right' ? theme.borderFocus : theme.border}${'─'.repeat(rightW)}${RESET}`,
      )

      for (let y = 0; y < leftBodyH; y++) {
        const lIdx = this.leftScroll + y
        const lStr =
          lIdx < leftLines.length
            ? ` ${this.renderLeftLine(leftLines[lIdx]!, lIdx, leftContentW, normSel, anchors, activeQuoteId)} `
            : ' '.repeat(leftW)

        let rStr = ' '.repeat(rightW)
        if (y < rightBodyH) {
          const rIdx = this.rightScroll + y
          if (rIdx < rightLines.length) {
            rStr = ` ${padRight(rightLines[rIdx]!.text, Math.max(0, rightW - 2))} `
          }
        } else if (y === rightBodyH) {
          rStr = `${theme.border}${'─'.repeat(rightW)}${RESET}`
        } else if (y === rightBodyH + 1) {
          rStr = ` ${padRight(footerLine1, Math.max(0, rightW - 2))} `
        } else if (y === rightBodyH + 2) {
          rStr = ` ${padRight(footerLine2, Math.max(0, rightW - 2))} `
        }

        screenRows.push(`${lStr}${sep}${rStr}`)
      }

      const statusMsg = this.toast
        ? `${theme.amber}${this.toast}${RESET}`
        : `${theme.muted}Split Review (${cols}×${rows}) · ${theme.accent}Ctrl+L${theme.muted} 引用选区 · ${theme.accent}Tab${theme.muted} 切栏 · ${theme.accent}v${theme.muted} 键盘行选 · ${theme.accent}Esc${theme.muted} 暂退主屏${RESET}`
      screenRows.push(` ${padRight(statusMsg, Math.max(0, cols - 2))} `)
    } else {
      screenRows.push(` ${padRight(leftTitle, Math.max(0, cols - 2))} `)
      screenRows.push(`${this.focus === 'left' ? theme.borderFocus : theme.border}${'─'.repeat(cols)}${RESET}`)
      for (let y = 0; y < leftBodyH; y++) {
        const lIdx = this.leftScroll + y
        const lStr =
          lIdx < leftLines.length
            ? ` ${this.renderLeftLine(leftLines[lIdx]!, lIdx, leftContentW, normSel, anchors, activeQuoteId)} `
            : ' '.repeat(cols)
        screenRows.push(lStr)
      }
      screenRows.push(
        `${this.focus === 'right' ? theme.borderFocus : theme.border}${'─'.repeat(2)}${RESET} ${padRight(rightTitle, Math.max(0, cols - 4))} `,
      )
      for (let y = 0; y < rightBodyH; y++) {
        const rIdx = this.rightScroll + y
        const rStr =
          rIdx < rightLines.length
            ? ` ${padRight(rightLines[rIdx]!.text, Math.max(0, cols - 2))} `
            : ' '.repeat(cols)
        screenRows.push(rStr)
      }
      screenRows.push(`${theme.border}${'─'.repeat(cols)}${RESET}`)
      screenRows.push(
        ` ${padRight(footerLine1 + '  ' + (this.toast ? theme.amber + this.toast + RESET : ''), Math.max(0, cols - 2))} `,
      )
    }

    const frame: string[] = []
    for (let i = 0; i < rows; i++) {
      frame.push(truncateToWidth(screenRows[i] ?? '', cols, ''))
    }
    this.frameLines = frame

    let buf = '\x1b[?2026h\x1b[H'
    for (let i = 0; i < rows; i++) {
      buf += `\x1b[${i + 1};1H\x1b[2K${frame[i] ?? ''}`
    }
    buf += '\x1b[?2026l'
    this.terminal.write(buf)
  }

  handleInput(data: string): void {
    if (!this.active || isKeyRelease(data)) return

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
        this.editingCard = false
        this.render()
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
        this.showToast(`已清空全部 ${count} 条引用卡`)
        this.render()
        return
      }
      if (decoded === 'u' || decoded === 'U') {
        const removed = this.store.clearUnselected()
        this.cancelClearConfirm()
        this.activeCardIdx = Math.max(0, Math.min(this.activeCardIdx, this.store.size - 1))
        this.showToast(`已清理 ${removed} 条未勾选卡片`)
        this.render()
        return
      }
      this.cancelClearConfirm()
      this.showToast('已取消清理')
      this.render()
      return
    }

    if (isQuoteTriggerKey(data)) {
      this.addQuoteFromLeft()
      return
    }

    if (data === '\t' || matchesKey(data, 'tab')) {
      this.focus = this.focus === 'left' ? 'right' : 'left'
      if (this.focus === 'right') this.syncLeftToActiveCard()
      this.render()
      return
    }

    if (data === '\x1b' || matchesKey(data, 'escape')) {
      if (this.selection || this.kbdSelectAnchor !== null) {
        this.selection = null
        this.kbdSelectAnchor = null
        this.render()
        return
      }
      this.finish('back')
      return
    }

    const printable = decodePrintableKey(data)
    const key = printable ?? data

    if (key === 's' && this.focus === 'right') {
      this.sendQuotes('selected')
      return
    }
    if (key === 'a' && this.focus === 'right') {
      this.sendQuotes('all')
      return
    }

    if (this.focus === 'left') {
      if (key === '\x1b[A' || matchesKey(data, 'up') || key === 'k') {
        this.leftCursorRow = Math.max(0, this.leftCursorRow - 1)
        if (this.leftCursorRow < this.leftScroll) this.leftScroll = this.leftCursorRow
        if (this.kbdSelectAnchor !== null) {
          this.selection = {
            startRow: this.kbdSelectAnchor,
            startCol: 0,
            endRow: this.leftCursorRow,
            endCol: 9999,
          }
        }
        this.render()
        return
      }
      if (key === '\x1b[B' || matchesKey(data, 'down') || key === 'j') {
        this.leftCursorRow = Math.min(
          Math.max(0, this.leftVisualLines.length - 1),
          this.leftCursorRow + 1,
        )
        if (this.layout && this.leftCursorRow >= this.leftScroll + this.layout.leftBodyH) {
          this.leftScroll = this.leftCursorRow - this.layout.leftBodyH + 1
        }
        if (this.kbdSelectAnchor !== null) {
          this.selection = {
            startRow: this.kbdSelectAnchor,
            startCol: 0,
            endRow: this.leftCursorRow,
            endCol: 9999,
          }
        }
        this.render()
        return
      }
      if (key === 'v') {
        if (this.kbdSelectAnchor === null) {
          this.kbdSelectAnchor = this.leftCursorRow
          this.selection = {
            startRow: this.leftCursorRow,
            startCol: 0,
            endRow: this.leftCursorRow,
            endCol: 9999,
          }
          this.showToast('行选区已开启 · ↑↓ 扩展范围 · 按 Ctrl+L 引用')
        } else {
          this.kbdSelectAnchor = null
          this.selection = null
        }
        this.render()
        return
      }
      return
    }

    if (key === '\x1b[A' || matchesKey(data, 'up') || key === 'k') {
      if (this.store.size > 0) {
        this.activeCardIdx = Math.max(0, this.activeCardIdx - 1)
        this.syncLeftToActiveCard()
        this.render()
      }
      return
    }
    if (key === '\x1b[B' || matchesKey(data, 'down') || key === 'j') {
      if (this.store.size > 0) {
        this.activeCardIdx = Math.min(this.store.size - 1, this.activeCardIdx + 1)
        this.syncLeftToActiveCard()
        this.render()
      }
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
    if (key === '\r' || key === '\n' || matchesKey(data, 'enter') || key === 'i') {
      if (this.store.items[this.activeCardIdx]) {
        this.editingCard = true
        this.render()
      }
      return
    }
    if (key === 'd') {
      const q = this.store.items[this.activeCardIdx]
      if (q) {
        this.store.remove(q.id)
        this.activeCardIdx = Math.max(0, Math.min(this.activeCardIdx, this.store.size - 1))
        this.showToast(`已删除引用 #${q.id}`)
        this.render()
      }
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

  private handleEditingKey(data: string): void {
    const item = this.store.items[this.activeCardIdx]
    if (!item) {
      this.editingCard = false
      this.render()
      return
    }
    if (
      data === '\x1b' ||
      matchesKey(data, 'escape') ||
      data === '\r' ||
      data === '\n' ||
      matchesKey(data, 'enter')
    ) {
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
    if (!this.active || !this.layout) return
    const L = this.layout
    const x = col1 - 1
    const y = row1 - 1

    const inLeft = L.isHorizontal
      ? x >= 0 && x < L.leftW && y >= L.leftBodyTop && y < L.leftBodyTop + L.leftBodyH
      : y >= L.leftBodyTop && y < L.leftBodyTop + L.leftBodyH

    const inRight = L.isHorizontal
      ? x >= L.rightLeftCol && x < L.rightLeftCol + L.rightW && y >= L.rightBodyTop && y < L.rightBodyTop + L.rightBodyH
      : y >= L.rightBodyTop && y < L.rightBodyTop + L.rightBodyH

    if (btn === 64 || btn === 65) {
      const delta = btn === 64 ? -3 : 3
      if (inRight) {
        this.rightScroll = Math.max(0, this.rightScroll + delta)
      } else {
        this.leftScroll = Math.max(0, this.leftScroll + delta)
      }
      this.render()
      return
    }

    if (btn === 0 && !release) {
      this.cancelClearConfirm()
      if (inLeft) {
        this.focus = 'left'
        this.editingCard = false
        const row = this.leftScroll + (y - L.leftBodyTop)
        const col = Math.max(0, x - 1)
        this.leftCursorRow = Math.max(0, Math.min(row, Math.max(0, this.leftVisualLines.length - 1)))
        this.selection = {
          startRow: this.leftCursorRow,
          startCol: col,
          endRow: this.leftCursorRow,
          endCol: col,
        }
        this.dragging = true
        this.render()
      } else if (inRight) {
        this.focus = 'right'
        this.dragging = false
        this.editingCard = false
        const rRow = this.rightScroll + (y - L.rightBodyTop)
        const hit = L.rightLines[rRow]
        if (hit && hit.cardIdx >= 0) {
          this.activeCardIdx = hit.cardIdx
          this.syncLeftToActiveCard()
        }
        this.render()
      }
      return
    }

    if (btn === 32 && this.dragging && this.selection) {
      const clampedY = Math.max(L.leftBodyTop, Math.min(y, L.leftBodyTop + L.leftBodyH - 1))
      const row = Math.max(
        0,
        Math.min(
          this.leftScroll + (clampedY - L.leftBodyTop),
          Math.max(0, this.leftVisualLines.length - 1),
        ),
      )
      const col = Math.max(0, Math.min(x - 1, Math.max(0, L.leftW - 2)))
      this.selection.endRow = row
      this.selection.endCol = col
      this.leftCursorRow = row
      this.render()
      return
    }

    if (release && this.dragging) {
      this.dragging = false
      if (
        this.selection &&
        this.selection.startRow === this.selection.endRow &&
        this.selection.startCol === this.selection.endCol
      ) {
        this.selection = null
      }
      this.render()
    }
  }
}
