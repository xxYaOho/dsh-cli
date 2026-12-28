import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { detectImageMediaType } from '../protocol/image-refs.js'

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const IMAGE_EXTENSION_RE = /\.(?:png|jpe?g|webp|gif)(?![\w])/gi
const WHITESPACE_RE = /\s/
const MAX_SUFFIX_TOKENS = 24

export interface ImagePathSpan {
  /** Start offset in the original text, including a leading `@` or quote when present. */
  start: number
  /** End offset in the original text, excluding trailing prose. */
  end: number
  /** Absolute normalized host path of the existing image file. */
  path: string
}

export interface ScanImagePathOptions {
  cwd: string
  homeDir?: string
}

export interface ImagePathEdit {
  /** Start offset in the original text. */
  start: number
  /** End offset in the original text (exclusive). */
  end: number
  /** Placeholder text replacing the path span. */
  replacement: string
}

export interface ImagePathRewriteResult {
  /** Text after image paths are replaced with placeholders. */
  text: string
  /** Applied replacements in ascending offset order; empty when nothing changed. */
  edits: ImagePathEdit[]
}

interface LineToken {
  start: number
  end: number
}

function tokenizeLine(text: string, lineStart: number, end: number): LineToken[] {
  const tokens: LineToken[] = []
  let tokenStart = -1
  let quote: string | null = null
  for (let i = lineStart; i < end; i += 1) {
    const ch = text[i] ?? ''
    const escaped = i > lineStart && text[i - 1] === '\\'
    if (quote !== null) {
      if (tokenStart === -1) tokenStart = i
      if (ch === quote && !escaped) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      if (tokenStart === -1) tokenStart = i
      quote = ch
      continue
    }
    if (WHITESPACE_RE.test(ch) && !escaped) {
      if (tokenStart !== -1) {
        tokens.push({ start: tokenStart, end: i })
        tokenStart = -1
      }
      continue
    }
    if (tokenStart === -1) tokenStart = i
  }
  if (tokenStart !== -1) tokens.push({ start: tokenStart, end })
  return tokens
}

function candidateStartsInToken(text: string, token: LineToken): number[] {
  const starts = new Set<number>([token.start])
  for (let i = token.start; i < token.end; i += 1) {
    const ch = text[i] ?? ''
    if (ch === '/' || ch === '~' || ch === '@' || ch === '"' || ch === "'" || ch === '`') {
      starts.add(i)
    } else if (ch === '.' && (text[i + 1] === '/' || text[i + 1] === '.')) {
      starts.add(i)
    } else if (ch === 'f' && text.startsWith('file://', i)) {
      starts.add(i)
    }
  }
  return [...starts].sort((a, b) => a - b)
}

export function resolveImagePathCandidate(
  raw: string,
  options: { cwd: string; homeDir?: string },
): string | null {
  const homeDir = options.homeDir ?? os.homedir()
  let value = raw.trim()
  if (value.length === 0) return null
  if (value.startsWith('@')) value = value.slice(1)
  if (value.length === 0) return null
  const first = value[0]
  if (first === '"' || first === "'" || first === '`') value = value.slice(1)
  const last = value[value.length - 1]
  if (last === '"' || last === "'" || last === '`') value = value.slice(0, -1)
  if (value.length === 0 || value.includes('\0')) return null
  if (value.startsWith('file://')) {
    try {
      value = fileURLToPath(value)
    } catch {
      return null
    }
  } else {
    value = value.replace(/\\(.)/g, '$1')
  }
  if (value.startsWith('~/')) {
    value = path.join(homeDir, value.slice(2))
  } else if (value === '~') {
    return null
  }
  const absolute = path.isAbsolute(value) ? value : path.resolve(options.cwd, value)
  return path.normalize(absolute)
}

function isSupportedImageFile(filePath: string): boolean {
  if (!IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return false
  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
  } catch {
    return false
  }
  if (!stat.isFile() || stat.size === 0) return false
  let fd: number | undefined
  try {
    fd = fs.openSync(filePath, 'r')
    const header = Buffer.alloc(12)
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0)
    return detectImageMediaType(header.subarray(0, bytesRead)) !== undefined
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // Best-effort close after a header probe.
      }
    }
  }
}

function quoteAtStart(raw: string): string | null {
  const trimmed = raw.startsWith('@') ? raw.slice(1) : raw
  const first = trimmed[0]
  return first === '"' || first === "'" || first === '`' ? first : null
}

function insideNonFileUrl(text: string, boundary: number, start: number): boolean {
  let index = start
  while (index > boundary) {
    const ch = text[index - 1] ?? ''
    if (
      WHITESPACE_RE.test(ch) ||
      ch === '"' ||
      ch === "'" ||
      ch === '`' ||
      ch === '(' ||
      ch === ')' ||
      ch === '[' ||
      ch === ']' ||
      ch === '，' ||
      ch === '。'
    ) {
      break
    }
    index -= 1
  }
  const prefix = text.slice(index, start)
  const match = /([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(prefix)
  if (match === null) return false
  return (match[1] ?? '').toLowerCase() !== 'file'
}

/**
 * Find existing image file paths in user input so they can be replaced with
 * session-scoped `[image-N]` placeholders. Handles raw paths, Finder-style
 * backslash escapes, quoted paths, `@` mentions, `file://` URLs, `~/` paths,
 * and multiple paths separated by spaces or newlines.
 */
export function scanImagePathSpans(text: string, options: ScanImagePathOptions): ImagePathSpan[] {
  if (text.length === 0) return []
  const accepted: ImagePathSpan[] = []
  for (const match of text.matchAll(IMAGE_EXTENSION_RE)) {
    const end = (match.index ?? 0) + match[0].length
    if (accepted.some((span) => end <= span.end && (match.index ?? 0) >= span.start)) continue
    const lineStart = text.lastIndexOf('\n', end - 1) + 1
    const tokens = tokenizeLine(text, lineStart, end)
    if (tokens.length === 0) continue
    const firstToken = Math.max(0, tokens.length - MAX_SUFFIX_TOKENS)
    let found: ImagePathSpan | null = null
    for (let tokenIndex = firstToken; tokenIndex < tokens.length && found === null; tokenIndex += 1) {
      const token = tokens[tokenIndex]
      if (token === undefined) continue
      for (const start of candidateStartsInToken(text, token)) {
        if (start >= end) continue
        if (insideNonFileUrl(text, lineStart, start)) continue
        const raw = text.slice(start, end)
        const absolute = resolveImagePathCandidate(raw, options)
        if (absolute === null || !isSupportedImageFile(absolute)) continue
        const quote = quoteAtStart(raw)
        const spanEnd = quote !== null && text[end] === quote ? end + 1 : end
        found = { start, end: spanEnd, path: absolute }
        break
      }
    }
    if (found !== null) accepted.push(found)
  }
  accepted.sort((a, b) => a.start - b.start || b.end - a.end)
  const spans: ImagePathSpan[] = []
  let cursor = 0
  for (const span of accepted) {
    if (span.start < cursor) continue
    spans.push(span)
    cursor = span.end
  }
  return spans
}
