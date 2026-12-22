import { truncateToWidth, type Component } from '@earendil-works/pi-tui'
import type { McpServerStatus, RuntimeInitResult, StatusSnapshot } from '../protocol/types.js'
import { paint, paintTruecolor, semantic } from './theme.js'

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const

const PLAN_PURPLE_HEX = '#c084fc'
const AUTO_AMBER_HEX = '#f0b429'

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

/**
 * Returns a non-empty plan badge ONLY when plan mode is active or queued.
 * Default off state returns '' so idle status bar stays clean.
 */
export function formatPlanLabel(status: StatusSnapshot): string {
  if (status.planPending) return 'plan(queued)'
  return status.planMode ? 'plan' : ''
}

function formatPermissionBadge(permission: string): string {
  switch (permission) {
    case 'auto':
      return paintTruecolor('▶▶ auto', { color: AUTO_AMBER_HEX, bold: true })
    case 'workspace-write':
      return paint('▶▶ workspace-write', { color: 2, bold: true })
    case 'read-only':
      return paint('▶▶ read-only', { color: 6, bold: true })
    case 'danger-full-access':
      return paint('▶▶ danger-full-access', { color: 1, bold: true })
    default:
      return paint(`▶▶ ${permission}`, { color: 3, bold: true })
  }
}

export class StatusBar implements Component {
  private status: StatusSnapshot
  private running = false
  private spinnerIndex = 0
  private hint: string | null = null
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

  invalidate(): void {
    this.cachedKey = ''
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, Math.floor(width))
    const spin = this.running ? `${semantic.accent(SPINNER_FRAMES[this.spinnerIndex] ?? '⠋')} ` : ''
    const effort = this.status.effort ?? '-'
    const loc = this.status.worktreePath
      ? `wt:${this.status.worktreePath.split('/').filter(Boolean).pop() ?? this.status.worktreePath}`
      : (this.status.branch ?? 'no-git')

    const badgeParts: string[] = [formatPermissionBadge(this.status.permission)]
    const planLabel = formatPlanLabel(this.status)
    if (planLabel) {
      badgeParts.push(paintTruecolor(planLabel, { color: PLAN_PURPLE_HEX, bold: true }))
    }
    if (this.status.mode && this.status.mode !== 'standard') {
      badgeParts.push(paint(this.status.mode, { color: 4, bold: true }))
    }
    const leftLead = `${spin}${badgeParts.join(' · ')} ${semantic.muted('(shift+tab)')}`

    const parts: string[] = [
      leftLead,
      `${paint(this.status.model, { bold: true })}(${effort})`,
      loc,
      formatContextLabel(this.status),
    ]
    if (this.hint) parts.unshift(paint(this.hint, { color: 3 }))
    const line = parts.join(' · ')
    const key = `${w}|${line}`
    if (key === this.cachedKey) return this.cached
    this.cachedKey = key
    this.cached = [truncateToWidth(line, w, '')]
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
