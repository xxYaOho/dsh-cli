export interface InlineQuoteDraftBlock {
  index: number
  comment: string
  /** 0-based line containing the `[quote-N]` placeholder header. */
  headerLine: number
  /** 0-based first comment line; equals headerLine when the comment is inline. */
  commentStartLine: number
  /** 0-based line after the block (exclusive). */
  commentEndLine: number
}

export const QUOTE_HEADER_LINE_RE = /^\[quote-([1-9]\d*)\][ \t]*$/
const QUOTE_INLINE_HEADER_RE = /^\[quote-([1-9]\d*)\][ \t]+(.+)$/

export function quoteHeaderIndex(line: string): number | null {
  const match = QUOTE_HEADER_LINE_RE.exec(line)
  if (match === null) return null
  const index = Number.parseInt(match[1] ?? '', 10)
  return Number.isSafeInteger(index) && index >= 1 ? index : null
}

export function hasInlineQuoteBlock(text: string): boolean {
  return text.split(/\r?\n/).some(
    (line) => quoteHeaderIndex(line) !== null || QUOTE_INLINE_HEADER_RE.test(line),
  )
}

/** Unique quote indexes that appear as valid inline blocks (in first-appearance order). */
export function collectInlineQuoteBlockIndexes(text: string): number[] {
  const seen = new Set<number>()
  const indexes: number[] = []
  for (const block of parseInlineQuoteDraft(text).blocks) {
    if (seen.has(block.index)) continue
    seen.add(block.index)
    indexes.push(block.index)
  }
  return indexes
}

/**
 * Parse inline quote blocks from the editor draft. A block starts with a
 * standalone `[quote-N]` line and owns the immediately following non-blank
 * lines as its comment, stopping at a blank line or the next quote header.
 */
export function parseInlineQuoteDraft(text: string): { blocks: InlineQuoteDraftBlock[] } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: InlineQuoteDraftBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    const headerIndex = quoteHeaderIndex(line)
    if (headerIndex !== null) {
      let j = i + 1
      const commentLines: string[] = []
      while (j < lines.length) {
        const next = lines[j] ?? ''
        if (next.trim() === '' || quoteHeaderIndex(next) !== null || QUOTE_INLINE_HEADER_RE.test(next)) break
        commentLines.push(next)
        j += 1
      }
      blocks.push({
        index: headerIndex,
        comment: commentLines.join('\n'),
        headerLine: i,
        commentStartLine: i + 1,
        commentEndLine: j,
      })
      i = j
      continue
    }
    const inline = QUOTE_INLINE_HEADER_RE.exec(line)
    if (inline !== null) {
      const index = Number.parseInt(inline[1] ?? '', 10)
      if (Number.isSafeInteger(index) && index >= 1) {
        blocks.push({
          index,
          comment: (inline[2] ?? '').trim(),
          headerLine: i,
          commentStartLine: i,
          commentEndLine: i + 1,
        })
      }
    }
    i += 1
  }
  return { blocks }
}

export function appendQuoteBlockToDraft(
  draft: string,
  placeholder: string,
  comment: string,
): { text: string; commentLine: number; commentCol: number } {
  const normalizedComment = comment.replace(/\r\n?/g, '\n')
  const base = draft.replace(/\s+$/, '')
  const baseLines = base === '' ? [] : base.split('\n')
  const commentLines = normalizedComment.length > 0 ? normalizedComment.split('\n') : ['']
  const blockLines = [placeholder, ...commentLines]
  const lines = base === '' ? blockLines : [...baseLines, '', ...blockLines]
  const headerLine = base === '' ? 0 : baseLines.length + 1
  return {
    text: lines.join('\n'),
    commentLine: headerLine + commentLines.length,
    commentCol: (commentLines[commentLines.length - 1] ?? '').length,
  }
}
