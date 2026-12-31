import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import type {
  McpServerStatus,
  SkillCatalogEntry,
  StatusSnapshot,
} from '../protocol/types.js'
import { joinLeftRight, padVisibleRight } from './layout-utils.js'
import {
  formatCacheHitPercentValue,
  formatHomeRelativePath,
  formatPermissionBadge,
  formatPlanLabel,
  formatTokensPerSecond,
  truncatePathLabel,
} from './status-bar.js'
import {
  BRAND_PRIMARY_HEX,
  PLAN_PURPLE_HEX,
  paintRowBackground,
  type AppAppearance,
} from './theme.js'
import type { TuiCopy } from './tui-copy.js'

export interface TelemetryRenderRow {
  text: string
  highlighted?: boolean
}

export interface TelemetryRowRange {
  start: number
  end: number
  headerEnd: number
}

export interface BuiltTelemetryRows {
  rows: TelemetryRenderRow[]
  ranges: Map<string, TelemetryRowRange>
  focusOrder: string[]
}

export const ZOOM_TWO_COL_MIN_WIDTH = 86

const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'
const NORMAL_INTENSITY = '\x1b[22m'
const FG_DEFAULT = '\x1b[39m'
const ANSI_MUTED = '\x1b[90m'
const ANSI_CYAN = '\x1b[36m'

function fgHex(hex: string): string {
  const clean = hex.replace(/^#/, '')
  const r = Number.parseInt(clean.slice(0, 2), 16)
  const g = Number.parseInt(clean.slice(2, 4), 16)
  const b = Number.parseInt(clean.slice(4, 6), 16)
  return `\x1b[38;2;${r};${g};${b}m`
}

interface TelemetryPalette {
  brand: string
  litPrimary: string
  system: string
  builtinTools: string
  mcpTools: string
  skills: string
  messages: string
  cacheRead: string
  cacheWrite: string
  uncached: string
  modelTime: string
  toolTime: string
  shimmer: string
  pegboard: string
  bufferDot: string
  amber: string
  danger: string
  success: string
  purple: string
}

const TELEMETRY_PALETTES: Record<AppAppearance, TelemetryPalette> = {
  dark: {
    brand: BRAND_PRIMARY_HEX,
    litPrimary: '#f1f5f9',
    system: '#3b82f6',
    builtinTools: '#c084fc',
    mcpTools: '#fb923c',
    skills: '#f472b6',
    messages: '#2dd4bf',
    cacheRead: '#34d399',
    cacheWrite: '#f0b429',
    uncached: '#64748b',
    modelTime: '#3b82f6',
    toolTime: '#f0b429',
    shimmer: '#e0f2fe',
    pegboard: '#5a6375',
    bufferDot: '#7c7055',
    amber: '#f0b429',
    danger: '#f87171',
    success: '#34d399',
    purple: PLAN_PURPLE_HEX,
  },
  light: {
    brand: '#1b52c4',
    litPrimary: '#181c24',
    system: '#1d4ed8',
    builtinTools: '#7e22ce',
    mcpTools: '#c2410c',
    skills: '#be185d',
    messages: '#0f766e',
    cacheRead: '#15803d',
    cacheWrite: '#b45309',
    uncached: '#64748b',
    modelTime: '#1d4ed8',
    toolTime: '#b45309',
    shimmer: '#1b52c4',
    pegboard: '#b8b3aa',
    bufferDot: '#a38956',
    amber: '#b45309',
    danger: '#dc2626',
    success: '#15803d',
    purple: '#7e22ce',
  },
}

export function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

export function easeOutCubic(t: number): number {
  const x = clamp01(t)
  return 1 - (1 - x) ** 3
}

function segmentProgress(globalT: number, delay: number, span: number): number {
  if (span <= 0) return 1
  return clamp01((globalT - delay) / span)
}

/** Compact token formatting with uppercase K / M / B units. */
export function formatCompactNumber(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '--'
  if (value === 0) return '0'
  if (value < 1000) return `${Math.round(value)}`
  if (value < 100_000) {
    const formatted = (value / 1000).toFixed(1)
    return `${formatted.endsWith('.0') ? formatted.slice(0, -2) : formatted}K`
  }
  if (value < 1_000_000) return `${Math.round(value / 1000)}K`
  if (value < 100_000_000) {
    const formatted = (value / 1_000_000).toFixed(2).replace(/\.?0+$/, '')
    return `${formatted}M`
  }
  if (value < 1_000_000_000) return `${Math.round(value / 1_000_000)}M`
  const bVal = (value / 1_000_000_000).toFixed(2).replace(/\.?0+$/, '')
  return `${bVal}B`
}

export function formatCompactTok(value: number | undefined): string {
  const num = formatCompactNumber(value)
  return num === '--' ? '--' : `${num} tok`
}

function formatDurationMs(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '--'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `${m}m ${String(s).padStart(2, '0')}s`
}

const BRAILLE_BITS: readonly (readonly [number, number])[] = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
]

const LED_FONT: Record<string, readonly string[]> = {
  '0': ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['01110', '10001', '00001', '00110', '00001', '10001', '01110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '10001', '01110'],
  '%': ['11001', '11010', '00100', '00100', '01011', '10011', '00000'],
  '-': ['00000', '00000', '00000', '01110', '00000', '00000', '00000'],
}

export function renderLedNumerals(text: string, colorHex: string): [string, string] {
  const grid: number[][] = Array.from({ length: 8 }, () => [])
  for (let idx = 0; idx < text.length; idx += 1) {
    const glyph = LED_FONT[text[idx] ?? '-'] ?? LED_FONT['-']!
    const gap = idx < text.length - 1 ? 3 : 0
    for (let r = 0; r < 7; r += 1) {
      const row = glyph[r] ?? '00000'
      for (const ch of row) grid[r]!.push(ch === '1' ? 1 : 0)
      for (let k = 0; k < gap; k += 1) grid[r]!.push(0)
    }
    grid[7]!.push(...Array<number>(5 + gap).fill(0))
  }
  const pixelW = grid[0]?.length ?? 0
  const cellCols = Math.ceil(pixelW / 2)
  const lines: string[] = []
  const fg = fgHex(colorHex)
  for (let br = 0; br < 2; br += 1) {
    let line = ''
    for (let bc = 0; bc < cellCols; bc += 1) {
      let mask = 0
      for (let dy = 0; dy < 4; dy += 1) {
        for (let dx = 0; dx < 2; dx += 1) {
          if (grid[br * 4 + dy]?.[bc * 2 + dx]) mask |= BRAILLE_BITS[dy]![dx]!
        }
      }
      line += mask === 0 ? ' ' : `${fg}${String.fromCodePoint(0x2800 + mask)}${FG_DEFAULT}`
    }
    lines.push(line)
  }
  return [lines[0] ?? '', lines[1] ?? '']
}

function allocateCells(values: readonly number[], totalCells: number): number[] {
  const sum = values.reduce((acc, v) => acc + Math.max(0, v), 0)
  if (totalCells <= 0 || sum <= 0) return values.map(() => 0)
  const raw = values.map((v) => (Math.max(0, v) / sum) * totalCells)
  const floors = raw.map((r) => Math.floor(r))
  let used = floors.reduce((a, b) => a + b, 0)
  for (let i = 0; i < values.length; i += 1) {
    if ((values[i] ?? 0) > 0 && floors[i] === 0 && used < totalCells) {
      floors[i] = 1
      used += 1
    }
  }
  const remainders = raw
    .map((r, i) => ({ i, rem: r - (floors[i] ?? 0) }))
    .sort((a, b) => b.rem - a.rem)
  let left = totalCells - used
  for (const item of remainders) {
    if (left <= 0) break
    floors[item.i] = (floors[item.i] ?? 0) + 1
    left -= 1
  }
  while (left < 0) {
    let maxIdx = 0
    for (let i = 1; i < floors.length; i += 1) {
      if ((floors[i] ?? 0) > (floors[maxIdx] ?? 0)) maxIdx = i
    }
    if ((floors[maxIdx] ?? 0) <= 0) break
    floors[maxIdx] = (floors[maxIdx] ?? 0) - 1
    left += 1
  }
  return floors
}

export interface PackedDotBarSegment {
  value: number
  color: string
}

export interface PackedDotBarOptions {
  totalCapacity?: number
  trackColor: string
  thresholdRatio?: number
  bufferColor?: string
  shimmerColor?: string
  animT?: number
}

/**
 * 1-row continuous packed 8-dot Braille (⣿) bar.
 * Unused normal space renders in legible muted-gray ⣿; unused auto-compact buffer renders as sparse ⢕.
 */
export function renderPackedDotBar(
  width: number,
  segments: readonly PackedDotBarSegment[],
  options: PackedDotBarOptions,
): string {
  const cellCount = Math.max(4, Math.floor(width))
  const animT = options.animT ?? 1
  const usedSum = segments.reduce((acc, seg) => acc + Math.max(0, seg.value), 0)
  const denom = options.totalCapacity !== undefined && options.totalCapacity > 0
    ? Math.max(options.totalCapacity, usedSum)
    : usedSum
  const targetUsed = denom > 0 ? Math.min(cellCount, Math.round((usedSum / denom) * cellCount)) : 0
  const activeUsed = Math.min(targetUsed, Math.round(targetUsed * easeOutCubic(animT)))

  const segCells = allocateCells(segments.map((s) => s.value), targetUsed)
  const segColors: string[] = []
  for (let i = 0; i < segments.length; i += 1) {
    const count = segCells[i] ?? 0
    const color = segments[i]!.color
    for (let c = 0; c < count; c += 1) segColors.push(color)
  }

  const thresholdIdx =
    typeof options.thresholdRatio === 'number' && options.thresholdRatio > 0 && options.thresholdRatio < 1
      ? Math.max(1, Math.min(cellCount - 1, Math.round(options.thresholdRatio * cellCount)))
      : -1

  const bufferColor = options.bufferColor ?? options.trackColor
  const out: string[] = []
  for (let i = 0; i < cellCount; i += 1) {
    if (i < activeUsed) {
      const isFrontier = animT < 0.98 && options.shimmerColor !== undefined && i >= activeUsed - 2
      const color = isFrontier ? options.shimmerColor! : (segColors[i] ?? options.shimmerColor ?? options.trackColor)
      out.push(`${fgHex(color)}⣿${FG_DEFAULT}`)
    } else if (thresholdIdx !== -1 && i >= thresholdIdx) {
      out.push(`${fgHex(bufferColor)}⢕${FG_DEFAULT}`)
    } else {
      out.push(`${fgHex(options.trackColor)}⣿${FG_DEFAULT}`)
    }
  }
  return out.join('')
}

function pressureToneHex(pct: number, pal: TelemetryPalette): string {
  if (pct >= 80) return pal.danger
  if (pct >= 65) return pal.amber
  return pal.litPrimary
}

export function effectiveContextTokens(status: StatusSnapshot | undefined): number | undefined {
  if (status === undefined) return undefined
  if (typeof status.projectedContextTokens === 'number' && Number.isFinite(status.projectedContextTokens)) {
    return status.projectedContextTokens
  }
  if (typeof status.contextTokens === 'number' && Number.isFinite(status.contextTokens)) {
    return status.contextTokens
  }
  if (
    typeof status.contextPercent === 'number'
    && Number.isFinite(status.contextPercent)
    && typeof status.contextWindow === 'number'
    && status.contextWindow > 0
  ) {
    return Math.round((status.contextPercent / 100) * status.contextWindow)
  }
  return undefined
}

export function effectiveContextPercent(status: StatusSnapshot | undefined): number | undefined {
  if (status === undefined) return undefined
  const tokens = effectiveContextTokens(status)
  if (tokens !== undefined && typeof status.contextWindow === 'number' && status.contextWindow > 0) {
    return Math.max(0, Math.min(100, (tokens / status.contextWindow) * 100))
  }
  if (typeof status.contextPercent === 'number' && Number.isFinite(status.contextPercent)) {
    return Math.max(0, Math.min(100, status.contextPercent))
  }
  return undefined
}

export interface ContextTabRenderParams {
  width: number
  zoomed: boolean
  status: StatusSnapshot | undefined
  appearance: AppAppearance
  t: TuiCopy
  motionT: number
  fromPct: number
}

function buildContextWindowSection(
  w: number,
  pal: TelemetryPalette,
  t: TuiCopy,
  status: StatusSnapshot | undefined,
  motionT: number,
  fromPct: number,
): TelemetryRenderRow[] {
  const rows: TelemetryRenderRow[] = []
  const effectiveTokens = effectiveContextTokens(status)
  const windowTokens = status?.contextWindow
  const pct = effectiveContextPercent(status)
  const thresholdRatio = status?.compactThresholdRatio

  if (pct === undefined) {
    rows.push({ text: `${BOLD}${t('sidebar.sectionContext')}${NORMAL_INTENSITY}` })
    rows.push({ text: '' })
    rows.push({
      text: renderPackedDotBar(w, [], {
        totalCapacity: windowTokens ?? 100,
        ...(thresholdRatio === undefined ? {} : { thresholdRatio }),
        bufferColor: pal.bufferDot,
        trackColor: pal.pegboard,
        animT: motionT,
      }),
    })
    rows.push({ text: '' })
    rows.push({ text: `  ${DIM}○${NORMAL_INTENSITY}  ${ANSI_MUTED}${t('sidebar.noUsageTitle')}${FG_DEFAULT}` })
    for (const line of wrapTextWithAnsi(t('sidebar.noUsageDesc'), Math.max(10, w - 5))) {
      rows.push({ text: `     ${DIM}${line}${NORMAL_INTENSITY}` })
    }
    return rows
  }

  const heroT = segmentProgress(motionT, 0, 0.8)
  const animatedPct = Math.max(0, Math.min(100, Math.round(fromPct + (pct - fromPct) * easeOutCubic(heroT))))
  const toneHex = pressureToneHex(pct, pal)

  const freedTokens =
    typeof status?.contextTokens === 'number'
    && typeof status?.projectedContextTokens === 'number'
    && status.contextTokens - status.projectedContextTokens >= 1000
      ? status.contextTokens - status.projectedContextTokens
      : 0
  const compactionCount = status?.compactionCount ?? 0
  const headerRight = freedTokens > 0
    ? `${fgHex(pal.success)}↓ ${formatCompactNumber(freedTokens)} ${t('sidebar.compactedDrop')}${FG_DEFAULT}`
    : compactionCount > 0
      ? `${ANSI_MUTED}${t('sidebar.compactedCount', { count: compactionCount })}${FG_DEFAULT}`
      : ''

  rows.push({
    text: headerRight === ''
      ? `${BOLD}${t('sidebar.sectionContext')}${NORMAL_INTENSITY}`
      : joinLeftRight(`${BOLD}${t('sidebar.sectionContext')}${NORMAL_INTENSITY}`, headerRight, w, 1),
  })
  rows.push({ text: '' })

  const [led0, led1] = renderLedNumerals(`${animatedPct}%`, toneHex)
  let line1Right = ''
  if (effectiveTokens !== undefined && windowTokens !== undefined && windowTokens > 0) {
    const full = `${fgHex(pal.litPrimary)}${formatCompactNumber(effectiveTokens)}${FG_DEFAULT} ${ANSI_MUTED}/ ${formatCompactNumber(windowTokens)} tok${FG_DEFAULT}`
    const short = `${fgHex(pal.litPrimary)}${formatCompactNumber(effectiveTokens)}${FG_DEFAULT} ${ANSI_MUTED}/ ${formatCompactNumber(windowTokens)}${FG_DEFAULT}`
    line1Right = visibleWidth(led0) + visibleWidth(full) + 2 <= w ? full : short
  } else if (effectiveTokens !== undefined) {
    line1Right = `${fgHex(pal.litPrimary)}${formatCompactTok(effectiveTokens)}${FG_DEFAULT}`
  }

  let line2Right = ''
  if (effectiveTokens !== undefined && windowTokens !== undefined && windowTokens > 0) {
    if (thresholdRatio !== undefined) {
      const toCompact = Math.round(windowTokens * thresholdRatio) - effectiveTokens
      line2Right = toCompact <= 0
        ? `${fgHex(pal.danger)}⚠ ${t('sidebar.aboveCompact')}${FG_DEFAULT}`
        : `${ANSI_MUTED}${t('sidebar.toCompact')} ${formatCompactNumber(toCompact)}${FG_DEFAULT}`
    } else {
      const free = Math.max(0, windowTokens - effectiveTokens)
      line2Right = `${ANSI_MUTED}${formatCompactNumber(free)} ${t('sidebar.freeSpace')}${FG_DEFAULT}`
    }
  }

  rows.push({ text: joinLeftRight(led0, line1Right, w, 1) })
  rows.push({ text: joinLeftRight(led1, line2Right, w, 1) })
  rows.push({ text: '' })

  const bd = status?.contextBreakdown
  const rawItems = bd === undefined
    ? []
    : [
        { label: t('sidebar.catSystem'), raw: bd.systemTokens, color: pal.system },
        { label: t('sidebar.catBuiltinTools'), raw: bd.builtinToolsTokens, color: pal.builtinTools },
        { label: t('sidebar.catMcpTools'), raw: bd.mcpToolsTokens, color: pal.mcpTools },
        { label: t('sidebar.catSkills'), raw: bd.skillsTokens, color: pal.skills },
        { label: t('sidebar.catMessages'), raw: bd.messageTokens, color: pal.messages },
      ].filter((item) => item.raw > 0)

  const bdSum = rawItems.reduce((acc, item) => acc + item.raw, 0)
  const barCapacity = windowTokens !== undefined && windowTokens > 0 ? windowTokens : 100
  const barTotalUsed = effectiveTokens !== undefined && windowTokens !== undefined && windowTokens > 0
    ? effectiveTokens
    : pct
  const barSegments: PackedDotBarSegment[] = rawItems.length > 0 && bdSum > 0
    ? rawItems.map((item) => ({
        value: (item.raw / bdSum) * barTotalUsed,
        color: item.color,
      }))
    : [{ value: barTotalUsed, color: pal.messages }]

  rows.push({
    text: renderPackedDotBar(w, barSegments, {
      totalCapacity: barCapacity,
      ...(thresholdRatio === undefined ? {} : { thresholdRatio }),
      bufferColor: pal.bufferDot,
      trackColor: pal.pegboard,
      shimmerColor: pal.shimmer,
      animT: heroT,
    }),
  })

  if (rawItems.length > 0 && bdSum > 0) {
    rows.push({ text: '' })
    for (const item of rawItems) {
      const share = Math.round((item.raw / bdSum) * 100)
      const left = `${fgHex(item.color)}●${FG_DEFAULT} ${ANSI_MUTED}${item.label}${FG_DEFAULT}`
      const fullRight = `~${formatCompactTok(item.raw)} ${ANSI_MUTED}${String(share).padStart(2, ' ')}%${FG_DEFAULT}`
      const shortRight = `~${formatCompactNumber(item.raw)} ${ANSI_MUTED}${String(share).padStart(2, ' ')}%${FG_DEFAULT}`
      const right = visibleWidth(left) + visibleWidth(fullRight) + 2 <= w ? fullRight : shortRight
      rows.push({ text: joinLeftRight(left, right, w, 2) })
    }
  }

  return rows
}

function buildTokenUsageSection(
  w: number,
  pal: TelemetryPalette,
  t: TuiCopy,
  status: StatusSnapshot | undefined,
  motionT: number,
): TelemetryRenderRow[] {
  const rows: TelemetryRenderRow[] = []
  const usage = status?.tokenUsage
  if (usage === undefined) return rows

  const billedIn = usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  const grandTotal = billedIn + usage.outputTokens
  if (grandTotal <= 0) return rows

  const barT = segmentProgress(motionT, 0.14, 0.72)

  rows.push({
    text: joinLeftRight(
      `${BOLD}${t('sidebar.sectionTokens')}${NORMAL_INTENSITY}`,
      `${fgHex(pal.litPrimary)}${BOLD}${formatCompactTok(grandTotal)}${RESET}`,
      w,
      1,
    ),
  })
  rows.push({ text: '' })

  if (billedIn > 0) {
    rows.push({
      text: renderPackedDotBar(
        w,
        [
          { value: usage.cacheReadTokens, color: pal.cacheRead },
          { value: usage.cacheWriteTokens, color: pal.cacheWrite },
          { value: usage.uncachedInputTokens, color: pal.uncached },
        ],
        { totalCapacity: billedIn, trackColor: pal.pegboard, shimmerColor: pal.shimmer, animT: barT },
      ),
    })
    rows.push({ text: '' })
  }

  const hitPctValue = status?.cacheHitPercent ?? (billedIn > 0 ? (usage.cacheReadTokens / billedIn) * 100 : undefined)
  const hitText = formatCacheHitPercentValue(hitPctValue)
  if (hitText !== '--' && hitPctValue !== undefined) {
    const hitColor = hitPctValue >= 60 ? pal.cacheRead : hitPctValue >= 30 ? pal.amber : pal.danger
    rows.push({
      text: joinLeftRight(
        `  ${ANSI_MUTED}${t('sidebar.cacheHit')}${FG_DEFAULT}`,
        `${fgHex(hitColor)}${BOLD}${hitText}%${RESET}`,
        w,
        2,
      ),
    })
  }
  rows.push({
    text: joinLeftRight(
      `${fgHex(pal.uncached)}●${FG_DEFAULT} ${ANSI_MUTED}${t('sidebar.cacheNew')}${FG_DEFAULT}`,
      formatCompactTok(usage.uncachedInputTokens),
      w,
      2,
    ),
  })
  rows.push({
    text: joinLeftRight(
      `${fgHex(pal.cacheRead)}●${FG_DEFAULT} ${ANSI_MUTED}${t('sidebar.cacheRead')}${FG_DEFAULT}`,
      formatCompactTok(usage.cacheReadTokens),
      w,
      2,
    ),
  })
  if (usage.cacheWriteTokens > 0) {
    rows.push({
      text: joinLeftRight(
        `${fgHex(pal.cacheWrite)}●${FG_DEFAULT} ${ANSI_MUTED}${t('sidebar.cacheWrite')}${FG_DEFAULT}`,
        formatCompactTok(usage.cacheWriteTokens),
        w,
        2,
      ),
    })
  }
  rows.push({
    text: joinLeftRight(
      `  ${ANSI_MUTED}${t('sidebar.outputTokens')}${FG_DEFAULT}`,
      formatCompactTok(usage.outputTokens),
      w,
      2,
    ),
  })
  return rows
}

function buildSessionRhythmSection(
  w: number,
  pal: TelemetryPalette,
  t: TuiCopy,
  status: StatusSnapshot | undefined,
  motionT: number,
): TelemetryRenderRow[] {
  const rows: TelemetryRenderRow[] = []
  const rhythm = status?.sessionRhythm
  if (rhythm === undefined || (rhythm.turns <= 0 && rhythm.steps <= 0)) return rows

  const barT = segmentProgress(motionT, 0.24, 0.72)
  const avgTps = rhythm.decodeMs > 0 && rhythm.decodeTokens > 0
    ? rhythm.decodeTokens / (rhythm.decodeMs / 1000)
    : undefined
  const avgTtft = rhythm.ttftSteps > 0 && rhythm.ttftMs > 0
    ? rhythm.ttftMs / rhythm.ttftSteps
    : undefined

  rows.push({
    text: joinLeftRight(
      `${BOLD}${t('sidebar.sectionRhythm')}${NORMAL_INTENSITY}`,
      `${ANSI_MUTED}${t('sidebar.turns')} ${rhythm.turns} · ${t('sidebar.steps')} ${rhythm.steps}${FG_DEFAULT}`,
      w,
      1,
    ),
  })

  const totalWall = rhythm.llmMs + rhythm.toolMs
  const textIndent = totalWall > 0 ? '  ' : ''

  if (totalWall > 0) {
    const llmPct = Math.round((rhythm.llmMs / totalWall) * 100)
    const toolPct = 100 - llmPct
    rows.push({ text: '' })
    rows.push({
      text: renderPackedDotBar(
        w,
        [
          { value: rhythm.llmMs, color: pal.modelTime },
          { value: rhythm.toolMs, color: pal.toolTime },
        ],
        { totalCapacity: totalWall, trackColor: pal.pegboard, shimmerColor: pal.shimmer, animT: barT },
      ),
    })
    rows.push({ text: '' })
    rows.push({
      text: joinLeftRight(
        `${fgHex(pal.modelTime)}●${FG_DEFAULT} ${ANSI_MUTED}${t('sidebar.modelTime')}${FG_DEFAULT}`,
        `${formatDurationMs(rhythm.llmMs)} ${ANSI_MUTED}${String(llmPct).padStart(2, ' ')}%${FG_DEFAULT}`,
        w,
        2,
      ),
    })
    rows.push({
      text: joinLeftRight(
        `${fgHex(pal.toolTime)}●${FG_DEFAULT} ${ANSI_MUTED}${t('sidebar.toolTime')}${FG_DEFAULT}`,
        `${formatDurationMs(rhythm.toolMs)} ${ANSI_MUTED}${String(toolPct).padStart(2, ' ')}%${FG_DEFAULT}`,
        w,
        2,
      ),
    })
  }

  if (avgTps !== undefined && Number.isFinite(avgTps) && avgTps > 0) {
    rows.push({
      text: joinLeftRight(
        `${textIndent}${ANSI_MUTED}${t('sidebar.genSpeed')}${FG_DEFAULT}`,
        `${formatTokensPerSecond(avgTps)} tok/s`,
        w,
        2,
      ),
    })
  }
  if (avgTtft !== undefined && Number.isFinite(avgTtft) && avgTtft > 0) {
    rows.push({
      text: joinLeftRight(
        `${textIndent}${ANSI_MUTED}${t('sidebar.ttftLabel')}${FG_DEFAULT}`,
        formatDurationMs(avgTtft),
        w,
        2,
      ),
    })
  }

  return rows
}

export function buildContextTabRows(params: ContextTabRenderParams): BuiltTelemetryRows {
  const { width: w, zoomed, status, appearance, t, motionT, fromPct } = params
  const pal = TELEMETRY_PALETTES[appearance]

  if (zoomed && w >= ZOOM_TWO_COL_MIN_WIDTH) {
    const gapCols = 5
    const leftW = Math.floor((w - gapCols) * 0.52)
    const rightW = w - gapCols - leftW
    const rightDiv = `${DIM}${'─'.repeat(Math.max(4, rightW))}${NORMAL_INTENSITY}`

    const leftRows = buildContextWindowSection(leftW, pal, t, status, motionT, fromPct)
    const rightRows: TelemetryRenderRow[] = []
    const economy = buildTokenUsageSection(rightW, pal, t, status, motionT)
    if (economy.length > 0) rightRows.push(...economy)
    const rhythm = buildSessionRhythmSection(rightW, pal, t, status, motionT)
    if (rhythm.length > 0) {
      if (rightRows.length > 0) rightRows.push({ text: '' }, { text: rightDiv }, { text: '' })
      rightRows.push(...rhythm)
    }

    const merged: TelemetryRenderRow[] = [{ text: '' }]
    const maxLen = Math.max(leftRows.length, rightRows.length)
    const vBar = `  ${DIM}│${NORMAL_INTENSITY}  `
    for (let i = 0; i < maxLen; i += 1) {
      const l = padVisibleRight(leftRows[i]?.text ?? '', leftW)
      const r = padVisibleRight(rightRows[i]?.text ?? '', rightW)
      merged.push({ text: `${l}${vBar}${r}` })
    }
    return { rows: merged, ranges: new Map(), focusOrder: [] }
  }

  const divider = `${DIM}${'─'.repeat(Math.max(4, w))}${NORMAL_INTENSITY}`
  const rows: TelemetryRenderRow[] = [{ text: '' }]
  rows.push(...buildContextWindowSection(w, pal, t, status, motionT, fromPct))

  const economy = buildTokenUsageSection(w, pal, t, status, motionT)
  if (economy.length > 0) {
    rows.push({ text: '' }, { text: divider }, { text: '' }, ...economy)
  }

  const rhythm = buildSessionRhythmSection(w, pal, t, status, motionT)
  if (rhythm.length > 0) {
    rows.push({ text: '' }, { text: divider }, { text: '' }, ...rhythm)
  }

  return { rows, ranges: new Map(), focusOrder: [] }
}

// ---------------------------------------------------------------------------
// Status Tab (Codex-inspired: Model/Provider/Reasoning/Permissions | Session/Dir/Branch | MCP/Skills)
// ---------------------------------------------------------------------------

export function classifyMcpServerState(
  server: McpServerStatus,
  reconnectingSet?: ReadonlySet<string>,
): 'ready' | 'connecting' | 'error' {
  if (reconnectingSet?.has(server.name)) return 'connecting'
  const s = server.status.trim().toLowerCase()
  if (s === 'ready' || s === 'connected' || s === 'ok') return 'ready'
  if (s === 'connecting' || s === 'starting' || s === 'reconnecting' || s === 'initializing' || s === 'pending') {
    return 'connecting'
  }
  return 'error'
}

export interface StatusTabRenderParams {
  width: number
  zoomed: boolean
  status: StatusSnapshot | undefined
  sessionId: string
  mcpServers: readonly McpServerStatus[]
  skills: readonly SkillCatalogEntry[]
  homeDir?: string
  appearance: AppAppearance
  selectionBgAnsi: string
  t: TuiCopy
  focusId: string | undefined
  expandedGroups: ReadonlySet<string>
  reconnectingServers: ReadonlySet<string>
}

function shortWorktreeName(worktreePath: string): string {
  const clean = worktreePath.replace(/\/+$/, '')
  const parts = clean.split('/').filter(Boolean)
  return `wt:${parts[parts.length - 1] ?? worktreePath}`
}

function buildStatusModelGroup(
  w: number,
  pal: TelemetryPalette,
  t: TuiCopy,
  status: StatusSnapshot | undefined,
): TelemetryRenderRow[] {
  const rows: TelemetryRenderRow[] = []
  if (status === undefined) return rows
  const kv = (k: string, v: string): TelemetryRenderRow => ({
    text: joinLeftRight(`${ANSI_MUTED}${k}${FG_DEFAULT}`, v, w, 2),
  })

  rows.push(kv(t('sidebar.provider'), status.provider))
  rows.push(kv(t('sidebar.model'), `${fgHex(pal.litPrimary)}${BOLD}${status.model}${RESET}`))

  const effort = status.effort?.trim()
  if (effort !== undefined && effort !== '' && effort !== '-') {
    rows.push(kv(t('sidebar.reasoning'), effort))
  }

  rows.push(kv(t('sidebar.permission'), formatPermissionBadge(status.permission)))

  const modeParts: string[] = []
  const planLabel = formatPlanLabel(status)
  if (planLabel !== '') modeParts.push(`${fgHex(pal.purple)}${BOLD}${planLabel}${RESET}`)
  if (status.mode !== undefined && status.mode !== '' && status.mode !== 'standard') {
    modeParts.push(`${ANSI_CYAN}${status.mode}${FG_DEFAULT}`)
  }
  if (modeParts.length > 0) {
    rows.push(kv(t('sidebar.mode'), modeParts.join(' · ')))
  }
  return rows
}

function buildStatusSessionGroup(
  w: number,
  t: TuiCopy,
  status: StatusSnapshot | undefined,
  sessionId: string,
  homeDir?: string,
): TelemetryRenderRow[] {
  const rows: TelemetryRenderRow[] = []
  const kv = (k: string, v: string): TelemetryRenderRow => ({
    text: joinLeftRight(`${ANSI_MUTED}${k}${FG_DEFAULT}`, v, w, 2),
  })

  if (sessionId !== '') {
    rows.push(kv(t('sidebar.session'), `${ANSI_MUTED}${sessionId}${FG_DEFAULT}`))
  }
  if (status !== undefined) {
    const homePath = formatHomeRelativePath(status.cwd, homeDir)
    const dirBudget = Math.max(10, w - visibleWidth(t('sidebar.cwd')) - 2)
    rows.push(kv(t('sidebar.cwd'), truncatePathLabel(homePath, dirBudget)))
    const branchBase = status.branch ?? 'no-git'
    const branchVal = status.worktreePath !== undefined && status.worktreePath !== ''
      ? `${branchBase} ${ANSI_MUTED}·${FG_DEFAULT} ${ANSI_CYAN}${shortWorktreeName(status.worktreePath)}${FG_DEFAULT}`
      : branchBase
    rows.push(kv(t('sidebar.branch'), branchVal))
  }
  return rows
}

function buildStatusExtensions(
  w: number,
  pal: TelemetryPalette,
  t: TuiCopy,
  mcpServers: readonly McpServerStatus[],
  skills: readonly SkillCatalogEntry[],
  isZoom: boolean,
  focusId: string | undefined,
  expandedGroups: ReadonlySet<string>,
  reconnectingServers: ReadonlySet<string>,
): BuiltTelemetryRows {
  const rows: TelemetryRenderRow[] = []
  const ranges = new Map<string, TelemetryRowRange>()
  const focusOrder: string[] = []
  const divider = `${DIM}${'─'.repeat(Math.max(4, w))}${NORMAL_INTENSITY}`

  // 1. MCP Servers
  let readyCount = 0
  let errorCount = 0
  for (const srv of mcpServers) {
    const st = classifyMcpServerState(srv, reconnectingServers)
    if (st === 'ready') readyCount += 1
    else if (st === 'error') errorCount += 1
  }
  const mcpBadge = mcpServers.length === 0
    ? `${ANSI_MUTED}0${FG_DEFAULT}`
    : errorCount > 0
      ? `${fgHex(pal.danger)}${readyCount}/${mcpServers.length} ${t('sidebar.mcpReady')}${FG_DEFAULT}`
      : `${fgHex(pal.success)}${readyCount}/${mcpServers.length} ${t('sidebar.mcpReady')}${FG_DEFAULT}`

  const mcpGroupId = 'group:mcp'
  if (!isZoom) focusOrder.push(mcpGroupId)
  const mcpHeaderFocused = !isZoom && focusId === mcpGroupId
  const mcpExpanded = isZoom || expandedGroups.has('mcp')
  const mcpStart = rows.length
  const mcpChevron = mcpExpanded ? '▾' : '▸'
  const mcpChevronStyled = mcpHeaderFocused
    ? `${fgHex(pal.brand)}${mcpChevron}${FG_DEFAULT}`
    : `${ANSI_MUTED}${mcpChevron}${FG_DEFAULT}`
  rows.push({
    text: joinLeftRight(`${mcpChevronStyled} ${BOLD}${t('sidebar.sectionMcp')}${NORMAL_INTENSITY}`, mcpBadge, w, 1),
    highlighted: mcpHeaderFocused,
  })
  ranges.set(mcpGroupId, { start: mcpStart, end: mcpStart, headerEnd: mcpStart })

  if (mcpExpanded) {
    rows.push({ text: '' })
    if (mcpServers.length === 0) {
      rows.push({ text: `  ${ANSI_MUTED}${t('sidebar.noMcp')}${FG_DEFAULT}` })
    } else {
      for (const srv of mcpServers) {
        const itemId = `mcp:${srv.name}`
        focusOrder.push(itemId)
        const itemFocused = focusId === itemId
        const rowIdx = rows.length
        const kind = classifyMcpServerState(srv, reconnectingServers)
        const dot = kind === 'ready'
          ? `${fgHex(pal.success)}●${FG_DEFAULT}`
          : kind === 'connecting'
            ? `${fgHex(pal.amber)}○${FG_DEFAULT}`
            : `${fgHex(pal.danger)}○${FG_DEFAULT}`
        const nameText = itemFocused ? `${BOLD}${srv.name}${NORMAL_INTENSITY}` : srv.name
        const left = `${dot} ${nameText}`
        let right: string
        if (kind === 'ready') {
          right = srv.toolCount !== undefined
            ? `${ANSI_MUTED}${srv.toolCount} ${t('sidebar.toolsUnit')}${FG_DEFAULT}`
            : `${ANSI_MUTED}${t('sidebar.mcpReady')}${FG_DEFAULT}`
        } else if (kind === 'connecting') {
          right = `${fgHex(pal.amber)}${t('sidebar.mcpConnecting')}${FG_DEFAULT}`
        } else {
          const errText = srv.lastError?.trim() || t('sidebar.mcpDisconnected')
          const budget = Math.max(8, w - visibleWidth(left) - 2)
          right = `${fgHex(pal.danger)}${truncateToWidth(errText, budget, '…')}${FG_DEFAULT}`
        }
        rows.push({
          text: joinLeftRight(left, right, w, 2),
          highlighted: itemFocused,
        })
        ranges.set(itemId, { start: rowIdx, end: rowIdx, headerEnd: rowIdx })
      }
    }
  }

  rows.push({ text: '' }, { text: divider }, { text: '' })

  // 2. Skills
  const skillsGroupId = 'group:skills'
  if (!isZoom) focusOrder.push(skillsGroupId)
  const skHeaderFocused = !isZoom && focusId === skillsGroupId
  const skExpanded = isZoom || expandedGroups.has('skills')
  const skStart = rows.length
  const skChevron = skExpanded ? '▾' : '▸'
  const skChevronStyled = skHeaderFocused
    ? `${fgHex(pal.brand)}${skChevron}${FG_DEFAULT}`
    : `${ANSI_MUTED}${skChevron}${FG_DEFAULT}`
  rows.push({
    text: joinLeftRight(
      `${skChevronStyled} ${BOLD}${t('sidebar.sectionSkills')}${NORMAL_INTENSITY}`,
      `${ANSI_MUTED}${skills.length}${FG_DEFAULT}`,
      w,
      1,
    ),
    highlighted: skHeaderFocused,
  })
  ranges.set(skillsGroupId, { start: skStart, end: skStart, headerEnd: skStart })

  if (skExpanded) {
    rows.push({ text: '' })
    if (skills.length === 0) {
      rows.push({ text: `  ${ANSI_MUTED}${t('sidebar.noSkills')}${FG_DEFAULT}` })
    } else {
      for (const sk of skills) {
        const left = `${fgHex(pal.skills)}●${FG_DEFAULT} ${sk.name}`
        if (isZoom && w >= 40 && sk.description.trim() !== '') {
          const descBudget = Math.max(10, w - visibleWidth(left) - 2)
          rows.push({
            text: joinLeftRight(
              left,
              `${ANSI_MUTED}${truncateToWidth(sk.description, descBudget, '…')}${FG_DEFAULT}`,
              w,
              2,
            ),
          })
        } else {
          rows.push({ text: left })
        }
      }
    }
  }

  return { rows, ranges, focusOrder }
}

export function buildStatusTabRows(params: StatusTabRenderParams): BuiltTelemetryRows {
  const {
    width: w,
    zoomed,
    status,
    sessionId,
    mcpServers,
    skills,
    homeDir,
    appearance,
    selectionBgAnsi,
    t,
    focusId,
    expandedGroups,
    reconnectingServers,
  } = params
  const pal = TELEMETRY_PALETTES[appearance]

  if (zoomed && w >= ZOOM_TWO_COL_MIN_WIDTH) {
    const gapCols = 5
    const leftW = Math.floor((w - gapCols) * 0.44)
    const rightW = w - gapCols - leftW
    const leftDiv = `${DIM}${'─'.repeat(Math.max(4, leftW))}${NORMAL_INTENSITY}`

    const leftRows: TelemetryRenderRow[] = []
    const modelRows = buildStatusModelGroup(leftW, pal, t, status)
    if (modelRows.length > 0) leftRows.push(...modelRows)
    const sessionRows = buildStatusSessionGroup(leftW, t, status, sessionId, homeDir)
    if (sessionRows.length > 0) {
      if (leftRows.length > 0) leftRows.push({ text: '' }, { text: leftDiv }, { text: '' })
      leftRows.push(...sessionRows)
    }

    const ext = buildStatusExtensions(
      rightW,
      pal,
      t,
      mcpServers,
      skills,
      true,
      focusId,
      expandedGroups,
      reconnectingServers,
    )

    const merged: TelemetryRenderRow[] = [{ text: '' }]
    const maxLen = Math.max(leftRows.length, ext.rows.length)
    const vBar = `  ${DIM}│${NORMAL_INTENSITY}  `
    const ranges = new Map<string, TelemetryRowRange>()
    for (const [k, r] of ext.ranges) {
      ranges.set(k, { start: r.start + 1, end: r.end + 1, headerEnd: r.headerEnd + 1 })
    }
    for (let i = 0; i < maxLen; i += 1) {
      const l = padVisibleRight(leftRows[i]?.text ?? '', leftW)
      const rRow = ext.rows[i]
      let r = padVisibleRight(rRow?.text ?? '', rightW)
      if (rRow?.highlighted) {
        r = paintRowBackground(r, selectionBgAnsi)
      }
      merged.push({ text: `${l}${vBar}${r}` })
    }
    return { rows: merged, ranges, focusOrder: ext.focusOrder }
  }

  const divider = `${DIM}${'─'.repeat(Math.max(4, w))}${NORMAL_INTENSITY}`
  const rows: TelemetryRenderRow[] = [{ text: '' }]

  const modelRows = buildStatusModelGroup(w, pal, t, status)
  if (modelRows.length > 0) {
    rows.push(...modelRows)
    rows.push({ text: '' }, { text: divider }, { text: '' })
  }

  const sessionRows = buildStatusSessionGroup(w, t, status, sessionId, homeDir)
  if (sessionRows.length > 0) {
    rows.push(...sessionRows)
    rows.push({ text: '' }, { text: divider }, { text: '' })
  }

  const baseOffset = rows.length
  const ext = buildStatusExtensions(
    w,
    pal,
    t,
    mcpServers,
    skills,
    false,
    focusId,
    expandedGroups,
    reconnectingServers,
  )
  rows.push(...ext.rows)

  const ranges = new Map<string, TelemetryRowRange>()
  for (const [k, r] of ext.ranges) {
    ranges.set(k, {
      start: baseOffset + r.start,
      end: baseOffset + r.end,
      headerEnd: baseOffset + r.headerEnd,
    })
  }
  return { rows, ranges, focusOrder: ext.focusOrder }
}
