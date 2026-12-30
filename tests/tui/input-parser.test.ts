import assert from 'node:assert/strict'
import test from 'node:test'
import { visibleWidth } from '@earendil-works/pi-tui'
import {
  BUILTINS,
  isQuoteTriggerKey,
  isShellCommandDraft,
  normalizeCapsLockedCtrl,
  normalizeFileToken,
  parseUserInput,
} from '../../dist/tui/input-parser.js'
import {
  BannerHeader,
  DEFAULT_LOGO_MATRIX,
  renderLogoHalfBlocks,
} from '../../dist/tui/banner.js'
import {
  editorTheme,
  markdownTheme,
  paint,
  selectListTheme,
  semantic,
} from '../../dist/tui/theme.js'
import type { RuntimeInitResult, StatusSnapshot } from '../../dist/protocol/types.js'

const baseStatus: StatusSnapshot = {
  provider: 'deepseek',
  model: 'deepseek-chat',
  effort: 'high',
  routeSource: 'teatin-env',
  permission: 'workspace-write',
  planMode: false,
  cwd: '/Users/tester/work/dsh-cli',
  branch: 'main',
}

const baseInit: Pick<RuntimeInitResult, 'dshVersion' | 'routeSource'> = {
  dshVersion: '0.3.0-rc.2',
  routeSource: 'teatin-env',
}

test('BUILTINS contains the exact 15 builtin commands once', () => {
  assert.equal(BUILTINS.length, 15)
  assert.equal(new Set(BUILTINS).size, 15)
  for (const name of ['models', 'effort', 'mode', 'worktree', 'permission', 'new', 'clear', 'resume', 'compact', 'status', 'context', 'mcp', 'plan', 'about', 'shell']) {
    assert.ok(BUILTINS.includes(name as (typeof BUILTINS)[number]), `missing ${name}`)
  }
})

test('parseUserInput classifies only standalone builtin commands at line start as command', () => {
  const c1 = parseUserInput('/models')
  assert.deepEqual(c1, { kind: 'command', name: 'models', args: '' })
  const c2 = parseUserInput('  /permission workspace-write  ')
  assert.deepEqual(c2, { kind: 'command', name: 'permission', args: 'workspace-write' })
  const c3 = parseUserInput('/context')
  assert.equal(c3.kind, 'command')

  assert.equal(parseUserInput('帮我 /models 看看').kind, 'prompt')
  assert.equal(parseUserInput('/modelsx').kind, 'prompt')
  assert.equal(parseUserInput('/Users/tester/models').kind, 'prompt')
  assert.equal(parseUserInput('/effort-high').kind, 'prompt')
})

test('parseUserInput treats a leading ! line as a local shell command, never a prompt or builtin', () => {
  assert.deepEqual(parseUserInput('! ls -la'), { kind: 'shell', command: 'ls -la' })
  assert.deepEqual(parseUserInput('   !echo hi'), { kind: 'shell', command: 'echo hi' })
  assert.deepEqual(parseUserInput('!\n'), { kind: 'shell', command: '' })
  assert.deepEqual(parseUserInput('! /models'), { kind: 'shell', command: '/models' })
  assert.deepEqual(parseUserInput('!'), { kind: 'shell', command: '' })
  assert.equal(parseUserInput('hello ! world').kind, 'prompt')
  assert.equal(parseUserInput('echo !').kind, 'prompt')
  assert.equal(parseUserInput('first line\n! second line').kind, 'prompt')
})

test('parseUserInput and isShellCommandDraft keep quote-block drafts out of the local shell branch', () => {
  const mixed = '! ls -la\n[quote-1]\n评论A\n\n普通说明'
  assert.equal(isShellCommandDraft(mixed), false)
  const parsed = parseUserInput(mixed)
  assert.equal(parsed.kind, 'prompt')
  if (parsed.kind === 'prompt') assert.equal(parsed.text, mixed)

  const inlineComment = '! ls\n[quote-1] 同行评论'
  assert.equal(isShellCommandDraft(inlineComment), false)
  assert.equal(parseUserInput(inlineComment).kind, 'prompt')

  assert.equal(isShellCommandDraft('! ls -la'), true)
  assert.equal(isShellCommandDraft('  !echo hi'), true)
  assert.equal(isShellCommandDraft('! ls [quote-1]'), true)
  assert.equal(parseUserInput('! ls [quote-1]').kind, 'shell')
})

test('parseUserInput extracts multiple inline skills and normalizes @files while ignoring paths and emails', () => {
  const parsed = parseUserInput(
    '/grill-me /go-spec 帮我看 @src/a.ts 和 @./docs/read.md 以及 ./src/b.ts',
    ['go-spec', 'grill-me'],
  )
  assert.equal(parsed.kind, 'prompt')
  if (parsed.kind === 'prompt') {
    assert.deepEqual(parsed.skills, ['grill-me', 'go-spec'])
    assert.deepEqual(parsed.files, ['src/a.ts', 'docs/read.md'])
    assert.ok(parsed.text.includes('/grill-me /go-spec'))
    assert.ok(parsed.text.includes('@src/a.ts'))
  }

  const pathsOnly = parseUserInput('查看 /Users/teatao/x 和 src/a/b 与 foo/bar/baz，联系 a@b.com')
  assert.equal(pathsOnly.kind, 'prompt')
  if (pathsOnly.kind === 'prompt') {
    assert.deepEqual(pathsOnly.skills, [])
    assert.deepEqual(pathsOnly.files, [])
  }

  const absFile = parseUserInput('看 @/tmp/mock-repo/src/index.ts', [], '/tmp/mock-repo')
  assert.equal(absFile.kind, 'prompt')
  if (absFile.kind === 'prompt') assert.deepEqual(absFile.files, ['src/index.ts'])

  assert.equal(normalizeFileToken('./a/b.ts'), 'a/b.ts')
  assert.equal(normalizeFileToken('../../etc/passwd'), null)
})

test('BannerHeader renders even-height half-block logo and respects width invariant at all widths', () => {
  const halfBlocks = renderLogoHalfBlocks(DEFAULT_LOGO_MATRIX)
  assert.equal(halfBlocks.length, 6)
  assert.ok(halfBlocks.some((l) => l.includes('▀') || l.includes('▄') || l.includes('█')))
  assert.ok(halfBlocks.join('').includes('38;2;'), 'pixel logo uses truecolor foreground ANSI')
  assert.ok(halfBlocks.join('').includes('48;2;'), 'dual-color half-block cells use truecolor background ANSI')

  const banner = new BannerHeader({
    version: '0.1.0',
    status: baseStatus,
    init: baseInit,
    sessionId: 'sess-demo-01',
    homeDir: '/Users/tester',
  })
  assert.equal(banner.render(80).length, 6, 'default 16x12 logo produces 6 half-block rows')
  const wideText = banner.render(100).map(stripAnsi).join('\n')
  assert.ok(wideText.includes('DSH CLI v0.1.0'))
  assert.ok(wideText.includes('DeepSeek Harness 0.3.0-rc.2'))
  assert.ok(wideText.includes('Model:        deepseek-chat · High'))
  assert.ok(wideText.includes('Directory:    ~/work/dsh-cli'))
  assert.ok(wideText.includes('Session:      sess-demo-01'))

  // Adaptive wave divider fills available width (respecting symmetric horizontal padding) without overflow
  const wave100 = (stripAnsi(banner.render(100)[2] ?? '').match(/~+/g) ?? [''])[0]!
  const wave48 = (stripAnsi(banner.render(48)[2] ?? '').match(/~+/g) ?? [''])[0]!
  assert.equal(wave100.length, 100 - 4 - 20, 'wave fills full right-column width inside 2-col padding at 100 cols')
  assert.equal(wave48.length, 48 - 4 - 20, 'wave fills full right-column width inside 2-col padding at 48 cols')
  assert.ok(stripAnsi(banner.render(100)[0] ?? '').startsWith('  '), 'wide banner has 2-col left breathing room')

  for (const width of [1, 5, 10, 20, 39, 40, 60, 80, 120]) {
    const lines = banner.render(width)
    assert.ok(lines.length > 0)
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width, `banner overflow at width ${width}: ${visibleWidth(line)}`)
    }
    if (width < 40) {
      assert.equal(lines.length, 6, 'narrow width degrades to compact 6-row single column')
    }
  }
})

test('theme helpers produce valid ANSI strings and never [object Object]', () => {
  const samples: Array<[string, string]> = [
    ['hi', paint('hi', { color: 6, bold: true })],
    ['hi', paint('hi', { color: '#58a6ff' })],
    ['a', semantic.accent('a')],
    ['m', semantic.muted('m')],
    ['e', semantic.error('e')],
    ['---', editorTheme.borderColor('---')],
    ['sel', selectListTheme.selectedText('sel')],
    ['H1', markdownTheme.heading('H1')],
    ['const x = 1', markdownTheme.code('const x = 1')],
  ]
  for (const [input, s] of samples) {
    assert.ok(s.includes(input), `missing text ${input} in ${s}`)
    assert.ok(!s.includes('[object Object]'), `bad styleText output: ${s}`)
  }
  assert.throws(() => paint('x', { color: 'cyan' }), /hex/)
})

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '')
}

test('isQuoteTriggerKey matches Ctrl+L and Kitty Super/Ctrl+L with valid modifiers only', () => {
  assert.equal(isQuoteTriggerKey('\x0c'), true)
  assert.equal(isQuoteTriggerKey('\x1b[108;5u'), true)
  assert.equal(isQuoteTriggerKey('\x1b[108;9u'), true)
  assert.equal(isQuoteTriggerKey('\x1b[108;13u'), true)
  assert.equal(isQuoteTriggerKey('\x1b[108;1u'), false)
  assert.equal(isQuoteTriggerKey('\x1b[108;0u'), false)
  assert.equal(isQuoteTriggerKey('\x1b[109;5u'), false)
  assert.equal(isQuoteTriggerKey('\x1b[108;5m'), false)
  assert.equal(isQuoteTriggerKey('l'), false)
  assert.equal(isQuoteTriggerKey(''), false)
})

test('normalizeCapsLockedCtrl lowercases Caps Lock Kitty ctrl letters only', () => {
  assert.equal(normalizeCapsLockedCtrl('\x1b[83;69u'), '\x1b[115;5u')
  assert.equal(normalizeCapsLockedCtrl('\x1b[83;69:1u'), '\x1b[115;5:1u')
  assert.equal(normalizeCapsLockedCtrl('\x1b[83;69:3u'), '\x1b[115;5:3u')
  assert.equal(normalizeCapsLockedCtrl('\x1b[83;5u'), '\x1b[83;5u')
  assert.equal(normalizeCapsLockedCtrl('\x1b[83;70u'), '\x1b[83;70u')
  assert.equal(normalizeCapsLockedCtrl('\x1b[115;69u'), '\x1b[115;69u')
  assert.equal(normalizeCapsLockedCtrl('\x1b[97;69u'), '\x1b[97;69u')
  assert.equal(normalizeCapsLockedCtrl('\x1b[91;69u'), '\x1b[91;69u')
  assert.equal(normalizeCapsLockedCtrl('\x1b[83;65u'), '\x1b[83;65u')
  assert.equal(normalizeCapsLockedCtrl('hello'), 'hello')
})
