import { truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui'
import type { RuntimeInitResult, StatusSnapshot } from '../protocol/types.js'
import { paint, paintTruecolor, semantic } from './theme.js'

export type PixelCell = string | number | null
export type LogoPixelMatrix = readonly (readonly PixelCell[])[]

const LOGO_PALETTE: Readonly<Record<string, string>> = {
  '1': '#1a5cff',
  '2': '#1a5bff',
  '3': '#336eff',
  '4': '#336dff',
  '5': '#80a4ff',
  '6': '#b3c8ff',
}

/**
 * 14x14 pixel logo sourced from Sketch (`dsh-cli-logo/Page 1/01444E5D-CE61-453A-ADD8-7F26EDB925E0`).
 * Even height 14 renders as 7 half-block terminal rows x 14 columns.
 * Cell values: number = ANSI 256 index, '#rrggbb' = hex truecolor, null = transparent.
 */
const DEFAULT_LOGO_ROWS: readonly string[] = [
  '.66...........',
  '53355.........',
  '444445........',
  '.333333.......',
  '..24444..6655.',
  '..133331533335',
  '...2244544442.',
  '.....3333311..',
  '....544422....',
  '...53331......',
  '...5442.......',
  '..53311.......',
  '..544222......',
  '..533311......',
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
