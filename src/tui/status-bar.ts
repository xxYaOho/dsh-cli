import { truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui'
import type { McpServerStatus, RuntimeInitResult, StatusSnapshot } from '../protocol/types.js'
import { paint, paintTruecolor, semantic } from './theme.js'

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const

const PLAN_PURPLE_HEX = '#c084fc'
const AUTO_AMBER_HEX = '#f0b429'
const CTX_BAR_CELLS = 10

export function formatContextLabel(status: StatusSnapshot): string {
  if (typeof status.contextPercent === 'number' && Number.isFinite(status.contextPercent)) {
    return `ctx ${Math.max(0, Math.round(status.contextPercent))}%`
  }
  if (
    typeof status.contextTokens === 'number' &&
    typeof status.contextWindow === 'number' &&
    status.contextWindow > 0
  ) {
    const pct = Math.max(0, Math.round((status.contextTokens / status.contextWindow) * 100))
    return `ctx ${pct}%`
  }
  return 'ctx --'
}

export function formatPlanLabel(status: StatusSnapshot): string {
  if (status.planPending) return 'plan(queued)'
  return status.planMode ? 'plan' : ''
}

function contextPercentValue(status: StatusSnapshot): number | null {
  if (typeof status.contextPercent === 'number' && Number.isFinite(status.contextPercent)) {
    return status.contextPercent
  }
  if (
    typeof status.contextTokens === 'number' &&
    typeof status.contextWindow === 'number' &&
    status.contextWindow > 0
  ) {
    return (status.contextTokens / status.contextWindow) * 100
  }
  return null
}

export function renderContextProgressBar(status: StatusSnapshot): string {
  const pct = contextPercentValue(status)
  if (pct === null) return semantic.muted('▯'.repeat(CTX_BAR_CELLS))
  const filled = Math.max(0, Math.min(CTX_BAR_CELLS, Math.round(pct / 10)))
  const color = pct >= 90 ? 1 : pct >= 70 ? 3 : 4
  const solid = filled > 0 ? paint('▮'.repeat(filled), { color }) : ''
  const hollow = filled < CTX_BAR_CELLS ? paint('▯'.repeat(CTX_BAR_CELLS - filled), { color: 8 }) : ''
  return solid + hollow
}

function formatPermissionBadge(permission: string): string {
  switch (permission) {
    case 'auto':
      return paintTruecolor('auto', { color: AUTO_AMBER_HEX, bold: true })
    case 'workspace-write':
      return paint('workspace-write', { color: 2, bold: true })
    case 'read-only':
      return paint('read-only', { color: 6, bold: true })
    case 'danger-full-access':
      return paint('danger-full-access', { color: 1, bold: true })
    default:
      return paint(permission, { color: 3, bold: true })
  }
}

function formatBadgeGroup(status: StatusSnapshot): string {
  const badgeParts: string[] = [formatPermissionBadge(status.permission)]
  const planLabel = formatPlanLabel(status)
  if (planLabel) badgeParts.push(paintTruecolor(planLabel, { color: PLAN_PURPLE_HEX, bold: true }))
  if (status.mode && status.mode !== 'standard') badgeParts.push(paint(status.mode, { color: 4, bold: true }))
  return badgeParts.join(' · ')
}

function shortCwdLabel(cwd: string): string {
  const clean = cwd.replace(/\/+$/, '')
  const parts = clean.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? cwd
}

function joinLeftRight(left: string, right: string, w: number): string {
  const lw = visibleWidth(left)
  const rw = visibleWidth(right)
  let out: string
  if (lw + rw + 4 <= w) {
    out = `${left}${' '.repeat(w - lw - rw - 2)}${right}  `
  } else if (lw + rw + 2 <= w) {
    out = left + ' '.repeat(w - lw - rw) + right
  } else if (rw + 2 <= w) {
    const leftBudget = w - rw - 1
    const clippedLeft = lw > leftBudget ? truncateToWidth(left, leftBudget, '…') : left
    out = `${clippedLeft} ${right}`
  } else {
    out = truncateToWidth(left !== '' ? `${left} ${right}` : right, w, '')
  }
  return truncateToWidth(out, w, '')
}

export class StatusBar implements Component {
  private status: StatusSnapshot
  private running = false
  private spinnerIndex = 0
  private hint: string | null = null
  private hasProcessDetails = false
  private quoteCount = 0
  private compact = false
  private maxRows: number | undefined = undefined
  private cachedKey = ''
  private cached: readonly string[] = []

  constructor(initial: StatusSnapshot) {
    this.status = { ...initial }
  }

  setStatus(status: StatusSnapshot): void {
    this.status = { ...status }
    this.invalidate()
  }

  getStatus(): StatusSnapshot {
    return { ...this.status }
  }

  setRunning(running: boolean): void {
    if (this.running !== running) {
      this.running = running
      this.invalidate()
    }
  }

  advanceSpinner(): void {
    this.spinnerIndex = (this.spinnerIndex + 1) % SPINNER_FRAMES.length
    this.invalidate()
  }

  setHint(hint: string | null): void {
    this.hint = hint
    this.invalidate()
  }

  setHasProcessDetails(hasDetails: boolean): void {
    if (this.hasProcessDetails !== hasDetails) {
      this.hasProcessDetails = hasDetails
      this.invalidate()
    }
  }

  setQuoteCount(count: number): void {
    const next = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0))
    if (this.quoteCount !== next) {
      this.quoteCount = next
      this.invalidate()
    }
  }

  setCompact(compact: boolean): void {
    this.compact = compact
    this.invalidate()
  }

  setMaxRows(maxRows: number): void {
    const next = Math.max(0, Math.floor(Number.isFinite(maxRows) ? maxRows : 1))
    if (this.maxRows !== next) {
      this.maxRows = next
      this.invalidate()
    }
  }

  invalidate(): void {
    this.cachedKey = ''
  }

  private wantsTwoRows(): boolean {
    if (this.compact) return false
    if (this.maxRows !== undefined) return this.maxRows >= 2
    return true
  }

  private renderRowOne(w: number): string {
    const effort = this.status.effort ?? '-'
    const loc = this.status.worktreePath
      ? `wt:${shortCwdLabel(this.status.worktreePath)}`
      : (this.status.branch ?? 'no-git')
    const sep = semantic.muted(' · ')
    const left = `  ${paint(this.status.model, { bold: true })}${sep}${semantic.muted(effort)}${sep}${semantic.muted(loc)} ${semantic.muted(shortCwdLabel(this.status.cwd))}`
    const right = formatBadgeGroup(this.status)
    return joinLeftRight(left, right, w)
  }

  private renderRowTwo(w: number): string {
    let left = ''
    if (this.hint) {
      left = `  ${paint(this.hint, { color: 3 })}`
    } else if (this.quoteCount > 0) {
      const quoteHint = semantic.primary(`view quote (${this.quoteCount}) ⇧→`)
      left = this.hasProcessDetails
        ? `  ${quoteHint}${semantic.muted(' · ctrl+t 过程')}`
        : `  ${quoteHint}`
    } else if (this.hasProcessDetails) {
      left = `  ${semantic.muted('ctrl+t 展开过程')}`
    }
    const progress = renderContextProgressBar(this.status)
    const full = `${semantic.muted('context')} ${progress}`
    const short = `${semantic.muted('ctx')} ${progress}`
    const available = w - visibleWidth(left) - 1
    const right = visibleWidth(full) <= available ? full : short
    return joinLeftRight(left, right, w)
  }

  private renderCompactRow(w: number): string {
    const spin = this.running ? `${semantic.accent(SPINNER_FRAMES[this.spinnerIndex] ?? '⠋')} ` : ''
    const parts: string[] = [
      formatBadgeGroup(this.status),
      paint(this.status.model, { bold: true }),
      semantic.muted(formatContextLabel(this.status)),
    ]
    if (this.hint) parts.unshift(paint(this.hint, { color: 3 }))
    return truncateToWidth(`  ${spin}${parts.join(' · ')}`, w, '')
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1))
    const twoRows = this.wantsTwoRows()
    const out = twoRows ? [this.renderRowOne(w), this.renderRowTwo(w)] : [this.renderCompactRow(w)]
    const key = `${w}|${twoRows}|${out.join('\n')}`
    if (key === this.cachedKey) return this.cached
    this.cachedKey = key
    this.cached = out.map((l) => truncateToWidth(l, w, ''))
    return this.cached
  }
}

class CachedLinesView implements Component {
  private cachedWidth = -1
  private cached: readonly string[] = []

  constructor(private readonly raw: readonly string[]) {}

  invalidate(): void {
    this.cachedWidth = -1
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, Math.floor(width))
    if (this.cachedWidth === w) return this.cached
    this.cachedWidth = w
    this.cached = this.raw.map((l) => truncateToWidth(l, w, ''))
    return this.cached
  }
}

export class StatusDetailView extends CachedLinesView {
  constructor(status: StatusSnapshot, init: RuntimeInitResult) {
    const caps = init.capabilities
    const planState = status.planPending ? 'queued' : status.planMode ? 'on' : 'off'
    super([
      paint('会话状态', { color: 6, bold: true }),
      `provider/model: ${status.provider} / ${status.model} (effort=${status.effort ?? '-'})`,
      `routeSource: ${status.routeSource}  mode: ${status.mode ?? 'standard'}  permission: ${status.permission}  plan: ${planState}`,
      `cwd: ${status.cwd}${status.branch ? `  branch: ${status.branch}` : ''}${status.worktreePath ? `  worktree: ${status.worktreePath}` : ''}`,
      `context: ${formatContextLabel(status)} (tokens=${status.contextTokens ?? 'n/a'}, window=${status.contextWindow ?? 'n/a'})`,
      `dsh: ${init.dshVersion}  capabilities: autoReview=${caps.autoReview} worktree=${caps.worktree} mcp=${caps.mcp} plan=${caps.planMode} compact=${caps.compaction}`,
    ])
  }
}

export class McpStatusView extends CachedLinesView {
  constructor(servers: readonly McpServerStatus[]) {
    const lines: string[] = [paint('MCP 服务状态', { color: 6, bold: true })]
    if (servers.length === 0) {
      lines.push('（未配置 MCP server）')
    } else {
      for (const s of servers) {
        const base = `- ${s.name}: ${s.status}${s.toolCount !== undefined ? ` (${s.toolCount} tools)` : ''}`
        lines.push(s.lastError ? `${base} ${paint(`error: ${s.lastError}`, { color: 1 })}` : base)
      }
    }
    super(lines)
  }
}
