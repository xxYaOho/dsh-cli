import { truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui'
import type { RuntimeInitResult, StatusSnapshot } from '../protocol/types.js'
import { paint, paintTruecolor, semantic } from './theme.js'

export type PixelCell = string | number | null
export type LogoPixelMatrix = readonly (readonly PixelCell[])[]

const LOGO_PALETTE: Readonly<Record<string, string>> = {
  '1': '#144bb8',
  '2': '#3377ff',
  '3': '#80aaff',
  '4': '#b3ccff',
}

/**
 * 16x12 pixel logo sourced from Sketch (`dsh-cli-logo/Page 1/4460F4F3-16AB-4BBB-80C4-5216F0E26235`, LOGO-v2).
 * Even height 12 renders as 6 half-block terminal rows x 16 columns.
 * Cell values: number = ANSI 256 index, '#rrggbb' = hex truecolor, null = transparent.
 */
const DEFAULT_LOGO_ROWS: readonly string[] = [
  '.4..............',
  '42333...........',
  '2222233.........',
  '.2222223.433....',
  '..112221422233.4',
  '....12232222221.',
  '.....122211111..',
  '....2221111.....',
  '....2211........',
  '...22211........',
  '...222111.......',
  '...222211.......',
]

export const DEFAULT_LOGO_MATRIX: LogoPixelMatrix = DEFAULT_LOGO_ROWS.map((row) =>
  [...row].map((ch) => LOGO_PALETTE[ch] ?? null),
)

function cellStyle(value: PixelCell): { fgHex?: string; fgIdx?: number } | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return { fgIdx: value }
  return { fgHex: value }
}

export function renderLogoHalfBlocks(matrix: LogoPixelMatrix): string[] {
  const lines: string[] = []
  for (let r = 0; r < matrix.length; r += 2) {
    const top = matrix[r] ?? []
    const bottom = matrix[r + 1] ?? []
    const cols = Math.max(top.length, bottom.length)
    let line = ''
    for (let c = 0; c < cols; c++) {
      const t = cellStyle(top[c] ?? null)
      const b = cellStyle(bottom[c] ?? null)
      if (t && b) {
        const tPaint = (ch: string) =>
          t.fgHex !== undefined
            ? paintTruecolor(ch, { color: t.fgHex, bg: b.fgHex ?? t.fgHex })
            : paint(ch, { color: t.fgIdx, bg: b.fgIdx ?? t.fgIdx, mode: 'truecolor' })
        line += t.fgHex !== undefined && b.fgHex !== undefined && t.fgHex === b.fgHex
          ? paintTruecolor('█', { color: t.fgHex })
          : tPaint('▀')
      } else if (t) {
        line += t.fgHex !== undefined
          ? paintTruecolor('▀', { color: t.fgHex })
          : paint('▀', { color: t.fgIdx, mode: 'truecolor' })
      } else if (b) {
        line += b.fgHex !== undefined
          ? paintTruecolor('▄', { color: b.fgHex })
          : paint('▄', { color: b.fgIdx, mode: 'truecolor' })
      } else {
        line += ' '
      }
    }
    lines.push(line)
  }
  return lines
}

export function formatShortCwd(cwd: string, home = process.env.HOME ?? ''): string {
  const normalized = cwd.replace(/\\/g, '/')
  if (home && normalized.startsWith(home + '/')) {
    return '~' + normalized.slice(home.length)
  }
  return normalized
}

export interface BannerHeaderOptions {
  version: string
  status: StatusSnapshot
  init: Pick<RuntimeInitResult, 'dshVersion' | 'routeSource'>
  sessionId?: string
  logo?: LogoPixelMatrix
  homeDir?: string
}

function formatEffortTitle(effort: string): string {
  if (!effort) return ''
  return effort.charAt(0).toUpperCase() + effort.slice(1)
}

const LABEL_COL_WIDTH = 14
const LOGO_GAP = '    '

export class BannerHeader implements Component {
  readonly #logoLines: readonly string[]
  readonly #logoWidth: number
  readonly #topLines: readonly [string, string]
  readonly #infoLines: readonly [string, string, string]
  readonly logoRowCount: number
  #cachedWidth = -1
  #cachedLines: string[] = []

  constructor(options: BannerHeaderOptions) {
    const { status, init, logo = DEFAULT_LOGO_MATRIX } = options
    const ver = options.version.replace(/^v/, '')
    const logoLines = renderLogoHalfBlocks(logo)
    this.#logoLines = logoLines
    this.logoRowCount = logoLines.length
    this.#logoWidth = logoLines.reduce((m, l) => Math.max(m, visibleWidth(l)), 0)

    const line1 = `${paintTruecolor('DSH CLI', { color: '#3377ff', bold: true })} ${semantic.muted(`v${ver}`)}`
    const line2 = semantic.muted(`DeepSeek Harness ${init.dshVersion}`)
    const effortSuffix = status.effort ? semantic.muted(` · ${formatEffortTitle(status.effort)}`) : ''
    const line4 = `${semantic.muted('Model:'.padEnd(LABEL_COL_WIDTH))}${paint(status.model, { bold: true })}${effortSuffix}`
    const cwdText = formatShortCwd(status.cwd, options.homeDir)
    const line5 = `${semantic.muted('Directory:'.padEnd(LABEL_COL_WIDTH))}${cwdText}`
    const line6 = `${semantic.muted('Session:'.padEnd(LABEL_COL_WIDTH))}${options.sessionId ?? '-'}`

    this.#topLines = [line1, line2]
    this.#infoLines = [line4, line5, line6]
  }

  invalidate(): void {
    this.#cachedWidth = -1
  }

  private buildRightLines(availableWidth: number): string[] {
    const waveLen = Math.max(1, availableWidth)
    const waveLine = semantic.muted('~'.repeat(waveLen))
    return [
      this.#topLines[0],
      this.#topLines[1],
      waveLine,
      this.#infoLines[0],
      this.#infoLines[1],
      this.#infoLines[2],
    ].map((l) => truncateToWidth(l, availableWidth, ''))
  }

  render(width: number): string[] {
    const w = Math.max(1, Math.floor(width))
    if (this.#cachedWidth === w) return this.#cachedLines

    const padX = w >= 40 ? 2 : w >= 20 ? 1 : 0
    const leftPad = ' '.repeat(padX)
    const innerWidth = Math.max(1, w - padX * 2)

    let out: string[]
    if (w < 40) {
      out = this.buildRightLines(innerWidth).map((l) => truncateToWidth(`${leftPad}${l}`, w, ''))
    } else {
      const rightWidth = Math.max(1, innerWidth - this.#logoWidth - LOGO_GAP.length)
      const right = this.buildRightLines(rightWidth)
      const padLogo = (l: string) => l + ' '.repeat(Math.max(0, this.#logoWidth - visibleWidth(l)))
      const rowCount = Math.max(this.#logoLines.length, right.length)
      const rightOffset = Math.floor((rowCount - right.length) / 2)
      out = []
      for (let i = 0; i < rowCount; i++) {
        const l = this.#logoLines[i] ?? ''
        const r = right[i - rightOffset]
        const combined = r !== undefined ? `${leftPad}${padLogo(l)}${LOGO_GAP}${r}` : `${leftPad}${l}`
        out.push(truncateToWidth(combined, w, ''))
      }
    }

    this.#cachedWidth = w
    this.#cachedLines = out
    return out
  }
}
