import type { ImageMapEntry, ImageMediaType, ImageReference } from './types.js'

export const IMAGE_MAP_START = '[image-map]'
export const IMAGE_MAP_END = '[/image-map]'

const PLACEHOLDER_RE = /\[image-([1-9]\d*)\]/g
const MAP_LINE_RE = /^\[image-([1-9]\d*)\] (attached|referenced): (.+)$/

export function imagePlaceholder(index: number): string {
  return `[image-${index}]`
}

export function extractImageReferenceIndexes(text: string): number[] {
  const seen = new Set<number>()
  const indexes: number[] = []
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const index = Number.parseInt(match[1] ?? '', 10)
    if (!Number.isSafeInteger(index) || index < 1 || seen.has(index)) continue
    seen.add(index)
    indexes.push(index)
  }
  return indexes
}

export function formatImageMapBlock(entries: readonly ImageMapEntry[]): string {
  const unique: ImageMapEntry[] = []
  const seen = new Set<number>()
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.index) || entry.index < 1 || entry.path.length === 0 || seen.has(entry.index)) continue
    seen.add(entry.index)
    unique.push(entry)
  }
  if (unique.length === 0) return ''
  const lines = unique.map(
    (entry) => `${imagePlaceholder(entry.index)} ${entry.attached ? 'attached' : 'referenced'}: ${entry.path}`,
  )
  return [IMAGE_MAP_START, ...lines, IMAGE_MAP_END].join('\n')
}

export function appendImageMapBlock(text: string, entries: readonly ImageMapEntry[]): string {
  const block = formatImageMapBlock(entries)
  if (block === '') return text
  const trimmed = text.replace(/\s+$/, '')
  return trimmed === '' ? block : `${trimmed}\n\n${block}`
}

export interface ParsedImageMapBlock {
  /** User-visible text with the trailing mapping block removed. */
  text: string
  /** Mapping entries in block order; empty when no valid trailing block exists. */
  entries: ImageMapEntry[]
}

export function parseImageMapBlock(text: string): ParsedImageMapBlock {
  const normalized = text.replace(/\s+$/, '')
  if (!normalized.endsWith(IMAGE_MAP_END)) return { text, entries: [] }
  const lines = normalized.split('\n')
  const endIdx = lines.length - 1
  if (lines[endIdx]?.trim() !== IMAGE_MAP_END) return { text, entries: [] }
  let startIdx = -1
  for (let i = endIdx - 1; i >= 0; i -= 1) {
    if (lines[i]?.trim() === IMAGE_MAP_START) {
      startIdx = i
      break
    }
  }
  if (startIdx < 0) return { text, entries: [] }

  const entries: ImageMapEntry[] = []
  const seen = new Set<number>()
  for (let i = startIdx + 1; i < endIdx; i += 1) {
    const match = MAP_LINE_RE.exec(lines[i] ?? '')
    if (match === null) return { text, entries: [] }
    const index = Number.parseInt(match[1] ?? '', 10)
    const path = (match[3] ?? '').trim()
    if (!Number.isSafeInteger(index) || index < 1 || path === '' || seen.has(index)) {
      return { text, entries: [] }
    }
    seen.add(index)
    entries.push({ index, path, attached: match[2] === 'attached' })
  }
  if (entries.length === 0) return { text, entries: [] }
  const remaining = lines.slice(0, startIdx).join('\n').replace(/\s+$/, '')
  return { text: remaining, entries }
}

export function toImageReferences(entries: readonly ImageReference[]): ImageReference[] {
  const seen = new Set<number>()
  const result: ImageReference[] = []
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.index) || entry.index < 1 || entry.path.length === 0 || seen.has(entry.index)) continue
    seen.add(entry.index)
    result.push({ index: entry.index, path: entry.path })
  }
  return result
}

export function detectImageMediaType(data: Uint8Array): ImageMediaType | undefined {
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg'
  }
  if (data.length >= 6) {
    const signature = String.fromCharCode(...data.slice(0, 6))
    if (signature === 'GIF87a' || signature === 'GIF89a') return 'image/gif'
  }
  if (data.length >= 12) {
    const riff = String.fromCharCode(...data.slice(0, 4))
    const webp = String.fromCharCode(...data.slice(8, 12))
    if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp'
  }
  return undefined
}
