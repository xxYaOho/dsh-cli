import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  stripTerminalSequences,
  TuiMainScreen,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { detectTerminalLocale } from '../../dist/protocol/locale.js'
import {
  DshAutocompleteProvider,
  DshEditor,
  scanWorkspaceFiles,
} from '../../dist/tui/autocomplete.js'
import { parseUserInput } from '../../dist/tui/input-parser.js'
import { editorTheme, type AppAppearance } from '../../dist/tui/theme.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const FILES = [
  'src/index.ts',
  'src/app.ts',
  'src/components/editor.ts',
  'docs/readme.md',
  'package.json',
]

const SKILLS = [
  { name: 'go-spec', description: 'Spec planning' },
  { name: 'grill-me', description: 'Stress-test' },
  { name: 'plan-thing', description: 'Custom plan skill' },
]

function createHarness(options: { appearance?: AppAppearance } = {}) {
  const mt = new MemoryTerminal(80, 30)
  const tui = new TuiMainScreen(mt)
  const ed = new DshEditor(tui, editorTheme, {
    paddingX: 1,
    ...(options.appearance !== undefined ? { appearance: options.appearance } : {}),
  })
  const provider = new DshAutocompleteProvider({
    cwd: '/nonexistent-not-scanned',
    skills: SKILLS,
    presetFiles: FILES,
  })
  ed.setAutocompleteProvider(provider)
  tui.addChild(ed)
  tui.setFocus(ed)
  tui.start()
  const submitted: string[] = []
  ed.onSubmit = (text) => submitted.push(text)
  const cleanup = () => {
    ed.closeAutocomplete()
    tui.stop()
  }
  return { mt, tui, ed, provider, submitted, cleanup }
}

function typeText(ed: DshEditor, text: string): void {
  for (const ch of text) ed.handleInput(ch)
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

function renderedPlain(ed: DshEditor, width = 80): string[] {
  return ed.render(width).map((l) => stripTerminalSequences(l))
}

test('1. line-start builtin triggers on / without [cmd] tag, prioritizes cmd, and Enter submits immediately', async () => {
  const h = createHarness()
  try {
    typeText(h.ed, '/plan')
    await wait(30)
    assert.equal(h.ed.isShowingAutocomplete(), true)
    const plain = renderedPlain(h.ed)
    assert.ok(plain.some((l) => l.includes('/plan')), plain.join('|'))
    assert.equal(plain.some((l) => l.includes('[cmd]') || l.includes('[skill]')), false, plain.join('|'))
    // Skill named plan-thing is also listed with `skill:` description prefix, and cmd comes first
    const suggestions = await h.provider.getSuggestions(h.ed.getLines(), 0, h.ed.getCursor().col, {
      signal: new AbortController().signal,
    })
    assert.ok(suggestions)
    assert.equal(suggestions.items[0]?.label, '/plan')
    assert.equal(suggestions.items[1]?.label, '/plan-thing')
    assert.equal(suggestions.items[1]?.description, 'skill: Custom plan skill')

    h.ed.handleInput('\r')
    await wait(20)
    assert.deepEqual(h.submitted, ['/plan'])
    assert.equal(h.ed.getText(), '')
  } finally {
    h.cleanup()
  }
})

test('2. inline skill shows skill: description prefix without [skill] tag, Enter inserts without submitting', async () => {
  const h = createHarness()
  try {
    typeText(h.ed, '请用 /go')
    await wait(30)
    assert.equal(h.ed.isShowingAutocomplete(), true)
    const plain = renderedPlain(h.ed)
    assert.ok(plain.some((l) => l.includes('/go-spec') && l.includes('skill: Spec planning')), plain.join('|'))
    assert.equal(plain.some((l) => l.includes('[skill]')), false, plain.join('|'))
    h.ed.handleInput('\r')
    await wait(20)
    assert.equal(h.ed.getText(), '请用 /go-spec ')
    assert.equal(h.submitted.length, 0)

    typeText(h.ed, '帮我拆需求')
    h.ed.handleInput('\r')
    await wait(20)
    assert.deepEqual(h.submitted, ['请用 /go-spec 帮我拆需求'])
  } finally {
    h.cleanup()
  }
})

test('3. multiple skills across lines complete and parse into multi-skill prompt', async () => {
  const h = createHarness()
  try {
    typeText(h.ed, '/grill')
    await wait(30)
    h.ed.handleInput('\r')
    await wait(20)
    h.ed.handleInput('\x1b[13;2u')
    typeText(h.ed, '/go')
    await wait(30)
    h.ed.handleInput('\t')
    await wait(20)
    typeText(h.ed, '完成任务')
    const raw = h.ed.getText()
    assert.ok(raw.split('\n').length >= 2)
    h.ed.handleInput('\r')
    await wait(20)
    assert.equal(h.submitted.length, 1)
    const parsed = parseUserInput(h.submitted[0] ?? '', ['grill-me', 'go-spec'])
    assert.equal(parsed.kind, 'prompt')
    if (parsed.kind === 'prompt') {
      assert.deepEqual(parsed.skills, ['grill-me', 'go-spec'])
    }
  } finally {
    h.cleanup()
  }
})

test('4. @files async fuzzy completion works via Enter and Tab without [file] tag and inserts relative path', async () => {
  const h = createHarness()
  try {
    typeText(h.ed, '请看 @src/ed')
    await wait(50)
    assert.equal(h.ed.isShowingAutocomplete(), true)
    const plain = renderedPlain(h.ed)
    assert.ok(plain.some((l) => l.includes('src/components/editor.ts')), plain.join('|'))
    assert.equal(plain.some((l) => l.includes('[file]')), false, plain.join('|'))
    h.ed.handleInput('\r')
    await wait(20)
    assert.equal(h.ed.getText(), '请看 @src/components/editor.ts ')
    assert.equal(h.submitted.length, 0)

    h.ed.setText('')
    typeText(h.ed, '@pkg')
    await wait(50)
    h.ed.handleInput('\t')
    await wait(20)
    assert.equal(h.ed.getText(), '@package.json ')
  } finally {
    h.cleanup()
  }
})

test('5. Unix paths never keep autocomplete open or falsely complete', async () => {
  const h = createHarness()
  try {
    for (const p of ['src/a/b', '/Users/teatao/Projects', 'src/a/b/c', '看 /Users/x/y/z 路径', 'foo/bar/baz']) {
      h.ed.setText('')
      h.ed.closeAutocomplete()
      typeText(h.ed, p)
      await wait(40)
      assert.equal(h.ed.isShowingAutocomplete(), false, `path falsely completed: ${p}`)
    }
  } finally {
    h.cleanup()
  }
})

test('6. emails do not trigger @ completion', async () => {
  const h = createHarness()
  try {
    for (const s of ['a@b.com', '联系 foo@example.org 或 bar@baz']) {
      h.ed.setText('')
      typeText(h.ed, s)
      await wait(40)
      assert.equal(h.ed.isShowingAutocomplete(), false, `email falsely completed: ${s}`)
    }
  } finally {
    h.cleanup()
  }
})

test('7. menu arrow selection, Tab insert, Esc closes menu only, no-match auto-closes', async () => {
  const h = createHarness()
  try {
    typeText(h.ed, '/')
    await wait(30)
    assert.equal(h.ed.isShowingAutocomplete(), true)
    h.ed.handleInput('\x1b[B')
    h.ed.handleInput('\t')
    await wait(20)
    assert.equal(h.ed.isShowingAutocomplete(), false)
    assert.ok(h.ed.getText().startsWith('/'))
    assert.equal(h.submitted.length, 0)

    typeText(h.ed, 're')
    await wait(30)
    h.ed.handleInput('\x1b')
    await wait(10)
    assert.equal(h.ed.isShowingAutocomplete(), false)
    assert.ok(h.ed.getText().length > 0)
    assert.equal(h.submitted.length, 0)

    h.ed.setText('')
    typeText(h.ed, '/zzzznotfound')
    await wait(40)
    assert.equal(h.ed.isShowingAutocomplete(), false)
  } finally {
    h.cleanup()
  }
})

test('large bracketed paste stores marker and expands full content on submit', async () => {
  const h = createHarness()
  try {
    const big = Array.from({ length: 28 }, (_, i) => `第 ${i + 1} 行内容`).join('\n')
    h.ed.handleInput(`\x1b[200~${big}\x1b[201~`)
    assert.ok(h.ed.getText().includes('[paste #'))
    assert.equal(h.ed.getExpandedText(), big)
    h.ed.handleInput('\r')
    await wait(20)
    assert.deepEqual(h.submitted, [big])
  } finally {
    h.cleanup()
  }
})

test('CJK grapheme cursor steps and pure CJK wrapping never exceed width', () => {
  const h = createHarness()
  try {
    h.ed.setText('中a👋🏽文e')
    h.ed.handleInput('\x01')
    const cols: number[] = []
    for (let i = 0; i < 7; i++) {
      cols.push(h.ed.getCursor().col)
      h.ed.handleInput('\x1b[C')
    }
    assert.deepEqual(cols, [0, 1, 2, 6, 7, 8, 8])

    h.ed.setText('这是一段没有任何空格的中文长句用来验证汉字折行不会超出终端给定宽度')
    for (const w of [20, 33, 60]) {
      const lines = h.ed.render(w)
      for (const l of lines) assert.ok(visibleWidth(l) <= w, `overflow ${visibleWidth(l)} > ${w}`)
    }
  } finally {
    h.cleanup()
  }
})

test('DshEditor external render limits cap editor rows and autocomplete rows', () => {
  const h = createHarness()
  try {
    h.ed.setRenderLimits({ maxEditorRows: 4, maxAutocompleteRows: 2 })
    h.ed.setText('1\n2\n3\n4\n5\n6\n7\n8')
    const plain = renderedPlain(h.ed, 40)
    assert.ok(plain.length <= 4, `expected <=4 editor rows, got ${plain.length}`)
    for (const l of h.ed.render(40)) assert.ok(visibleWidth(l) <= 40)

    h.ed.setRenderLimits({ maxEditorRows: 1, maxAutocompleteRows: 0 })
    assert.equal(h.ed.render(40).length, 1)
    h.ed.setRenderLimits({ maxEditorRows: 0, maxAutocompleteRows: 0 })
    assert.equal(h.ed.render(40).length, 0)
  } finally {
    h.cleanup()
  }
})

test('DshEditor shell input frame appears for leading !, uses Akira magenta dark/light tokens, and restores normal rows', () => {
  const h = createHarness({ appearance: 'dark' })
  try {
    const normalBorder = renderedPlain(h.ed, 60)[0]
    h.ed.setText('echo hello')
    assert.equal(h.ed.isShellInputMode(), false)
    assert.equal(renderedPlain(h.ed, 60)[0], normalBorder)

    h.ed.setText('! echo hello')
    assert.equal(h.ed.isShellInputMode(), true)
    const box = renderedPlain(h.ed, 60)
    assert.ok(box[0]?.startsWith('╭─ Shell ') && box[0]?.endsWith('╮'), box[0])
    assert.ok(box.some((l) => l.startsWith('│') && l.endsWith('│') && l.includes('! echo hello')))
    assert.equal(box.at(-1), `╰${'─'.repeat(58)}╯`, 'bottom border stays a plain magenta rule')

    for (const draft of ['  !ls', '\t! pwd']) {
      h.ed.setText(draft)
      assert.equal(h.ed.isShellInputMode(), true, `expected shell input mode for ${JSON.stringify(draft)}`)
    }
    for (const draft of ['hello ! world', '!', '']) {
      h.ed.setText(draft)
      assert.equal(
        h.ed.isShellInputMode(),
        draft === '!',
        `shell input mode mismatch for ${JSON.stringify(draft)}`,
      )
    }
    h.ed.setText('hello ! world')
    assert.ok(!renderedPlain(h.ed, 60).some((l) => l.includes('Shell')))

    h.ed.setText('! echo hello')
    const darkTop = h.ed.render(60)[0] ?? ''
    assert.ok(darkTop.includes('38;2;255;46;136'), 'dark border uses Akira magenta #ff2e88')
    assert.ok(darkTop.includes('48;2;255;46;136'), 'dark title badge background uses #ff2e88')
    assert.ok(darkTop.includes('38;2;27;11;20'), 'dark title foreground')

    h.ed.setAppearance('light')
    const lightTop = h.ed.render(60)[0] ?? ''
    assert.ok(lightTop.includes('38;2;201;24;110'), 'light border uses #c9186e')
    assert.ok(lightTop.includes('48;2;201;24;110'), 'light title badge background uses #c9186e')
    assert.ok(lightTop.includes('38;2;255;255;255'), 'light title foreground')
    assert.ok(!lightTop.includes('38;2;255;46;136'), 'light frame must not keep the dark border token')
  } finally {
    h.cleanup()
  }
})

test('DshEditor shell input frame fits narrow widths and respects row limits', () => {
  const h = createHarness({ appearance: 'dark' })
  try {
    h.ed.setText('! echo hi')
    for (const width of [1, 2, 4, 10, 19, 20, 27, 28, 40, 54, 58, 80]) {
      for (const line of h.ed.render(width)) {
        assert.ok(visibleWidth(line) <= width, `shell frame overflow ${visibleWidth(line)} > ${width}`)
      }
    }
    for (const width of [40, 80]) {
      const lines = renderedPlain(h.ed, width)
      assert.equal(lines.at(-1), `╰${'─'.repeat(width - 2)}╯`)
    }

    h.ed.setRenderLimits({ maxEditorRows: 1 })
    assert.equal(h.ed.render(40).length, 1)
    h.ed.setRenderLimits({ maxEditorRows: 2 })
    assert.equal(h.ed.render(40).length, 2)
    h.ed.setRenderLimits({ maxEditorRows: 3 })
    h.ed.setText('! echo 1\necho 2\necho 3\necho 4')
    const capped = renderedPlain(h.ed, 40)
    assert.ok(capped.length <= 3, `expected <=3 rows, got ${capped.length}`)
    assert.ok(capped[0]?.includes('Shell'))
    assert.equal(capped.at(-1), `╰${'─'.repeat(38)}╯`)
    assert.ok(capped.some((l) => l.includes('echo 4')), 'window keeps the cursor line visible')
  } finally {
    h.cleanup()
  }
})

test('DshEditor shell input frame keeps the autocomplete menu below the box within row limits', async () => {
  const h = createHarness()
  try {
    typeText(h.ed, '! cat @src')
    await wait(40)
    assert.equal(h.ed.isShowingAutocomplete(), true)
    h.ed.setRenderLimits({ maxEditorRows: 8, maxAutocompleteRows: 2, maxTotalRows: 13 })
    const plain = renderedPlain(h.ed, 80)
    const bottomIdx = plain.findIndex((l) => l.startsWith('╰'))
    assert.ok(bottomIdx >= 0, plain.join('\n'))
    const menuLines = plain.slice(bottomIdx + 1)
    assert.ok(menuLines.length > 0, 'autocomplete rows should render below the shell box')
    assert.ok(menuLines.length <= 2, `autocomplete rows capped to 2, got ${menuLines.length}`)
    assert.ok(
      menuLines.some((l) => l.includes('src/index.ts') || l.includes('src/app.ts')),
      menuLines.join('\n'),
    )
    assert.ok(plain[0]?.includes('Shell'))
    for (const line of h.ed.render(80)) assert.ok(visibleWidth(line) <= 80)

    h.ed.setRenderLimits({ maxEditorRows: 8, maxAutocompleteRows: 5, maxTotalRows: 4 })
    const capped = renderedPlain(h.ed, 80)
    assert.ok(capped.length <= 4, `expected <=4 total rows, got ${capped.length}`)
    assert.ok(capped[0]?.includes('Shell'))
    for (const line of h.ed.render(80)) assert.ok(visibleWidth(line) <= 80)
  } finally {
    h.cleanup()
  }
})

test('scanWorkspaceFiles skips heavy dirs, honors maxFiles and supports AbortSignal', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-scan-'))
  try {
    mkdirSync(path.join(dir, 'src'), { recursive: true })
    mkdirSync(path.join(dir, 'node_modules/pkg'), { recursive: true })
    mkdirSync(path.join(dir, '.git'), { recursive: true })
    mkdirSync(path.join(dir, '.tmp/x'), { recursive: true })
    mkdirSync(path.join(dir, 'dist'), { recursive: true })
    writeFileSync(path.join(dir, 'src/a.ts'), 'a')
    writeFileSync(path.join(dir, 'src/b.ts'), 'b')
    writeFileSync(path.join(dir, 'node_modules/pkg/i.js'), 'x')
    writeFileSync(path.join(dir, '.git/HEAD'), 'x')
    writeFileSync(path.join(dir, '.tmp/x/t.txt'), 'x')
    writeFileSync(path.join(dir, 'dist/bundle.js'), 'x')

    const files = await scanWorkspaceFiles(dir, { maxFiles: 100 })
    assert.deepEqual(files, ['src/a.ts', 'src/b.ts'])

    const capped = await scanWorkspaceFiles(dir, { maxFiles: 1 })
    assert.equal(capped.length, 1)

    const ac = new AbortController()
    ac.abort()
    const aborted = await scanWorkspaceFiles(dir, { maxFiles: 100, signal: ac.signal })
    assert.deepEqual(aborted, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DshEditor prototype contract guard & DshAutocompleteProvider setCwd', async () => {
  const { Editor } = await import('@earendil-works/pi-tui')
  const proto = Editor.prototype as unknown as Record<string, unknown>
  for (const method of [
    'isSlashMenuAllowed',
    'isAtStartOfMessage',
    'isInSlashCommandContext',
    'isInSlashCommandNameContext',
    'navigateHistory',
    'layoutText',
  ]) {
    assert.equal(typeof proto[method], 'function', `Expected Editor.prototype.${method} to exist`)
  }
  const provider = new DshAutocompleteProvider({ cwd: '/tmp/a', skills: [{ name: 's1', description: 'desc' }] })
  provider.setCwd('/tmp/b')
  assert.equal(provider.cwd, '/tmp/b')
})

test('detectTerminalLocale follows LC_ALL > LC_MESSAGES > LANG and defaults unsupported locales to en', async () => {
  assert.equal(detectTerminalLocale({}), 'en')
  assert.equal(detectTerminalLocale({ LANG: 'en_US.UTF-8' }), 'en')
  assert.equal(detectTerminalLocale({ LANG: 'ja_JP.UTF-8' }), 'en')
  assert.equal(detectTerminalLocale({ LANG: 'fr_FR.UTF-8' }), 'en')
  assert.equal(detectTerminalLocale({ LANG: 'C' }), 'en')
  assert.equal(detectTerminalLocale({ LANG: 'POSIX' }), 'en')
  assert.equal(detectTerminalLocale({ LANG: 'zh_CN.UTF-8' }), 'zh')
  assert.equal(detectTerminalLocale({ LANG: 'zh-TW' }), 'zh')
  assert.equal(detectTerminalLocale({ LANG: 'en_US.UTF-8', LC_MESSAGES: 'zh_CN.UTF-8' }), 'zh')
  assert.equal(detectTerminalLocale({ LANG: 'zh_CN.UTF-8', LC_ALL: 'en_US.UTF-8' }), 'en')
  assert.equal(detectTerminalLocale({ LANG: 'zh_CN.UTF-8', LC_ALL: 'C' }), 'en')

  const enProvider = new DshAutocompleteProvider({ cwd: '/tmp/a', skills: [], locale: 'en' })
  const enRes = await enProvider.getSuggestions(['/plan'], 0, 5, { signal: new AbortController().signal })
  assert.equal(enRes?.items[0]?.description, 'Toggle plan mode')

  const zhProvider = new DshAutocompleteProvider({ cwd: '/tmp/a', skills: [], locale: 'zh' })
  const zhRes = await zhProvider.getSuggestions(['/plan'], 0, 5, { signal: new AbortController().signal })
  assert.equal(zhRes?.items[0]?.description, '切换 Plan 规划模式')
})
