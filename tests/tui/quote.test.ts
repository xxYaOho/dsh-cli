import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { MockEngine, type MockTurnDriver } from '../../dist/protocol/mock-engine.js'
import type { HistoryTurn } from '../../dist/protocol/types.js'
import { DshTuiApp } from '../../dist/tui/app.js'
import { DrawerController, drawerWidthFor } from '../../dist/tui/sidebar.js'
import { DshAltScreenTui } from '../../dist/tui/alt-screen-tui.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await sleep(10)
  }
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

const defaultDriver: MockTurnDriver = async (ctx) => {
  ctx.emit({
    kind: 'text.delta',
    turnId: ctx.turnId,
    channel: 'assistant',
    text: '这是助手的回复第一行\n第二行内容',
  })
}

interface AppHarness {
  mt: MemoryTerminal
  engine: MockEngine
  app: DshTuiApp
  startupAnsi: string
  allAnsi: () => string
}

async function createAppHarness(opts: {
  cols?: number
  rows?: number
  driver?: MockTurnDriver
  engineOptions?: ConstructorParameters<typeof MockEngine>[0]
  readClipboard?: () => string
  writeClipboard?: (text: string) => boolean
  locale?: 'en' | 'zh'
} = {}): Promise<AppHarness> {
  const cols = opts.cols ?? 120
  const rows = opts.rows ?? 30
  const mt = new MemoryTerminal(cols, rows, false)
  const engine = new MockEngine({
    initialStatus: { cwd: process.cwd(), branch: 'main' },
    ...(opts.engineOptions ?? {}),
    ...(opts.driver ? { onTurn: opts.driver } : {}),
  })
  const init = await engine.init()
  const created = await engine.createSession({ cwd: process.cwd() })
  const app = new DshTuiApp(engine, init, created, {
    version: '0.1.0',
    terminal: mt,
    presetFiles: ['src/index.ts', 'README.md'],
    ...(opts.locale ? { locale: opts.locale } : {}),
    ...(opts.readClipboard ? { readClipboard: opts.readClipboard } : { readClipboard: () => '' }),
    writeClipboard: opts.writeClipboard ?? (() => true),
  })
  app.start()
  app.tui.renderNow()
  await sleep(20)
  app.tui.renderNow()
  const startupAnsi = mt.consumeWrites()
  return {
    mt,
    engine,
    app,
    startupAnsi,
    allAnsi: () => mt.writes.join(''),
  }
}

function doubleClickScreenText(mt: MemoryTerminal, app: DshTuiApp, needle: string): void {
  app.tui.renderNow()
  const lines = app.tui.getScreenLines().map((line) => stripTerminalSequences(line))
  const rowIndex = lines.findIndex((line) => line.includes(needle))
  assert.ok(rowIndex >= 0, `expected "${needle}" visible on main AltScreen:\n${lines.join('\n')}`)
  const col0 = (lines[rowIndex] ?? '').indexOf(needle)
  const sgrCol = col0 + Math.floor(needle.length / 2) + 1
  const sgrRow = rowIndex + 1
  mt.emitInput(`\x1b[<0;${sgrCol};${sgrRow}M`)
  mt.emitInput(`\x1b[<0;${sgrCol};${sgrRow}m`)
  mt.emitInput(`\x1b[<0;${sgrCol};${sgrRow}M`)
  mt.emitInput(`\x1b[<0;${sgrCol};${sgrRow}m`)
}

function makeHistoryTurns(n: number): HistoryTurn[] {
  return Array.from({ length: n }, (_, i) => ({
    turnId: `hist-turn-${i}`,
    userText: `历史问题第 ${i} 条`,
    thinkingText: '',
    assistantText: `历史回答第 ${i} 条\n\n补充说明 ${i}`,
    tools: [],
  }))
}

async function createQuote(
  h: AppHarness,
  setClipboard: (text: string) => void,
  quoteText: string,
  comment: string,
): Promise<void> {
  setClipboard(quoteText)
  h.mt.emitInput('\x0c')
  assert.equal(h.app.isQuoteModeActive, true)
  h.app.editor.setText(comment)
  h.mt.emitInput('\r')
  await sleep(10)
  assert.equal(h.app.isQuoteModeActive, false)
}

test('DrawerController: Process-only overlay open/close shares AltScreen with paired frames and restores focus', () => {
  const mt = new MemoryTerminal(110, 26, false)
  const tui = new DshAltScreenTui(mt)
  const editor = {
    invalidate() {},
    render(width: number) {
      return [`editor-${width}`]
    },
    handleInput() {},
  }
  tui.addChild(editor)
  tui.setFocus(editor)
  tui.startWithoutClear()
  tui.renderNow()
  mt.consumeWrites()

  let closed = 0
  const drawer = new DrawerController(tui, {
    getTurns: () => [],
    isRunning: () => false,
    getRows: () => mt.rows,
    getCols: () => mt.columns,
    requestRender: () => tui.requestRender(),
    onClosed: () => {
      closed += 1
    },
  })
  try {
    drawer.open()
    tui.renderNow()
    assert.equal(drawer.active, true)
    assert.equal(drawer.isFocused(), true)
    assert.equal(tui.getFocusedComponent(), drawer.panel)
    assert.deepEqual(drawer.getBounds(), { row: 0, col: 77, width: 33, height: 26 })
    const openOutput = mt.consumeWrites()
    assert.equal(openOutput.includes('\x1b[?1049h'), false, 'overlay never re-enters AltScreen')
    assert.equal(openOutput.includes('\x1b[?1049l'), false, 'overlay never leaves AltScreen')
    assert.equal(openOutput.includes('\x1b[2J'), false)
    assert.equal(countOccurrences(openOutput, '\x1b[?2026h'), countOccurrences(openOutput, '\x1b[?2026l'))
    const openPlain = stripTerminalSequences(openOutput)
    assert.ok(openPlain.includes('Proc') && openPlain.includes('Esc 关闭'), 'drawer header shows Process')
    assert.equal(openPlain.includes('Quotes'), false, 'Quotes tab is archived')

    // Shift+Left handled by the focused panel closes the drawer and returns focus.
    mt.emitInput('\x1b[1;2D')
    tui.renderNow()
    assert.equal(drawer.active, false)
    assert.equal(closed, 1)
    assert.equal(tui.getFocusedComponent(), editor)
    const closeOutput = mt.consumeWrites()
    assert.equal(closeOutput.includes('\x1b[?1049h'), false)
    assert.equal(closeOutput.includes('\x1b[?1049l'), false)
    assert.equal(closeOutput.includes('\x1b[2J'), false)
    assert.equal(countOccurrences(closeOutput, '\x1b[?2026h'), countOccurrences(closeOutput, '\x1b[?2026l'))

    const writesBefore = mt.writes.length
    drawer.close()
    drawer.dispose()
    assert.equal(mt.writes.length, writesBefore, 'closing/disposing an inactive drawer writes nothing')
  } finally {
    tui.stop()
  }
})

test('DshTuiApp: open drawer reserves StatusBar and HintBar width inside the main column, zoom releases it', async () => {
  const h = await createAppHarness({ cols: 100, rows: 24 })
  try {
    h.app.tui.renderNow()
    const before = stripTerminalSequences(h.app.statusBar.render(100).join('\n'))
    assert.ok(!before.includes('cache hit --') && !before.includes('ctx --'), 'placeholders stay hidden before opening the drawer')

    h.mt.emitInput('\x1b[1;2C')
    assert.equal(h.app.isSidebarOpen, true)
    h.app.tui.renderNow()
    const drawerW = drawerWidthFor(100)
    assert.equal(drawerW, 30)
    const opened = h.app.statusBar.render(100).map((line) => stripTerminalSequences(line))
    assert.equal(opened.length, 2)
    assert.ok(opened[0]?.slice(0, 100 - drawerW).includes('workspace-write'), opened[0])
    for (const line of opened) {
      assert.equal(line.slice(100 - drawerW).trim(), '', 'status bar content stays left of the drawer column')
      assert.ok(visibleWidth(line) === 100)
    }

    h.app.hintBar.setHint('主列提示')
    const hint = stripTerminalSequences(h.app.hintBar.render(100)[0] ?? '')
    assert.ok(hint.slice(0, 100 - drawerW).includes('主列提示'), hint)
    assert.equal(hint.slice(100 - drawerW).trim(), '', 'hint stays left of the drawer column')
    h.app.hintBar.setHint(null)

    h.mt.emitInput('f')
    assert.equal(h.app.isDrawerZoomed, true)
    const zoomed = stripTerminalSequences(h.app.statusBar.render(100)[0] ?? '')
    assert.ok(zoomed.slice(100 - drawerW).includes('workspace-write'), 'full-window zoom releases the inset')

    h.mt.emitInput('\x1b')
    assert.equal(h.app.isSidebarOpen, false)
    const restored = stripTerminalSequences(h.app.statusBar.render(100)[0] ?? '')
    assert.ok(restored.slice(100 - drawerW).includes('workspace-write'), 'closing the drawer restores full-width status rows')
  } finally {
    await h.app.dispose()
  }
})

test('DshTuiApp: Ctrl+L / Kitty Cmd+L enters inline Quote Mode box, inserts a draft block without sending, and prevents double-Enter', async () => {
  let clip = '这是助手的回复第一行'
  const h = await createAppHarness({
    driver: defaultDriver,
    readClipboard: () => clip,
  })
  try {
    await h.app.submitPrompt('先来一轮对话')
    await waitFor(() => !h.app.isRunning && h.engine.sentTurns.length === 1, 2000, 'turn finished')

    h.app.editor.setText('主屏草稿')
    h.mt.emitInput('\x0c')
    assert.equal(h.app.isQuoteModeActive, true)
    assert.equal(h.app.isSidebarOpen, false, 'Ctrl+L stays inline without switching screen')
    const boxLines = h.app.editor.render(80).map((l) => stripTerminalSequences(l))
    assert.ok(boxLines[0]?.startsWith('╭─') && boxLines[0]?.includes('Quote #1'), boxLines[0])
    assert.ok(boxLines.some((l) => l.includes('这是助手的回复第一行')), boxLines.join('\n'))
    assert.ok(boxLines[boxLines.length - 1]?.startsWith('╰'), boxLines[boxLines.length - 1])

    // 空输入按 Enter 退出 Quote Mode 且恢复主屏草稿，不插入也不发送
    h.mt.emitInput('\r')
    assert.equal(h.app.isQuoteModeActive, false)
    assert.equal(h.app.editor.getText(), '主屏草稿')
    assert.equal(h.engine.sentTurns.length, 1)

    // Kitty Cmd+L 进入 Quote Mode 并写入评论，Enter 将引用写入主输入框，不进入对话
    h.mt.emitInput('\x1b[108;9u')
    assert.equal(h.app.isQuoteModeActive, true)
    h.app.editor.setText('补充评论')
    h.mt.emitInput('\r')
    assert.equal(h.app.isQuoteModeActive, false)
    assert.equal(h.app.editor.getText(), '主屏草稿\n\n[quote-1]\n补充评论')
    assert.deepEqual(h.app.editor.getCursor(), { line: 3, col: 4 })
    const editorPlain = h.app.editor.render(80).map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(editorPlain.includes('[quote-1]') && editorPlain.includes('这是助手的回复第一行'), editorPlain)
    assert.ok(editorPlain.includes('补充评论'), editorPlain)
    assert.equal(h.engine.sentTurns.length, 1, 'Quote Mode Enter must not send to conversation')

    // 紧接着连按 Enter（防连击冷却期内）也不会误发主屏草稿，且保留内联引用草稿
    h.mt.emitInput('\r')
    await sleep(30)
    assert.equal(h.engine.sentTurns.length, 1, 'rapid double-Enter after Quote Mode does not fire turn')
    assert.equal(h.app.editor.getText(), '主屏草稿\n\n[quote-1]\n补充评论')

    const hintPlain = h.app.hintBar.render(100).map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(hintPlain.includes('Inserted [quote-1]'), hintPlain)

    // Esc 退出 Quote Mode
    clip = '第二行内容'
    h.mt.emitInput('\x1b[108;5u')
    assert.equal(h.app.isQuoteModeActive, true)
    h.mt.emitInput('\x1b')
    assert.equal(h.app.isQuoteModeActive, false)
    assert.equal(h.app.editor.getText(), '主屏草稿\n\n[quote-1]\n补充评论')

    assert.equal(countOccurrences(h.startupAnsi, '\x1b[?1049h'), 1, 'main screen entered AltScreen once at startup')
    const ansi = h.allAnsi()
    assert.equal(countOccurrences(ansi, '\x1b[2J'), 0, 'main screen runtime never emits clear2J')
    assert.equal(countOccurrences(ansi, '\x1b[3J'), 0, 'main screen runtime never emits clear3J')
  } finally {
    await h.app.dispose()
  }
})

test('DshTuiApp: Shift+Right opens the Process drawer, Shift+Left closes it, and inline quotes stay in the composer', async () => {
  const h = await createAppHarness({
    driver: defaultDriver,
    readClipboard: () => '这是助手的回复第一行',
  })
  try {
    await h.app.submitPrompt('请解释')
    await waitFor(() => !h.app.isRunning && h.engine.sentTurns.length === 1, 2500, 'first turn done')

    h.mt.emitInput('\x0c')
    h.app.editor.setText('补充评论')
    h.mt.emitInput('\r')
    await sleep(20)
    assert.equal(h.app.editor.getText(), '[quote-1]\n补充评论')
    const draftBefore = h.app.editor.getText()

    // Shift+Right 打开共享 AltScreen Sidebar：只保留 Process，往返零 1049h/1049l/2J
    h.app.tui.renderNow()
    h.mt.consumeWrites()
    h.mt.emitInput('\x1b[1;2C')
    assert.equal(h.app.isSidebarOpen, true)
    h.app.tui.renderNow()
    const drawerScreen = stripTerminalSequences(h.mt.peekWrites())
    assert.ok(drawerScreen.includes('Process') && drawerScreen.includes('Esc 关闭'), drawerScreen)
    assert.equal(drawerScreen.includes('Quotes'), false, 'drawer has no Quotes tab or quote list')

    // Shift+Left 返回主屏，保留内联引用草稿
    h.mt.emitInput('\x1b[1;2D')
    assert.equal(h.app.isSidebarOpen, false)
    assert.equal(h.app.editor.getText(), draftBefore)
    const handoffAnsi = h.allAnsi()
    assert.equal(countOccurrences(handoffAnsi, '\x1b[?1049h'), 0, 'Sidebar open/close shares AltScreen without 1049h')
    assert.equal(countOccurrences(handoffAnsi, '\x1b[?1049l'), 0, 'Sidebar open/close shares AltScreen without 1049l')
    assert.equal(countOccurrences(handoffAnsi, '\x1b[2J'), 0, 'Sidebar open/close never emits 2J')
    assert.equal(countOccurrences(handoffAnsi, '\x1b[?2026h'), countOccurrences(handoffAnsi, '\x1b[?2026l'))

    // Inline quotes send from the composer with their mapping block, never duplicated Markdown.
    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 2 && !h.app.isRunning, 2500, 'quote turn submitted')
    const sent = h.engine.sentTurns[1]?.text ?? ''
    assert.ok(sent.startsWith('[quote-1]\n补充评论\n\n[quote-map]\n[quote-1] source: session line '), sent)
    assert.equal(sent.includes('> 这是助手的回复第一行\n\n补充评论'), false)
    assert.equal(h.app.editor.getText(), '')

    const ansi = h.allAnsi()
    assert.equal(countOccurrences(ansi, '\x1b[2J'), 0)
    assert.equal(countOccurrences(ansi, '\x1b[3J'), 0)
    assert.equal(countOccurrences(ansi, '\x1b[?1049h'), 0, 'Sidebar round trip also stays in shared AltScreen')
    assert.equal(countOccurrences(ansi, '\x1b[?1049l'), 0, 'Sidebar round trip never leaves AltScreen')
  } finally {
    await h.app.dispose()
  }
})

test('DshTuiApp: /status keeps inline quote drafts; /new /clear /mode /resume clear drafts and reset numbering', async () => {
  let clip = ''
  const h = await createAppHarness({
    engineOptions: { initialHistory: { 'resume-me': makeHistoryTurns(2) } },
    driver: defaultDriver,
    readClipboard: () => clip,
  })
  try {
    await createQuote(h, (text) => (clip = text), '保留引用', '保留评论')
    await sleep(360)
    await h.app.submitPrompt('/status')
    assert.equal(h.app.editor.getText(), '[quote-1]\n保留评论', '/status keeps draft')
    assert.equal(h.engine.sentTurns.length, 0)

    await h.app.submitPrompt('/new')
    assert.equal(h.app.editor.getText(), '', '/new clears draft')
    await createQuote(h, (text) => (clip = text), '待清引用', '待清评论')
    await sleep(360)
    assert.ok(h.app.editor.getText().startsWith('[quote-1]'), 'new session restarts quote numbering')
    await h.app.submitPrompt('/clear')
    assert.equal(h.app.editor.getText(), '', '/clear clears draft')

    await createQuote(h, (text) => (clip = text), '模式引用', '模式评论')
    await sleep(360)
    await h.app.submitPrompt('/mode chat')
    assert.equal(h.app.editor.getText(), '', '/mode switch clears draft')

    await createQuote(h, (text) => (clip = text), '恢复前引用', '恢复评论')
    await sleep(360)
    await h.app.submitPrompt('/resume resume-me')
    assert.equal(h.app.editor.getText(), '', '/resume clears draft')
    assert.equal(h.app.sessionId, 'resume-me')
    await createQuote(h, (text) => (clip = text), '恢复后引用', '恢复后评论')
    assert.ok(h.app.editor.getText().startsWith('[quote-1]'), 'resumed session without quotes starts at quote-1')
  } finally {
    await h.app.dispose()
  }
})

test('DshTuiApp: dispose during active sidebar emits 1049l and restores mouse and cursor cleanly', async () => {
  const h = await createAppHarness()
  try {
    h.mt.emitInput('\x1b[1;2C')
    assert.equal(h.app.isSidebarOpen, true)
    const openAnsi = h.allAnsi()
    assert.equal(countOccurrences(openAnsi, '\x1b[?1049h'), 0, 'opening shared sidebar emits no 1049h')
    assert.equal(countOccurrences(openAnsi, '\x1b[2J'), 0, 'opening shared sidebar emits no 2J')
    assert.equal(countOccurrences(openAnsi, '\x1b[?1049l'), 0, 'opening shared sidebar emits no 1049l')

    h.mt.consumeWrites()
    await h.app.dispose()
    const exitAnsi = h.allAnsi()
    assert.ok(exitAnsi.includes('\x1b[?1049l'), 'dispose during sidebar emits 1049l to leave AltScreen')
    assert.ok(exitAnsi.includes('\x1b[?1000l') && exitAnsi.includes('\x1b[?1006l'), 'mouse tracking disabled')
    assert.ok(exitAnsi.includes('\x1b[?25h'), 'cursor restored')
    assert.equal(h.app.isSidebarOpen, false)
    assert.equal(h.mt.stopped, true)
  } finally {
    await h.app.dispose()
  }
})

test('DshTuiApp: drawer enables terminal color scheme notifications and repaints to the reported scheme', async () => {
  const h = await createAppHarness({ cols: 100, rows: 24 })
  try {
    assert.ok(h.startupAnsi.includes('\x1b[?2031h'), 'enables CSI ?997 color scheme reports')
    h.mt.emitInput('\x1b[?997;2n')
    h.mt.emitInput('\x1b[1;2C')
    h.app.tui.renderNow()
    const out = h.mt.peekWrites()
    assert.ok(out.includes('\x1b[48;2;233;237;242m'), 'light report selects the light drawer surface token')
    assert.ok(!out.includes('\x1b[48;2;35;39;46m'), 'dark token is not painted after a light report')
    h.mt.emitInput('\x1b[?997;1n')
    h.app.tui.renderNow()
    const darkOut = h.mt.peekWrites()
    assert.ok(darkOut.includes('\x1b[48;2;35;39;46m'), 'dark report switches the drawer surface token')
  } finally {
    await h.app.dispose()
  }
})

test('DshTuiApp: main-screen selection Ctrl+L beats clipboard, clears selection, and copySelection uses native or OSC 52 fallback', async () => {
  const copiedNative: string[] = []
  let clipboardReads = 0
  const nativeH = await createAppHarness({
    driver: async (ctx) => {
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'lead MainQuoteSelect42 tail' })
    },
    readClipboard: () => {
      clipboardReads += 1
      return 'CLIPBOARD_SHOULD_NOT_WIN'
    },
    writeClipboard: (text) => {
      copiedNative.push(text)
      return true
    },
  })
  try {
    await nativeH.app.submitPrompt('生成可划选文本')
    await waitFor(() => !nativeH.app.isRunning && nativeH.engine.sentTurns.length === 1, 2000, 'selection turn finished')
    assert.equal(countOccurrences(nativeH.startupAnsi, '\x1b[?1049h'), 1)

    doubleClickScreenText(nativeH.mt, nativeH.app, 'MainQuoteSelect42')
    assert.equal(nativeH.app.tui.readActiveSelectionText(), 'MainQuoteSelect42')
    nativeH.mt.consumeWrites()
    const nativeCopied = await nativeH.app.tui.copyActiveSelectionToClipboard()
    await sleep(10)
    assert.equal(nativeCopied, true)
    assert.ok(copiedNative.includes('MainQuoteSelect42'), 'native clipboard writer received selection')
    assert.equal(countOccurrences(nativeH.mt.consumeWrites(), '\x1b]52;c;'), 0, 'native clipboard success sends no OSC 52')

    nativeH.mt.emitInput('\x0c')
    assert.equal(nativeH.app.isQuoteModeActive, true)
    assert.equal(nativeH.app.editor.getQuoteMode()?.quoteText, 'MainQuoteSelect42')
    assert.equal(nativeH.app.editor.getQuoteMode()?.source, 'session')
    assert.equal(nativeH.app.tui.readActiveSelectionText(), null, 'active main-screen selection cleared on Ctrl+L')
    assert.equal(clipboardReads, 0, 'readClipboard skipped when active selection exists')
    await nativeH.app.dispose()
  } finally {
    await nativeH.app.dispose()
  }

  const osc52H = await createAppHarness({
    driver: async (ctx) => {
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'lead FallbackWord77 tail' })
    },
    writeClipboard: () => false,
  })
  try {
    await osc52H.app.submitPrompt('生成回退划选文本')
    await waitFor(() => !osc52H.app.isRunning && osc52H.engine.sentTurns.length === 1, 2000, 'fallback turn finished')
    doubleClickScreenText(osc52H.mt, osc52H.app, 'FallbackWord77')
    osc52H.mt.consumeWrites()
    const copied = await osc52H.app.tui.copyActiveSelectionToClipboard()
    await sleep(10)
    const ansi = osc52H.mt.consumeWrites()
    assert.equal(copied, true)
    assert.ok(
      ansi.includes(`\x1b]52;c;${Buffer.from('FallbackWord77').toString('base64')}\x07`),
      `expected base64 OSC 52 sequence in output: ${JSON.stringify(ansi)}`,
    )
  } finally {
    await osc52H.app.dispose()
  }
})

test('DshTuiApp: clipboard quote truncation is surfaced in status bar hint (T6)', async () => {
  const longClip = 'q'.repeat(8050)
  const h = await createAppHarness({ readClipboard: () => longClip, locale: 'zh' })
  try {
    h.mt.emitInput('\x0c')
    assert.equal(h.app.isQuoteModeActive, true)
    const hintPlain = h.app.hintBar.render(120).map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(hintPlain.includes('截断') && hintPlain.includes('8000'), `expected truncation hint, got:\n${hintPlain}`)
  } finally {
    await h.app.dispose()
  }
})
