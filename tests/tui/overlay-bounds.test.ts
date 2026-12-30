import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { stripTerminalSequences, TuiAltScreen, TuiMainScreen, visibleWidth } from '@earendil-works/pi-tui'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import type { DshCliSettings, SettingsDefaults } from '../../dist/protocol/config-types.js'
import {
  loadUserSettings,
  removeUserProvider,
  saveUserSettings,
  upsertUserProvider,
} from '../../dist/cli/settings-store.js'
import { classifyQuoteCapture } from '../../dist/tui/clipboard.js'
import { DshEditor } from '../../dist/tui/autocomplete.js'
import { QuestionCard } from '../../dist/tui/overlays.js'
import { editorTheme } from '../../dist/tui/theme.js'
import { DrawerController, drawerWidthFor, SidebarPanel } from '../../dist/tui/sidebar.js'
import { DshSettingApp } from '../../dist/tui/setting-app.js'
import {
  bottomLeftOverlayOptions,
  showEffortSelector,
  showModeSelector,
  showModelSelector,
  showWorktreeSelector,
} from '../../dist/tui/overlays.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

test('classifyQuoteCapture truncates clipboard at 8000 code points without lone surrogates and flags truncation (T6)', () => {
  const raw = `${'a'.repeat(7995)}${'🚀'.repeat(10)}`
  const res = classifyQuoteCapture(raw, [], null)
  assert.equal(res.truncated, true)
  assert.equal(Array.from(res.quoteText).length, 8000)
  assert.equal(Array.from(res.quoteText).at(-1), '🚀')
  assert.equal(LONE_SURROGATE_RE.test(res.quoteText), false)

  const again = classifyQuoteCapture(raw, [], res.quoteText)
  assert.equal(again.reusedLastClipboard, true, 'unchanged long clipboard still dedupes against last quoted text')

  const short = classifyQuoteCapture('正常短引用', [], null)
  assert.equal(short.quoteText, '正常短引用')
  assert.notEqual(short.truncated, true)
})

test('QuestionCard custom input caps at 500 code points with visible notice and no lone surrogate (T6)', () => {
  const answers: unknown[] = []
  const qCard = new QuestionCard(
    'q-t6',
    [{ id: 'q1', question: '补充说明？', options: [] }],
    {
      onSubmit: (a) => answers.push(a),
      onCancel: () => {},
    },
    { locale: 'zh' },
  )
  qCard.setMaxRows(8)
  qCard.handleInput(`${'x'.repeat(499)}🚀🚀`)
  const rendered = stripTerminalSequences(qCard.render(60).join('\n'))
  assert.ok(rendered.includes('上限'), `expected visible limit notice in header:\n${rendered}`)
  assert.ok(rendered.includes('500'), `expected limit value 500 in notice:\n${rendered}`)

  qCard.handleInput('\r')
  assert.equal(answers.length, 1)
  const custom = (answers[0] as { answers: Array<{ custom?: string }> }).answers[0]?.custom ?? ''
  assert.equal(Array.from(custom).length, 500)
  assert.equal(custom, `${'x'.repeat(499)}🚀`)
  assert.equal(LONE_SURROGATE_RE.test(custom), false)

  let normalAnswers: unknown[] = []
  const normalCard = new QuestionCard(
    'q-t6-normal',
    [{ id: 'q1', question: '补充说明？', options: [] }],
    {
      onSubmit: (a) => {
        normalAnswers = [a]
      },
      onCancel: () => {},
    },
    { locale: 'zh' },
  )
  normalCard.setMaxRows(8)
  normalCard.handleInput('正常回答')
  assert.equal(stripTerminalSequences(normalCard.render(60).join('\n')).includes('上限'), false)
  normalCard.handleInput('\r')
  assert.equal((normalAnswers[0] as { answers: Array<{ custom?: string }> }).answers[0]?.custom, '正常回答')
})

const NARROW_WIDTHS = [1, 2, 4, 10, 19]

function assertLinesFit(lines: readonly string[], width: number, label: string): void {
  for (const line of lines) {
    assert.ok(
      visibleWidth(line) <= width,
      `${label}: line width ${visibleWidth(line)} > ${width}: ${JSON.stringify(stripTerminalSequences(line))}`,
    )
  }
}

test('bottomLeftOverlayOptions never forces overlay wider than terminal (T9)', () => {
  for (const w of [...NARROW_WIDTHS, 20, 80]) {
    const opts = bottomLeftOverlayOptions(w)
    assert.equal(typeof opts.width, 'number')
    assert.ok(Number(opts.width) <= Math.max(1, w), `overlay width ${String(opts.width)} exceeds ${w}`)
    if (w >= 20) assert.equal(opts.width, w, 'normal terminal width unchanged')
  }
})

test('overlay list components render within narrow widths (T9)', () => {
  const fakeTui = {
    terminal: { columns: 10, rows: 24 },
    showOverlay: () => ({ hide() {} }),
  } as never
  const ctrls = [
    showModeSelector(fakeTui, [{ id: 'standard', name: '标准模式', description: '默认模式' }] as never, 'standard', () => {}),
    showEffortSelector(fakeTui, [{ id: 'low', name: 'low' }], 'low', () => {}),
    showModelSelector(
      fakeTui,
      {
        providers: [{ id: 'gw', displayName: 'GW', models: [{ id: 'm1', name: 'M1' }], defaultModel: 'm1' }],
      } as never,
      { provider: 'gw', model: 'm1' },
      () => {},
    ),
    showWorktreeSelector(fakeTui, { items: [{ path: '/tmp/wt', branch: 'feature/long-branch-name', active: true }] } as never, () => {}),
  ]
  try {
    for (const ctrl of ctrls) {
      for (const w of NARROW_WIDTHS) {
        assertLinesFit(ctrl.list.render(w), w, `overlay list @${w}`)
      }
      assertLinesFit(ctrl.list.render(80), 80, 'overlay list @80')
    }
  } finally {
    for (const ctrl of ctrls) ctrl.close()
  }
})

test('DshEditor inline quote preview and shell box render within narrow widths (T9)', () => {
  const mt = new MemoryTerminal(80, 30)
  const tui = new TuiMainScreen(mt)
  const ed = new DshEditor(tui, editorTheme, {
    paddingX: 1,
    getQuoteText: (index) => (index === 1 ? '一段很长的引用文本用于检查窄宽度下的预览截断' : undefined),
  })
  ed.setText('[quote-1]\ncomment text')
  for (const w of NARROW_WIDTHS) {
    assertLinesFit(ed.render(w), w, `inline quote editor @${w}`)
  }
  ed.setText('! echo 一段本地 Shell 命令')
  for (const w of [...NARROW_WIDTHS, 27, 28, 58]) {
    assertLinesFit(ed.render(w), w, `shell box @${w}`)
  }
})

test('drawerWidthFor covers the three width ranges and never exceeds the terminal', () => {
  assert.equal(drawerWidthFor(24), 24, '<72 columns degrades to full width')
  assert.equal(drawerWidthFor(71), 71, '<72 columns degrades to full width')
  assert.equal(drawerWidthFor(72), 30, '72+ columns uses the 30 floor')
  assert.equal(drawerWidthFor(80), 30)
  assert.equal(drawerWidthFor(99), 30)
  assert.equal(drawerWidthFor(100), 30)
  assert.equal(drawerWidthFor(120), 36, '30% ratio')
  assert.equal(drawerWidthFor(140), 42)
  assert.equal(drawerWidthFor(160), 48)
  assert.equal(drawerWidthFor(200), 60)
  assert.equal(drawerWidthFor(240), 60, '240+ columns uses the 60 cap')
  assert.equal(drawerWidthFor(400), 60)
  for (const cols of [1, 2, 10, 71, 72, 73, 99, 100, 120, 160, 200, 240, 400]) {
    const w = drawerWidthFor(cols)
    assert.ok(w >= 1 && w <= Math.max(1, cols), `drawer width ${w} out of range for cols=${cols}`)
    assert.ok(w <= cols - 1 || cols < 72, `drawer leaves room for the main view at cols=${cols}`)
    if (cols >= 72 && cols <= 200) {
      const expected = Math.max(30, Math.min(60, Math.floor(cols * 0.3)))
      assert.equal(w, expected, `width at cols=${cols}`)
    }
  }
  assert.equal(drawerWidthFor(0), 1)
  assert.equal(drawerWidthFor(Number.NaN), 1)
  assert.equal(drawerWidthFor(-5), 1)
})

test('SidebarPanel renders exact drawer height and fits tiny terminal bounds (T9)', () => {
  const cases: Array<[number, number, number, number]> = [
    [1, 1, 1, 1],
    [2, 2, 2, 2],
    [10, 2, 10, 2],
    [19, 5, 19, 5],
    [0, 0, 1, 1],
    [NaN, NaN, 1, 1],
  ]
  for (const [w, h, expCols, expRows] of cases) {
    const panel = new SidebarPanel({
      getTurns: () => [],
      isRunning: () => false,
      getRows: () => h,
      requestRender: () => {},
      onRequestClose: () => {},
      onToggleZoom: () => {},
    })
    panel.open()
    const screen = panel.render(w)
    const expectedHeight = Math.max(1, expRows)
    assert.equal(screen.length, expectedHeight, `drawer height @${w}x${h}`)
    assert.ok(screen.length <= expRows, `drawer lines ${screen.length} > rows ${expRows}`)
    assertLinesFit(screen, expCols, `drawer screen @${w}x${h} (bound ${expCols}x${expRows})`)
  }
})

test('DrawerController mounts a right-anchored full-height overlay covering the right column to the last row and reflows on resize', () => {
  const mt = new MemoryTerminal(120, 30, false)
  const tui = new TuiAltScreen(mt, false, undefined, { mouse: true, wheelScrollLines: 'auto' })
  tui.addChild({
    invalidate() {},
    render(width) {
      return Array.from({ length: mt.rows }, (_, row) => `MAIN-${row}`.padEnd(width, ' '))
    },
  })
  tui.start()
  tui.renderNow()
  const drawer = new DrawerController(tui, {
    getTurns: () => [],
    isRunning: () => false,
    getRows: () => mt.rows,
    getCols: () => mt.columns,
    requestRender: () => tui.requestRender(),
    onClosed: () => {},
  })
  try {
    drawer.open()
    tui.renderNow()
    assert.deepEqual(drawer.getBounds(), { row: 0, col: 84, width: 36, height: 30 })
    const screen = tui.getScreenLines().map((line) => stripTerminalSequences(line))
    assert.equal(screen.length, 30)
    assert.ok(screen[0]?.startsWith('MAIN-0'), 'row 0 keeps main text left')
    assert.ok(screen[1]?.startsWith('MAIN-1') && screen[1]?.slice(84).includes('Process'), 'drawer nav tab renders on row 1 with top breathing room')
    assert.ok(screen[29]?.startsWith('MAIN-29'), 'main text stays visible left of the drawer on the last row')
    assert.ok(screen[29]?.slice(84).includes('esc close'), 'drawer footer occupies the last row of the right column')
    for (const line of screen) {
      assert.ok(!line?.slice(0, 84).includes('Process'), 'drawer never bleeds into the main region')
    }

    mt.resize(100, 24)
    drawer.reflow()
    tui.renderNow()
    assert.deepEqual(drawer.getBounds(), { row: 0, col: 70, width: 30, height: 24 })
    const resized = tui.getScreenLines().map((line) => stripTerminalSequences(line))
    assert.equal(resized.length, 24)
    assert.ok(resized[1]?.startsWith('MAIN-1') && resized[1]?.slice(70).includes('Process'), '30-column single-tab header keeps full Process label')
    assert.ok(resized[23]?.startsWith('MAIN-23'), 'last row keeps main column left of the drawer')
    assert.ok(resized[23]?.slice(70).includes('esc close'), '30-column drawer hint fits the last row')

    // full-window zoom: covers every row and follows terminal size without re-show
    mt.consumeWrites()
    drawer.toggleZoom()
    tui.renderNow()
    const zoomWrites = mt.consumeWrites()
    assert.equal(zoomWrites.split('\x1b[?2026h').length - 1, 1, 'zoom toggle hide+reshow renders a single synced frame')
    assert.equal(zoomWrites.split('\x1b[?2026l').length - 1, 1, 'zoom frame closes DEC 2026')
    assert.equal(zoomWrites.includes('\x1b[?1049h'), false)
    assert.equal(zoomWrites.includes('\x1b[?1049l'), false)
    assert.equal(zoomWrites.includes('\x1b[2J'), false)
    assert.deepEqual(drawer.getBounds(), { row: 0, col: 0, width: 100, height: 24 })
    assert.equal(drawer.isFocused(), true, 'zoom toggle keeps keyboard focus on the drawer')
    const zoomed = tui.getScreenLines().map((line) => stripTerminalSequences(line))
    assert.ok(!zoomed[23]?.startsWith('MAIN-23'), 'zoom covers the status row')
    assert.ok(zoomed[1]?.includes('Process') && zoomed[1]?.includes('nodes 0/0'), zoomed[1])
    mt.resize(120, 30)
    tui.renderNow()
    assert.deepEqual(drawer.getBounds(), { row: 0, col: 0, width: 120, height: 30 }, 'zoomed width 100% follows resize')
    drawer.toggleZoom()
    tui.renderNow()
    assert.deepEqual(drawer.getBounds(), { row: 0, col: 84, width: 36, height: 30 })
    mt.resize(100, 24)
    drawer.reflow()
    tui.renderNow()
    mt.resize(39, 12)
    drawer.reflow()
    tui.renderNow()
    assert.deepEqual(drawer.getBounds(), { row: 0, col: 0, width: 39, height: 12 })
    const narrow = tui.getScreenLines().map((line) => stripTerminalSequences(line))
    assert.ok(!narrow[11]?.startsWith('MAIN-11'), 'narrow full-width drawer covers every row')
    assert.ok(narrow[11]?.includes('esc close'), 'narrow full-width drawer keeps its own hint on the last row')
  } finally {
    drawer.dispose()
    tui.stop()
  }
})

test('DshSettingApp inline TUI renders repeatedly at narrow widths without overflow (T9)', async () => {
  for (const w of NARROW_WIDTHS) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-setting-narrow-'))
    const mt = new MemoryTerminal(w, 24)
    const engine = new MockEngine({ initialStatus: { cwd: tmp } })
    const initResult = await engine.init()
    const configDir = path.join(tmp, 'config', 'dsh-cli')
    const settingsPath = path.join(configDir, 'settings.json')
    const ctx = {
      version: '0.1.0',
      initialSection: 'provider',
      settingsPath,
      homeDir: tmp,
      settings: { version: 1 as const },
      projectProviders: {},
      openUrl: async () => true,
      pathEntries: [],
      initResult,
      engine,
      terminal: mt,
      onSaveDefaults: (patch: SettingsDefaults) => {
        const cur = loadUserSettings(configDir).settings
        const next: DshCliSettings = { ...cur, defaults: { ...(cur.defaults ?? {}), ...patch } }
        saveUserSettings(configDir, next)
        return next
      },
      onResetDefaults: () => loadUserSettings(configDir).settings,
      onUpsertProvider: (id: string, spec: never) => upsertUserProvider(configDir, id, spec),
      onRemoveProvider: (id: string) => removeUserProvider(configDir, id),
      onRequestExit: () => {},
    }
    const app = new DshSettingApp(ctx as unknown as ConstructorParameters<typeof DshSettingApp>[0])
    try {
      await app.start()
      const tui = (app as unknown as { tui: { renderNow(force?: boolean): void } }).tui
      const view = (app as unknown as { view: { render(width: number): string[] } }).view
      tui.renderNow(false)
      for (const line of view.render(w)) {
        assert.ok(visibleWidth(line) <= w, `SettingScreenView line width ${visibleWidth(line)} > ${w}`)
      }
      mt.emitInput('\x1b[B')
      tui.renderNow(false)
      mt.emitInput('\x1b[A')
      tui.renderNow(false)
    } finally {
      await app.dispose()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }
})
