import os from 'node:os'
import { truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui'
import type { McpServerStatus, RuntimeInitResult, StatusSnapshot } from '../protocol/types.js'
import { paint, paintTruecolor, semantic } from './theme.js'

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

export function formatPlanLabel(status: StatusSnapshot): string {
  if (status.planPending) return 'plan(queued)'
  return status.planMode ? 'plan' : ''
}

/** Decode-throughput display: whole numbers from ten up, one decimal below. */
export function formatTokensPerSecond(tps: number): string {
  if (!Number.isFinite(tps)) return '--'
  const clamped = Math.max(0, tps)
  return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10)
}

/** Cache-hit share text without rounding a partial hit up to 100%. */
export function formatCacheHitPercentValue(percent: number | undefined): string {
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) return '--'
  const clamped = Math.min(100, percent)
  if (clamped === 100) return '100'
  const rounded = Math.round(clamped)
  if (rounded < 100) return String(rounded)
  const tenths = Math.floor(clamped * 10) / 10
  return tenths >= 100 ? '99.9' : tenths.toFixed(1)
}

export function formatCacheHitLabel(statusOrPercent: StatusSnapshot | number | undefined): string {
  const percent = typeof statusOrPercent === 'number'
    ? statusOrPercent
    : statusOrPercent?.cacheHitPercent
  const value = formatCacheHitPercentValue(percent)
  return value === '--' ? 'cache hit --' : `cache hit ${value}%`
}

export function formatPermissionBadge(permission: string): string {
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

/** Convert a path under $HOME to `~/...`, keeping absolute paths outside home. */
export function formatHomeRelativePath(cwd: string, home = os.homedir()): string {
  const normalizedCwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  const normalizedHome = (home || '').replace(/\\/g, '/').replace(/\/+$/, '')
  if (
    normalizedHome.length > 1
    && (normalizedCwd === normalizedHome || normalizedCwd.startsWith(`${normalizedHome}/`))
  ) {
    return `~${normalizedCwd.slice(normalizedHome.length)}`
  }
  return normalizedCwd
}

/**
 * Truncate a path label from the middle while keeping `~/` (or leading `/`)
 * and the tail directory so the reader still knows where they are.
 */
export function truncatePathLabel(label: string, maxWidth: number): string {
  const w = Math.max(0, Math.floor(Number.isFinite(maxWidth) ? maxWidth : 0))
  if (w <= 0) return ''
  if (visibleWidth(label) <= w) return label
  if (w === 1) return '…'
  const prefix = label.startsWith('~/') ? '~/' : label.startsWith('/') ? '/' : ''
  const rest = prefix === '' ? label : label.slice(prefix.length)
  const segments = rest.split('/').filter((segment) => segment.length > 0)
  if (segments.length === 0) return truncateToWidth(label, w, '…')
  for (let count = segments.length - 1; count >= 1; count -= 1) {
    const candidate = `${prefix}…/${segments.slice(-count).join('/')}`
    if (visibleWidth(candidate) <= w) return candidate
  }
  const tail = `${prefix}…/${segments[segments.length - 1] ?? ''}`
  return truncateToWidth(tail, w, '…')
}

function fitBranchPath(loc: string, pathLabel: string, budget: number): string {
  const width = Math.max(0, Math.floor(Number.isFinite(budget) ? budget : 0))
  if (width <= 0) return ''
  const full = `${loc} ${pathLabel}`
  if (visibleWidth(full) <= width) return full
  const locWidth = visibleWidth(loc)
  const pathBudget = width - locWidth - 1
  if (pathBudget >= 4) {
    return `${loc} ${truncatePathLabel(pathLabel, pathBudget)}`
  }
  const keptLoc = Math.max(0, Math.min(locWidth, width - 5))
  const clippedLoc = keptLoc > 0 ? truncateToWidth(loc, keptLoc, '…') : ''
  const keptPath = Math.max(1, width - visibleWidth(clippedLoc) - (clippedLoc === '' ? 0 : 1))
  const clippedPath = truncatePathLabel(pathLabel, keptPath)
  const combined = clippedLoc === '' ? clippedPath : `${clippedLoc} ${clippedPath}`
  return truncateToWidth(combined, width, '…')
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

function fitsLeftRight(left: string, right: string, w: number): boolean {
  return visibleWidth(left) + visibleWidth(right) + 2 <= w
}

function plainBadgeGroup(status: StatusSnapshot): string {
  const parts: string[] = [status.permission]
  const planLabel = formatPlanLabel(status)
  if (planLabel) parts.push(planLabel)
  if (status.mode && status.mode !== 'standard') parts.push(status.mode)
  return parts.join(' · ')
}

export interface StatusBarOptions {
  homeDir?: string
  getRightInset?: () => number
}

function clampRightInset(raw: number | undefined, width: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0
  return Math.max(0, Math.min(width - 1, Math.floor(raw)))
}

function padLineToWidth(line: string, width: number): string {
  const lw = visibleWidth(line)
  if (lw >= width) return truncateToWidth(line, width, '')
  return line + ' '.repeat(width - lw)
}

function effortLabel(status: StatusSnapshot): string | null {
  const effort = status.effort?.trim()
  if (!effort || effort === '-') return null
  return effort
}

function contextUsageLabel(status: StatusSnapshot): string | null {
  const label = formatContextLabel(status)
  return label === 'ctx --' ? null : label
}

function cacheUsageLabel(status: StatusSnapshot): string | null {
  const value = formatCacheHitPercentValue(status.cacheHitPercent)
  return value === '--' ? null : `cache ${value}%`
}

export class StatusBar implements Component {
  private status: StatusSnapshot
  private readonly homeDir: string
  private readonly getRightInset?: () => number
  private compact = false
  private maxRows: number | undefined = undefined
  private cachedKey = ''
  private cached: readonly string[] = []

  constructor(initial: StatusSnapshot, options: StatusBarOptions = {}) {
    this.status = { ...initial }
    this.homeDir = options.homeDir ?? process.env.HOME ?? os.homedir()
    this.getRightInset = options.getRightInset
  }

  setStatus(status: StatusSnapshot): void {
    this.status = { ...status }
    this.invalidate()
  }

  getStatus(): StatusSnapshot {
    return { ...this.status }
  }

  setCompact(compact: boolean): void {
    if (this.compact !== compact) {
      this.compact = compact
      this.invalidate()
    }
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

  private locLabel(): string {
    return this.status.worktreePath
      ? `wt:${shortCwdLabel(this.status.worktreePath)}`
      : (this.status.branch ?? 'no-git')
  }

  private renderTwoRows(w: number): readonly string[] {
    const sep = semantic.muted(' · ')
    const model = `  ${paint(this.status.model, { bold: true })}`
    const effort = effortLabel(this.status)
    const leftFull = effort === null ? model : `${model}${sep}${semantic.muted(effort)}`
    const badges = formatBadgeGroup(this.status)
    const permission = formatPermissionBadge(this.status.permission)
    let rowOne: string
    if (fitsLeftRight(leftFull, badges, w)) {
      rowOne = joinLeftRight(leftFull, badges, w)
    } else if (fitsLeftRight(model, badges, w)) {
      rowOne = joinLeftRight(model, badges, w)
    } else if (fitsLeftRight(model, permission, w)) {
      rowOne = joinLeftRight(model, permission, w)
    } else {
      rowOne = truncateToWidth(model, w, '…')
    }

    const loc = this.locLabel()
    const pathLabel = formatHomeRelativePath(this.status.cwd, this.homeDir)
    const branch = `${loc} ${pathLabel}`
    const ctx = contextUsageLabel(this.status)
    const cache = cacheUsageLabel(this.status)
    const candidates: string[] = []
    if (ctx !== null && cache !== null) candidates.push(`${ctx}${sep}${cache}`)
    if (ctx !== null) candidates.push(ctx)
    if (ctx === null && cache !== null) candidates.push(cache)
    let chosen: string | null = null
    for (const right of candidates) {
      const branchBudget = w - visibleWidth(right) - 4
      if (branchBudget >= visibleWidth(branch)) {
        chosen = right
        break
      }
    }
    let rowTwo: string
    if (chosen !== null) {
      rowTwo = joinLeftRight(`  ${semantic.muted(branch)}`, chosen, w)
    } else {
      const fitted = fitBranchPath(loc, pathLabel, Math.max(0, w - 2))
      rowTwo = fitted === '' ? '' : truncateToWidth(`  ${semantic.muted(fitted)}`, w, '')
    }
    return [rowOne, rowTwo]
  }

  private renderCompactRow(w: number): string {
    const sep = semantic.muted(' · ')
    const wModel = visibleWidth(this.status.model)
    if (w <= 2) return truncateToWidth(`  ${paint(this.status.model, { bold: true })}`, w, '')
    let line = `  ${paint(this.status.model, { bold: true })}`
    if (2 + wModel > w) return truncateToWidth(line, w, '')

    const badges = formatBadgeGroup(this.status)
    const badgesPlain = plainBadgeGroup(this.status)
    const pathLabel = formatHomeRelativePath(this.status.cwd, this.homeDir)
    const cacheLabel = cacheUsageLabel(this.status)
    const badgeStart = visibleWidth(line) + visibleWidth(sep)
    if (badgeStart + visibleWidth(badgesPlain) <= w) {
      line += `${sep}${badges}`
    } else if (badgeStart + visibleWidth(this.status.permission) <= w) {
      line += `${sep}${formatPermissionBadge(this.status.permission)}`
    } else {
      return truncateToWidth(line, w, '')
    }

    const remainingAfterBadges = w - visibleWidth(line)
    if (cacheLabel !== null) {
      const pathWithCache = `${sep}${semantic.muted(pathLabel)}${sep}${semantic.muted(cacheLabel)}`
      if (visibleWidth(pathWithCache) <= remainingAfterBadges) {
        return truncateToWidth(`${line}${pathWithCache}`, w, '')
      }
    }
    const pathOnly = `${sep}${semantic.muted(pathLabel)}`
    if (visibleWidth(pathOnly) <= remainingAfterBadges) {
      return truncateToWidth(`${line}${pathOnly}`, w, '')
    }
    const minPathBudget = 4
    const pathBudget = remainingAfterBadges - visibleWidth(sep)
    if (pathBudget >= minPathBudget) {
      const truncated = truncatePathLabel(pathLabel, pathBudget)
      return truncateToWidth(`${line}${sep}${semantic.muted(truncated)}`, w, '')
    }
    return truncateToWidth(line, w, '')
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1))
    const inset = clampRightInset(this.getRightInset?.(), w)
    const effW = Math.max(1, w - inset)
    const content = this.wantsTwoRows() ? this.renderTwoRows(effW) : [this.renderCompactRow(effW)]
    const out = content.map((line) => padLineToWidth(line, w))
    const key = `${w}|${inset}|${out.join('\n')}`
    if (key === this.cachedKey) return this.cached
    this.cachedKey = key
    this.cached = out
    return this.cached
  }
}

export interface HintBarOptions {
  getRightInset?: () => number
}

export class HintBar implements Component {
  private hint: string | null = null
  private quoteCount = 0
  private maxRows = 1
  private cachedKey = ''
  private cached: readonly string[] = []
  private readonly getRightInset?: () => number

  constructor(options: HintBarOptions = {}) {
    this.getRightInset = options.getRightInset
  }

  setHint(hint: string | null): void {
    this.hint = hint
    this.cachedKey = ''
  }

  setQuoteCount(count: number): void {
    const next = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0))
    if (this.quoteCount !== next) {
      this.quoteCount = next
      this.cachedKey = ''
    }
  }

  setMaxRows(maxRows: number): void {
    const next = Math.max(0, Math.floor(Number.isFinite(maxRows) ? maxRows : 0))
    if (this.maxRows !== next) {
      this.maxRows = next
      this.cachedKey = ''
    }
  }

  invalidate(): void {
    this.cachedKey = ''
  }

  render(width: number): readonly string[] {
    if (this.maxRows <= 0) return []
    const w = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1))
    const inset = clampRightInset(this.getRightInset?.(), w)
    const effW = Math.max(1, w - inset)
    let content: string | null = null
    if (this.hint !== null && this.hint !== '') {
      content = paint(this.hint, { color: 3 })
    } else if (this.quoteCount > 0) {
      content = semantic.primary(`view quote (${this.quoteCount}) ⇧→`)
    }
    if (content === null) {
      const blank = ['']
      const key = `${w}|${inset}|blank`
      if (key === this.cachedKey) return this.cached
      this.cachedKey = key
      this.cached = blank
      return this.cached
    }
    const line = padLineToWidth(truncateToWidth(`  ${content}`, effW, ''), w)
    const key = `${w}|${inset}|${line}`
    if (key === this.cachedKey) return this.cached
    this.cachedKey = key
    this.cached = [line]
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
