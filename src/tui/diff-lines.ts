import { wrapTextWithAnsi } from '@earendil-works/pi-tui'
import type { FileDiff } from '../protocol/types.js'

export interface DiffLine {
  kind: 'add' | 'del' | 'ctx'
  text: string
}

export interface DiffStats {
  adds: number
  dels: number
}

export function computeLineChanges(oldText: string | null, newText: string): DiffLine[] {
  const oldLines = oldText === null || oldText === '' ? [] : oldText.split('\n')
  const newLines = newText === '' ? [] : newText.split('\n')
  if (oldText === null) return newLines.map((text) => ({ kind: 'add', text }))

  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1
  }

  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1
    newEnd -= 1
  }

  const out: DiffLine[] = []
  for (let i = 0; i < prefix; i += 1) out.push({ kind: 'ctx', text: oldLines[i] ?? '' })
  for (let i = prefix; i < oldEnd; i += 1) out.push({ kind: 'del', text: oldLines[i] ?? '' })
  for (let i = prefix; i < newEnd; i += 1) out.push({ kind: 'add', text: newLines[i] ?? '' })
  for (let i = oldEnd; i < oldLines.length; i += 1) out.push({ kind: 'ctx', text: oldLines[i] ?? '' })
  return out
}

function statsFromChanges(changes: readonly DiffLine[]): DiffStats {
  let adds = 0
  let dels = 0
  for (const line of changes) {
    if (line.kind === 'add') adds += 1
    else if (line.kind === 'del') dels += 1
  }
  return { adds, dels }
}

export function countDiffStats(diff: FileDiff): DiffStats {
  return statsFromChanges(computeLineChanges(diff.oldText, diff.newText))
}

function wrapFullLine(line: string, width: number): string[] {
  const wrapped = wrapTextWithAnsi(line, width)
  return wrapped.length > 0 ? wrapped : ['']
}

export function formatFullDiffLines(diffs: readonly FileDiff[], width: number): string[] {
  const safeWidth = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1))
  const out: string[] = []
  for (const diff of diffs) {
    const changes = computeLineChanges(diff.oldText, diff.newText)
    const stats = statsFromChanges(changes)
    out.push(...wrapFullLine(`▸ ${diff.path}  +${stats.adds} -${stats.dels}`, safeWidth))
    for (const change of changes) {
      if (change.kind === 'ctx') continue
      const marker = change.kind === 'add' ? '+' : '-'
      out.push(...wrapFullLine(`${marker} ${change.text}`, safeWidth))
    }
  }
  return out
}
