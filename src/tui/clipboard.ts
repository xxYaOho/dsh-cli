import { execFileSync } from 'node:child_process'
import type { QuoteHistoryMessage } from './quote-store.js'

export type QuoteCaptureSource = 'session' | 'clipboard' | 'snippet' | 'empty'

export interface QuoteCaptureResult {
  quoteText: string
  source: QuoteCaptureSource
  reusedLastClipboard: boolean
}

const CLIPBOARD_TIMEOUT_MS = 250
const MAX_CAPTURE_CHARS = 8_000

function normalizeCapturedText(raw: string): string {
  const cleaned = raw.replace(/\r\n?/g, '\n').trim()
  if (cleaned.length === 0) return ''
  return cleaned.length > MAX_CAPTURE_CHARS ? cleaned.slice(0, MAX_CAPTURE_CHARS).trimEnd() : cleaned
}

function tryExecClipboard(cmd: string, args: readonly string[]): string | null {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout: CLIPBOARD_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 256 * 1024,
    })
    return typeof out === 'string' ? out : ''
  } catch {
    return null
  }
}

export function readSystemClipboard(): string {
  if (process.platform === 'darwin') {
    return normalizeCapturedText(tryExecClipboard('pbpaste', []) ?? '')
  }
  if (process.platform === 'linux') {
    const candidates: readonly (readonly [string, readonly string[]])[] = [
      ['wl-paste', ['--no-newline']],
      ['xclip', ['-o', '-selection', 'clipboard']],
      ['xsel', ['--clipboard', '--output']],
    ]
    for (const [cmd, args] of candidates) {
      const res = tryExecClipboard(cmd, args)
      if (res !== null) return normalizeCapturedText(res)
    }
  }
  return ''
}

export type ClipboardExecFn = (cmd: string, args: readonly string[], input: string) => boolean

const defaultClipboardExec: ClipboardExecFn = (cmd, args, input) => {
  try {
    execFileSync(cmd, [...args], {
      input,
      timeout: CLIPBOARD_TIMEOUT_MS,
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    return true
  } catch {
    return false
  }
}

export function writeSystemClipboard(text: string, execImpl?: ClipboardExecFn): boolean {
  if (text.length === 0) return false
  const candidates: readonly (readonly [string, readonly string[]])[] =
    process.platform === 'darwin'
      ? [['pbcopy', []]]
      : process.platform === 'linux'
        ? [
            ['wl-copy', []],
            ['xclip', ['-selection', 'clipboard']],
            ['xsel', ['--clipboard', '--input']],
          ]
        : []
  const run = execImpl ?? defaultClipboardExec
  for (const [cmd, args] of candidates) {
    try {
      if (run(cmd, args, text)) return true
    } catch {
      // Try the next clipboard tool on failure.
    }
  }
  return false
}

function normalizeForMatch(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export function matchesSessionHistory(
  candidate: string,
  history: readonly QuoteHistoryMessage[],
): boolean {
  const needle = normalizeForMatch(candidate)
  if (!needle) return false
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i]
    if (!msg) continue
    const hay = normalizeForMatch(msg.text)
    if (hay.includes(needle)) return true
  }
  return false
}

export function classifyQuoteCapture(
  rawClipboard: string,
  history: readonly QuoteHistoryMessage[],
  lastQuotedClipboard: string | null,
): QuoteCaptureResult {
  const normalized = normalizeCapturedText(rawClipboard)
  if (!normalized) {
    return { quoteText: '', source: 'empty', reusedLastClipboard: false }
  }
  if (lastQuotedClipboard !== null && normalized === lastQuotedClipboard) {
    return { quoteText: '', source: 'empty', reusedLastClipboard: true }
  }
  const inSession = matchesSessionHistory(normalized, history)
  return {
    quoteText: normalized,
    source: inSession ? 'session' : 'clipboard',
    reusedLastClipboard: false,
  }
}

export function extractHistorySnippets(
  history: readonly QuoteHistoryMessage[],
  limit = 20,
): string[] {
  const snippets: string[] = []
  for (let i = history.length - 1; i >= 0 && snippets.length < limit; i -= 1) {
    const msg = history[i]
    if (!msg || msg.role !== 'assistant') continue
    const blocks = msg.text
      .replace(/\r\n?/g, '\n')
      .split(/\n{2,}/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
    for (let j = blocks.length - 1; j >= 0 && snippets.length < limit; j -= 1) {
      const block = blocks[j]
      if (block) snippets.push(block)
    }
  }
  return snippets
}
