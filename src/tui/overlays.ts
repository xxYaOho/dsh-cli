import {
  Container,
  decodePrintableKey,
  matchesKey,
  SelectList,
  truncateToWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type OverlayHandle,
  type OverlayOptions,
  type SelectItem,
  type TUI,
} from '@earendil-works/pi-tui'
import type {
  AgentModeEntry,
  ApprovalOutcome,
  AskUserQuestionAnswer,
  AskUserQuestionItem,
  PermissionCatalogEntry,
  ReasoningEffortOption,
  RuntimeInitResult,
  SessionListItem,
  WorktreeListResult,
} from '../protocol/types.js'
import { paint, selectListTheme, semantic } from './theme.js'

export const BOTTOM_LEFT_ANCHOR = 'bottom-left' as const

export interface SelectOverlayController {
  handle: OverlayHandle
  list: SelectList
  close(): void
}

export function bottomLeftOverlayOptions(termWidth: number, maxVisible = 8): OverlayOptions {
  return {
    anchor: BOTTOM_LEFT_ANCHOR,
    width: Math.max(20, Math.min(termWidth, 68)),
    maxHeight: Math.max(3, Math.min(maxVisible + 2, 20)),
    margin: { left: 1, bottom: 1 },
  }
}

class TitledSelectOverlay implements Component, Focusable {
  focused = false

  constructor(
    private readonly headerLine: string,
    readonly list: SelectList,
  ) {}

  handleInput(data: string): void {
    this.list.handleInput(data)
  }

  invalidate(): void {
    this.list.invalidate()
  }

  render(width: number): string[] {
    const w = Math.max(1, Math.floor(width))
    return [truncateToWidth(this.headerLine, w, ''), ...this.list.render(w)]
  }
}

function makeSelectController(
  tui: TUI,
  items: SelectItem[],
  opts: {
    onPick: (item: SelectItem) => void
    onCancel?: () => void
    preselectValue?: string
    maxVisible?: number
    header?: string
  },
): SelectOverlayController {
  const list = new SelectList(items, opts.maxVisible ?? 8, selectListTheme)
  if (opts.preselectValue !== undefined) {
    const idx = items.findIndex((i) => i.value === opts.preselectValue)
    if (idx >= 0) list.setSelectedIndex(idx)
  }
  const overlayComponent: Component = opts.header ? new TitledSelectOverlay(opts.header, list) : list
  const maxVisible = (opts.maxVisible ?? 8) + (opts.header ? 1 : 0)
  const handle = tui.showOverlay(overlayComponent, bottomLeftOverlayOptions(tui.terminal.columns, maxVisible))
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    handle.hide()
  }
  list.onSelect = (item) => {
    close()
    opts.onPick(item)
  }
  list.onCancel = () => {
    close()
    opts.onCancel?.()
  }
  return { handle, list, close }
}

export function buildModeItems(
  modes: readonly AgentModeEntry[],
  currentMode: string | undefined,
): SelectItem[] {
  const active = currentMode ?? 'standard'
  return modes.map((m) => {
    const isCurrent = m.id === active
    const parts = [m.name]
    if (m.description) parts.push(m.description)
    parts.push(isCurrent ? '当前模式' : '切换将创建新会话')
    return {
      value: m.id,
      label: m.id,
      description: parts.join(' · '),
    }
  })
}

export function showModeSelector(
  tui: TUI,
  modes: readonly AgentModeEntry[],
  currentMode: string | undefined,
  onSelect: (modeId: string) => void,
  onCancel?: () => void,
): SelectOverlayController {
  const active = currentMode ?? 'standard'
  return makeSelectController(tui, buildModeItems(modes, active), {
    preselectValue: active,
    header: paint('切换预设模式 · 注意：切换模式将创建新会话（保留当前历史）', { color: 3, bold: true }),
    onPick: (item) => onSelect(item.value),
    onCancel,
  })
}

export function showModelSelector(
  tui: TUI,
  init: RuntimeInitResult,
  current: { provider: string; model: string },
  onSelect: (choice: { provider: string; model: string }) => void,
  onCancel?: () => void,
): SelectOverlayController {
  const pairs: Array<{ provider: string; model: string }> = []
  const items: SelectItem[] = []
  for (const p of init.providers) {
    for (const m of p.models) {
      const idx = pairs.length
      pairs.push({ provider: p.id, model: m.id })
      const isCurrent = p.id === current.provider && m.id === current.model
      items.push({
        value: String(idx),
        label: m.id,
        description: `${p.displayName ?? p.id}${m.name !== m.id ? ` · ${m.name}` : ''}${isCurrent ? ' · current' : ''}`,
      })
    }
  }
  const currentIdx = pairs.findIndex((p) => p.provider === current.provider && p.model === current.model)
  return makeSelectController(tui, items, {
    preselectValue: currentIdx >= 0 ? String(currentIdx) : undefined,
    onPick: (item) => {
      const pair = pairs[Number(item.value)]
      if (pair) onSelect(pair)
    },
    onCancel,
  })
}

export function buildEffortItems(efforts: readonly ReasoningEffortOption[]): SelectItem[] {
  if (efforts.length === 0) {
    return [
      {
        value: '__effort_unsupported__',
        label: '当前模型不支持 effort 调节',
        description: '该模型无可用 ReasoningEffortOption',
      },
    ]
  }
  return efforts.map((e) => ({
    value: e.id,
    label: e.name,
    description: [e.id, e.description].filter(Boolean).join(' · '),
  }))
}

export function showEffortSelector(
  tui: TUI,
  efforts: readonly ReasoningEffortOption[],
  currentEffort: string | undefined,
  onSelect: (effortId: string) => void,
  onCancel?: () => void,
): SelectOverlayController & { supported: boolean } {
  const supported = efforts.length > 0
  const ctrl = makeSelectController(tui, buildEffortItems(efforts), {
    preselectValue: currentEffort,
    onPick: (item) => {
      if (item.value === '__effort_unsupported__') return
      onSelect(item.value)
    },
    onCancel,
  })
  return { ...ctrl, supported }
}

export const AUTO_PERMISSION_RISK_TEXT = '风险提示：auto 自动审查会代你放行部分工具操作'

export function buildPermissionItems(permissions: readonly PermissionCatalogEntry[]): SelectItem[] {
  return permissions.map((p) => {
    const risk = p.name === 'auto' ? ` ⚠ ${AUTO_PERMISSION_RISK_TEXT}` : ''
    return {
      value: p.name,
      label: p.label ? `${p.label} (${p.name})` : p.name,
      description: `${p.description ?? ''}${risk}`.trim(),
    }
  })
}

export function showPermissionSelector(
  tui: TUI,
  permissions: readonly PermissionCatalogEntry[],
  currentPermission: string,
  onSelect: (preset: string) => void,
  onCancel?: () => void,
): SelectOverlayController {
  return makeSelectController(tui, buildPermissionItems(permissions), {
    preselectValue: currentPermission,
    onPick: (item) => onSelect(item.value),
    onCancel,
  })
}

export function showWorktreeSelector(
  tui: TUI,
  data: WorktreeListResult,
  onAction: (action: 'enter' | 'create' | 'exit', name?: string) => void,
  onCancel?: () => void,
): SelectOverlayController {
  const items: SelectItem[] = []
  const entryMap = new Map<string, string>()
  data.items.forEach((w, idx) => {
    const key = `wt-${idx}`
    entryMap.set(key, w.branch ?? w.name ?? w.path)
    items.push({
      value: key,
      label: `${w.active ? '●' : '○'} ${w.branch ?? w.name ?? w.path}`,
      description: `${w.path}${w.active ? ' · current' : ''}`,
    })
  })
  items.push({ value: '__wt_create__', label: '+ 新建并进入 worktree', description: 'worktree create' })
  items.push({ value: '__wt_exit__', label: '↩ 退出当前 worktree', description: 'worktree exit' })
  return makeSelectController(tui, items, {
    onPick: (item) => {
      if (item.value === '__wt_create__') onAction('create')
      else if (item.value === '__wt_exit__') onAction('exit')
      else {
        const name = entryMap.get(item.value)
        if (name) onAction('enter', name)
      }
    },
    onCancel,
  })
}

export function showResumeSelector(
  tui: TUI,
  sessions: readonly SessionListItem[],
  onSelect: (sessionId: string) => void,
  onCancel?: () => void,
): SelectOverlayController {
  const items: SelectItem[] = sessions.map((s) => ({
    value: s.id,
    label: s.title || s.id,
    description: `${s.id}${s.cwd ? ` · ${s.cwd}` : ''}${s.live ? ' · live' : ''}`,
  }))
  if (items.length === 0) {
    items.push({ value: '', label: '（没有可恢复的历史会话）', description: '' })
  }
  return makeSelectController(tui, items, {
    onPick: (item) => {
      if (item.value) onSelect(item.value)
    },
    onCancel,
  })
}

export interface InlineCard {
  handleInput(data: string): void
  setMaxRows?(rows: number): void
  cancel?(): void
}

export class InlineCardSlot extends Container {
  activeCard: (Component & InlineCard) | null = null
  private bandHidden = false

  constructor(
    private readonly tui: TUI,
    private readonly focusRestoreTarget: Component,
  ) {
    super()
  }

  setBandHidden(hidden: boolean): void {
    this.bandHidden = hidden
  }

  override render(width: number): readonly string[] {
    if (this.bandHidden) return []
    return super.render(width)
  }

  mount(card: Component & InlineCard): void {
    this.clear()
    this.activeCard = card
    this.addChild(card)
    this.tui.setFocus(card)
    this.tui.requestRender()
  }

  dismiss(): void {
    const had = this.activeCard !== null
    this.clear()
    this.activeCard = null
    if (had) {
      this.tui.setFocus(this.focusRestoreTarget)
      this.tui.requestRender()
    }
  }
}

const APPROVAL_CHOICES: Array<{ outcome: 'allowed-once' | 'rejected'; label: string }> = [
  { outcome: 'allowed-once', label: '允许一次 (allowed-once)' },
  { outcome: 'rejected', label: '拒绝 (rejected)' },
]

export class ApprovalCard implements Component, Focusable {
  focused = false
  private selectedIndex = 0
  private maxRows = 5
  private settled = false

  constructor(
    readonly request: {
      requestId: string
      toolName: string
      reason?: string
      displayReason?: string
      callId?: string
    },
    private readonly callbacks: {
      onRespond: (outcome: ApprovalOutcome) => void
    },
  ) {}

  setMaxRows(rows: number): void {
    this.maxRows = Math.max(1, Math.floor(rows))
  }

  getSelectedOutcome(): 'allowed-once' | 'rejected' {
    return APPROVAL_CHOICES[this.selectedIndex]?.outcome ?? 'allowed-once'
  }

  confirmSelection(): void {
    if (this.settled) return
    this.settled = true
    this.callbacks.onRespond(this.getSelectedOutcome())
  }

  cancel(): void {
    if (this.settled) return
    this.settled = true
    this.callbacks.onRespond('cancelled')
  }

  handleInput(data: string): void {
    if (this.settled) return
    if (matchesKey(data, 'up') || matchesKey(data, 'down')) {
      this.selectedIndex = this.selectedIndex === 0 ? 1 : 0
      return
    }
    if (data === '1') {
      this.selectedIndex = 0
      this.confirmSelection()
      return
    }
    if (data === '2') {
      this.selectedIndex = 1
      this.confirmSelection()
      return
    }
    if (matchesKey(data, 'enter')) {
      this.confirmSelection()
      return
    }
    if (matchesKey(data, 'escape')) {
      this.cancel()
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const w = Math.max(1, Math.floor(width))
    const header = paint(`审批请求: ${this.request.toolName}`, { color: 3, bold: true })
    const optLines = APPROVAL_CHOICES.map((c, i) => {
      const prefix = i === this.selectedIndex ? '→ ' : '  '
      const txt = `${prefix}${i + 1}. ${c.label}`
      return i === this.selectedIndex ? paint(txt, { color: 6, bold: true }) : txt
    })
    if (this.maxRows === 1) {
      return [truncateToWidth('审批: 1 允许一次 · 2 拒绝', w, '')]
    }
    if (this.maxRows === 2) {
      return optLines.map((l) => truncateToWidth(l, w, ''))
    }

    const reason = this.request.displayReason ?? this.request.reason
    const footerRows = this.maxRows >= 4 ? 1 : 0
    const bodyBudget = this.maxRows - footerRows
    const reasonBudget = reason ? Math.max(0, bodyBudget - 3) : 0
    const full: string[] = [header]
    if (reasonBudget > 0 && reason) {
      const wrapped = wrapTextWithAnsi(reason, Math.max(1, w - 2)).slice(0, reasonBudget)
      for (const l of wrapped) full.push(`  ${semantic.muted(l)}`)
    }
    full.push(...optLines)
    if (footerRows > 0) full.push(semantic.muted('↑↓ 选择 · Enter 确认 · 1/2 直选 · Esc 取消'))
    return full.slice(0, this.maxRows).map((l) => truncateToWidth(l, w, ''))
  }
}

export class QuestionCard implements Component, Focusable {
  focused = false
  private qIndex = 0
  private optionIndex = 0
  private maxRows = 8
  private readonly selections = new Map<string, Set<string>>()
  private readonly customTexts = new Map<string, string>()
  private editingCustom = false
  private customBuffer = ''
  private settled = false

  constructor(
    readonly requestId: string,
    readonly questions: readonly AskUserQuestionItem[],
    private readonly callbacks: {
      onSubmit: (answer: AskUserQuestionAnswer) => void
      onCancel: () => void
    },
  ) {
    if (questions[0] && (questions[0].options?.length ?? 0) === 0) {
      this.editingCustom = true
    }
  }

  get currentQuestionIndex(): number {
    return this.qIndex
  }

  get questionCount(): number {
    return this.questions.length
  }

  get isEditingCustom(): boolean {
    return this.editingCustom
  }

  setMaxRows(rows: number): void {
    this.maxRows = Math.max(2, Math.floor(rows))
  }

  private optionList(q: AskUserQuestionItem): Array<{ label: string; description?: string; isCustom?: boolean }> {
    const opts = (q.options ?? []).map((o) => ({
      label: o.label,
      ...(o.description ? { description: o.description } : {}),
    }))
    return [...opts, { label: '自定义输入…', isCustom: true }]
  }

  private selectedSet(id: string): Set<string> {
    let s = this.selections.get(id)
    if (!s) {
      s = new Set<string>()
      this.selections.set(id, s)
    }
    return s
  }

  private advanceOrSubmit(): void {
    if (this.settled) return
    if (this.qIndex < this.questions.length - 1) {
      this.qIndex += 1
      this.optionIndex = 0
      const next = this.questions[this.qIndex]
      this.editingCustom = next ? (next.options?.length ?? 0) === 0 : false
      this.customBuffer = ''
      return
    }
    this.settled = true
    this.callbacks.onSubmit(this.buildAnswer())
  }

  buildAnswer(): AskUserQuestionAnswer {
    return {
      answers: this.questions.map((q) => {
        const selected = [...this.selectedSet(q.id)]
        const custom = this.customTexts.get(q.id)
        return {
          id: q.id,
          selected,
          ...(custom !== undefined ? { custom } : {}),
        }
      }),
    }
  }

  private applyNumberShortcut(n: number): void {
    const q = this.questions[this.qIndex]
    if (!q) return
    const opts = this.optionList(q)
    const idx = Math.min(opts.length - 1, Math.max(0, n - 1))
    this.optionIndex = idx
    const opt = opts[idx]
    if (!opt) return
    if (opt.isCustom) {
      this.editingCustom = true
      this.customBuffer = this.customTexts.get(q.id) ?? ''
      return
    }
    const set = this.selectedSet(q.id)
    if (q.multiSelect) {
      if (set.has(opt.label)) set.delete(opt.label)
      else set.add(opt.label)
    } else {
      set.clear()
      set.add(opt.label)
      this.advanceOrSubmit()
    }
  }

  cancel(): void {
    if (this.settled) return
    this.settled = true
    this.callbacks.onCancel()
  }

  handleInput(data: string): void {
    if (this.settled) return
    const q = this.questions[this.qIndex]
    if (!q) {
      this.cancel()
      return
    }

    if (this.editingCustom) {
      if (matchesKey(data, 'enter')) {
        const trimmed = this.customBuffer.trim()
        if (trimmed) {
          this.customTexts.set(q.id, this.customBuffer)
          this.selectedSet(q.id).clear()
          this.selectedSet(q.id).add(trimmed)
        }
        this.editingCustom = false
        this.advanceOrSubmit()
        return
      }
      if (matchesKey(data, 'backspace')) {
        this.customBuffer = [...this.customBuffer].slice(0, -1).join('')
        return
      }
      if (matchesKey(data, 'escape')) {
        this.editingCustom = false
        return
      }
      const printable = decodePrintableKey(data) ?? plainPrintableText(data)
      if (printable) this.customBuffer = (this.customBuffer + printable).slice(0, 500)
      return
    }

    const opts = this.optionList(q)
    if (matchesKey(data, 'up')) {
      this.optionIndex = (this.optionIndex - 1 + opts.length) % opts.length
      return
    }
    if (matchesKey(data, 'down')) {
      this.optionIndex = (this.optionIndex + 1) % opts.length
      return
    }
    if (matchesKey(data, 'left') || matchesKey(data, 'pageUp')) {
      this.qIndex = Math.max(0, this.qIndex - 1)
      this.optionIndex = 0
      return
    }
    if (matchesKey(data, 'right') || matchesKey(data, 'pageDown')) {
      this.qIndex = Math.min(this.questions.length - 1, this.qIndex + 1)
      this.optionIndex = 0
      return
    }
    if (/^[1-9]$/.test(data)) {
      this.applyNumberShortcut(Number(data))
      return
    }
    if (matchesKey(data, 'space')) {
      const cur = opts[this.optionIndex]
      if (cur?.isCustom) {
        this.editingCustom = true
        this.customBuffer = this.customTexts.get(q.id) ?? ''
      } else if (cur) {
        const set = this.selectedSet(q.id)
        if (q.multiSelect) {
          if (set.has(cur.label)) set.delete(cur.label)
          else set.add(cur.label)
        } else {
          set.clear()
          set.add(cur.label)
        }
      }
      return
    }
    if (matchesKey(data, 'enter')) {
      const cur = opts[this.optionIndex]
      if (cur?.isCustom) {
        this.editingCustom = true
        this.customBuffer = this.customTexts.get(q.id) ?? ''
        return
      }
      if (cur) {
        const set = this.selectedSet(q.id)
        if (!q.multiSelect || set.size === 0) {
          set.clear()
          set.add(cur.label)
        }
      }
      this.advanceOrSubmit()
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const w = Math.max(1, Math.floor(width))
    const q = this.questions[this.qIndex]
    if (!q) return [truncateToWidth('问卷已结束', w, '')]

    const headerTag = q.header ? `${q.header} · ` : ''
    const multiTag = q.multiSelect ? ' (多选)' : ''
    const header = paint(
      `${headerTag}问题 ${this.qIndex + 1}/${this.questions.length}${multiTag}`,
      { color: 6, bold: true },
    )
    const opts = this.optionList(q)
    const selected = this.selectedSet(q.id)
    const footer = semantic.muted('↑↓/数字 选择 · 空格 多选 · Enter 确认 · Esc 取消')

    const out: string[] = [header]
    const qBudget = this.maxRows >= 8 ? 2 : this.maxRows >= 5 ? 1 : 0
    if (qBudget > 0) {
      const wrapped = wrapTextWithAnsi(q.question, w).slice(0, qBudget)
      for (const l of wrapped) out.push(l)
    }

    const footerRows = this.maxRows - out.length >= 4 ? 1 : 0
    const optionBudget = Math.max(1, this.maxRows - out.length - footerRows)
    let start = Math.max(0, optionIndexWindowStart(this.optionIndex, opts.length, optionBudget))
    const end = Math.min(opts.length, start + optionBudget)
    start = Math.max(0, end - optionBudget)
    for (let i = start; i < end; i++) {
      const opt = opts[i]
      if (!opt) continue
      const marker = i === this.optionIndex ? '→ ' : '  '
      let labelText: string
      if (opt.isCustom) {
        labelText = this.editingCustom
          ? `✎ ${this.customBuffer}▏`
          : `${opt.label}${this.customTexts.get(q.id) ? `: ${this.customTexts.get(q.id)}` : ''}`
      } else {
        const checked = selected.has(opt.label)
        const box = q.multiSelect ? (checked ? '[x] ' : '[ ] ') : checked ? '● ' : '○ '
        labelText = box + opt.label
      }
      const line = `${marker}${labelText}`
      out.push(i === this.optionIndex ? paint(line, { color: 6 }) : line)
    }
    if (footerRows > 0 && out.length < this.maxRows) out.push(footer)
    return out.slice(0, this.maxRows).map((l) => truncateToWidth(l, w, ''))
  }
}

function optionIndexWindowStart(cursor: number, total: number, visible: number): number {
  if (total <= visible) return 0
  return Math.max(0, Math.min(cursor - Math.floor(visible / 2), total - visible))
}

function plainPrintableText(data: string): string | null {
  if (!data || data.startsWith('\x1b')) return null
  if (/^[\x00-\x1f\x7f]/.test(data)) return null
  return data
}
