import { truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui'
import type { RuntimeInitResult, StatusSnapshot } from '../protocol/types.js'
import { paint, paintTruecolor, semantic } from './theme.js'

export type PixelCell = string | number | null
export type LogoPixelMatrix = readonly (readonly PixelCell[])[]

const LOGO_PALETTE: Readonly<Record<string, string>> = {
  '1': '#1756d3',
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
  '1222233.........',
  '.1222223.433....',
  '..112222122233.3',
  '....12212222221.',
  '.....122222111..',
  '....2222111.....',
  '....2221........',
  '...22221........',
  '...222221.......',
  '...222221.......',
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
  logo?: LogoPixelMatrix
  homeDir?: string
}

export class BannerHeader implements Component {
  readonly #linesFull: string[]
  readonly #linesCompact: string[]
  readonly logoRowCount: number

  constructor(options: BannerHeaderOptions) {
    const { status, init, logo = DEFAULT_LOGO_MATRIX } = options
    const ver = options.version.replace(/^v/, '')
    const logoLines = renderLogoHalfBlocks(logo)
    this.logoRowCount = logoLines.length

    const line1 = `${paint('dsh-cli', { color: 6, bold: true })} ${semantic.muted(`(dst) v${ver} · dsh ${init.dshVersion}`)}`
    const line2 = `${status.provider} / ${semantic.bold(status.model)} ${semantic.muted(`(${status.effort ?? '-'})`)} · ${status.routeSource || init.routeSource} · ${status.permission}`
    const cwdText = formatShortCwd(status.cwd, options.homeDir)
    const branchText = status.branch ? ` · ${status.branch}` : ''
    const wtText = status.worktreePath ? ` · worktree:${status.worktreePath}` : ''
    const line3 = `${cwdText}${branchText}${wtText}`

    this.#linesCompact = [line1, line2, line3].map((l) => truncateToWidth(l, 1000, ''))

    const logoWidth = logoLines.reduce((m, l) => Math.max(m, visibleWidth(l)), 0)
    const padLogo = (l: string) => l + ' '.repeat(Math.max(0, logoWidth - visibleWidth(l)))
    const full: string[] = []
    const right = [line1, line2, line3]
    const rowCount = Math.max(logoLines.length, right.length)
    const rightOffset = Math.floor((rowCount - right.length) / 2)
    for (let i = 0; i < rowCount; i++) {
      const l = logoLines[i] ?? ''
      const r = right[i - rightOffset]
      full.push(r !== undefined ? `${padLogo(l)}  ${r}` : l)
    }
    this.#linesFull = full
  }

  invalidate(): void {}

  render(width: number): string[] {
    const w = Math.max(1, Math.floor(width))
    const source = w < 40 ? this.#linesCompact : this.#linesFull
    return source.map((l) => truncateToWidth(l, w, ''))
  }
}
