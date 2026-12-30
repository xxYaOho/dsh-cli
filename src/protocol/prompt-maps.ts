import { parseImageMapBlock } from './image-refs.js'
import { parseQuoteMapBlock } from './quote-refs.js'
import type { ImageMapEntry, QuoteReference } from './types.js'

export interface ParsedPromptMapBlocks {
  /** User-visible text with all trailing mapping blocks removed. */
  text: string
  images: ImageMapEntry[]
  quotes: QuoteReference[]
}

/**
 * Strip trailing image and quote mapping blocks in any order, preserving the
 * user-visible prompt text and collecting all valid mapping entries.
 */
export function parsePromptMapBlocks(text: string): ParsedPromptMapBlocks {
  let current = text
  const images: ImageMapEntry[] = []
  const quotes: QuoteReference[] = []
  for (;;) {
    const image = parseImageMapBlock(current)
    if (image.entries.length > 0) {
      images.push(...image.entries)
      current = image.text
      continue
    }
    const quote = parseQuoteMapBlock(current)
    if (quote.entries.length > 0) {
      quotes.push(...quote.entries)
      current = quote.text
      continue
    }
    break
  }
  return { text: current, images, quotes }
}
