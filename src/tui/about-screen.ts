import { execFile } from 'node:child_process'
import {
  isKeyRelease,
  matchesKey,
  truncateToWidth,
  type Terminal,
} from '@earendil-works/pi-tui'
import { BRAND_PRIMARY_HEX } from './theme.js'

export const ABOUT_CARD_WIDTH = 30
export const ABOUT_WAVE_ROWS = 6
export const ABOUT_TITLE = 'DeepSeek Harness CLI'
export const ABOUT_AUTHOR = 'Yatu'
export const ABOUT_LICENSE = 'MIT'

const DOT_W = ABOUT_CARD_WIDTH * 2 // 60 subpixels
const DOT_H = ABOUT_WAVE_ROWS * 4  // 24 subpixels
const FRAME_INTERVAL_MS = 42       // ~24fps

type Rgb = readonly [number, number, number]

export type TerminalAppearance = 'dark' | 'light'

interface SurfPalette {
  deep: Rgb
  mid: Rgb
  shallow: Rgb
  foam: Rgb
  wetSand: Rgb
  drySand: Rgb
  key: Rgb
  hint: Rgb
}

const BRAILLE_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
] as const

// 4x4 Bayer ordered dithering matrix normalized to [0, 1)
const BAYER_4X4: readonly (readonly number[])[] = [
  [0 / 16, 8 / 16, 2 / 16, 10 / 16],
  [12 / 16, 4 / 16, 14 / 16, 6 / 16],
  [3 / 16, 11 / 16, 1 / 16, 9 / 16],
  [15 / 16, 7 / 16, 13 / 16, 5 / 16],
]

// Dark-terminal palettes: luminous foam over deep ocean
const DARK_THEMES: Record<'day' | 'night', SurfPalette> = {
  day: {
    deep: [11, 56, 74],
    mid: [24, 132, 164],
    shallow: [106, 206, 224],
    foam: [232, 252, 255],
    wetSand: [34, 68, 76],
    drySand: [64, 62, 56],
    key: [115, 128, 144],
    hint: [90, 98, 112],
  },
  night: {
    deep: [12, 42, 112],
    mid: [38, 99, 235],
    shallow: [105, 168, 255],
    foam: [232, 244, 255],
    wetSand: [30, 56, 94],
    drySand: [52, 58, 70],
    key: [115, 128, 148],
    hint: [90, 98, 112],
  },
}

// Light-terminal palettes: watercolor surf where the light canvas acts as white-foam highlight
const LIGHT_THEMES: Record<'day' | 'night', SurfPalette> = {
  day: {
    deep: [10, 76, 99],
    mid: [14, 138, 168],
    shallow: [72, 178, 198],
    foam: [132, 208, 222],
    wetSand: [142, 172, 180],
    drySand: [200, 194, 182],
    key: [100, 116, 139],
    hint: [132, 144, 160],
  },
  night: {
    deep: [15, 46, 110],
    mid: [37, 99, 235],
    shallow: [96, 158, 242],
    foam: [142, 192, 248],
    wetSand: [146, 168, 194],
    drySand: [198, 194, 188],
    key: [100, 116, 139],
    hint: [132, 144, 160],
  },
}

function hexToRgb(hex: string): Rgb {
  const num = Number.parseInt(hex.replace(/^#/, ''), 16)
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255]
}

const BRAND_PRIMARY_RGB: Rgb = hexToRgb(BRAND_PRIMARY_HEX)

const ENTER_ALT_SCREEN = '\x1b[?1049h\x1b[?25l'
const LEAVE_ALT_SCREEN = '\x1b[?25h\x1b[?1049l'
const ENTER_SHARED_SCREEN = '\x1b[?25l'
const LEAVE_SHARED_SCREEN = '\x1b[?25h'
const OSC_11_QUERY = '\x1b]11;?\x07'
const OSC_11_RGB_RE = /rgb:([0-9a-fA-F]+)\/([0-9a-fA-F]+)\/([0-9a-fA-F]+)/

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

function easeOutCubic(t: number): number {
  const u = 1 - clamp01(t)
  return 1 - u * u * u
}

function easeInOutSine(t: number): number {
  return 0.5 - 0.5 * Math.cos(Math.PI * clamp01(t))
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function lerpRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [
    Math.round(lerp(a[0], b[0], t)),
    Math.round(lerp(a[1], b[1], t)),
    Math.round(lerp(a[2], b[2], t)),
  ]
}

function blendPalette(day: SurfPalette, night: SurfPalette, nightWeight: number): SurfPalette {
  return {
    deep: lerpRgb(day.deep, night.deep, nightWeight),
    mid: lerpRgb(day.mid, night.mid, nightWeight),
    shallow: lerpRgb(day.shallow, night.shallow, nightWeight),
    foam: lerpRgb(day.foam, night.foam, nightWeight),
    wetSand: lerpRgb(day.wetSand, night.wetSand, nightWeight),
    drySand: lerpRgb(day.drySand, night.drySand, nightWeight),
    key: lerpRgb(day.key, night.key, nightWeight),
    hint: lerpRgb(day.hint, night.hint, nightWeight),
  }
}

function fgRgb(rgb: Rgb, text: string, bold = false): string {
  return `\x1b[${bold ? '1;' : ''}38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\x1b[0m`
}

function hash2(ix: number, iy: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263)
  n = (n ^ (n >>> 13)) * 1274126177
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295
}

function valueNoise(x: number, y: number): number {
  const ix = Math.floor(x)
  const iy = Math.floor(y)
  const fx = x - ix
  const fy = y - iy
  const ux = fx * fx * (3 - 2 * fx)
  const uy = fy * fy * (3 - 2 * fy)
  const a = hash2(ix, iy)
  const b = hash2(ix + 1, iy)
  const c = hash2(ix, iy + 1)
  const d = hash2(ix + 1, iy + 1)
  return lerp(lerp(a, b, ux), lerp(c, d, ux), uy)
}

interface WaveKinematics {
  advance: number
  velocity: number
  foamEnergy: number
}

function waveKinematics(cyclePhase: number): WaveKinematics {
  const p = ((cyclePhase % 1) + 1) % 1
  if (p < 0.44) {
    const u = p / 0.44
    return {
      advance: easeOutCubic(u),
      velocity: (1 - u) * (1 - u),
      foamEnergy: clamp01(0.45 + 0.55 * (1 - u * 0.6)),
    }
  }
  if (p < 0.54) {
    const u = (p - 0.44) / 0.1
    return {
      advance: 1 - 0.04 * easeInOutSine(u),
      velocity: -0.05 * u,
      foamEnergy: clamp01(0.72 - 0.35 * u),
    }
  }
  if (p < 0.94) {
    const u = (p - 0.54) / 0.4
    return {
      advance: 0.96 * (1 - easeInOutSine(u)),
      velocity: -Math.sin(u * Math.PI) * 0.7,
      foamEnergy: clamp01(0.36 * (1 - u * 0.85)),
    }
  }
  return { advance: 0, velocity: 0, foamEnergy: 0.05 }
}

interface WaveSpec {
  period: number
  offset: number
  peakY: number
  startY: number
  curveAmp: number
  skew: number
  weight: number
}

const WAVES: readonly WaveSpec[] = [
  { period: 5.8, offset: 0.0, peakY: 2.2, startY: DOT_H + 3.5, curveAmp: 1.5, skew: -0.8, weight: 1.0 },
  { period: 5.8, offset: 0.52, peakY: 6.0, startY: DOT_H + 3.0, curveAmp: 1.2, skew: 0.6, weight: 0.88 },
]

/**
 * Returns nightWeight in [0, 1]:
 *   0.0 = Coastal Teal (day: 07:00 - 16:30)
 *   1.0 = DeepSeek Blue (night: 19:30 - 05:00)
 *   Smoothly interpolated during dawn (05:00 - 07:00) and dusk (16:30 - 19:30).
 */
export function computeAboutNightWeight(date: Date = new Date()): number {
  const hours = date.getHours() + date.getMinutes() / 60
  if (hours >= 7 && hours <= 16.5) return 0
  if (hours >= 19.5 || hours <= 5) return 1
  if (hours > 5 && hours < 7) return 1 - smoothstep(5, 7, hours)
  return smoothstep(16.5, 19.5, hours)
}

export function detectAppearanceFromEnv(env: NodeJS.ProcessEnv = process.env): TerminalAppearance | null {
  const raw = env.COLORFGBG
  if (!raw) return null
  const parts = raw.split(';')
  const bg = Number.parseInt(parts[parts.length - 1] ?? '', 10)
  if (Number.isNaN(bg)) return null
  return bg === 7 || bg === 15 ? 'light' : 'dark'
}

export function parseOsc11Appearance(data: string): TerminalAppearance | null {
  const match = OSC_11_RGB_RE.exec(data)
  if (!match) return null
  const parseChannel = (hex: string): number => {
    const max = (1 << (hex.length * 4)) - 1
    return max > 0 ? Number.parseInt(hex, 16) / max : 0
  }
  const r = parseChannel(match[1]!)
  const g = parseChannel(match[2]!)
  const b = parseChannel(match[3]!)
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
  return luminance > 0.5 ? 'light' : 'dark'
}

export function formatVersionTag(raw: string | undefined): string {
  const trimmed = raw?.trim()
  if (!trimmed) return '-'
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`
}

export async function probeCoreVersion(
  dshBin: string,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<string | undefined> {
  const bin = dshBin.trim() || 'dsh'
  const timeout = options.timeoutMs ?? 1500
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { env: options.env ?? process.env, timeout }, (err, stdout) => {
      if (err) {
        resolve(undefined)
        return
      }
      const line = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.length > 0)
      if (!line) {
        resolve(undefined)
        return
      }
      const semverMatch = /v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/.exec(line)
      resolve(semverMatch ? semverMatch[0] : line)
    })
  })
}

export class SurfWaveEngine {
  private readonly wetLine = new Float64Array(DOT_W).fill(DOT_H)
  private readonly wetStrength = new Float64Array(DOT_W).fill(0)

  render(timeSec: number, dtSec: number, palette: SurfPalette, isLight: boolean): string[] {
    const waveStates = WAVES.map((w, idx) => {
      const kin = waveKinematics(timeSec / w.period + w.offset)
      const frontYs = new Float64Array(DOT_W)
      for (let x = 0; x < DOT_W; x += 1) {
        const nx = x / (DOT_W - 1)
        const bay = -Math.sin(nx * Math.PI) * w.curveAmp
        const slant = (nx - 0.5) * w.skew
        const ripple =
          Math.sin(x * 0.13 + timeSec * (0.9 + idx * 0.25) + idx * 2.1) * 1.15 +
          Math.sin(x * 0.26 - timeSec * 1.35 + idx * 4.3) * 0.62 +
          Math.sin(x * 0.42 + timeSec * 0.65) * 0.28
        const baseFront = lerp(w.startY, w.peakY, kin.advance)
        frontYs[x] = baseFront + bay + slant + ripple
      }
      return { ...w, ...kin, frontYs }
    })

    const dryRate = 1.85 * dtSec
    const fadeRate = 0.24 * dtSec
    for (let x = 0; x < DOT_W; x += 1) {
      const highestWater = Math.min(waveStates[0]!.frontYs[x]!, waveStates[1]!.frontYs[x]!)
      if (highestWater <= this.wetLine[x]!) {
        this.wetLine[x] = highestWater
        this.wetStrength[x] = 1
      } else {
        this.wetLine[x] = Math.min(DOT_H, this.wetLine[x]! + dryRate)
        this.wetStrength[x] = Math.max(0, this.wetStrength[x]! - fadeRate)
      }
    }

    const lit = Array.from({ length: DOT_H }, () => new Uint8Array(DOT_W))
    const rBuf = Array.from({ length: DOT_H }, () => new Uint8Array(DOT_W))
    const gBuf = Array.from({ length: DOT_H }, () => new Uint8Array(DOT_W))
    const bBuf = Array.from({ length: DOT_H }, () => new Uint8Array(DOT_W))
    const foamBuf = Array.from({ length: DOT_H }, () => new Float32Array(DOT_W))

    for (let y = 0; y < DOT_H; y += 1) {
      const depthRatio = y / (DOT_H - 1)
      const bayerRow = BAYER_4X4[y & 3]!
      for (let x = 0; x < DOT_W; x += 1) {
        let waterDensity = 0
        let foamAmount = 0
        let shallowFactor = 0

        const seaFloor = smoothstep(DOT_H - 6, DOT_H - 1, y) * 0.72
        waterDensity = Math.max(waterDensity, seaFloor)

        for (let wi = 0; wi < waveStates.length; wi += 1) {
          const w = waveStates[wi]!
          const frontY = w.frontYs[x]!
          const d = y - frontY
          if (d < -1.1) continue

          const lace = valueNoise(x * 0.28 + wi * 11, y * 0.34 + timeSec * 1.4)
          const fineSpray = valueNoise(x * 0.65 - timeSec * 0.6, y * 0.55 + timeSec * 2.2)

          const crestWidth = w.velocity > 0 ? 2.6 : 1.7
          const crestCore = Math.exp(-((d - 0.55) ** 2) / (crestWidth * 0.85))
          const laceMod = 0.55 + 0.65 * lace
          const localFoam = clamp01(crestCore * w.foamEnergy * laceMod * w.weight)

          let sprayFoam = 0
          if (d < 0 && d > -1.1 && w.velocity > 0.15 && fineSpray > 0.72) {
            sprayFoam = (fineSpray - 0.72) * 2.4 * w.foamEnergy
          }

          const trailBand = d > 1.2 && d < 7.5
            ? Math.exp(-(d - 1.2) / 3.2) * smoothstep(0.56, 0.86, lace) * w.foamEnergy * 0.6
            : 0

          foamAmount = Math.max(foamAmount, clamp01(localFoam + sprayFoam + trailBand))

          if (d >= -0.3) {
            const bodyRamp = smoothstep(-0.3, 1.4, d)
            const depthThickness = 0.52 + 0.48 * smoothstep(0, 11, d)
            const recessThinning = w.velocity < 0 ? 0.82 : 1.0
            const localDensity = bodyRamp * depthThickness * recessThinning * w.weight
            if (localDensity > waterDensity) waterDensity = localDensity
            const nearFront = Math.exp(-Math.max(0, d) / 5.5) * w.weight
            shallowFactor = Math.max(shallowFactor, nearFront)
          }
        }

        const bayer = bayerRow[x & 3]!

        if (waterDensity > 0.04 || foamAmount > 0.08) {
          const foamDensityBoost = isLight ? 0.92 : 1.15
          const density = clamp01(Math.max(waterDensity * 0.94, foamAmount * foamDensityBoost))
          if (density > bayer * 0.96 + 0.02) {
            const oceanT = clamp01(1 - depthRatio * 0.85 + shallowFactor * 0.45)
            let rgb = oceanT < 0.55
              ? lerpRgb(palette.deep, palette.mid, oceanT / 0.55)
              : lerpRgb(palette.mid, palette.shallow, (oceanT - 0.55) / 0.45)
            if (foamAmount > 0.05) {
              rgb = lerpRgb(rgb, palette.foam, smoothstep(0.08, 0.72, foamAmount))
            }
            lit[y]![x] = 1
            rBuf[y]![x] = rgb[0]
            gBuf[y]![x] = rgb[1]
            bBuf[y]![x] = rgb[2]
            foamBuf[y]![x] = foamAmount
          }
        } else if (y >= this.wetLine[x]! && this.wetStrength[x]! > 0.05) {
          const wetDist = y - this.wetLine[x]!
          const wetFade = this.wetStrength[x]! * smoothstep(0, 2.2, wetDist) * (isLight ? 0.34 : 0.28)
          if (wetFade > bayer * 0.95 + 0.04) {
            lit[y]![x] = 1
            rBuf[y]![x] = palette.wetSand[0]
            gBuf[y]![x] = palette.wetSand[1]
            bBuf[y]![x] = palette.wetSand[2]
          }
        } else {
          // Always-on subtle dry sand grain
          const grain = hash2(x * 3 + 7, y * 5 + 13)
          if (grain > 0.91 && y < DOT_H - 4) {
            lit[y]![x] = 1
            rBuf[y]![x] = palette.drySand[0]
            gBuf[y]![x] = palette.drySand[1]
            bBuf[y]![x] = palette.drySand[2]
          }
        }
      }
    }

    const lines: string[] = []
    for (let row = 0; row < ABOUT_WAVE_ROWS; row += 1) {
      let line = ''
      for (let col = 0; col < ABOUT_CARD_WIDTH; col += 1) {
        let mask = 0
        let rSum = 0
        let gSum = 0
        let bSum = 0
        let wSum = 0

        for (let dy = 0; dy < 4; dy += 1) {
          const py = row * 4 + dy
          const bits = BRAILLE_BITS[dy]!
          for (let dx = 0; dx < 2; dx += 1) {
            const px = col * 2 + dx
            if (lit[py]![px]) {
              mask |= bits[dx]!
              const weight = 1 + foamBuf[py]![px]! * (isLight ? 1.8 : 2.5)
              rSum += rBuf[py]![px]! * weight
              gSum += gBuf[py]![px]! * weight
              bSum += bBuf[py]![px]! * weight
              wSum += weight
            }
          }
        }

        if (mask === 0) {
          line += ' '
        } else {
          const r = Math.round(rSum / wSum)
          const g = Math.round(gSum / wSum)
          const b = Math.round(bSum / wSum)
          line += `\x1b[38;2;${r};${g};${b}m${String.fromCharCode(0x2800 + mask)}\x1b[0m`
        }
      }
      lines.push(line)
    }

    return lines
  }
}

function centerText(text: string, width: number): string {
  const pad = Math.max(0, width - text.length)
  const left = Math.floor(pad / 2)
  const right = pad - left
  return `${' '.repeat(left)}${text}${' '.repeat(right)}`
}

function formatKvRow(key: string, value: string, width: number, keyRgb: Rgb): string {
  const gap = Math.max(1, width - key.length - value.length)
  return `${fgRgb(keyRgb, key)}${' '.repeat(gap)}${value}`
}

export interface RenderAboutCardOptions {
  version: string
  coreVersion?: string
  appearance?: TerminalAppearance
  now?: Date
  timeSec?: number
  dtSec?: number
  waveEngine?: SurfWaveEngine
}

export function renderAboutCardLines(options: RenderAboutCardOptions): {
  lines: string[]
  palette: SurfPalette
} {
  const appearance = options.appearance ?? 'dark'
  const isLight = appearance === 'light'
  const pair = isLight ? LIGHT_THEMES : DARK_THEMES
  const nightWeight = computeAboutNightWeight(options.now ?? new Date())
  const palette = blendPalette(pair.day, pair.night, nightWeight)
  const engine = options.waveEngine ?? new SurfWaveEngine()
  const waveLines = engine.render(options.timeSec ?? 2.8, options.dtSec ?? 0.04, palette, isLight)

  const title = fgRgb(BRAND_PRIMARY_RGB, centerText(ABOUT_TITLE, ABOUT_CARD_WIDTH), true)
  const versionText = formatVersionTag(options.version)
  const coreText = formatVersionTag(options.coreVersion)

  const lines = [
    ...waveLines,
    '',
    title,
    '',
    formatKvRow('version', versionText, ABOUT_CARD_WIDTH, palette.key),
    formatKvRow('core', coreText, ABOUT_CARD_WIDTH, palette.key),
    formatKvRow('author', ABOUT_AUTHOR, ABOUT_CARD_WIDTH, palette.key),
    formatKvRow('license', ABOUT_LICENSE, ABOUT_CARD_WIDTH, palette.key),
  ]

  return { lines, palette }
}

export function formatStaticAboutText(options: {
  version: string
  coreVersion?: string
  appearance?: TerminalAppearance
  now?: Date
}): string {
  const engine = new SurfWaveEngine()
  const appearance = options.appearance ?? 'dark'
  const isLight = appearance === 'light'
  const pair = isLight ? LIGHT_THEMES : DARK_THEMES
  const palette = blendPalette(pair.day, pair.night, computeAboutNightWeight(options.now ?? new Date()))
  for (let i = 0; i < 32; i += 1) {
    engine.render(i * 0.08, 0.08, palette, isLight)
  }
  const { lines } = renderAboutCardLines({
    ...options,
    timeSec: 2.64,
    dtSec: 0.08,
    waveEngine: engine,
  })
  return lines.join('\n')
}

export interface AboutScreenOptions {
  version: string
  coreVersion?: string
  onClose: () => void
  /** False when sharing an already-active alternate screen (e.g. inside DshTuiApp). */
  manageAltScreen?: boolean
  /** Override appearance instead of probing OSC 11 / COLORFGBG. */
  appearance?: TerminalAppearance
  /** Probe terminal background via OSC 11 on open (default: true when appearance is omitted). */
  probeAppearance?: boolean
  /** Clock provider for deterministic testing. */
  now?: () => Date
  /** Disable animation timer for deterministic tests. */
  animate?: boolean
  env?: NodeJS.ProcessEnv
}

export class AboutScreenController {
  private readonly terminal: Terminal
  private readonly options: AboutScreenOptions
  private readonly engine = new SurfWaveEngine()
  private active = false
  private appearance: TerminalAppearance
  private coreVersion: string | undefined
  private timer: ReturnType<typeof setInterval> | null = null
  private simTime = 0
  private lastWall = 0
  private oscBuffer = ''
  private frameLines: string[] = []

  constructor(terminal: Terminal, options: AboutScreenOptions) {
    this.terminal = terminal
    this.options = options
    this.coreVersion = options.coreVersion
    this.appearance = options.appearance ?? detectAppearanceFromEnv(options.env) ?? 'dark'
  }

  get isOpen(): boolean {
    return this.active
  }

  get currentAppearance(): TerminalAppearance {
    return this.appearance
  }

  get lastFrameLines(): readonly string[] {
    return this.frameLines
  }

  setCoreVersion(version: string | undefined): void {
    if (this.coreVersion === version) return
    this.coreVersion = version
    if (this.active) this.render(0)
  }

  open(): void {
    if (this.active) return
    this.active = true
    this.simTime = 0
    this.lastWall = performance.now()
    this.oscBuffer = ''

    const manageAltScreen = this.options.manageAltScreen ?? true
    this.terminal.write(manageAltScreen ? ENTER_ALT_SCREEN : ENTER_SHARED_SCREEN)
    this.terminal.start(
      (data) => this.handleInput(data),
      () => this.render(0),
    )

    if (this.options.appearance === undefined && (this.options.probeAppearance ?? true)) {
      this.terminal.write(OSC_11_QUERY)
    }

    this.render(0)

    if (this.options.animate ?? true) {
      this.timer = setInterval(() => {
        if (!this.active) return
        const now = performance.now()
        const dt = Math.min(0.1, Math.max(0, (now - this.lastWall) / 1000))
        this.lastWall = now
        this.simTime += dt
        this.render(dt)
      }, FRAME_INTERVAL_MS)
      this.timer.unref()
    }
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

  render(dtSec = 0): void {
    if (!this.active) return
    const cols = Math.max(1, Math.floor(this.terminal.columns || 80))
    const rows = Math.max(1, Math.floor(this.terminal.rows || 24))

    const { lines: cardLines, palette } = renderAboutCardLines({
      version: this.options.version,
      coreVersion: this.coreVersion,
      appearance: this.appearance,
      now: this.options.now ? this.options.now() : new Date(),
      timeSec: this.simTime,
      dtSec,
      waveEngine: this.engine,
    })

    const hintRaw = 'esc / q to close'
    const showHint = rows >= cardLines.length + 3
    const contentHeight = cardLines.length + (showHint ? 2 : 0)
    const topPad = Math.max(0, Math.floor((rows - contentHeight) / 2))
    const cardLeftPad = Math.max(0, Math.floor((cols - ABOUT_CARD_WIDTH) / 2))
    const cardIndent = ' '.repeat(cardLeftPad)

    const frame = Array<string>(rows).fill('')
    for (let i = 0; i < cardLines.length; i += 1) {
      const targetRow = topPad + i
      if (targetRow >= 0 && targetRow < rows) {
        frame[targetRow] = truncateToWidth(`${cardIndent}${cardLines[i]!}`, cols, '')
      }
    }

    if (showHint) {
      const hintRow = topPad + cardLines.length + 1
      if (hintRow >= 0 && hintRow < rows) {
        const hintPad = Math.max(0, Math.floor((cols - hintRaw.length) / 2))
        frame[hintRow] = truncateToWidth(`${' '.repeat(hintPad)}${fgRgb(palette.hint, hintRaw)}`, cols, '')
      }
    }

    this.frameLines = frame

    let buffer = '\x1b[?2026h\x1b[H'
    for (let row = 0; row < rows; row += 1) {
      buffer += `\x1b[${row + 1};1H\x1b[2K${frame[row] ?? ''}`
    }
    buffer += '\x1b[?2026l'
    this.terminal.write(buffer)
  }

  handleInput(data: string): void {
    if (!this.active || data === '' || isKeyRelease(data)) return

    // Consume asynchronous OSC 11 background-color probe responses without closing
    if (data.includes('\x1b]11;') || this.oscBuffer.length > 0) {
      this.oscBuffer += data
      const detected = parseOsc11Appearance(this.oscBuffer)
      if (detected) {
        this.oscBuffer = ''
        if (detected !== this.appearance) {
          this.appearance = detected
          this.render(0)
        }
        return
      }
      if (this.oscBuffer.includes('\x07') || this.oscBuffer.includes('\x1b\\') || this.oscBuffer.length > 96) {
        this.oscBuffer = ''
      }
      return
    }

    // Ignore mouse wheel / motion SGR events
    if (data.startsWith('\x1b[<')) return

    if (
      data === '\x1b' ||
      data === 'q' ||
      data === 'Q' ||
      data === '\r' ||
      data === '\n' ||
      data === '\x03' ||
      matchesKey(data, 'escape') ||
      matchesKey(data, 'enter') ||
      matchesKey(data, 'ctrl+c')
    ) {
      this.close()
    }
  }

  private restoreTerminal(): void {
    this.active = false
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.terminal.stop()
    const manageAltScreen = this.options.manageAltScreen ?? true
    this.terminal.write(manageAltScreen ? LEAVE_ALT_SCREEN : LEAVE_SHARED_SCREEN)
  }
}
