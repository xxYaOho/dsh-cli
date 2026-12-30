import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import type { FileDiff } from '../../dist/protocol/types.js'
import { formatFullDiffLines } from '../../dist/tui/diff-lines.js'
import { formatHomePath, joinLeftRight, padFullLine, padVisibleRight } from '../../dist/tui/layout-utils.js'
import { BUILTIN_MODE_IDS, resolveBuiltinModeCopy } from '../../dist/protocol/mode-metadata.js'
import {
  TUI_COPY,
  createTuiCopy,
  interpolateCopy,
  resolveBuiltinModeDisplay,
} from '../../dist/tui/tui-copy.js'
import {
  AUTO_AMBER_HEX,
  BRAND_CYAN_HEX,
  BRAND_PRIMARY_HEX,
  EFFORT_MAX_HEX,
  inferAppearanceFromBackground,
  semantic,
  srgbRelativeLuminance,
} from '../../dist/tui/theme.js'

test('layout-utils: padVisibleRight / padFullLine preserve ANSI and visible width invariants', () => {
  const styled = semantic.cyanHex('hi')
  assert.equal(visibleWidth(padVisibleRight(styled, 6)), 6)
  assert.ok(stripTerminalSequences(padVisibleRight(styled, 6)).startsWith('hi'))
  assert.equal(stripTerminalSequences(padVisibleRight('abcdef', 4)), 'abcd')
  assert.equal(padVisibleRight('ab', 0), '')
  assert.equal(padVisibleRight('ab', -3), '')

  assert.equal(padFullLine('ab', 5), 'ab   ')
  assert.equal(visibleWidth(padFullLine(styled, 4)), 4)
  assert.equal(visibleWidth(padFullLine(styled, 1)), 1)
  assert.ok(stripTerminalSequences(padFullLine(styled, 1)).startsWith('h'))
  assert.equal(padFullLine('ab', 0), '')
})

test('layout-utils: joinLeftRight aligns to exact width and truncates left first', () => {
  const line = joinLeftRight('left-side', 'RIGHT', 30, 2)
  assert.equal(visibleWidth(line), 30)
  assert.ok(line.startsWith('left-side'))
  assert.ok(line.endsWith('RIGHT'))

  const tight = joinLeftRight('very-long-left-label-that-overflows', 'RIGHT', 14, 2)
  assert.equal(visibleWidth(tight), 14)
  assert.ok(stripTerminalSequences(tight).includes('RIGHT'))
  assert.equal(joinLeftRight('left', 'right-long', 5), 'left ')
  assert.equal(joinLeftRight('a', 'b', 0), '')
})

test('layout-utils: formatHomePath abbreviates home root and descendants only', () => {
  assert.equal(formatHomePath('/Users/yatu', '/Users/yatu'), '~')
  assert.equal(formatHomePath('/Users/yatu/project/a.ts', '/Users/yatu'), '~/project/a.ts')
  assert.equal(formatHomePath('/Users/yatu/other/a.ts', '/Users/yatu/'), '~/other/a.ts')
  assert.equal(formatHomePath('/Users/yatu-suffix/a.ts', '/Users/yatu'), '/Users/yatu-suffix/a.ts')
  assert.equal(formatHomePath('/opt/app', '/Users/yatu'), '/opt/app')
  assert.equal(formatHomePath('/Users/yatu/a', ''), '/Users/yatu/a')
})

test('tui-copy: builtin mode mapping covers full builtin set in both locales and falls back for custom presets', () => {
  assert.deepEqual([...BUILTIN_MODE_IDS], ['standard', 'chat', 'ptc', 'minimal'])
  const han = /[\p{Script=Han}]/u
  for (const id of BUILTIN_MODE_IDS) {
    const upstream = { id, name: `${id}中文原名`, description: `中文描述 ${id}`, supportsPlan: id !== 'chat' }
    const en = resolveBuiltinModeDisplay(upstream, 'en')
    assert.equal(en.supportsPlan, upstream.supportsPlan)
    assert.doesNotMatch(en.name, han)
    assert.ok(en.description && !han.test(en.description), `en description must be localized for ${id}`)
    const enCopy = resolveBuiltinModeCopy(id, 'en')
    assert.ok(enCopy)
    assert.doesNotMatch(enCopy.name, han)
    const zhCopy = resolveBuiltinModeCopy(id, 'zh')
    assert.ok(zhCopy)
    assert.match(zhCopy.name, han)

    const zh = resolveBuiltinModeDisplay(upstream, 'zh')
    assert.match(zh.name, han)
    assert.equal(zh.id, id)
  }
  assert.equal(resolveBuiltinModeCopy('unknown-mode', 'en'), undefined)

  const custom = { id: 'my-custom-preset', name: '自定义预设', description: '我的描述', supportsPlan: false }
  assert.deepEqual(resolveBuiltinModeDisplay(custom, 'en'), custom)
  const customNoDesc = { id: 'bare-preset', name: 'Bare Preset' }
  assert.deepEqual(resolveBuiltinModeDisplay(customNoDesc, 'en'), { id: 'bare-preset', name: 'Bare Preset' })
  assert.deepEqual(resolveBuiltinModeDisplay(customNoDesc, 'zh'), { id: 'bare-preset', name: 'Bare Preset' })

  const t = createTuiCopy('en')
  assert.ok(!han.test(t('onboarding.homeLoginLabel')))
  assert.equal(interpolateCopy('Hi {name}, {missing}', { name: 'Yatu' }), 'Hi Yatu, {missing}')
  assert.ok(Object.keys(TUI_COPY.en).length === Object.keys(TUI_COPY.zh).length)
})

test('theme: sRGB relative luminance and unified hex tokens', () => {
  assert.equal(srgbRelativeLuminance({ r: 0, g: 0, b: 0 }), 0)
  assert.ok(Math.abs(srgbRelativeLuminance({ r: 255, g: 255, b: 255 }) - 1) < 1e-9)
  assert.equal(inferAppearanceFromBackground({ r: 255, g: 255, b: 255 }), 'light')
  assert.equal(inferAppearanceFromBackground({ r: 20, g: 20, b: 24 }), 'dark')
  assert.equal(inferAppearanceFromBackground(undefined), undefined)

  assert.equal(BRAND_PRIMARY_HEX, '#3377ff')
  assert.equal(BRAND_CYAN_HEX, '#58a6ff')
  assert.equal(EFFORT_MAX_HEX, '#c084fc')
  assert.equal(AUTO_AMBER_HEX, '#f0b429')
  assert.ok(stripTerminalSequences(semantic.cyanHex('x')).includes('x'))
})

test('diff-lines: formatFullDiffLines computes stats and lines from one diff pass with identical output', () => {
  const diffs: FileDiff[] = [
    { path: 'src/a.ts', oldText: 'one\ntwo\nthree', newText: 'one\nTWO\nthree\nfour' },
    { path: 'src/new.ts', oldText: null, newText: 'alpha\nbeta' },
  ]
  const lines = formatFullDiffLines(diffs, 80).map((l) => stripTerminalSequences(l))
  assert.deepEqual(lines, [
    '▸ src/a.ts  +3 -2',
    '- two',
    '- three',
    '+ TWO',
    '+ three',
    '+ four',
    '▸ src/new.ts  +2 -0',
    '+ alpha',
    '+ beta',
  ])
  for (const line of formatFullDiffLines(diffs, 5)) {
    assert.ok(visibleWidth(line) <= 5)
  }
})
