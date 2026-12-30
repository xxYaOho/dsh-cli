import os from 'node:os'
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'

function normalizeWidth(width: number): number {
  return Math.max(0, Math.floor(Number.isFinite(width) ? width : 0))
}

export function padVisibleRight(str: string, width: number): string {
  const w = normalizeWidth(width)
  if (w <= 0) return ''
  const clipped = visibleWidth(str) > w ? truncateToWidth(str, w, '') : str
  const pad = Math.max(0, w - visibleWidth(clipped))
  return pad > 0 ? `${clipped}${' '.repeat(pad)}` : clipped
}

export function padFullLine(line: string, width: number): string {
  const w = normalizeWidth(width)
  if (w <= 0) return ''
  const clipped = truncateToWidth(line, w, '')
  const gap = Math.max(0, w - visibleWidth(clipped))
  return gap > 0 ? `${clipped}${' '.repeat(gap)}` : clipped
}

export function joinLeftRight(left: string, right: string, width: number, minGap = 2): string {
  const w = normalizeWidth(width)
  if (w <= 0) return ''
  const gapMin = Math.max(1, Math.floor(Number.isFinite(minGap) ? minGap : 2))
  const rw = visibleWidth(right)
  if (rw === 0) return padVisibleRight(truncateToWidth(left, w, '…'), w)
  if (rw + gapMin >= w) return padVisibleRight(truncateToWidth(left, w, '…'), w)
  const leftBudget = Math.max(1, w - rw - gapMin)
  const clippedLeft = visibleWidth(left) > leftBudget ? truncateToWidth(left, leftBudget, '…') : left
  const gap = Math.max(gapMin, w - visibleWidth(clippedLeft) - rw)
  return truncateToWidth(`${clippedLeft}${' '.repeat(gap)}${right}`, w, '')
}

export function formatHomePath(fullPath: string, homeDir?: string): string {
  const home = (homeDir ?? os.homedir()).replace(/\/+$/, '')
  if (!home) return fullPath
  if (fullPath === home) return '~'
  if (fullPath.startsWith(`${home}/`)) return `~/${fullPath.slice(home.length + 1)}`
  return fullPath
}
