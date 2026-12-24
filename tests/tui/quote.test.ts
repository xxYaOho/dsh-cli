import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { MockEngine, type MockTurnDriver } from '../../dist/protocol/mock-engine.js'
import type { HistoryTurn, StatusSnapshot } from '../../dist/protocol/types.js'
import { DshTuiApp } from '../../dist/tui/app.js'
import { QuoteStore, assembleQuotesMarkdown, type QuoteHistoryMessage, type QuoteItem } from '../../dist/tui/quote-store.js'
import { SidebarController } from '../../dist/tui/sidebar.js'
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

const SAMPLE_HISTORY: QuoteHistoryMessage[] = [
  { role: 'user', text: '请解释引用评论功能' },
  { role: 'assistant', text: '第一行助手回复\n第二行补充说明\n第三行结论' },
]

const defaultDriver: MockTurnDriver = async (ctx) => {
  ctx.emit({
    kind: 'text.delta',
    turnId: ctx.turnId,
    channel: 'assistant',
    text: '这是助手的回复第一行\n第二行内容',
  })
}

function baseStatus(cwd: string): StatusSnapshot {
  return {
    provider: 'mock-provider',
    model: 'mock-pro',
    effort: 'medium',
    routeSource: 'mock',
    permission: 'workspace-write',
    planMode: false,
    cwd,
    branch: 'main',
  }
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

test('QuoteStore: add/update/toggle/remove/cleanup and take operations', () => {
  const store = new QuoteStore()
  let changes = 0
  store.onChange = () => {
    changes++
  }

  const q1 = store.add('第一段引用')
  const q2 = store.add('第二段引用', { selected: false })
  const q3 = store.add('第三段引用', { comment: '初评' })
  assert.equal(q1.id, 1)
  assert.equal(q2.id, 2)
  assert.equal(q3.id, 3)
  assert.equal(q1.selected, true)
  assert.equal(q2.selected, false)
  assert.equal(store.size, 3)
  assert.equal(store.selectedCount, 2)
  assert.equal(store.unselectedCount, 1)

  assert.equal(store.updateComment(q1.id, '新评论'), true)
  assert.equal(q1.comment, '新评论')
  assert.equal(store.updateComment(999, 'x'), false)
  assert.equal(store.toggle(q2.id), true)
  assert.equal(q2.selected, true)
  store.setSelected(q2.id, false)
  assert.equal(q2.selected, false)

  // 选择性取出：保留未勾选
  const selected = store.takeSelected()
  assert.deepEqual(selected.map((q) => q.id), [1, 3])
  assert.equal(store.size, 1)
  assert.equal(store.items[0]?.id, 2)

  const removed = store.remove(2)
  assert.equal(removed?.id, 2)
  assert.equal(store.size, 0)
  assert.equal(store.takeSelected().length, 0)
  assert.equal(store.takeAll().length, 0)

  store.add('A', { selected: true })
  store.add('B', { selected: false })
  store.add('C', { selected: false })
  assert.equal(store.clearUnselected(), 2)
  assert.equal(store.size, 1)
  assert.equal(store.items[0]?.comment, '')
  assert.equal(store.clearAll(), 1)
  assert.equal(store.size, 0)

  store.add('D')
  store.add('E', { selected: false })
  const all = store.takeAll()
  assert.deepEqual(all.map((q) => q.quoteText), ['D', 'E'])
  assert.equal(store.size, 0)
  assert.ok(changes > 0)
})

test('assembleQuotesMarkdown: standard blockquote format, comments, multiline and extra text', () => {
  const quotes: QuoteItem[] = [
    { id: 1, quoteText: '单行引用', comment: '这里评论', selected: true },
    { id: 2, quoteText: '第一行\n第二行', comment: '  ', selected: true },
    { id: 3, quoteText: '无评论引用', comment: '', selected: true },
  ]
  const md = assembleQuotesMarkdown(quotes, '  补充 instructions  ')
  assert.equal(
    md,
    [
      '> 单行引用\n\n这里评论',
      '> 第一行\n> 第二行',
      '> 无评论引用',
      '---',
      '补充 instructions',
    ].join('\n\n'),
  )
  assert.equal(assembleQuotesMarkdown([quotes[1]!], ''), '> 第一行\n> 第二行')
  assert.equal(assembleQuotesMarkdown([], '只有补充'), '只有补充')
  assert.equal(assembleQuotesMarkdown([], '   '), '')
})

test('DshTuiApp: status bar shows view quote hint when populated and hides when empty; top border stays clean', async () => {
  const h = await createAppHarness()
  try {
    const statusText = () =>
      h.app.statusBar
        .render(100)
        .map((l) => stripTerminalSequences(l))
        .join('\n')
    const topBorder = () => stripTerminalSequences(h.app.editor.render(100)[0] ?? '')

    assert.ok(!statusText().includes('view quote'), 'hint hidden when empty')
    assert.ok(!topBorder().includes('Quote'), 'no badge without quotes')

    h.app.quoteStore.add('引用一')
    h.app.quoteStore.add('引用二')
    h.app.tui.renderNow()
    assert.ok(statusText().includes('view quote (2) ⇧→'), statusText())
    assert.ok(!topBorder().includes('Quote'), 'no redundant top border badge')

    h.app.quoteStore.remove(h.app.quoteStore.items[0]!.id)
    h.app.quoteStore.remove(h.app.quoteStore.items[0]!.id)
    h.app.tui.renderNow()
    assert.ok(!statusText().includes('view quote'), 'hint disappears when store emptied')
  } finally {
    await h.app.dispose()
  }
})

test('SidebarController: tabs, responsive overlay on narrow viewports, focus-gated action bar, edit cancel and undo', () => {
  const store = new QuoteStore()
  store.add('第一段引用原文', { comment: '旧评论' })
  store.add('第二段引用原文', { comment: '第二条', selected: false })

  const mt = new MemoryTerminal(110, 30, false)
  const sent: QuoteItem[][] = []
  let backs = 0
  const sidebar = new SidebarController(mt, store, {
    history: SAMPLE_HISTORY,
    onBack: () => {
      backs++
    },
    onSendQuotes: (items) => {
      sent.push(items)
    },
  })

  sidebar.open('quotes')
  try {
    assert.equal(sidebar.layoutMode, 'split')
    assert.equal(sidebar.activeTab, 'quotes')
    assert.equal(sidebar.quoteZone, 'list')
    const plain = sidebar.getScreenLines().map((l) => stripTerminalSequences(l))
    assert.ok(plain[0]?.includes('Quotes (2)') && plain[0]?.includes('Process'), plain[0])
    for (const line of sidebar.getScreenLines()) {
      assert.ok(visibleWidth(line) <= 110)
    }

    // 单键 s 绝不误发
    sidebar.handleInput('s')
    assert.equal(sent.length, 0, 'single key s must not send quotes')
    assert.equal(sidebar.active, true)

    // 编辑评论按 Esc 取消并还原
    sidebar.handleInput('\r')
    assert.equal(sidebar.editingCard, true)
    sidebar.handleInput('新增未保存')
    sidebar.handleInput('\x1b')
    assert.equal(sidebar.editingCard, false)
    assert.equal(store.items[0]?.comment, '旧评论')

    // 删除 + u 单步撤销
    sidebar.handleInput('d')
    assert.equal(store.size, 1)
    sidebar.handleInput('u')
    assert.equal(store.size, 2)

    // 切 Tab 到 Process 再切回 Quotes
    sidebar.handleInput(']')
    assert.equal(sidebar.activeTab, 'process')
    sidebar.handleInput('[')
    assert.equal(sidebar.activeTab, 'quotes')

    // 缩小到小视图（cols=72 < 100）：自动切为全屏覆盖模式且带返回提示
    mt.resize(72, 24)
    assert.equal(sidebar.layoutMode, 'overlay')
    const narrowHeader = stripTerminalSequences(sidebar.getScreenLines()[0] ?? '')
    assert.ok(narrowHeader.includes('返回') && narrowHeader.includes('Quotes'), narrowHeader)
    for (const line of sidebar.getScreenLines()) {
      assert.ok(visibleWidth(line) <= 72)
    }

    // 极窄宽度保护（cols=48 < 60）
    mt.resize(48, 18)
    assert.equal(sidebar.layoutMode, 'overlay')
    for (const line of sidebar.getScreenLines()) {
      assert.ok(visibleWidth(line) <= 48)
    }

    // 方向键移到底部动作栏，选中 [send select] 后按 Enter 才确认发送
    mt.resize(110, 30)
    sidebar.handleInput('\x1b[B') // list idx 0 -> 1
    sidebar.handleInput('\x1b[B') // list -> actions
    assert.equal(sidebar.quoteZone, 'actions')
    assert.equal(sidebar.activeAction, 'select')
    sidebar.handleInput('\r')
    assert.equal(sidebar.active, false)
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.length, 1)
    assert.equal(store.size, 1, 'unselected quote kept')
  } finally {
    sidebar.dispose()
  }
  assert.equal(backs, 0)
})

test('SidebarController: manageAltScreen false shares AltScreen with full-row DEC 2026 overwrite and clean mouse/cursor teardown', () => {
  const rows = 26
  for (const teardown of ['esc', 'dispose'] as const) {
    const store = new QuoteStore()
    store.add('共享引用原文')
    const mt = new MemoryTerminal(110, rows, false)
    const sidebar = new SidebarController(mt, store, {
      history: SAMPLE_HISTORY,
      manageAltScreen: false,
    })
    sidebar.open('quotes')
    assert.equal(mt.started, true)
    assert.equal(sidebar.active, true)
    sidebar.handleInput(']')
    sidebar.handleInput('[')
    mt.resize(110, rows)
    const openOutput = mt.writes.join('')
    assert.ok(openOutput.startsWith('\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h'), 'hides cursor and enables mouse without 1049h')
    assert.equal(openOutput.includes('\x1b[?1049h'), false)
    assert.equal(openOutput.includes('\x1b[?1049l'), false)
    assert.equal(openOutput.includes('\x1b[2J'), false)
    const frames = [...openOutput.matchAll(/\x1b\[\?2026h([\s\S]*?)\x1b\[\?2026l/g)].map((m) => m[1] ?? '')
    assert.ok(frames.length >= 4, `expected multiple synced frames, got ${frames.length}`)
    assert.equal(countOccurrences(openOutput, '\x1b[?2026h'), countOccurrences(openOutput, '\x1b[?2026l'))
    for (const frame of frames) {
      for (let row = 1; row <= rows; row += 1) {
        assert.ok(frame.includes(`\x1b[${row};1H\x1b[2K`), `frame missing overwrite for row ${row}`)
      }
    }

    if (teardown === 'esc') sidebar.handleInput('\x1b')
    else sidebar.dispose()
    assert.equal(sidebar.active, false)
    assert.equal(mt.stopped, true)
    assert.ok(mt.writes.at(-1)?.includes('\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h'), 'disables mouse and shows cursor without 1049l')
    const allOutput = mt.writes.join('')
    assert.equal(allOutput.includes('\x1b[?1049h'), false)
    assert.equal(allOutput.includes('\x1b[?1049l'), false)
    assert.equal(allOutput.includes('\x1b[2J'), false)
    assert.equal(countOccurrences(allOutput, '\x1b[?2026h'), countOccurrences(allOutput, '\x1b[?2026l'))

    const writeCount = mt.writes.length
    sidebar.dispose()
    assert.equal(mt.writes.length, writeCount)
  }
})

test('DshTuiApp: Ctrl+L / Kitty Cmd+L enters inline Quote Mode box, saves to list without sending, and prevents double-Enter', async () => {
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

    // 空输入按 Enter 退出 Quote Mode 且恢复主屏草稿，不存入也不发送
    h.mt.emitInput('\r')
    assert.equal(h.app.isQuoteModeActive, false)
    assert.equal(h.app.quoteStore.size, 0)
    assert.equal(h.app.editor.getText(), '主屏草稿')
    assert.equal(h.engine.sentTurns.length, 1)

    // Kitty Cmd+L 进入 Quote Mode 并写入评论，Enter 仅存入 quote list，不进入对话
    h.mt.emitInput('\x1b[108;9u')
    assert.equal(h.app.isQuoteModeActive, true)
    h.app.editor.setText('补充评论')
    h.mt.emitInput('\r')
    assert.equal(h.app.isQuoteModeActive, false)
    assert.equal(h.app.quoteStore.size, 1)
    assert.equal(h.app.quoteStore.items[0]?.quoteText, '这是助手的回复第一行')
    assert.equal(h.app.quoteStore.items[0]?.comment, '补充评论')
    assert.equal(h.app.editor.getText(), '主屏草稿')
    assert.equal(h.engine.sentTurns.length, 1, 'Quote Mode Enter must not send to conversation')

    // 紧接着连按 Enter（防连击冷却期内）也不会误发主屏草稿或 quotes
    h.mt.emitInput('\r')
    await sleep(30)
    assert.equal(h.engine.sentTurns.length, 1, 'rapid double-Enter after Quote Mode does not fire turn')

    // 底栏展示 view quote (1) ⇧→
    const statusPlain = h.app.statusBar.render(100).map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(statusPlain.includes('view quote (1) ⇧→') || statusPlain.includes('已存入 Quote #1'), statusPlain)

    // Esc 退出 Quote Mode
    clip = '第二行内容'
    h.mt.emitInput('\x1b[108;5u')
    assert.equal(h.app.isQuoteModeActive, true)
    h.mt.emitInput('\x1b')
    assert.equal(h.app.isQuoteModeActive, false)

    assert.equal(countOccurrences(h.startupAnsi, '\x1b[?1049h'), 1, 'main screen entered AltScreen once at startup')
    const ansi = h.allAnsi()
    assert.equal(countOccurrences(ansi, '\x1b[2J'), 0, 'main screen runtime never emits clear2J')
    assert.equal(countOccurrences(ansi, '\x1b[3J'), 0, 'main screen runtime never emits clear3J')
  } finally {
    await h.app.dispose()
  }
})

test('DshTuiApp: Shift+Right opens Sidebar, Shift+Left closes it, and action bar Enter sends standard Markdown', async () => {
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
    assert.equal(h.app.quoteStore.size, 1)

    // Shift+Right 打开共享 AltScreen Sidebar：往返零 1049h/1049l/2J
    h.app.tui.renderNow()
    h.mt.consumeWrites()
    h.mt.emitInput('\x1b[1;2C')
    assert.equal(h.app.isSidebarOpen, true)

    // Shift+Left 返回主屏，保留 quote
    h.mt.emitInput('\x1b[1;2D')
    assert.equal(h.app.isSidebarOpen, false)
    const handoffAnsi = h.allAnsi()
    assert.equal(countOccurrences(handoffAnsi, '\x1b[?1049h'), 0, 'Sidebar open/close shares AltScreen without 1049h')
    assert.equal(countOccurrences(handoffAnsi, '\x1b[?1049l'), 0, 'Sidebar open/close shares AltScreen without 1049l')
    assert.equal(countOccurrences(handoffAnsi, '\x1b[2J'), 0, 'Sidebar open/close never emits 2J')
    assert.equal(countOccurrences(handoffAnsi, '\x1b[?2026h'), countOccurrences(handoffAnsi, '\x1b[?2026l'))
    assert.equal(h.app.quoteStore.size, 1)

    // 再次 Shift+Right 打开，且主屏输入框已有草稿时，确认发送会一并拼在 --- 后并清空主屏输入框
    h.app.editor.setText('最后总结一下')
    h.mt.emitInput('\x1b[1;2C')
    assert.equal(h.app.isSidebarOpen, true)
    h.mt.emitInput('\x1b[B') // list(0) -> actions
    h.mt.emitInput('\r')
    assert.equal(h.app.isSidebarOpen, false)
    await waitFor(() => h.engine.sentTurns.length === 2, 2500, 'quote turn submitted')
    assert.equal(
      h.engine.sentTurns[1]?.text,
      '> 这是助手的回复第一行\n\n补充评论\n\n---\n\n最后总结一下',
    )
    assert.equal(h.app.quoteStore.size, 0)
    assert.equal(h.app.editor.getText(), '')

    const ansi = h.allAnsi()
    assert.equal(countOccurrences(ansi, '\x1b[2J'), 0)
    assert.equal(countOccurrences(ansi, '\x1b[3J'), 0)
    assert.equal(countOccurrences(ansi, '\x1b[?1049h'), 0, 'second Sidebar round trip also stays in shared AltScreen')
    assert.equal(countOccurrences(ansi, '\x1b[?1049l'), 0, 'second Sidebar round trip never leaves AltScreen')
  } finally {
    await h.app.dispose()
  }
})

test('DshTuiApp: main empty Enter never sends quotes; typed text merges with selected quotes; unselected kept', async () => {
  const h = await createAppHarness({ driver: defaultDriver })
  try {
    h.app.quoteStore.add('引用原文', { comment: '评论体' })
    h.mt.emitInput('\r')
    await sleep(60)
    assert.equal(h.engine.sentTurns.length, 0, 'empty Enter must not auto-send quotes')
    assert.equal(h.app.quoteStore.size, 1, 'quotes remain intact on empty Enter')

    h.app.quoteStore.add('Q2', { selected: false })
    h.app.editor.setText('请补充')
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1, 2500, 'merged submit')
    assert.equal(h.engine.sentTurns[0]?.text, '> 引用原文\n\n评论体\n\n---\n\n请补充')
    assert.deepEqual(h.app.quoteStore.items.map((q) => q.quoteText), ['Q2'])
    assert.equal(h.app.quoteStore.items[0]?.selected, false)
    const statusPlain = h.app.statusBar.render(100).map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(statusPlain.includes('view quote (1) ⇧→'), statusPlain)
    assert.ok(!stripTerminalSequences(h.app.editor.render(100)[0] ?? '').includes('Quote'))
    await waitFor(() => !h.app.isRunning, 2000, 'turn done')
  } finally {
    await h.app.dispose()
  }
})

test('DshTuiApp: slash command does not consume quotes; /new /clear /mode /resume clear drafts and resume history loads', async () => {
  const h = await createAppHarness({
    engineOptions: { initialHistory: { 'resume-me': makeHistoryTurns(2) } },
    driver: defaultDriver,
  })
  try {
    h.app.quoteStore.add('保留引用', { comment: '保留评论' })
    await h.app.submitPrompt('/status')
    assert.equal(h.app.quoteStore.size, 1, '/status keeps draft')
    assert.equal(h.engine.sentTurns.length, 0)

    await h.app.submitPrompt('/new')
    assert.equal(h.app.quoteStore.size, 0, '/new clears quotes')
    assert.ok(!stripTerminalSequences(h.app.editor.render(100)[0] ?? '').includes('Quote'))

    h.app.quoteStore.add('待清引用')
    await h.app.submitPrompt('/clear')
    assert.equal(h.app.quoteStore.size, 0, '/clear clears quotes')

    h.app.quoteStore.add('模式引用')
    await h.app.submitPrompt('/mode chat')
    assert.equal(h.app.quoteStore.size, 0, '/mode switch clears quotes')

    h.app.quoteStore.add('恢复前引用')
    await h.app.submitPrompt('/resume resume-me')
    assert.equal(h.app.quoteStore.size, 0, '/resume clears quotes')
    assert.equal(h.app.sessionId, 'resume-me')

    h.mt.consumeWrites()
    h.mt.emitInput('\x1b[1;2C')
    assert.equal(h.app.isSidebarOpen, true)
    const reviewPlain = stripTerminalSequences(h.mt.writes.join(''))
    assert.ok(reviewPlain.includes('历史回答第 1 条'), 'resumed history available to sidebar')
    h.mt.emitInput('\x1b')
    assert.equal(h.app.isSidebarOpen, false)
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
  const h = await createAppHarness({ readClipboard: () => longClip })
  try {
    h.mt.emitInput('\x0c')
    assert.equal(h.app.isQuoteModeActive, true)
    const statusPlain = h.app.statusBar.render(120).map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(statusPlain.includes('截断') && statusPlain.includes('8000'), `expected truncation hint, got:\n${statusPlain}`)
  } finally {
    await h.app.dispose()
  }
})
