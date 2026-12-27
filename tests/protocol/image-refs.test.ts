import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendImageMapBlock,
  detectImageMediaType,
  extractImageReferenceIndexes,
  formatImageMapBlock,
  parseImageMapBlock,
} from '../../dist/protocol/image-refs.js'

test('image map block round-trips attached and referenced entries and preserves user text', () => {
  const entries = [
    { index: 1, path: '/tmp/截图 one.png', attached: true },
    { index: 2, path: '/tmp/two.png', attached: false },
  ]
  const block = formatImageMapBlock(entries)
  assert.equal(
    block,
    [
      '[image-map]',
      '[image-1] attached: /tmp/截图 one.png',
      '[image-2] referenced: /tmp/two.png',
      '[/image-map]',
    ].join('\n'),
  )

  const userText = '截图在 [image-1]，这里的红框内需要调整为 XXX。[image-2] 是旧图。'
  const modelText = appendImageMapBlock(userText, entries)
  assert.equal(modelText, `${userText}\n\n${block}`)
  const parsed = parseImageMapBlock(modelText)
  assert.equal(parsed.text, userText)
  assert.deepEqual(parsed.entries, entries)

  const withTrailingSpace = parseImageMapBlock(`${modelText}\n  \n`)
  assert.equal(withTrailingSpace.text, userText)
  assert.deepEqual(withTrailingSpace.entries, entries)
})

test('image map formatting dedupes indexes and ignores invalid entries', () => {
  const block = formatImageMapBlock([
    { index: 1, path: '/a.png', attached: true },
    { index: 1, path: '/other.png', attached: false },
    { index: 0, path: '/zero.png', attached: true },
    { index: 2, path: '', attached: false },
    { index: 2, path: '/b.png', attached: false },
  ])
  assert.ok(block.includes('[image-1] attached: /a.png'))
  assert.ok(!block.includes('/other.png'))
  assert.ok(!block.includes('/zero.png'))
  assert.ok(block.includes('[image-2] referenced: /b.png'))
  assert.ok(!block.includes('image-2 attached'))
  assert.equal(formatImageMapBlock([]), '')
  assert.equal(appendImageMapBlock('plain', []), 'plain')
})

test('parseImageMapBlock leaves malformed or partial blocks untouched', () => {
  for (const raw of [
    'plain text',
    '末尾只有 [/image-map]',
    '[image-map]\nnot a mapping line\n[/image-map]',
    '[image-map]\n[image-0] attached: /a.png\n[/image-map]',
    '[image-map]\n[image-1] attached: /a.png\n[image-1] referenced: /b.png\n[/image-map]',
    '[image-map]\n[/image-map]',
    '[image-map]\n[image-1] attached: /a.png',
  ]) {
    const parsed = parseImageMapBlock(raw)
    assert.equal(parsed.text, raw)
    assert.deepEqual(parsed.entries, [])
  }
})

test('extractImageReferenceIndexes returns positive unique indexes in appearance order', () => {
  assert.deepEqual(
    extractImageReferenceIndexes('[image-3] then [image-1] and [image-3] [image-10] [image-0] [image-x] [image-01]'),
    [3, 1, 10],
  )
  assert.deepEqual(extractImageReferenceIndexes('no placeholders'), [])
})

test('detectImageMediaType recognizes supported signatures and rejects others', () => {
  assert.equal(detectImageMediaType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png')
  assert.equal(detectImageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(detectImageMediaType(Buffer.from('GIF89a')), 'image/gif')
  assert.equal(detectImageMediaType(Buffer.from('GIF87a')), 'image/gif')
  const webp = Buffer.alloc(12)
  webp.write('RIFF', 0, 'ascii')
  webp.write('WEBP', 8, 'ascii')
  assert.equal(detectImageMediaType(webp), 'image/webp')
  assert.equal(detectImageMediaType(Buffer.from('plain text')), undefined)
  assert.equal(detectImageMediaType(Buffer.from('RIFF....WAVE')), undefined)
})
