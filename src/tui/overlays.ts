import {
  Container,
  decodePrintableKey,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type OverlayHandle,
  type OverlayOptions,
  type SelectItem,
  type TUI,
} from '@earendil-works/pi-tui'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import type {
  AgentModeEntry,
  ApprovalOutcome,
  AskUserQuestionAnswer,
  AskUserQuestionItem,
  PermissionCatalogEntry,
  ProviderCatalogEntry,
  ProviderModelEntry,
  ReasoningEffortOption,
  RuntimeInitResult,
  SessionListItem,
  WorktreeListResult,
} from '../protocol/types.js'
import { paint, paintTruecolor, semantic } from './theme.js'

export const BOTTOM_LEFT_ANCHOR = 'bottom-left' as const

export interface SelectListLike extends Component, Focusable {
  handleInput(data: string): void
  getSelectedItem(): SelectItem | null
  setSelectedIndex?(index: number): void
}

export interface SelectOverlayController {
  handle: OverlayHandle
  list: SelectListLike
  close(): void
}

export function bottomLeftOverlayOptions(termWidth: number, maxHeight = 16): OverlayOptions {
  const fullWidth = Math.max(1, Math.floor(termWidth) || 1)
  return {
    anchor: BOTTOM_LEFT_ANCHOR,
    width: fullWidth,
    maxHeight: Math.max(5, Math.min(maxHeight, 24)),
    margin: { left: 0, bottom: 1 },
  }
}

const BRAND_BLUE = '#3377ff'
const BRAND_CYAN = '#58a6ff'
const EFFORT_MAX_COLOR = '#c084fc'

function padFullLine(line: string, width: number): string {
  const clipped = truncateToWidth(line, width, '')
  const gap = Math.max(0, width - visibleWidth(clipped))
  return gap > 0 ? clipped + ' '.repeat(gap) : clipped
}

function fitLinesToWidth(lines: string[], width: number): string[] {
  const w = Math.max(1, Math.floor(width) || 1)
  return lines.map((line) => truncateToWidth(line, w, ''))
}

function buildRuleLine(width: number): string {
  return paintTruecolor('─'.repeat(Math.max(1, width)), { color: BRAND_BLUE })
}

function defaultEffortDescription(id: string, locale: UiLocale): string {
  const key = id.trim().toLowerCase()
  if (locale === 'zh') {
    switch (key) {
      case 'off':
        return '关闭深度思考，直接快速响应。'
      case 'minimal':
        return '极轻推理，适合简单问答与即时编辑。'
      case 'low':
        return '轻量推理，适合简单任务与快速迭代。'
      case 'medium':
        return '均衡推理速度与深度，适合日常开发任务。'
      case 'high':
        return '深度推理，适合复杂排查、架构设计与多步任务。'
      case 'xhigh':
        return '超高推理预算，适合极具挑战性的复杂问题。'
      case 'max':
        return '最高推理深度，可能消耗更多 token 并增加耗时，建议仅用于最难任务。'
      default:
        return ''
    }
  }
  switch (key) {
    case 'off':
      return 'Disable extended reasoning for immediate responses.'
    case 'minimal':
      return 'Minimal reasoning for simple Q&A and quick edits.'
    case 'low':
      return 'Light reasoning for simple tasks and quick iterations.'
    case 'medium':
      return 'Balanced speed and reasoning depth for everyday coding.'
    case 'high':
      return 'Deep reasoning for complex debugging and multi-step design.'
    case 'xhigh':
      return 'Extra-high reasoning budget for demanding engineering problems.'
    case 'max':
      return 'Maximum reasoning depth; may use more tokens and longer response time.'
    default:
      return ''
  }
}

function renderEffortSliderBlock(
  efforts: readonly ReasoningEffortOption[],
  selectedIndex: number,
  width: number,
  locale: UiLocale,
  compact: boolean,
): string[] {
  const indent = '  '
  const innerWidth = Math.max(16, width - 4)
  if (efforts.length === 0) {
    const msg = locale === 'zh'
      ? '当前模型不支持推理强度调节'
      : 'Current model does not support reasoning effort'
    return [padFullLine(`${indent}${semantic.muted(msg)}`, width)]
  }

  const safeIdx = Math.max(0, Math.min(efforts.length - 1, selectedIndex))
  const count = efforts.length
  const labels = efforts.map((e) => e.name || e.id)

  // Compute evenly spaced column centers for each effort level along the track
  const trackWidth = Math.max(
    Math.min(innerWidth, Math.max(36, count * 11)),
    Math.min(innerWidth, labels.reduce((s, l) => s + visibleWidth(l) + 3, 0)),
  )
  const centers: number[] = []
  if (count === 1) {
    centers.push(Math.floor(trackWidth / 2))
  } else {
    const firstPad = Math.max(2, Math.floor(visibleWidth(labels[0] ?? '') / 2))
    const lastPad = Math.max(2, Math.floor(visibleWidth(labels[count - 1] ?? '') / 2))
    const span = Math.max(count - 1, trackWidth - firstPad - lastPad)
    for (let i = 0; i < count; i++) {
      centers.push(firstPad + Math.round((span * i) / (count - 1)))
    }
  }

  // Row 1: Faster ... Smarter labels
  const leftTag = locale === 'zh' ? 'Faster (更快)' : 'Faster'
  const rightTag = locale === 'zh' ? 'Smarter (更深)' : 'Smarter'
  const headerGap = Math.max(2, trackWidth - visibleWidth(leftTag) - visibleWidth(rightTag))
  const endpointLine = `${indent}${semantic.muted(leftTag)}${' '.repeat(headerGap)}${semantic.muted(rightTag)}`

  // Row 2: Horizontal rail with pointer triangle ▲
  const pointerPos = Math.max(0, Math.min(trackWidth - 1, centers[safeIdx] ?? 0))
  const leftRail = '─'.repeat(pointerPos)
  const rightRail = '─'.repeat(Math.max(0, trackWidth - pointerPos - 1))
  const pointerColor = (efforts[safeIdx]?.id.toLowerCase() === 'max') ? EFFORT_MAX_COLOR : BRAND_CYAN
  const railLine = `${indent}${semantic.muted(leftRail)}${paintTruecolor('▲', { color: pointerColor, bold: true })}${semantic.muted(rightRail)}`

  // Row 3: Effort labels aligned under rail positions
  let labelCursor = 0
  let labelRow = ''
  for (let i = 0; i < count; i++) {
    const raw = labels[i] ?? ''
    const w = visibleWidth(raw)
    const desiredStart = Math.max(labelCursor + (i === 0 ? 0 : 2), (centers[i] ?? 0) - Math.floor(w / 2))
    const pad = Math.max(0, desiredStart - labelCursor)
    labelRow += ' '.repeat(pad)
    const isSel = i === safeIdx
    if (isSel) {
      const color = efforts[i]?.id.toLowerCase() === 'max' ? EFFORT_MAX_COLOR : BRAND_CYAN
      labelRow += paintTruecolor(raw, { color, bold: true })
    } else {
      labelRow += semantic.muted(raw)
    }
    labelCursor = desiredStart + w
  }

  const lines: string[] = [
    padFullLine(endpointLine, width),
    padFullLine(railLine, width),
    padFullLine(`${indent}${labelRow}`, width),
  ]

  const activeEffort = efforts[safeIdx]
  const desc = activeEffort?.description?.trim() || (activeEffort ? defaultEffortDescription(activeEffort.id, locale) : '')
  if (desc) {
    if (!compact) lines.push(padFullLine('', width))
    for (const wrapped of wrapTextWithAnsi(desc, innerWidth)) {
      lines.push(padFullLine(`${indent}${semantic.muted(wrapped)}`, width))
    }
  }
  return lines
}

function wrapPanel(
  width: number,
  opts: {
    title: string
    hint: string
    warning?: string
    body: string[]
    compact?: boolean
  },
): string[] {
  const w = Math.max(20, Math.floor(width))
  const out: string[] = [
    buildRuleLine(w),
    padFullLine(` ${paintTruecolor(opts.title, { color: BRAND_BLUE, bold: true })}`, w),
    padFullLine(` ${semantic.muted(opts.hint)}`, w),
  ]
  if (opts.warning) {
    for (const wrapped of wrapTextWithAnsi(opts.warning, Math.max(16, w - 2))) {
      out.push(padFullLine(` ${semantic.warning(wrapped)}`, w))
    }
  }
  if (!opts.compact) out.push(padFullLine('', w))
  for (const line of opts.body) {
    out.push(padFullLine(line, w))
  }
  if (!opts.compact) out.push(padFullLine('', w))
  out.push(buildRuleLine(w))
  return out
}

interface StackedChoice {
  value: string
  label: string
  description?: string
  current?: boolean
  warning?: string
}

class KimiStackedListComponent implements SelectListLike {
  focused = false
  private selectedIndex = 0
  private readonly items: readonly StackedChoice[]

  constructor(
    private readonly title: string,
    private readonly hint: string,
    items: readonly StackedChoice[],
    preselectValue: string | undefined,
    private readonly callbacks: {
      onSelect: (choice: StackedChoice) => void
      onCancel: () => void
    },
    private readonly panelWarning?: string,
  ) {
    this.items = items
    if (preselectValue !== undefined) {
      const idx = items.findIndex((i) => i.value === preselectValue)
      if (idx >= 0) this.selectedIndex = idx
    }
  }

  getSelectedItem(): SelectItem | null {
    const cur = this.items[this.selectedIndex]
    if (!cur) return null
    return {
      value: cur.value,
      label: cur.label,
      ...(cur.description ? { description: cur.description } : {}),
    }
  }

  setSelectedIndex(index: number): void {
    if (this.items.length === 0) return
    this.selectedIndex = Math.max(0, Math.min(this.items.length - 1, index))
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape')) {
      this.callbacks.onCancel()
      return
    }
    if (matchesKey(data, 'up') || data === 'k') {
      if (this.items.length > 0) {
        this.selectedIndex = (this.selectedIndex - 1 + this.items.length) % this.items.length
      }
      return
    }
    if (matchesKey(data, 'down') || data === 'j') {
      if (this.items.length > 0) {
        this.selectedIndex = (this.selectedIndex + 1) % this.items.length
      }
      return
    }
    if (matchesKey(data, 'enter')) {
      const cur = this.items[this.selectedIndex]
      if (cur) this.callbacks.onSelect(cur)
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const w = Math.max(20, Math.floor(width))
    const descWidth = Math.max(16, w - 5)
    const body: string[] = []

    for (let i = 0; i < this.items.length; i++) {
      const item = this.items[i]!
      const isSel = i === this.selectedIndex
      const prefix = isSel ? paintTruecolor(' ❯ ', { color: BRAND_BLUE, bold: true }) : '   '
      const titleText = isSel
        ? paintTruecolor(item.label, { color: BRAND_BLUE, bold: true })
        : paint(item.label, { bold: false })
      const currentBadge = item.current ? ` ${semantic.success('← current')}` : ''
      body.push(`${prefix}${titleText}${currentBadge}`)

      if (item.description) {
        for (const wrapped of wrapTextWithAnsi(item.description, descWidth)) {
          body.push(`   ${semantic.muted(wrapped)}`)
        }
      }
      if (item.warning) {
        for (const wrapped of wrapTextWithAnsi(item.warning, descWidth)) {
          body.push(`   ${semantic.warning(wrapped)}`)
        }
      }
    }

    return fitLinesToWidth(wrapPanel(w, {
      title: this.title,
      hint: this.hint,
      warning: this.panelWarning,
      body,
    }), width)
  }
}

interface CompactRowItem {
  value: string
  label: string
  meta?: string
  current?: boolean
}

class KimiCompactListComponent implements SelectListLike {
  focused = false
  private selectedIndex = 0
  private readonly items: readonly CompactRowItem[]
  private readonly maxVisible: number

  constructor(
    private readonly title: string,
    private readonly hint: string,
    items: readonly CompactRowItem[],
    preselectValue: string | undefined,
    private readonly callbacks: {
      onSelect: (item: CompactRowItem) => void
      onCancel: () => void
    },
    maxVisible = 8,
  ) {
    this.items = items
    this.maxVisible = maxVisible
    if (preselectValue !== undefined) {
      const idx = items.findIndex((i) => i.value === preselectValue)
      if (idx >= 0) this.selectedIndex = idx
    }
  }

  getSelectedItem(): SelectItem | null {
    const cur = this.items[this.selectedIndex]
    if (!cur) return null
    return {
      value: cur.value,
      label: cur.label,
      ...(cur.meta ? { description: cur.meta } : {}),
    }
  }

  setSelectedIndex(index: number): void {
    if (this.items.length === 0) return
    this.selectedIndex = Math.max(0, Math.min(this.items.length - 1, index))
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape')) {
      this.callbacks.onCancel()
      return
    }
    if (matchesKey(data, 'up') || data === 'k') {
      if (this.items.length > 0) {
        this.selectedIndex = (this.selectedIndex - 1 + this.items.length) % this.items.length
      }
      return
    }
    if (matchesKey(data, 'down') || data === 'j') {
      if (this.items.length > 0) {
        this.selectedIndex = (this.selectedIndex + 1) % this.items.length
      }
      return
    }
    if (matchesKey(data, 'enter')) {
      const cur = this.items[this.selectedIndex]
      if (cur) this.callbacks.onSelect(cur)
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const w = Math.max(20, Math.floor(width))
    const count = this.items.length
    const start = Math.max(0, Math.min(count - this.maxVisible, this.selectedIndex - Math.floor(this.maxVisible / 2)))
    const slice = this.items.slice(start, start + this.maxVisible)
    const maxLabel = Math.min(
      Math.max(12, Math.floor(w * 0.48)),
      slice.reduce((m, item) => Math.max(m, visibleWidth(item.label)), 10),
    )

    const body: string[] = []
    for (let i = 0; i < slice.length; i++) {
      const item = slice[i]!
      const absIdx = start + i
      const isSel = absIdx === this.selectedIndex
      const prefix = isSel ? paintTruecolor(' ❯ ', { color: BRAND_BLUE, bold: true }) : '   '
      const clippedLabel = truncateToWidth(item.label, maxLabel, '…')
      const pad = ' '.repeat(Math.max(2, maxLabel - visibleWidth(clippedLabel) + 3))
      const labelStyled = isSel
        ? paintTruecolor(clippedLabel, { color: BRAND_BLUE, bold: true })
        : clippedLabel
      const metaPart = item.meta ? semantic.muted(item.meta) : ''
      const curPart = item.current ? ` ${semantic.success('← current')}` : ''
      body.push(`${prefix}${labelStyled}${pad}${metaPart}${curPart}`)
    }
    if (count > this.maxVisible) {
      body.push(`   ${semantic.muted(`(${this.selectedIndex + 1}/${count})`)}`)
    }

    return fitLinesToWidth(wrapPanel(w, {
      title: this.title,
      hint: this.hint,
      body,
    }), width)
  }
}

class EffortSliderComponent implements SelectListLike {
  focused = false
  private selectedIndex = 0

  constructor(
    private readonly efforts: readonly ReasoningEffortOption[],
    currentEffort: string | undefined,
    private readonly locale: UiLocale,
    private readonly callbacks: {
      onSelect: (effortId: string) => void
      onCancel: () => void
    },
  ) {
    if (currentEffort !== undefined) {
      const idx = efforts.findIndex((e) => e.id === currentEffort)
      if (idx >= 0) this.selectedIndex = idx
    }
  }

  getSelectedItem(): SelectItem | null {
    if (this.efforts.length === 0) {
      return {
        value: '__effort_unsupported__',
        label: this.locale === 'zh' ? '当前模型不支持 effort 调节' : 'Reasoning effort unsupported',
        description: this.locale === 'zh' ? '该模型无可用 ReasoningEffortOption' : 'No ReasoningEffortOption available',
      }
    }
    const cur = this.efforts[this.selectedIndex]
    if (!cur) return null
    return {
      value: cur.id,
      label: cur.name,
      description: [cur.id, cur.description].filter(Boolean).join(' · '),
    }
  }

  setSelectedIndex(index: number): void {
    if (this.efforts.length === 0) return
    this.selectedIndex = Math.max(0, Math.min(this.efforts.length - 1, index))
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape')) {
      this.callbacks.onCancel()
      return
    }
    if (this.efforts.length === 0) {
      if (matchesKey(data, 'enter')) this.callbacks.onCancel()
      return
    }
    if (matchesKey(data, 'left') || matchesKey(data, 'up') || data === 'h') {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1)
      return
    }
    if (matchesKey(data, 'right') || matchesKey(data, 'down') || data === 'l' || matchesKey(data, 'tab')) {
      this.selectedIndex = (this.selectedIndex + 1) % this.efforts.length
      return
    }
    if (matchesKey(data, 'enter')) {
      const cur = this.efforts[this.selectedIndex]
      if (cur) this.callbacks.onSelect(cur.id)
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const w = Math.max(20, Math.floor(width))
    const title = this.locale === 'zh' ? '推理强度 (Effort)' : 'Select thinking effort'
    const hint = this.locale === 'zh'
      ? '←→ 调整档位 · Enter 确认 · Esc 取消'
      : '←→ switch · Enter select · Esc cancel'
    const body = renderEffortSliderBlock(this.efforts, this.selectedIndex, w, this.locale, false)
    return fitLinesToWidth(wrapPanel(w, { title, hint, body }), width)
  }
}

interface ModelRowEntry {
  providerId: string
  providerLabel: string
  model: ProviderModelEntry
}

class ModelSelectorComponent implements SelectListLike {
  focused = false
  private readonly allProviders: readonly ProviderCatalogEntry[]
  private readonly allRows: ModelRowEntry[] = []
  private readonly providerTabs: Array<{ id: string | null; label: string }> = []
  private activeTabIndex = 0
  private selectedRowIndex = 0
  private effortByModelKey = new Map<string, number>()

  constructor(
    init: RuntimeInitResult,
    private readonly current: { provider: string; model: string; effort?: string },
    private readonly locale: UiLocale,
    private readonly callbacks: {
      onSelect: (choice: { provider: string; model: string; effort?: string }) => void
      onCancel: () => void
    },
  ) {
    this.allProviders = init.providers.filter((p) => p.models.length > 0)
    if (this.allProviders.length > 1) {
      this.providerTabs.push({ id: null, label: 'All' })
      for (const p of this.allProviders) {
        this.providerTabs.push({ id: p.id, label: p.displayName ?? p.id })
      }
    }
    for (const p of this.allProviders) {
      for (const m of p.models) {
        this.allRows.push({
          providerId: p.id,
          providerLabel: p.displayName ?? p.id,
          model: m,
        })
        const efforts = m.reasoning?.efforts ?? []
        if (efforts.length > 0) {
          const isCur = p.id === current.provider && m.id === current.model
          const preferred = isCur ? (current.effort ?? m.reasoning?.defaultEffort) : m.reasoning?.defaultEffort
          const idx = preferred ? efforts.findIndex((e) => e.id === preferred) : 0
          this.effortByModelKey.set(`${p.id}/${m.id}`, idx >= 0 ? idx : 0)
        }
      }
    }
    const curIdx = this.allRows.findIndex(
      (r) => r.providerId === current.provider && r.model.id === current.model,
    )
    if (curIdx >= 0) this.selectedRowIndex = curIdx
  }

  private visibleRows(): ModelRowEntry[] {
    const tab = this.providerTabs[this.activeTabIndex]
    if (!tab || tab.id === null) return this.allRows
    return this.allRows.filter((r) => r.providerId === tab.id)
  }

  private currentRow(): ModelRowEntry | undefined {
    const rows = this.visibleRows()
    if (rows.length === 0) return undefined
    const safeIdx = Math.max(0, Math.min(rows.length - 1, this.selectedRowIndex))
    return rows[safeIdx]
  }

  getSelectedItem(): SelectItem | null {
    const row = this.currentRow()
    if (!row) return null
    return {
      value: `${row.providerId}/${row.model.id}`,
      label: row.model.id,
      description: row.providerLabel,
    }
  }

  setSelectedIndex(index: number): void {
    const rows = this.visibleRows()
    if (rows.length === 0) return
    this.selectedRowIndex = Math.max(0, Math.min(rows.length - 1, index))
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape')) {
      this.callbacks.onCancel()
      return
    }
    if (matchesKey(data, 'tab') && this.providerTabs.length > 1) {
      this.activeTabIndex = (this.activeTabIndex + 1) % this.providerTabs.length
      this.selectedRowIndex = 0
      return
    }
    const rows = this.visibleRows()
    if (matchesKey(data, 'up') || data === 'k') {
      if (rows.length > 0) {
        this.selectedRowIndex = (this.selectedRowIndex - 1 + rows.length) % rows.length
      }
      return
    }
    if (matchesKey(data, 'down') || data === 'j') {
      if (rows.length > 0) {
        this.selectedRowIndex = (this.selectedRowIndex + 1) % rows.length
      }
      return
    }
    const active = this.currentRow()
    if (active && (matchesKey(data, 'left') || matchesKey(data, 'right'))) {
      const efforts = active.model.reasoning?.efforts ?? []
      if (efforts.length > 0) {
        const key = `${active.providerId}/${active.model.id}`
        const cur = this.effortByModelKey.get(key) ?? 0
        const next = matchesKey(data, 'left')
          ? Math.max(0, cur - 1)
          : Math.min(efforts.length - 1, cur + 1)
        this.effortByModelKey.set(key, next)
      }
      return
    }
    if (matchesKey(data, 'enter') && active) {
      const efforts = active.model.reasoning?.efforts ?? []
      const key = `${active.providerId}/${active.model.id}`
      const effortIdx = this.effortByModelKey.get(key)
      const chosenEffort = effortIdx !== undefined ? efforts[effortIdx]?.id : undefined
      this.callbacks.onSelect({
        provider: active.providerId,
        model: active.model.id,
        ...(chosenEffort !== undefined ? { effort: chosenEffort } : {}),
      })
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const w = Math.max(20, Math.floor(width))
    const rows = this.visibleRows()
    const safeIdx = rows.length > 0 ? Math.max(0, Math.min(rows.length - 1, this.selectedRowIndex)) : 0
    const body: string[] = []

    if (this.providerTabs.length > 1) {
      const tabParts = this.providerTabs.map((tab, i) => {
        if (i === this.activeTabIndex) {
          return paintTruecolor(` ${tab.label} `, { color: '#ffffff', bg: BRAND_BLUE, bold: true })
        }
        return semantic.muted(` ${tab.label} `)
      })
      body.push(` ${tabParts.join(' ')}`)
      body.push('')
    }

    const maxVisible = 8
    const start = Math.max(0, Math.min(rows.length - maxVisible, safeIdx - Math.floor(maxVisible / 2)))
    const slice = rows.slice(start, start + maxVisible)
    const maxModelCol = Math.min(
      Math.max(18, Math.floor(w * 0.45)),
      slice.reduce((m, r) => Math.max(m, visibleWidth(r.model.id)), 14),
    )

    for (let i = 0; i < slice.length; i++) {
      const row = slice[i]!
      const absIdx = start + i
      const isSel = absIdx === safeIdx
      const isCur = row.providerId === this.current.provider && row.model.id === this.current.model
      const prefix = isSel ? paintTruecolor(' ❯ ', { color: BRAND_BLUE, bold: true }) : '   '
      const nameText = truncateToWidth(row.model.id, maxModelCol, '…')
      const pad = ' '.repeat(Math.max(2, maxModelCol - visibleWidth(nameText) + 4))
      const styledName = isSel
        ? paintTruecolor(nameText, { color: BRAND_BLUE, bold: true })
        : nameText
      const providerText = semantic.muted(row.providerLabel)
      const currentBadge = isCur ? ` ${semantic.success('← current')}` : ''
      body.push(`${prefix}${styledName}${pad}${providerText}${currentBadge}`)
    }

    if (rows.length > maxVisible) {
      body.push(`   ${semantic.muted(`(${safeIdx + 1}/${rows.length})`)}`)
    }

    const active = rows[safeIdx]
    const efforts = active?.model.reasoning?.efforts ?? []
    if (active && efforts.length > 0) {
      const key = `${active.providerId}/${active.model.id}`
      const effortIdx = this.effortByModelKey.get(key) ?? 0
      body.push('')
      const effortHeader = this.locale === 'zh' ? '推理强度  (←→ 调整)' : 'Effort  (←→ to adjust)'
      body.push(`  ${semantic.muted(effortHeader)}`)
      body.push(...renderEffortSliderBlock(efforts, effortIdx, w, this.locale, true))
    }

    const title = this.locale === 'zh' ? '选择模型' : 'Select a model'
    const hintParts = [
      ...(this.providerTabs.length > 1 ? [this.locale === 'zh' ? 'Tab 切换提供商' : 'Tab switch provider'] : []),
      this.locale === 'zh' ? '↑↓ 选择' : '↑↓ navigate',
      ...(efforts.length > 0 ? [this.locale === 'zh' ? '←→ 调整推理强度' : '←→ effort'] : []),
      this.locale === 'zh' ? 'Enter 确认' : 'Enter select',
      this.locale === 'zh' ? 'Esc 取消' : 'Esc cancel',
    ]

    return fitLinesToWidth(wrapPanel(w, {
      title,
      hint: hintParts.join(' · '),
      body,
    }), width)
  }
}

function mountOverlay(
  tui: TUI,
  component: SelectListLike,
  maxHeight: number,
): SelectOverlayController {
  const handle = tui.showOverlay(component, bottomLeftOverlayOptions(tui.terminal.columns, maxHeight))
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    handle.hide()
  }
  return { handle, list: component, close }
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
  locale: UiLocale = detectTerminalLocale(),
): SelectOverlayController {
  const active = currentMode ?? 'standard'
  const choices: StackedChoice[] = modes.map((m) => ({
    value: m.id,
    label: m.name && m.name !== m.id ? `${m.id} (${m.name})` : m.id,
    description: m.description,
    current: m.id === active,
  }))
  let ctrl!: SelectOverlayController
  const view = new KimiStackedListComponent(
    locale === 'zh' ? '切换预设模式' : 'Select agent mode',
    locale === 'zh' ? '↑↓ 选择 · Enter 确认 · Esc 取消' : '↑↓ navigate · Enter select · Esc cancel',
    choices,
    active,
    {
      onSelect: (c) => {
        ctrl.close()
        onSelect(c.value)
      },
      onCancel: () => {
        ctrl.close()
        onCancel?.()
      },
    },
    locale === 'zh'
      ? '注意：切换模式将创建新会话（保留当前历史）'
      : 'Note: Switching mode starts a new session (scrollback is kept).',
  )
  ctrl = mountOverlay(tui, view, Math.min(20, choices.length * 3 + 7))
  return ctrl
}

export function showModelSelector(
  tui: TUI,
  init: RuntimeInitResult,
  current: { provider: string; model: string; effort?: string },
  onSelect: (choice: { provider: string; model: string; effort?: string }) => void,
  onCancel?: () => void,
  locale: UiLocale = detectTerminalLocale(),
): SelectOverlayController {
  let ctrl!: SelectOverlayController
  const view = new ModelSelectorComponent(init, current, locale, {
    onSelect: (choice) => {
      ctrl.close()
      onSelect(choice)
    },
    onCancel: () => {
      ctrl.close()
      onCancel?.()
    },
  })
  ctrl = mountOverlay(tui, view, 22)
  return ctrl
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
  locale: UiLocale = detectTerminalLocale(),
): SelectOverlayController & { supported: boolean } {
  const supported = efforts.length > 0
  let ctrl!: SelectOverlayController
  const view = new EffortSliderComponent(efforts, currentEffort, locale, {
    onSelect: (effortId) => {
      ctrl.close()
      onSelect(effortId)
    },
    onCancel: () => {
      ctrl.close()
      onCancel?.()
    },
  })
  ctrl = mountOverlay(tui, view, 13)
  return { ...ctrl, supported }
}

export const AUTO_PERMISSION_RISK_TEXT = '风险提示：auto 自动审查会代你放行部分工具操作'
const AUTO_PERMISSION_RISK_TEXT_EN = 'Warning: auto-review may approve certain tool actions automatically'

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
  locale: UiLocale = detectTerminalLocale(),
): SelectOverlayController {
  const autoRisk = locale === 'zh' ? AUTO_PERMISSION_RISK_TEXT : AUTO_PERMISSION_RISK_TEXT_EN
  const choices: StackedChoice[] = permissions.map((p) => ({
    value: p.name,
    label: p.label && p.label !== p.name ? `${p.label} (${p.name})` : p.name,
    description: p.description,
    current: p.name === currentPermission,
    ...(p.name === 'auto' ? { warning: `⚠ ${autoRisk}` } : {}),
  }))
  let ctrl!: SelectOverlayController
  const view = new KimiStackedListComponent(
    locale === 'zh' ? '选择权限模式' : 'Select permission mode',
    locale === 'zh' ? '↑↓ 选择 · Enter 确认 · Esc 取消' : '↑↓ navigate · Enter select · Esc cancel',
    choices,
    currentPermission,
    {
      onSelect: (c) => {
        ctrl.close()
        onSelect(c.value)
      },
      onCancel: () => {
        ctrl.close()
        onCancel?.()
      },
    },
  )
  ctrl = mountOverlay(tui, view, Math.min(20, choices.length * 3 + 6))
  return ctrl
}

export function showWorktreeSelector(
  tui: TUI,
  data: WorktreeListResult,
  onAction: (action: 'enter' | 'create' | 'exit', name?: string) => void,
  onCancel?: () => void,
  locale: UiLocale = detectTerminalLocale(),
): SelectOverlayController {
  const items: CompactRowItem[] = []
  const entryMap = new Map<string, string>()
  data.items.forEach((w, idx) => {
    const key = `wt-${idx}`
    entryMap.set(key, w.branch ?? w.name ?? w.path)
    items.push({
      value: key,
      label: w.branch ?? w.name ?? w.path,
      meta: w.path,
      current: w.active,
    })
  })
  items.push({
    value: '__wt_create__',
    label: locale === 'zh' ? '+ 新建并进入 worktree' : '+ Create and enter worktree',
    meta: 'worktree create',
  })
  items.push({
    value: '__wt_exit__',
    label: locale === 'zh' ? '↩ 退出当前 worktree' : '↩ Exit current worktree',
    meta: 'worktree exit',
  })
  let ctrl!: SelectOverlayController
  const view = new KimiCompactListComponent(
    locale === 'zh' ? '管理 Git Worktree' : 'Manage Git Worktrees',
    locale === 'zh' ? '↑↓ 选择 · Enter 确认 · Esc 取消' : '↑↓ navigate · Enter select · Esc cancel',
    items,
    undefined,
    {
      onSelect: (item) => {
        ctrl.close()
        if (item.value === '__wt_create__') onAction('create')
        else if (item.value === '__wt_exit__') onAction('exit')
        else {
          const name = entryMap.get(item.value)
          if (name) onAction('enter', name)
        }
      },
      onCancel: () => {
        ctrl.close()
        onCancel?.()
      },
    },
  )
  ctrl = mountOverlay(tui, view, Math.min(18, items.length + 7))
  return ctrl
}

export function showResumeSelector(
  tui: TUI,
  sessions: readonly SessionListItem[],
  onSelect: (sessionId: string) => void,
  onCancel?: () => void,
  locale: UiLocale = detectTerminalLocale(),
): SelectOverlayController {
  const items: CompactRowItem[] = sessions.map((s) => ({
    value: s.id,
    label: s.title || s.id,
    meta: [s.id.slice(0, 8), s.cwd, s.live ? 'live' : undefined].filter(Boolean).join(' · '),
  }))
  if (items.length === 0) {
    items.push({
      value: '',
      label: locale === 'zh' ? '（没有可恢复的历史会话）' : '(No previous sessions)',
    })
  }
  let ctrl!: SelectOverlayController
  const view = new KimiCompactListComponent(
    locale === 'zh' ? '恢复历史会话' : 'Resume a session',
    locale === 'zh' ? '↑↓ 选择 · Enter 恢复 · Esc 取消' : '↑↓ navigate · Enter resume · Esc cancel',
    items,
    undefined,
    {
      onSelect: (item) => {
        ctrl.close()
        if (item.value) onSelect(item.value)
      },
      onCancel: () => {
        ctrl.close()
        onCancel?.()
      },
    },
  )
  ctrl = mountOverlay(tui, view, Math.min(18, items.length + 7))
  return ctrl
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

function safeLocalizedReason(value: unknown, locale: UiLocale = detectTerminalLocale()): string | undefined {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const preferred = locale === 'zh'
    ? ['zh', 'zh-CN', 'zh_CN', 'en']
    : ['en', 'zh', 'zh-CN', 'zh_CN']
  for (const key of preferred) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  for (const candidate of Object.values(record)) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  return undefined
}

export class ApprovalCard implements Component, Focusable {
  focused = false
  private selectedIndex = 0
  private maxRows = 5
  private settled = false

  constructor(
    readonly request: {
      requestId: string
      toolName: string
      reason?: string | Record<string, string>
      displayReason?: string | Record<string, string>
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

    const reason = safeLocalizedReason(this.request.displayReason) ?? safeLocalizedReason(this.request.reason)
    const footerRows = this.maxRows >= 4 ? 1 : 0
    const bodyBudget = this.maxRows - footerRows
    const reasonBudget = reason !== undefined && reason.trim() !== '' ? Math.max(0, bodyBudget - 3) : 0
    const full: string[] = [header]
    if (reasonBudget > 0 && reason !== undefined) {
      const wrapped = wrapTextWithAnsi(reason, Math.max(1, w - 2)).slice(0, reasonBudget)
      for (const l of wrapped) full.push(`  ${semantic.muted(l)}`)
    }
    full.push(...optLines)
    if (footerRows > 0) full.push(semantic.muted('↑↓ 选择 · Enter 确认 · 1/2 直选 · Esc 取消'))
    return full.slice(0, this.maxRows).map((l) => truncateToWidth(l, w, ''))
  }
}

const CUSTOM_INPUT_MAX_CHARS = 500

export class QuestionCard implements Component, Focusable {
  focused = false
  private qIndex = 0
  private optionIndex = 0
  private maxRows = 8
  private readonly selections = new Map<string, Set<string>>()
  private readonly customTexts = new Map<string, string>()
  private editingCustom = false
  private customBuffer = ''
  private customTruncated = false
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
      this.customTruncated = false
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
        this.customTruncated = false
        this.advanceOrSubmit()
        return
      }
      if (matchesKey(data, 'backspace')) {
        this.customBuffer = [...this.customBuffer].slice(0, -1).join('')
        this.customTruncated = false
        return
      }
      if (matchesKey(data, 'escape')) {
        this.editingCustom = false
        this.customTruncated = false
        return
      }
      const printable = decodePrintableKey(data) ?? plainPrintableText(data)
      if (printable) {
        const nextChars = Array.from(this.customBuffer + printable)
        this.customTruncated = nextChars.length > CUSTOM_INPUT_MAX_CHARS
        this.customBuffer = nextChars.slice(0, CUSTOM_INPUT_MAX_CHARS).join('')
      }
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
        this.customTruncated = false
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
        this.customTruncated = false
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
    ) + (this.editingCustom && this.customTruncated ? semantic.warning(` · [已达 ${CUSTOM_INPUT_MAX_CHARS} 字上限]`) : '')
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
