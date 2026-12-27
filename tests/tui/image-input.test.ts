import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { scanImagePathSpans } from '../../dist/tui/image-input.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-image-input-'))
  const files = {
    shot: path.join(root, 'shot one.png'),
    second: path.join(root, 'second.PNG'),
    nested: path.join(root, 'nested', 'third.jpg'),
    text: path.join(root, 'notes.txt'),
    fake: path.join(root, 'fake.png'),
    empty: path.join(root, 'empty.png'),
  }
  fs.mkdirSync(path.dirname(files.nested), { recursive: true })
  fs.writeFileSync(files.shot, PNG)
  fs.writeFileSync(files.second, PNG)
  fs.writeFileSync(files.nested, Buffer.from([0xff, 0xd8, 0xff, 0xe0]))
  fs.writeFileSync(files.text, 'not an image')
  fs.writeFileSync(files.fake, 'not actually a png')
  fs.writeFileSync(files.empty, '')
  return { root, files, cwd: path.join(root, 'nested') }
}

function replaceSpans(text: string, spans: ReturnType<typeof scanImagePathSpans>): string {
  let out = ''
  let cursor = 0
  let next = 1
  for (const span of spans) {
    out += text.slice(cursor, span.start) + `[image-${next++}]`
    cursor = span.end
  }
  return out + text.slice(cursor)
}

test('scanImagePathSpans detects escaped, raw-space, quoted, @ and file URL image paths', () => {
  const fixture = makeFixture()
  try {
    const { shot, second, nested } = fixture.files
    const escaped = shot.replace(/ /g, '\\ ')
    const variants = [
      `看 ${escaped} 和 ${second}，谢谢`,
      `看 ${shot} 和 ${second}，谢谢`,
      `看 "${shot}" 和 '${second}'，谢谢`,
      `看 @${escaped} 和 @"${second}"，谢谢`,
      `看 ${pathToFileURL(shot).href} 和 ${second}，谢谢`,
    ]
    for (const text of variants) {
      const spans = scanImagePathSpans(text, { cwd: fixture.cwd })
      assert.deepEqual(spans.map((span) => span.path), [shot, second], text)
      assert.equal(replaceSpans(text, spans), '看 [image-1] 和 [image-2]，谢谢', text)
    }

    const adjacent = `看${nested}，然后继续`
    const adjacentSpans = scanImagePathSpans(adjacent, { cwd: fixture.cwd })
    assert.deepEqual(adjacentSpans.map((span) => span.path), [nested])
    assert.equal(replaceSpans(adjacent, adjacentSpans), '看[image-1]，然后继续')

    const multiline = `${shot}\n${second}`
    assert.deepEqual(
      scanImagePathSpans(multiline, { cwd: fixture.cwd }).map((span) => span.path),
      [shot, second],
    )
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('scanImagePathSpans resolves relative, @ relative and ~ paths against cwd/homeDir', () => {
  const fixture = makeFixture()
  try {
    const relative = '../shot one.png'
    const text = `一 @../second.PNG 二 ${relative} 三 ~/${path.basename(fixture.files.shot)}`
    const spans = scanImagePathSpans(text, { cwd: fixture.cwd, homeDir: fixture.root })
    assert.deepEqual(spans.map((span) => span.path), [
      fixture.files.second,
      fixture.files.shot,
      fixture.files.shot,
    ])

    const atRelative = `看 @../${path.relative(fixture.root, fixture.files.shot)}`
    const atSpans = scanImagePathSpans(atRelative, { cwd: fixture.cwd })
    assert.deepEqual(atSpans.map((span) => span.path), [fixture.files.shot])
    assert.ok(atRelative.startsWith('看 @'))
    assert.equal(replaceSpans(atRelative, atSpans), '看 [image-1]')
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('scanImagePathSpans ignores non-images, missing files and URL paths', () => {
  const fixture = makeFixture()
  try {
    const { text, fake, empty, shot } = fixture.files
    const { root } = fixture
    assert.deepEqual(scanImagePathSpans(`看 ${text}`, { cwd: fixture.cwd }), [])
    assert.deepEqual(scanImagePathSpans(`看 ${fake}`, { cwd: fixture.cwd }), [])
    assert.deepEqual(scanImagePathSpans(`看 ${empty}`, { cwd: fixture.cwd }), [])
    assert.deepEqual(scanImagePathSpans('看 /definitely/missing/a.png', { cwd: fixture.cwd }), [])
    assert.deepEqual(scanImagePathSpans(`看 https://example.com${shot}`, { cwd: fixture.cwd }), [])
    assert.deepEqual(scanImagePathSpans(`看 https://${root}/a.png`, { cwd: fixture.cwd }), [])
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('scanImagePathSpans returns each repeated occurrence in order and preserves punctuation', () => {
  const fixture = makeFixture()
  try {
    const { shot, second } = fixture.files
    const text = `${shot}，${shot}（${second}）。`
    const spans = scanImagePathSpans(text, { cwd: fixture.cwd })
    assert.deepEqual(spans.map((span) => span.path), [shot, shot, second])
    assert.equal(replaceSpans(text, spans), '[image-1]，[image-2]（[image-3]）。')
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})
