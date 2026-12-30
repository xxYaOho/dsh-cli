import type { QuoteReference, QuoteSourceKind } from './types.js'

export const QUOTE_MAP_START = '[quote-map]'
export const QUOTE_MAP_END = '[/quote-map]'

const MAP_HEADER_RE = /^\[quote-([1-9]\d*)\] source: (session|clipboard|snippet)(?: line ([1-9]\d*))?$/

export function quotePlaceholder(index: number): string {
  return `[quote-${index}]`
}

function isQuoteSourceKind(value: string): value is QuoteSourceKind {
  return value === 'session' || value === 'clipboard' || value === 'snippet'
}

function formatQuoteEntryHeader(entry: QuoteReference): string {
  const line =
    entry.sourceLine !== undefined && Number.isSafeInteger(entry.sourceLine) && entry.sourceLine >= 1
      ? ` line ${entry.sourceLine}`
      : ''
  return `${quotePlaceholder(entry.index)} source: ${entry.source}${line}`
}

export function formatQuoteMapBlock(entries: readonly QuoteReference[]): string {
  const unique: QuoteReference[] = []
  const seen = new Set<number>()
  for (const entry of entries) {
    if (
      !Number.isSafeInteger(entry.index) ||
      entry.index < 1 ||
      entry.text.length === 0 ||
      !isQuoteSourceKind(entry.source) ||
      seen.has(entry.index)
    ) {
      continue
    }
    seen.add(entry.index)
    unique.push(entry)
  }
  if (unique.length === 0) return ''
  const lines: string[] = [QUOTE_MAP_START]
  for (const entry of unique) {
    lines.push(formatQuoteEntryHeader(entry))
    for (const line of entry.text.replace(/\r\n?/g, '\n').split('\n')) {
      lines.push(line.length > 0 ? `> ${line}` : '>')
    }
  }
  lines.push(QUOTE_MAP_END)
  return lines.join('\n')
}

export function appendQuoteMapBlock(text: string, entries: readonly QuoteReference[]): string {
  const block = formatQuoteMapBlock(entries)
  if (block === '') return text
  const trimmed = text.replace(/\s+$/, '')
  return trimmed === '' ? block : `${trimmed}\n\n${block}`
}

export interface ParsedQuoteMapBlock {
  /** User-visible text with the trailing mapping block removed. */
  text: string
  /** Mapping entries in block order; empty when no valid trailing block exists. */
  entries: QuoteReference[]
}

export function parseQuoteMapBlock(text: string): ParsedQuoteMapBlock {
  const normalized = text.replace(/\s+$/, '')
  if (!normalized.endsWith(QUOTE_MAP_END)) return { text, entries: [] }
  const lines = normalized.split('\n')
  const endIdx = lines.length - 1
  if (lines[endIdx]?.trim() !== QUOTE_MAP_END) return { text, entries: [] }
  let startIdx = -1
  for (let i = endIdx - 1; i >= 0; i -= 1) {
    if (lines[i]?.trim() === QUOTE_MAP_START) {
      startIdx = i
      break
    }
  }
  if (startIdx < 0) return { text, entries: [] }

  const entries: QuoteReference[] = []
  const seen = new Set<number>()
  let i = startIdx + 1
  while (i < endIdx) {
    const header = MAP_HEADER_RE.exec(lines[i] ?? '')
    if (header === null) return { text, entries: [] }
    const index = Number.parseInt(header[1] ?? '', 10)
    const source = header[2] ?? ''
    const sourceLine = header[3] === undefined ? undefined : Number.parseInt(header[3], 10)
    if (
      !Number.isSafeInteger(index) ||
      index < 1 ||
      !isQuoteSourceKind(source) ||
      seen.has(index) ||
      (sourceLine !== undefined && (!Number.isSafeInteger(sourceLine) || sourceLine < 1))
    ) {
      return { text, entries: [] }
    }
    i += 1
    const quoteLines: string[] = []
    while (i < endIdx) {
      const line = lines[i] ?? ''
      if (MAP_HEADER_RE.test(line)) break
      if (line === '>') {
        quoteLines.push('')
      } else if (line.startsWith('> ')) {
        quoteLines.push(line.slice(2))
      } else {
        return { text, entries: [] }
      }
      i += 1
    }
    if (quoteLines.length === 0) return { text, entries: [] }
    seen.add(index)
    const entry: QuoteReference = {
      index,
      text: quoteLines.join('\n'),
      source,
    }
    if (sourceLine !== undefined) entry.sourceLine = sourceLine
    entries.push(entry)
  }
  if (entries.length === 0) return { text, entries: [] }
  const remaining = lines.slice(0, startIdx).join('\n').replace(/\s+$/, '')
  return { text: remaining, entries }
}
