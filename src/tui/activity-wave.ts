export type ActivityGroup = 'thinking' | 'exploring' | 'acting' | 'waiting'

export interface ClassifiedTool {
  group: ActivityGroup
  readOnlyExplore: boolean
  verb: string
  target?: string
}

type Rgb = [number, number, number]
type Palette = readonly [string, string, string, string]

interface WaveTheme {
  palette: Palette
  speed: number
  shimmerBase: string
  shimmerPeak: string
}

const THEMES: Record<ActivityGroup, WaveTheme> = {
  thinking: {
    palette: ['#103b94', '#2663eb', '#75a6ff', '#e0eeff'],
    speed: 1,
    shimmerBase: '#8fa3bf',
    shimmerPeak: '#e8f2ff',
  },
  exploring: {
    palette: ['#134e5c', '#2395b0', '#79d4ea', '#e0fbff'],
    speed: 0.95,
    shimmerBase: '#8baab3',
    shimmerPeak: '#e0fbff',
  },
  acting: {
    palette: ['#784b00', '#cf9317', '#f3ca65', '#fff6d6'],
    speed: 1.55,
    shimmerBase: '#b8a88a',
    shimmerPeak: '#fff6d6',
  },
  waiting: {
    palette: ['#134e5c', '#2395b0', '#79d4ea', '#e0fbff'],
    speed: 0.65,
    shimmerBase: '#8baab3',
    shimmerPeak: '#e0fbff',
  },
}

export const BASE_CYCLE_TICKS = 34

const BRAILLE_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
] as const

function normalizeTick(tick: number): number {
  return Number.isFinite(tick) ? Math.max(0, Math.floor(tick)) : 0
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function easeOutCubic(value: number): number {
  const t = clamp01(value)
  return 1 - (1 - t) ** 3
}

function easeInOutSine(value: number): number {
  return 0.5 - 0.5 * Math.cos(Math.PI * clamp01(value))
}

function hexToRgb(hex: string): Rgb {
  const value = Number.parseInt(hex.slice(1), 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

function lerpRgb(from: Rgb, to: Rgb, amount: number): Rgb {
  return [
    Math.round(from[0] + (to[0] - from[0]) * amount),
    Math.round(from[1] + (to[1] - from[1]) * amount),
    Math.round(from[2] + (to[2] - from[2]) * amount),
  ]
}

function samplePalette(palette: Palette, progress: number): Rgb {
  const scaled = clamp01(progress) * (palette.length - 1)
  const index = Math.min(palette.length - 2, Math.floor(scaled))
  const fraction = scaled - index
  return lerpRgb(hexToRgb(palette[index] ?? palette[0]), hexToRgb(palette[index + 1] ?? palette[3]), fraction)
}

function paintRgb(text: string, rgb: Rgb, bold = false): string {
  return `\x1b[${bold ? '1;' : ''}38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\x1b[0m`
}

function encodeBraille(grid: readonly (readonly boolean[])[]): string[] {
  const chars: string[] = []
  for (let cell = 0; cell < 6; cell += 1) {
    let mask = 0
    for (let row = 0; row < 4; row += 1) {
      const bits = BRAILLE_BITS[row]
      if (grid[row]?.[cell * 2]) mask |= bits?.[0] ?? 0
      if (grid[row]?.[cell * 2 + 1]) mask |= bits?.[1] ?? 0
    }
    chars.push(String.fromCharCode(0x2800 + mask))
  }
  return chars
}

function paintCells(grid: readonly (readonly boolean[])[], brightness: readonly number[], theme: WaveTheme): string {
  return encodeBraille(grid)
    .map((char, index) => {
      if (char === '\u2800') return ' '
      const color = samplePalette(
        theme.palette,
        ((brightness[index * 2] ?? 0) + (brightness[index * 2 + 1] ?? 0)) / 2,
      )
      return paintRgb(char, color)
    })
    .join('')
}

function renderBeachSurf(tick: number, theme: WaveTheme, crestScale: number): string {
  const cols = 12
  const grid = Array.from({ length: 4 }, () => Array<boolean>(cols).fill(false))
  const brightness = Array<number>(cols).fill(0)
  const cycle = Math.max(18, Math.round(34 / theme.speed))
  const phase = (tick % cycle) / cycle

  if (phase < 0.48) {
    const progress = easeOutCubic(phase / 0.48)
    const crestX = -1.5 + progress * (cols + 1)
    const crestHeight = (2.6 + 1.15 * Math.sin(progress * Math.PI * 0.85)) * crestScale
    for (let x = 0; x < cols; x += 1) {
      const distance = x - crestX
      if (distance > 1.2) {
        if (x === 0) {
          grid[3]![x] = true
          brightness[x] = 0.08
        }
        continue
      }
      let height = 0
      let glow = 0
      if (distance >= -0.8) {
        const face = clamp01(1 - (distance + 0.8) / 2)
        height = crestHeight * face
        glow = 0.72 + 0.28 * face
      } else {
        const tail = Math.exp(distance / 4.2)
        height = Math.max(0.85, crestHeight * (0.28 + 0.72 * tail))
        glow = 0.12 + 0.68 * tail
      }
      const dots = Math.min(4, Math.max(1, Math.round(height)))
      for (let dot = 0; dot < dots; dot += 1) grid[3 - dot]![x] = true
      brightness[x] = glow
    }
  } else if (phase < 0.66) {
    const progress = (phase - 0.48) / 0.18
    const reach = cols - 1 - progress * 0.4
    for (let x = 0; x < cols; x += 1) {
      const nearShore = clamp01((x - (cols - 5)) / 5)
      const height = x <= reach ? Math.max(1, Math.round((1 - progress * 0.55) * (1.3 + 1.5 * nearShore))) : 0
      for (let dot = 0; dot < height; dot += 1) grid[3 - dot]![x] = true
      if (progress < 0.42 && x === cols - 2) {
        const sprayRow = (x + Math.floor(progress * 4)) % 2 === 0 ? 1 : 0
        grid[sprayRow]![x] = true
      }
      brightness[x] = clamp01(0.25 + 0.75 * nearShore * (1 - progress * 0.35))
    }
  } else if (phase < 0.9) {
    const progress = easeInOutSine((phase - 0.66) / 0.24)
    const edge = (cols - 1) * (1 - progress * 0.88)
    for (let x = 0; x <= Math.floor(edge); x += 1) {
      const distance = edge - x
      grid[3]![x] = true
      if (distance > 4 && progress < 0.45 && x < 4) grid[2]![x] = true
      const rim = Math.exp(-distance / 1.8)
      brightness[x] = clamp01((0.12 + 0.55 * rim) * (1 - progress * 0.65))
    }
  } else {
    const progress = (phase - 0.9) / 0.1
    for (let x = 0; x < 2; x += 1) {
      grid[3]![x] = true
      brightness[x] = 0.08 + 0.12 * progress
    }
  }

  return paintCells(grid, brightness, theme)
}

function renderCalmSwell(tick: number, theme: WaveTheme): string {
  const cols = 12
  const grid = Array.from({ length: 4 }, () => Array<boolean>(cols).fill(false))
  const brightness = Array<number>(cols).fill(0)
  const cycle = Math.max(24, Math.round(52 / theme.speed))
  const phase = ((tick % cycle) / cycle) * Math.PI * 2

  for (let x = 0; x < cols; x += 1) {
    const primary = (Math.sin(x * 0.72 - phase) + 1) / 2
    const secondary = (Math.sin(x * 0.31 - phase * 0.5 + 1.2) + 1) / 2
    grid[3]![x] = true
    if (primary * 0.72 + secondary * 0.28 > 0.37) grid[2]![x] = true
    brightness[x] = 0.16 + 0.54 * primary
  }
  return paintCells(grid, brightness, theme)
}

interface WaveShape {
  heights: number[]
  glow: number[]
}

function normalizePhase(phase: number): number {
  if (!Number.isFinite(phase)) return 0
  return ((phase % 1) + 1) % 1
}

function beachSurfShape(phase: number, crestScale: number): WaveShape {
  const cols = 12
  const heights = Array<number>(cols).fill(0)
  const glow = Array<number>(cols).fill(0)
  const p = normalizePhase(phase)

  if (p < 0.48) {
    const progress = easeOutCubic(p / 0.48)
    const crestX = -1.5 + progress * (cols + 1)
    const crestHeight = (2.6 + 1.15 * Math.sin(progress * Math.PI * 0.85)) * crestScale
    for (let x = 0; x < cols; x += 1) {
      const distance = x - crestX
      if (distance > 1.2) {
        if (x === 0) {
          heights[x] = 1
          glow[x] = 0.08
        }
        continue
      }
      if (distance >= -0.8) {
        const face = clamp01(1 - (distance + 0.8) / 2)
        heights[x] = Math.max(1, crestHeight * face)
        glow[x] = 0.72 + 0.28 * face
      } else {
        const tail = Math.exp(distance / 4.2)
        heights[x] = Math.max(1, Math.max(0.85, crestHeight * (0.28 + 0.72 * tail)))
        glow[x] = 0.12 + 0.68 * tail
      }
    }
  } else if (p < 0.66) {
    const progress = (p - 0.48) / 0.18
    const reach = cols - 1 - progress * 0.4
    for (let x = 0; x < cols; x += 1) {
      const nearShore = clamp01((x - (cols - 5)) / 5)
      if (x <= reach) {
        heights[x] = Math.max(1, Math.round((1 - progress * 0.55) * (1.3 + 1.5 * nearShore)))
      }
      if (progress < 0.42 && x === cols - 2) {
        const sprayRow = (x + Math.floor(progress * 4)) % 2 === 0 ? 1 : 0
        heights[x] = Math.max(heights[x] ?? 0, sprayRow === 0 ? 4 : 3)
      }
      glow[x] = clamp01(0.25 + 0.75 * nearShore * (1 - progress * 0.35))
    }
  } else if (p < 0.9) {
    const progress = easeInOutSine((p - 0.66) / 0.24)
    const edge = (cols - 1) * (1 - progress * 0.88)
    for (let x = 0; x <= Math.floor(edge); x += 1) {
      const distance = edge - x
      heights[x] = distance > 4 && progress < 0.45 && x < 4 ? 2 : 1
      const rim = Math.exp(-distance / 1.8)
      glow[x] = clamp01((0.12 + 0.55 * rim) * (1 - progress * 0.65))
    }
  } else {
    const progress = (p - 0.9) / 0.1
    for (let x = 0; x < 2; x += 1) {
      heights[x] = 1
      glow[x] = 0.08 + 0.12 * progress
    }
  }

  return { heights, glow }
}

function calmSwellShape(phase: number): WaveShape {
  const cols = 12
  const heights = Array<number>(cols).fill(0)
  const glow = Array<number>(cols).fill(0)
  const angle = normalizePhase(phase) * Math.PI * 2

  for (let x = 0; x < cols; x += 1) {
    const primary = (Math.sin(x * 0.72 - angle) + 1) / 2
    const secondary = (Math.sin(x * 0.31 - angle * 0.5 + 1.2) + 1) / 2
    const wave = primary * 0.72 + secondary * 0.28
    heights[x] = 1 + clamp01((wave - 0.37) / 0.25)
    glow[x] = 0.16 + 0.54 * primary
  }

  return { heights, glow }
}

function blendShapes(from: WaveShape, to: WaveShape, amount: number): WaveShape {
  const mix = clamp01(amount)
  const heights = from.heights.map((height, index) =>
    height + ((to.heights[index] ?? 0) - height) * mix,
  )
  const glow = from.glow.map((value, index) => value + ((to.glow[index] ?? 0) - value) * mix)
  return { heights, glow }
}

function rasterizeShape(shape: WaveShape, theme: WaveTheme): string {
  const cols = 12
  const grid = Array.from({ length: 4 }, () => Array<boolean>(cols).fill(false))
  const brightness = Array<number>(cols).fill(0)

  for (let x = 0; x < cols; x += 1) {
    const height = shape.heights[x] ?? 0
    const dots = height > 0 ? Math.min(4, Math.max(1, Math.round(height))) : 0
    for (let dot = 0; dot < dots; dot += 1) grid[3 - dot]![x] = true
    brightness[x] = shape.glow[x] ?? 0
  }

  return paintCells(grid, brightness, theme)
}

export function advanceWavePhase(currentPhase: number, group: ActivityGroup): number {
  const phase = normalizePhase(currentPhase)
  return (phase + THEMES[group].speed / BASE_CYCLE_TICKS) % 1
}

export function renderBeachSurfWaveAtPhase(
  phase: number,
  group: ActivityGroup,
  options: { calmMix?: number } = {},
): string {
  const theme = THEMES[group]
  const normalized = normalizePhase(phase)
  const fallbackCalm = group === 'waiting' ? 1 : 0
  const requestedCalm = options.calmMix ?? fallbackCalm
  const calmMix = clamp01(Number.isFinite(requestedCalm) ? requestedCalm : fallbackCalm)
  const crestScale = group === 'acting' ? 1.22 : group === 'exploring' || group === 'waiting' ? 0.78 : 1

  const surf = beachSurfShape(normalized, crestScale)
  if (calmMix <= 0) return rasterizeShape(surf, theme)
  const calm = calmSwellShape(normalized)
  if (calmMix >= 1) return rasterizeShape(calm, theme)
  return rasterizeShape(blendShapes(surf, calm, calmMix), theme)
}

export function renderBeachSurfWave(tick: number, group: ActivityGroup): string {
  const frame = normalizeTick(tick)
  const theme = THEMES[group]
  if (group === 'waiting') return renderCalmSwell(frame, theme)
  const crestScale = group === 'exploring' ? 0.78 : group === 'acting' ? 1.22 : 1
  return renderBeachSurf(frame, theme, crestScale)
}

export function renderShimmerLabel(label: string, tick: number, group: ActivityGroup): string {
  if (label === '') return ''
  const frame = normalizeTick(tick)
  const theme = THEMES[group]
  const base = hexToRgb(theme.shimmerBase)
  const peak = hexToRgb(theme.shimmerPeak)
  const chars = [...label]
  const sweep = ((frame * 0.42) % (chars.length + 14)) - 6
  return chars
    .map((char, index) => {
      const distance = Math.abs(index - sweep)
      const glow = distance < 3.5 ? Math.cos((distance / 3.5) * (Math.PI / 2)) ** 2 : 0
      return paintRgb(char, lerpRgb(base, peak, glow), glow > 0.58)
    })
    .join('')
}

export function extractThinkingHeadline(thinkingText: string): string | undefined {
  for (const line of thinkingText.split('\n')) {
    const match = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    const headline = match?.[1]?.replace(/\s+/g, ' ').trim()
    if (headline) return headline
  }
  return undefined
}

type JsonRecord = Record<string, unknown>

function parseJsonRecord(text: string): JsonRecord | undefined {
  if (text.trim() === '') return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as JsonRecord : undefined
  } catch {
    return undefined
  }
}

function stringValue(record: JsonRecord | undefined, keys: readonly string[]): string | undefined {
  if (record === undefined) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

function firstArrayString(record: JsonRecord | undefined, key: string): string | undefined {
  const value = record?.[key]
  if (!Array.isArray(value)) return undefined
  return value.find((item): item is string => typeof item === 'string' && item.trim() !== '')
}

function decodePartialJsonString(text: string, start: number): string | undefined {
  if (text[start] !== '"') return undefined
  let out = ''
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index]
    if (char === undefined) break
    if (char === '"') return out
    if (char !== '\\') {
      out += char
      continue
    }
    const escaped = text[index + 1]
    if (escaped === undefined) return out
    index += 1
    if (escaped === '"' || escaped === '\\' || escaped === '/') out += escaped
    else if (escaped === 'b') out += '\b'
    else if (escaped === 'f') out += '\f'
    else if (escaped === 'n') out += '\n'
    else if (escaped === 'r') out += '\r'
    else if (escaped === 't') out += '\t'
    else if (escaped === 'u') {
      const hex = text.slice(index + 1, index + 5)
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return out
      out += String.fromCharCode(Number.parseInt(hex, 16))
      index += 4
    } else {
      out += escaped
    }
  }
  return out
}

function partialStringValue(text: string, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const match = new RegExp(`"${key}"\\s*:\\s*"`).exec(text)
    if (match === null) continue
    const value = decodePartialJsonString(text, match.index + match[0].length - 1)
    if (value !== undefined && value !== '') return value
  }
  return undefined
}

function partialFirstArrayString(text: string, key: string): string | undefined {
  const match = new RegExp(`"${key}"\\s*:\\s*\\[\\s*"`).exec(text)
  if (match === null) return undefined
  return decodePartialJsonString(text, match.index + match[0].length - 1)
}

function extractTarget(name: string, argsText: string, args: JsonRecord | undefined): string | undefined {
  const stringArg = (keys: readonly string[]): string | undefined =>
    stringValue(args, keys) ?? partialStringValue(argsText, keys)

  if (name === 'glob') return stringArg(['pattern'])
  if (name === 'grep') {
    const pattern = stringArg(['pattern'])
    const path = stringArg(['path', 'file_path', 'filePath', 'include'])
    return pattern !== undefined && path !== undefined ? `${pattern} in ${path}` : pattern ?? path
  }
  if (name === 'web_search') {
    return firstArrayString(args, 'queries')
      ?? partialFirstArrayString(argsText, 'queries')
      ?? stringArg(['query'])
  }
  if (name === 'web_fetch') return stringArg(['url', 'uri'])
  if (name === 'bash' || name === 'pwsh' || name === 'run_code') {
    return stringArg(['command', 'code'])
  }
  if (name === 'skill') return stringArg(['name', 'skill'])
  if (name === 'send_message') return stringArg(['message', 'target', 'agent', 'name'])
  if (name === 'wait_agent') return stringArg(['ids', 'id', 'name', 'agent'])
  if (name.includes('subagent')) return stringArg(['agent', 'description', 'prompt', 'task'])
  if (name === 'read' || name === 'read_image' || name === 'edit' || name === 'write'
    || name === 'apply_patch' || name === 'str_replace_editor') {
    return stringArg(['file_path', 'filePath', 'path', 'file'])
  }
  return stringArg(['path', 'file_path', 'filePath', 'pattern', 'query', 'url', 'command', 'prompt', 'description'])
}

export function classifyToolActivity(toolName: string, argsText = ''): ClassifiedTool {
  const name = toolName.trim().toLowerCase()
  const args = parseJsonRecord(argsText)
  const target = extractTarget(name, argsText, args)
  const withTarget = (activity: Omit<ClassifiedTool, 'target'>): ClassifiedTool => ({
    ...activity,
    ...(target === undefined ? {} : { target }),
  })

  if (/^mcp(?:__|[.:/])/.test(name)) return withTarget({ group: 'acting', readOnlyExplore: false, verb: 'Calling' })
  if (name === 'wait_agent') return withTarget({ group: 'waiting', readOnlyExplore: false, verb: 'Waiting' })
  if (name === 'send_message' || name === 'interrupt_agent' || name.includes('subagent')) {
    return withTarget({ group: 'acting', readOnlyExplore: false, verb: 'Delegating' })
  }
  if (name === 'read' || name === 'read_image') {
    return withTarget({ group: 'exploring', readOnlyExplore: true, verb: 'Reading' })
  }
  if (name === 'glob' || name === 'grep') {
    return withTarget({ group: 'exploring', readOnlyExplore: true, verb: 'Searching' })
  }
  if (name === 'web_search' || name === 'web_fetch') {
    return withTarget({ group: 'exploring', readOnlyExplore: false, verb: 'Browsing' })
  }
  if (name === 'edit' || name === 'write' || name === 'apply_patch' || name === 'str_replace_editor') {
    return withTarget({ group: 'acting', readOnlyExplore: false, verb: 'Editing' })
  }
  if (name === 'bash' || name === 'pwsh' || name === 'run_code') {
    return withTarget({ group: 'acting', readOnlyExplore: false, verb: 'Running' })
  }
  return withTarget({ group: 'acting', readOnlyExplore: false, verb: 'Calling' })
}
