import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendQuoteMapBlock,
  formatQuoteMapBlock,
  parseQuoteMapBlock,
  quotePlaceholder,
} from '../../dist/protocol/quote-refs.js'
import { parsePromptMapBlocks } from '../../dist/protocol/prompt-maps.js'
import { appendImageMapBlock } from '../../dist/protocol/image-refs.js'

test('quote map blocks round-trip original text, source, and source line', () => {
  const entries = [
    { index: 1, text: '第一行原文\n第二行 > 带符号', source: 'session' as const, sourceLine: 42 },
    { index: 2, text: '剪贴板引用', source: 'clipboard' as const },
  ]
  const block = formatQuoteMapBlock(entries)
  assert.equal(
    block,
    [
      '[quote-map]',
      '[quote-1] source: session line 42',
      '> 第一行原文',
      '> 第二行 > 带符号',
      '[quote-2] source: clipboard',
      '> 剪贴板引用',
      '[/quote-map]',
    ].join('\n'),
  )
  const modelText = appendQuoteMapBlock('看 [quote-1] 和 [quote-2]', entries)
  assert.equal(modelText.startsWith('看 [quote-1] 和 [quote-2]\n\n[quote-map]\n'), true)
  const parsed = parseQuoteMapBlock(modelText)
  assert.equal(parsed.text, '看 [quote-1] 和 [quote-2]')
  assert.deepEqual(parsed.entries, entries)
  assert.deepEqual(parseQuoteMapBlock(`${modelText}\n  \n`).entries, entries)
})

test('quote placeholders render positive session ids', () => {
  assert.equal(quotePlaceholder(3), '[quote-3]')
})

test('parseQuoteMapBlock rejects malformed blocks and formatQuoteMapBlock ignores empty input', () => {
  const raw = [
    '[quote-map]',
    '[quote-1] source: session line 2',
    'missing quote prefix',
    '[/quote-map]',
  ].join('\n')
  assert.deepEqual(parseQuoteMapBlock(raw), { text: raw, entries: [] })
  assert.equal(formatQuoteMapBlock([]), '')
  assert.equal(appendQuoteMapBlock('plain', []), 'plain')
  assert.equal(parseQuoteMapBlock('plain').entries.length, 0)
})

test('parsePromptMapBlocks strips image and quote mapping blocks in either order', () => {
  const imageBlock = appendImageMapBlock('', [
    { index: 1, path: '/tmp/a.png', attached: true },
  ])
  const quoteBlock = formatQuoteMapBlock([
    { index: 1, text: '引用原文', source: 'session', sourceLine: 5 },
  ])
  for (const combined of [`看 [image-1] 和 [quote-1]\n\n${imageBlock}\n\n${quoteBlock}`, `看 [image-1] 和 [quote-1]\n\n${quoteBlock}\n\n${imageBlock}`]) {
    const parsed = parsePromptMapBlocks(combined)
    assert.equal(parsed.text, '看 [image-1] 和 [quote-1]')
    assert.deepEqual(parsed.images, [{ index: 1, path: '/tmp/a.png', attached: true }])
    assert.deepEqual(parsed.quotes, [{ index: 1, text: '引用原文', source: 'session', sourceLine: 5 }])
  }
})
