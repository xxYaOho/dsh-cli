import { truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui'
import type { RuntimeInitResult, StatusSnapshot } from '../protocol/types.js'
import { paint, paintTruecolor, semantic } from './theme.js'

export type PixelCell = string | number | null
export type LogoPixelMatrix = readonly (readonly PixelCell[])[]

/**
 * Replaceable 12x6 pixel logo (height 12 is even -> renders 6 half-block rows).
 * Cell values: number = ANSI 256 index, '#rrggbb' = hex truecolor, null = transparent.
 */
export const DEFAULT_LOGO_MATRIX: LogoPixelMatrix = (() => {
  const rows: PixelCell[][] = Array.from({ length: 12 }, () => Array<PixelCell>(6).fill(null))
  const halfWidths = [2, 4, 6, 6, 4, 2]
  for (let half = 0; half < halfWidths.length; half++) {
    const w = halfWidths[half] ?? 2
    const start = Math.floor((6 - w) / 2)
    const color = half < 3 ? '#58a6ff' : '#1f6feb'
    for (let y = half * 2; y < half * 2 + 2; y++) {
      const row = rows[y]
      if (!row) continue
      for (let x = start; x < start + w; x++) row[x] = color
    }
  }
  return rows
})()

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
    for (let i = 0; i < rowCount; i++) {
      const l = logoLines[i] ?? ''
      const r = right[i - 1]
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
