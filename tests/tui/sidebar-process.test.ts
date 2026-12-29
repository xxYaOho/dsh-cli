import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../../dist/protocol/types.js'
import type { ProcessStep, ProcessTurnRecord, SubagentActivityRecord } from '../../dist/tui/process-store.js'
import { TurnProcessStore } from '../../dist/tui/process-store.js'
import { QuoteStore, type QuoteItem } from '../../dist/tui/quote-store.js'
import { SidebarPanel } from '../../dist/tui/sidebar.js'
import type { AppAppearance } from '../../dist/tui/theme.js'

const DARK_BG = '\x1b[48;2;35;39;46m'
const LIGHT_BG = '\x1b[48;2;233;237;242m'

function thinking(text: string, durationMs?: number): ProcessStep {
  return { kind: 'thinking', text, durationMs: durationMs as number }
}

function tool(value: HistoryToolEntry): ProcessStep {
  return { kind: 'tool', tool: value, durationMs: 1 }
}

function assistant(text: string): ProcessStep {
  return { kind: 'assistant', text }
}

function makeTurn(turnId: string, steps: ProcessStep[], userText = ''): ProcessTurnRecord {
  return { turnId, userText, status: 'completed', startedAt: 0, endedAt: 1, steps }
}

function makePanel(opts: {
  turns?: ProcessTurnRecord[]
  getTurns?: () => readonly ProcessTurnRecord[]
  store?: QuoteStore
  rows?: number
  isRunning?: () => boolean
  appearance?: AppAppearance
  onSubagentPrompt?: (record: SubagentActivityRecord, text: string) => Promise<void> | void
  onSubagentInterrupt?: (record: SubagentActivityRecord) => Promise<void> | void
} = {}) {
  const state = {
    turns: opts.turns ?? [],
    rows: opts.rows ?? 24,
    backs: 0,
    sends: [] as QuoteItem[][],
    renders: 0,
    zooms: 0,
    running: opts.isRunning ?? (() => false),
    prompts: [] as Array<{ agentSessionId: string; name: string; text: string }>,
    interrupts: [] as Array<{ agentSessionId: string; name: string }>,
  }
  const store = opts.store ?? new QuoteStore()
  const panel = new SidebarPanel(store, {
    getTurns: opts.getTurns ?? (() => state.turns),
    isRunning: () => state.running(),
    getRows: () => state.rows,
    requestRender: () => {
      state.renders += 1
    },
    onRequestClose: () => {
      state.backs += 1
    },
    onRequestSend: (items) => {
      state.sends.push(items)
    },
    onToggleZoom: () => {
      state.zooms += 1
    },
    onSubagentPrompt: (record: SubagentActivityRecord, text: string) => {
      state.prompts.push({ agentSessionId: record.agentSessionId, name: record.name, text })
      return opts.onSubagentPrompt?.(record, text)
    },
    onSubagentInterrupt: (record: SubagentActivityRecord) => {
      state.interrupts.push({ agentSessionId: record.agentSessionId, name: record.name })
      return opts.onSubagentInterrupt?.(record)
    },
    ...(opts.appearance === undefined ? {} : { appearance: opts.appearance }),
  })
  return { panel, state, store }
}

function plainLines(panel: SidebarPanel, width = 64): string[] {
  return panel.render(width).map((line) => stripTerminalSequences(line))
}

function trimmedLines(panel: SidebarPanel, width = 64): string[] {
  return plainLines(panel, width).map((line) => line.trimEnd())
}

function rowText(panel: SidebarPanel, row: number, width = 64): string {
  return trimmedLines(panel, width)[row] ?? ''
}

function bodyRows(panel: SidebarPanel, width = 64): string[] {
  return trimmedLines(panel, width).slice(2, -2)
}

function focusedRowText(panel: SidebarPanel, width = 64): string | undefined {
  return plainLines(panel, width).find((line) => line.includes('▸ ▸') || line.includes('▸ ▾'))?.trimEnd()
}

function manyNodeTurns(): ProcessTurnRecord[] {
  const steps: ProcessStep[] = []
  for (let i = 0; i < 25; i += 1) {
    steps.push(thinking(`t${String(i).padStart(2, '0')}`, 0))
    steps.push(assistant(`a${String(i).padStart(2, '0')}`))
  }
  return [makeTurn('turn-a', steps, 'q')]
}

function assertLinesFit(lines: readonly string[], width: number): void {
  for (const line of lines) {
    assert.ok(
      visibleWidth(line) <= width,
      `line width ${visibleWidth(line)} > ${width}: ${JSON.stringify(stripTerminalSequences(line))}`,
    )
  }
}

test('grouping: consecutive assistant steps merge, empty-steps turn emits no header, headers carry turnIndex+1', () => {
  const turns = [
    makeTurn('turn-a', [
      thinking('## 计划\n先想清楚', 1500),
      assistant('回答第一段'),
      assistant(' 继续第二段'),
      tool({ callId: 'c1', name: 'read', argumentsJson: '{"file_path":"src/main.ts"}', finished: true, ok: true, summary: '读取完成' }),
      assistant('间隔后的回答'),
    ], '第一个问题'),
    makeTurn('turn-empty', [], '空 turn 不产生节点'),
    makeTurn('turn-b', [assistant('turn-b 开头')]),
  ]
  const { panel } = makePanel({ turns })
  panel.open('process')
  const lines = trimmedLines(panel)
  assert.equal(panel.activeTab, 'process')
  assert.equal(lines.length, 24, 'drawer spans the full terminal height')
  assert.equal(lines[2], '   Turn 1 · 第一个问题')
  assert.equal(lines[3], '   ▸ Thought · 1.5s · 计划')
  assert.equal(lines[4], '   ▸ Assistant · 回答第一段 继续第二段')
  assert.equal(lines[5], '   ▸ read · src/main.ts')
  assert.equal(lines[6], '   ▸ Assistant · 间隔后的回答')
  assert.equal(lines[8], '   Turn 3')
  assert.equal(lines[9], ' ▸ ▸ Assistant · turn-b 开头')
  const plain = lines.join('\n')
  assert.ok(!plain.includes('Turn 2'), 'empty-steps turn must not emit a Turn 2 header')
  assert.ok(!plain.includes('空 turn'), 'empty turn userText must not leak into the drawer')
})

test('cross-turn adjacent assistant steps stay separate nodes with their own Turn headers', () => {
  const turns = [
    makeTurn('turn-a', [assistant('A 的结尾')], '问题 A'),
    makeTurn('turn-b', [assistant('B 的开头')], '问题 B'),
  ]
  const { panel } = makePanel({ turns })
  panel.open('process')
  const lines = trimmedLines(panel)
  assert.equal(lines[2], '   Turn 1 · 问题 A')
  assert.equal(lines[3], '   ▸ Assistant · A 的结尾')
  assert.equal(lines[5], '   Turn 2 · 问题 B')
  assert.equal(lines[6], ' ▸ ▸ Assistant · B 的开头')
})

test('e expands all nodes and c collapses all; expanded details carry no field label lines', () => {
  const turns = [
    makeTurn('turn-a', [
      thinking('## 计划\n先想清楚', 1500),
      assistant('回答第一段'),
      assistant(' 继续第二段'),
      tool({ callId: 'c1', name: 'read', argumentsJson: '{"file_path":"src/main.ts"}', finished: true, ok: true, summary: '读取完成' }),
      assistant('间隔后的回答'),
    ], '第一个问题'),
    makeTurn('turn-b', [assistant('turn-b 开头')]),
  ]
  const { panel } = makePanel({ turns, rows: 30 })
  panel.open('process')
  panel.handleInput('k')
  panel.handleInput('k')
  assert.equal(focusedRowText(panel), ' ▸ ▸ read · src/main.ts')
  panel.handleInput('e')
  const expanded = trimmedLines(panel)
  const expected = [
    '   Turn 1 · 第一个问题',
    '   ▾ Thought · 1.5s · 计划',
    '     ## 计划',
    '     先想清楚',
    '   ▾ Assistant · 回答第一段 继续第二段',
    '     回答第一段 继续第二段',
    ' ▸ ▾ read · src/main.ts',
    '     读取完成',
    '   ▾ Assistant · 间隔后的回答',
    '     间隔后的回答',
    '',
    '   Turn 2',
    '   ▾ Assistant · turn-b 开头',
    '     turn-b 开头',
  ]
  expected.forEach((want, i) => assert.equal(expanded[2 + i], want, `row ${2 + i}`))
  panel.handleInput('c')
  const collapsed = trimmedLines(panel)
  const expectedCollapsed = [
    '   Turn 1 · 第一个问题',
    '   ▸ Thought · 1.5s · 计划',
    '   ▸ Assistant · 回答第一段 继续第二段',
    ' ▸ ▸ read · src/main.ts',
    '   ▸ Assistant · 间隔后的回答',
    '',
    '   Turn 2',
    '   ▸ Assistant · turn-b 开头',
  ]
  expectedCollapsed.forEach((want, i) => assert.equal(collapsed[2 + i], want, `row ${2 + i}`))
  const plain = collapsed.join('\n')
  for (const label of ['thinking:', 'assistant:', 'summary:', 'error:', 'diff:', 'status:', 'argumentsJson:']) {
    assert.ok(!plain.includes(label), `drawer details must not contain label line "${label}"`)
  }
})

test('thinking durationMs formats: undefined, 0, negative, NaN, 500, 1500, 10500', () => {
  const turns = [
    makeTurn('turn-a', [
      thinking('', undefined),
      thinking('a', 0),
      thinking('b', -5),
      thinking('c', NaN),
      thinking('d', 500),
      thinking('e', 1500),
      thinking('f', 10500),
    ], 'q'),
  ]
  const { panel } = makePanel({ turns, rows: 28 })
  panel.open('process')
  panel.handleInput('e')
  const lines = trimmedLines(panel)
  assert.equal(lines[2], '   Turn 1 · q')
  const expected = [
    '   ▾ Thought · 0s',
    '     (empty)',
    '   ▾ Thought · 0s · a',
    '     a',
    '   ▾ Thought · 0s · b',
    '     b',
    '   ▾ Thought · 0s · c',
    '     c',
    '   ▾ Thought · 500ms · d',
    '     d',
    '   ▾ Thought · 1.5s · e',
    '     e',
    ' ▸ ▾ Thought · 11s · f',
    '     f',
  ]
  expected.forEach((want, i) => assert.equal(lines[3 + i], want, `row ${3 + i}`))
})

test('sanitization strips ANSI sequences, normalizes CRLF/CR and maps control characters', () => {
  const turns = [
    makeTurn('turn-a', [
      assistant('\x1b[31m红色\x1b[0m\r\n第二\t行\r第三行'),
      thinking('plain', 1),
    ], 'q'),
  ]
  const { panel } = makePanel({ turns })
  panel.open('process')
  panel.handleInput('e')
  const lines = trimmedLines(panel)
  assert.equal(lines[3], '   ▾ Assistant · 红色')
  assert.equal(lines[4], '     红色')
  assert.equal(lines[5], '     第二 行')
  assert.equal(lines[6], '     第三行')
  assert.equal(lines[7], ' ▸ ▾ Thought · 1ms · plain')
  assert.equal(lines[8], '     plain')
  const raw = panel.render(64)
  for (const line of raw.slice(4, 7)) {
    assert.ok(!line.includes('\x1b[31m'), 'embedded ANSI is stripped before styling')
    assert.ok(line.startsWith(DARK_BG), 'drawer surface background is painted')
  }
})

test('tool details: muted summary, red error, plain diff lines, empty strings omitted, unknown tool has bare name', () => {
  const turns = [
    makeTurn('turn-a', [
      tool({ callId: 'c1', name: 'write', argumentsJson: '{"file_path":"a.ts"}', finished: true, ok: false, summary: '', error: '写入失败' }),
      tool({ callId: 'c2', name: 'mystery', argumentsJson: '{}', finished: true, ok: true, summary: '完成', error: '' }),
      tool({
        callId: 'c3', name: 'edit', argumentsJson: '{"file_path":"b.ts"}', finished: true, ok: true, summary: '',
        diffs: [{ path: 'b.ts', oldText: 'old line', newText: 'new line' }],
      }),
    ], 'q'),
  ]
  const { panel } = makePanel({ turns })
  panel.open('process')
  panel.handleInput('e')
  const lines = trimmedLines(panel)
  assert.equal(lines[3], '   ▾ write · a.ts')
  assert.equal(lines[4], '     写入失败')
  assert.equal(lines[5], '   ▾ mystery')
  assert.equal(lines[6], '     完成')
  assert.equal(lines[7], ' ▸ ▾ edit · b.ts')
  assert.equal(lines[8], '     ▸ b.ts  +1 -1')
  assert.equal(lines[9], '     - old line')
  assert.equal(lines[10], '     + new line')
  assert.ok(!lines.join('\n').includes('(未记录)'), 'drawer must not render an argumentsJson placeholder')
})

test('empty assistant text renders bare title and bare (empty) placeholder line', () => {
  const turns = [makeTurn('t', [assistant('')], 'q')]
  const { panel } = makePanel({ turns })
  panel.open('process')
  panel.handleInput('e')
  const lines = trimmedLines(panel)
  assert.equal(lines[3], ' ▸ ▾ Assistant')
  assert.equal(lines[4], '     (empty)')
})

test('all-empty turns render blank line plus muted empty-state line, with no Turn headers', () => {
  for (const turns of [
    [makeTurn('t', [], 'x')],
    [] as ProcessTurnRecord[],
  ]) {
    const { panel } = makePanel({ turns })
    panel.open('process')
    const lines = trimmedLines(panel)
    assert.equal(lines[2], '')
    assert.equal(lines[3], '   暂无过程明细（思考 / 工具调用）')
    assert.ok(!lines.join('\n').includes('Turn 1'))
  }
})

test('space and enter both toggle the focused node caret and detail lines', () => {
  const turns = [makeTurn('turn-a', [thinking('think', 500), assistant('ans')], 'q')]
  const { panel } = makePanel({ turns })
  panel.open('process')
  panel.handleInput('k')
  assert.equal(focusedRowText(panel), ' ▸ ▸ Thought · 500ms · think')
  panel.handleInput(' ')
  assert.equal(rowText(panel, 3), ' ▸ ▾ Thought · 500ms · think')
  assert.equal(rowText(panel, 4), '     think')
  panel.handleInput('\r')
  assert.equal(rowText(panel, 3), ' ▸ ▸ Thought · 500ms · think')
  assert.equal(rowText(panel, 4), '   ▸ Assistant · ans')
})

test('scroll: viewport follows focus; PageUp/PageDown scroll clamped; expanding re-reveals focus', () => {
  const { panel } = makePanel({ turns: manyNodeTurns() })
  panel.open('process')
  process.stdout.write('')
  const initial = trimmedLines(panel)
  assert.equal(focusedRowText(panel), ' ▸ ▸ Assistant · a24')
  assert.equal(initial.length, 24)
  assert.ok(initial.includes('r24') || initial.join('\n').includes('a24'))
  panel.handleInput('k')
  assert.equal(focusedRowText(panel), ' ▸ ▸ Thought · 0s · t24')
  // PageUp scrolls the viewport away from focus (revealFocus=false keeps scroll).
  panel.handleInput('\x1b[5~')
  const afterPageUp = trimmedLines(panel)
  assert.ok(!afterPageUp.join('\n').includes('t24'), 'focus row scrolled out of view')
  panel.handleInput('\r')
  const afterExpand = trimmedLines(panel)
  assert.ok(afterExpand.join('\n').includes(' ▸ ▾ Thought · 0s · t24'), 'toggling focus re-reveals it')
  for (let i = 0; i < 40; i += 1) panel.handleInput('\x1b[6~')
  const atBottom = trimmedLines(panel)
  assert.ok(atBottom.join('\n').includes('a24'), 'PageDown clamps at the last node')
})

test('stale focus id falls back to the last node when turns change across refresh', () => {
  const { panel, state } = makePanel({
    turns: [makeTurn('turn-a', [thinking('t1', 1), assistant('a1')], 'q')],
  })
  panel.open('process')
  panel.handleInput('k')
  assert.equal(focusedRowText(panel), ' ▸ ▸ Thought · 1ms · t1')
  state.turns = [makeTurn('turn-b', [assistant('b1'), assistant('b2 tail')], 'q2')]
  panel.markDirty()
  assert.equal(focusedRowText(panel), ' ▸ ▸ Assistant · b1b2 tail')
})

test('expanded set survives close and reopen; focus resets to last node; toggle still collapses', () => {
  const turns = [makeTurn('turn-a', [thinking('tt', 1), assistant('aa')], 'q')]
  const { panel, state } = makePanel({ turns })
  panel.open('process')
  panel.handleInput('k')
  panel.handleInput('\r')
  assert.equal(rowText(panel, 3), ' ▸ ▾ Thought · 1ms · tt')
  panel.handleInput('\x1b')
  assert.equal(state.backs, 1)
  panel.closeState()
  panel.open('process')
  assert.equal(panel.active, true)
  assert.equal(panel.activeTab, 'process')
  assert.equal(rowText(panel, 2), '   Turn 1 · q')
  assert.equal(rowText(panel, 3), '   ▾ Thought · 1ms · tt')
  assert.equal(rowText(panel, 4), '     tt')
  assert.equal(rowText(panel, 5), ' ▸ ▸ Assistant · aa')
  panel.handleInput('k')
  panel.handleInput('\r')
  assert.equal(rowText(panel, 3), ' ▸ ▸ Thought · 1ms · tt')
  assert.equal(rowText(panel, 4), '   ▸ Assistant · aa')
  panel.handleInput('\r')
  panel.closeState()
  panel.open('process')
  assert.equal(rowText(panel, 3), '   ▾ Thought · 1ms · tt')
  assert.equal(rowText(panel, 4), '     tt')
})

test('left arrow switches back to Quotes tab, right arrow on Process tab is ignored', () => {
  const turns = [makeTurn('t', [assistant('x')], 'q')]
  const { panel } = makePanel({ turns })
  panel.open('process')
  const before = trimmedLines(panel).join('\n')
  panel.handleInput('\x1b[C')
  assert.equal(panel.activeTab, 'process')
  assert.equal(trimmedLines(panel).join('\n'), before)
  panel.handleInput('\x1b[D')
  assert.equal(panel.activeTab, 'quotes')
})

test('ctrl+c is left to the main screen: the focused panel neither closes nor cancels', () => {
  const turns = manyNodeTurns()
  const { panel, state } = makePanel({ turns, isRunning: () => true })
  panel.open('process')
  assert.equal(rowText(panel, 23), ' ↑↓ 移动 · Enter 展开 · e/c · f 全屏 · Esc 关闭')
  panel.handleInput('\x03')
  assert.equal(panel.active, true)
  assert.equal(state.backs, 0)
  assert.equal(state.sends.length, 0)
})

test('streaming TurnProcessStore: assistant deltas merge, markDirty keeps expansion and focus, new turns append below', () => {
  const store = new TurnProcessStore({ now: () => 1000 })
  store.startTurn('turn-a', '第一个问题')
  store.appendAssistantDelta('第一片 ')
  const { panel } = makePanel({ getTurns: () => store.turns })
  panel.open('process')
  const lines = trimmedLines(panel)
  assert.equal(lines[2], '   Turn 1 · 第一个问题')
  assert.equal(lines[3], ' ▸ ▸ Assistant · 第一片')
  panel.handleInput('k')
  panel.handleInput('\r')
  assert.equal(rowText(panel, 3), ' ▸ ▾ Assistant · 第一片')
  store.appendAssistantDelta('第二片')
  panel.markDirty()
  assert.equal(rowText(panel, 3), ' ▸ ▾ Assistant · 第一片 第二片')
  assert.equal(rowText(panel, 4), '     第一片 第二片')
  store.startTurn('turn-b', '第二个问题')
  store.appendThinkingDelta('想想')
  store.recordToolStarted({ callId: 'c1', name: 'read', argumentsJson: '{"file_path":"x.ts"}' })
  store.recordToolFinished({ callId: 'c1', name: 'read', ok: true, summary: '读完了' })
  store.appendAssistantDelta('turn-b 回答')
  panel.markDirty()
  const rows = bodyRows(panel).slice(0, 8)
  assert.deepEqual(rows, [
    '   Turn 1 · 第一个问题',
    ' ▸ ▾ Assistant · 第一片 第二片',
    '     第一片 第二片',
    '',
    '   Turn 2 · 第二个问题',
    '   ▸ Thought · 0s · 想想',
    '   ▸ read · x.ts',
    '   ▸ Assistant · turn-b 回答',
  ])
})

test('width matrix 24/36/40/80/120: every rendered line fits the panel width and full height', () => {
  const longTurns = [makeTurn('t', [
    thinking('想', 1),
    assistant(`很长的助手回答 ${'x'.repeat(100)}`),
    tool({
      callId: 'c', name: 'edit', argumentsJson: '{"file_path":"very/long/path/to/some/file.ts"}',
      finished: true, ok: true, summary: '',
      diffs: [{ path: 'very/long/path/to/some/file.ts', oldText: 'aaaa', newText: 'bbbb' }],
    }),
  ], '问一个很长的用户问题来测试截断行为是否符合预期')]
  for (const width of [24, 36, 40, 80, 120]) {
    const { panel } = makePanel({ turns: longTurns, rows: 20 })
    panel.open('process')
    panel.handleInput('e')
    const lines = panel.render(width)
    assert.equal(lines.length, 20)
    assertLinesFit(lines, width)
    for (const line of lines) assert.ok(line.startsWith(DARK_BG), 'background surface on every row')
  }
})

test('narrow width 36 and 24: chrome hints shrink and long text truncates within the panel width', () => {
  const longTurns = [makeTurn('t', [
    thinking('想', 1),
    assistant(`很长的助手回答 ${'x'.repeat(60)}`),
    tool({
      callId: 'c', name: 'edit', argumentsJson: '{"file_path":"very/long/path/to/some/file.ts"}',
      finished: true, ok: true, summary: '',
      diffs: [{ path: 'very/long/path/to/some/file.ts', oldText: 'aaaa', newText: 'bbbb' }],
    }),
  ], '问一个很长的用户问题来测试截断行为是否符合预期')]

  {
    const { panel } = makePanel({ turns: longTurns, rows: 16 })
    panel.open('process')
    panel.handleInput('e')
    const lines = trimmedLines(panel, 36)
    assert.equal(lines.length, 16)
    assert.equal(lines[0], ' Esc 关闭   │   Quotes   0   Process')
    assert.ok(lines.join('\n').includes('Turn 1 · 问一个很长的用户问题来…'), 'turn header truncated with ellipsis')
    assert.ok(lines.join('\n').includes('▸ ▾ edit'), 'focused edit row stays visible')
    assert.equal(lines[15], ' ↑↓ Enter · e/c · f 全屏 · Esc 关闭')
    assertLinesFit(panel.render(36), 36)
  }
  {
    const { panel } = makePanel({ turns: longTurns, rows: 12 })
    panel.open('process')
    panel.handleInput('e')
    const lines = trimmedLines(panel, 24)
    assert.equal(lines.length, 12)
    assert.equal(lines[0], 'Esc 关闭 │  Quotes   0')
    assert.ok(lines.join('\n').includes('很长的助手回答'), 'body text visible')
    assert.ok(lines[11]?.startsWith(' ↑↓/Enter · f 全屏 · Es'), lines[11])
    assertLinesFit(panel.render(24), 24)
  }
})

test('drawer header keeps long hints untruncated at the 30-column target and focuses tabs with a heavy rule segment', () => {
  const turns = [makeTurn('t', [assistant('x')], 'q')]
  for (const width of [30, 36, 40, 48, 60]) {
    const { panel } = makePanel({ turns, rows: 12 })
    panel.open('process')
    panel.render(width)
    const lines = trimmedLines(panel, width)
    assert.ok(lines[0]?.includes('Esc 关闭'), `width ${width} keeps the close keycap: ${lines[0]}`)
    assert.ok(lines[0]?.includes('Quotes'), `width ${width} keeps Quotes tab: ${lines[0]}`)
    assert.ok(lines[0]?.includes(width < 36 ? 'Proc' : 'Process'), `width ${width} tab label`)
    assert.ok(lines.at(-1)?.startsWith(' ↑↓'), `width ${width} process hint row: ${lines.at(-1)}`)
    assert.equal(lines.at(-1)?.endsWith('…'), false, `width ${width} hint is not cut mid-glyph: ${lines.at(-1)}`)
    assertLinesFit(panel.render(width), width)
  }

  const store = new QuoteStore()
  const { panel } = makePanel({ store, rows: 12 })
  panel.open('quotes')
  const focused = panel.render(40)
  const plainFocused = focused.map((line) => stripTerminalSequences(line))
  assert.ok(plainFocused[0]?.includes('Quotes'), plainFocused[0])
  assert.ok(focused[1]?.includes('━'), 'focused tab zone draws a heavy underline segment under the active tab')
  // Moving focus into the list clears the tab underline; the pills stay unchanged.
  store.add('引用')
  panel.markDirty()
  panel.handleInput('\x1b[B')
  assert.equal(panel.quoteZone, 'list')
  const listFocused = panel.render(40)
  assert.ok(!listFocused[1]?.includes('━'), 'list focus leaves the rule plain')
  assert.ok(stripTerminalSequences(listFocused[0] ?? '').includes('Quotes'), listFocused[0])
})

test('drawer header is clickable: close keycap, Quotes tab and Process tab update state and handle misses', () => {
  const store = new QuoteStore()
  store.add('引用')
  const { panel, state } = makePanel({ store, rows: 12 })
  panel.open('process')
  panel.render(36)
  const click = (x: number, y = 0): TuiMouseEvent => ({
    type: 'click', button: 'left', x, y, screenX: x, screenY: y,
    width: 36, height: 12, shift: false, alt: false, ctrl: false, clickCount: 1,
  })
  // Quotes tab hit range (after close and divider).
  assert.deepEqual(panel.handleMouse(click(16)), { handled: true, render: true })
  assert.equal(panel.activeTab, 'quotes')
  panel.render(36)
  assert.deepEqual(panel.handleMouse(click(30)), { handled: true, render: true })
  assert.equal(panel.activeTab, 'process')
  // Close keycap at the far left.
  assert.deepEqual(panel.handleMouse(click(2)), { handled: true, render: true })
  assert.equal(state.backs, 1)
  // Body rows do not trigger header actions.
  assert.equal(panel.handleMouse(click(2, 4)), undefined)
})

test('quote footer and process hint tiers stay untruncated at 30/36/40 columns across footer states', () => {
  const store = new QuoteStore()
  for (let i = 1; i <= 12; i += 1) store.add(`引用 ${i}`, { selected: i <= 2 })
  const { panel } = makePanel({ store, rows: 14 })
  for (const width of [30, 36, 40]) {
    panel.closeState()
    panel.open('quotes')
    panel.activeCardIdx = 0
    const footer = () => trimmedLines(panel, width).slice(-2)
    const check = (label: string): void => {
      const [line1, line2] = footer()
      assert.ok(line1 && line1.length > 0, `${label} @${width} line1 present`)
      assert.ok(line2 && line2.length > 0, `${label} @${width} line2 present`)
      assert.equal(line1.endsWith('…'), false, `${label} @${width} buttons not truncated: ${line1}`)
      assert.equal(line2.endsWith('…'), false, `${label} @${width} hint not truncated: ${line2}`)
      assertLinesFit(panel.render(width), width)
    }
    check('list')
    panel.handleInput('\x1b[B')
    panel.handleInput('\r')
    assert.equal(panel.editingCard, true)
    check('editing')
    panel.handleInput('\x1b')
    panel.handleInput('x')
    assert.equal(panel.clearConfirm, true)
    check('clear-confirm')
    panel.handleInput('\x1b')
    // Move to the action bar with the cursor.
    for (let i = 0; i < 15; i += 1) panel.handleInput('\x1b[B')
    assert.equal(panel.quoteZone, 'actions')
    check('actions')
  }
})


test('quotes mouse: wheel scrolls the list and click selects the card under the pointer', () => {
  const store = new QuoteStore()
  for (let i = 1; i <= 6; i += 1) store.add(`引用 ${i}`)
  const { panel } = makePanel({ store, rows: 20 })
  panel.open('quotes')
  panel.render(48)
  const wheel = (delta: number): TuiMouseEvent => ({
    type: 'wheel', button: 'none', x: 5, y: 5, screenX: 5, screenY: 5,
    width: 48, height: 19, shift: false, alt: false, ctrl: false, wheelDelta: delta,
  })
  assert.deepEqual(panel.handleMouse(wheel(3)), { handled: true, render: true })
  assert.equal(panel.rightScroll, 3)
  panel.handleMouse(wheel(-3))
  assert.equal(panel.rightScroll, 0)
  panel.render(48)
  // Each card is 4 rows (header, quote, comment hint, blank); row 2 is the body top.
  const click: TuiMouseEvent = {
    type: 'click', button: 'left', x: 5, y: 2 + 4 + 1, screenX: 5, screenY: 7,
    width: 48, height: 19, shift: false, alt: false, ctrl: false, clickCount: 1,
  }
  assert.deepEqual(panel.handleMouse(click), { handled: true, render: true })
  assert.equal(panel.quoteZone, 'list')
  assert.equal(panel.activeCardIdx, 1)
})

test('drawer surface paints scheme tokens across rows and re-applies after inline resets', () => {
  const store = new QuoteStore()
  store.add('引用原文', { comment: '评论' })
  const { panel } = makePanel({ store, rows: 12 })
  panel.open('quotes')
  const dark = panel.render(48)
  assert.equal(dark.length, 12)
  assert.ok(dark[0]?.startsWith(DARK_BG))
  assert.ok(dark.join('').includes(`${DARK_BG}${DARK_BG}`) || dark.some((line) => line.includes('\x1b[0m' + DARK_BG)), 'reset segments keep the drawer background')
  for (const line of dark) assert.equal(visibleWidth(line), 48)
  panel.setAppearance('light')
  const light = panel.render(48)
  assert.ok(light[0]?.startsWith(LIGHT_BG))
  assert.ok(!light[0]?.includes(DARK_BG))
  assertLinesFit(light, 48)
})

test('dirty cache: repeated frames reuse one render; markDirty and appearance changes rebuild once', () => {
  const store = new QuoteStore()
  store.add('第一条引用')
  const { panel } = makePanel({ store, rows: 16 })
  panel.open('quotes')
  const first = panel.render(48)
  for (let i = 0; i < 40; i += 1) {
    assert.equal(panel.render(48), first, 'unchanged frame returns the cached line array')
  }
  store.add('第二条引用')
  panel.markDirty()
  const second = panel.render(48)
  assert.notEqual(second, first)
  assert.ok(plainLines(panel, 48).join('\n').includes('#2'))
  const third = panel.render(48)
  assert.equal(third, second)
  panel.focused = true
  const focused = panel.render(48)
  assert.deepEqual(focused, third, 'focus-only change keeps identical output valid')
  const again = panel.render(48)
  assert.equal(again, focused)
  panel.setAppearance('light')
  const light = panel.render(48)
  assert.notEqual(light, focused)
  assert.ok(light[0]?.startsWith(LIGHT_BG))
})

function subagentStep(overrides: Partial<SubagentActivityRecord> = {}): ProcessStep {
  return {
    kind: 'tool',
    tool: {
      callId: 'd1',
      name: 'subagent',
      argumentsJson: '{"name":"calc","description":"d","prompt":"p"}',
      finished: true,
      ok: true,
      summary: 'started subagent calc',
    },
    durationMs: 1,
    subagent: {
      agentSessionId: 'child-1',
      name: 'calc',
      depth: 1,
      status: 'running',
      text: 'computing 2+2',
      tools: [],
      mode: 'continuable',
      ...overrides,
    },
  }
}

/** Move focus onto the subagent node: nodes render [subagent, assistant], default focus is the last. */
function focusSubagentNode(panel: SidebarPanel): void {
  panel.render(64)
  panel.handleInput('\x1b[A')
  panel.render(64)
}

test('i opens the prompt editor on a continuable subagent node and Enter delivers the message', () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')], '委托计算')]
  const { panel, state } = makePanel({ turns })
  panel.open('process')
  focusSubagentNode(panel)

  panel.handleInput('i')
  panel.handleInput('补')
  panel.handleInput('充')
  const lines = trimmedLines(panel).join('\n')
  assert.ok(lines.includes('插话 calc'), 'editor line names the focused subagent')
  assert.ok(lines.includes('补充'), 'editor echoes typed text')

  panel.handleInput('\r')
  assert.deepEqual(state.prompts, [{ agentSessionId: 'child-1', name: 'calc', text: '补充' }])
  assert.equal(state.interrupts.length, 0)
})

test('Esc cancels the prompt editor without delivering', () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')])]
  const { panel, state } = makePanel({ turns })
  panel.open('process')
  focusSubagentNode(panel)

  panel.handleInput('i')
  panel.handleInput('草稿')
  panel.handleInput('\x1b')
  assert.equal(state.prompts.length, 0)
  const lines = trimmedLines(panel).join('\n')
  assert.ok(!lines.includes('插话 calc'))
})

test('x interrupts only after a second confirm press and other keys cancel it', () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')])]
  const { panel, state } = makePanel({ turns })
  panel.open('process')
  focusSubagentNode(panel)

  panel.handleInput('x')
  assert.equal(state.interrupts.length, 0)
  let lines = trimmedLines(panel).join('\n')
  assert.ok(lines.includes('再次按 x 中断 Subagent calc'))

  panel.handleInput('x')
  assert.deepEqual(state.interrupts, [{ agentSessionId: 'child-1', name: 'calc' }])

  panel.handleInput('x')
  assert.equal(state.interrupts.length, 1)
  panel.handleInput('j')
  panel.handleInput('x')
  assert.equal(state.interrupts.length, 1, 'a cancel press between attempts needs a fresh confirm')

  focusSubagentNode(panel)
  panel.handleInput('x')
  assert.equal(state.interrupts.length, 1)
  panel.handleInput('\x1b')
  panel.handleInput('x')
  assert.equal(state.interrupts.length, 1, 'Esc cancels the pending interrupt')
})

test('one-shot subagents show no prompt affordance and i delivers nothing', () => {
  const turns = [makeTurn('turn-a', [subagentStep({ mode: 'one-shot' }), assistant('父回复')])]
  const { panel, state } = makePanel({ turns })
  panel.open('process')
  focusSubagentNode(panel)

  const lines = trimmedLines(panel).join('\n')
  assert.ok(lines.includes('不可插话'))
  panel.handleInput('i')
  panel.handleInput('试试')
  panel.handleInput('\r')
  assert.equal(state.prompts.length, 0)
})

test('i and x do nothing when focus is not on a subagent node', () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')])]
  const { panel, state } = makePanel({ turns })
  panel.open('process')
  panel.render(64)

  panel.handleInput('i')
  panel.handleInput('文本')
  panel.handleInput('\r')
  panel.handleInput('x')
  panel.handleInput('x')
  assert.equal(state.prompts.length, 0)
  assert.equal(state.interrupts.length, 0)
})

test('focus on a continuable subagent advertises i/x in the drawer hint', () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')])]
  const { panel } = makePanel({ turns })
  panel.open('process')
  focusSubagentNode(panel)

  const lines = trimmedLines(panel)
  const hint = lines[lines.length - 1] ?? ''
  assert.ok(hint.includes('i 插话'), `hint should advertise prompt: ${hint}`)
  assert.ok(hint.includes('x 中断'), `hint should advertise interrupt: ${hint}`)
})

test('subagent hint degrades in narrow drawers instead of vanishing', () => {
  const { panel: idlePanel } = makePanel({
    turns: [makeTurn('turn-a', [subagentStep({ status: 'completed' }), assistant('父回复')])],
  })
  idlePanel.open('process')
  idlePanel.render(40)
  idlePanel.handleInput('\x1b[A')
  idlePanel.render(40)
  const idleLines = trimmedLines(idlePanel, 40)
  const idleHint = idleLines[idleLines.length - 1] ?? ''
  assert.ok(idleHint.includes('i 插话'), `idle hint keeps the prompt entry: ${idleHint}`)
  assert.ok(!idleHint.includes('x 中断'), `idle hint omits the interrupt entry: ${idleHint}`)

  const running = makePanel({ turns: [makeTurn('turn-a', [subagentStep(), assistant('父回复')])] })
  running.panel.open('process')
  running.panel.render(40)
  running.panel.handleInput('\x1b[A')
  running.panel.render(40)
  const runningLines = trimmedLines(running.panel, 40)
  const runningHint = runningLines[runningLines.length - 1] ?? ''
  assert.ok(runningHint.includes('i 插话'), `running hint keeps the prompt entry: ${runningHint}`)
  assert.ok(runningHint.includes('x 中断'), `running hint keeps the interrupt entry: ${runningHint}`)
})

test('action toasts surface in the Process drawer and zoom footer', async () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')])]
  const { panel, state } = makePanel({ turns })
  panel.open('process')
  focusSubagentNode(panel)

  panel.handleInput('x')
  assert.ok(trimmedLines(panel).join('\n').includes('再次按 x 中断 Subagent calc'))
  panel.handleInput('x')
  const rendersBeforeToast = state.renders
  await Promise.resolve()
  await Promise.resolve()
  assert.ok(state.renders > rendersBeforeToast, 'showing a toast requests a repaint on its own')

  let drawerLines = trimmedLines(panel)
  assert.equal(drawerLines[drawerLines.length - 1]?.trim(), '已请求中断 calc')
  assert.ok(!drawerLines.join('\n').includes('再次按 x 中断 Subagent calc'))

  panel.setZoomed(true)
  let zoomLines = trimmedLines(panel)
  assert.equal(zoomLines[zoomLines.length - 1]?.trim(), '已请求中断 calc')

  // Modal hints keep priority over the toast, and cancelling surfaces its own toast.
  panel.handleInput('x')
  zoomLines = trimmedLines(panel)
  assert.ok(zoomLines[zoomLines.length - 1]?.includes('再次按 x 中断 Subagent calc'))
  panel.handleInput('\x1b')
  zoomLines = trimmedLines(panel)
  assert.equal(zoomLines[zoomLines.length - 1]?.trim(), '已取消中断')

  panel.setZoomed(false)
  panel.handleInput('x')
  drawerLines = trimmedLines(panel)
  assert.ok(drawerLines[drawerLines.length - 1]?.includes('再次按 x 中断 Subagent calc'))
  panel.handleInput('\x1b')
  drawerLines = trimmedLines(panel)
  assert.equal(drawerLines[drawerLines.length - 1]?.trim(), '已取消中断')
})

test('Escape belongs to the subagent modal states, not to closing the drawer', () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')])]
  const { panel } = makePanel({ turns })
  panel.open('process')
  focusSubagentNode(panel)
  assert.equal(panel.capturesEscape(), false, 'plain process view does not capture escape')

  panel.handleInput('x')
  assert.equal(panel.capturesEscape(), true, 'interrupt confirm captures escape')

  panel.handleInput('j')
  assert.equal(panel.capturesEscape(), false, 'cancelling the confirm releases escape')

  panel.handleInput('i')
  assert.equal(panel.capturesEscape(), true, 'prompt editor captures escape')

  panel.handleInput('\x1b')
  assert.equal(panel.capturesEscape(), false, 'cancelling the editor releases escape')
})

test('failed subagent actions surface failure toasts instead of success', async () => {
  const turns = [makeTurn('turn-a', [subagentStep()], '委托')]
  const promptFail = makePanel({
    turns,
    onSubagentPrompt: () => Promise.reject(new Error('SUBAGENT_NOT_CONTINUABLE')),
  })
  promptFail.panel.open('process')
  promptFail.panel.render(64)
  promptFail.panel.handleInput('i')
  promptFail.panel.handleInput('试')
  promptFail.panel.handleInput('\r')
  await Promise.resolve()
  await Promise.resolve()
  const promptLines = trimmedLines(promptFail.panel)
  assert.equal(promptLines[promptLines.length - 1]?.trim(), '发送失败：SUBAGENT_NOT_CONTINUABLE')

  const interruptFail = makePanel({
    turns,
    onSubagentInterrupt: () => Promise.reject(new Error('SUBAGENT_CONTROL_UNAVAILABLE')),
  })
  interruptFail.panel.open('process')
  interruptFail.panel.render(64)
  interruptFail.panel.handleInput('x')
  interruptFail.panel.handleInput('x')
  await Promise.resolve()
  await Promise.resolve()
  const interruptLines = trimmedLines(interruptFail.panel)
  assert.equal(interruptLines[interruptLines.length - 1]?.trim(), '中断失败：SUBAGENT_CONTROL_UNAVAILABLE')
})

test('long failure toasts truncate in narrow drawers instead of falling back to hints', async () => {
  const turns = [makeTurn('turn-a', [subagentStep()], '委托')]
  const { panel } = makePanel({
    turns,
    rows: 14,
    onSubagentInterrupt: () => Promise.reject(new Error('SUBAGENT_CONTROL_UNAVAILABLE 后端没有组合子代理控制服务，无法请求中断')),
  })
  panel.open('process')
  panel.render(36)
  panel.handleInput('x')
  panel.handleInput('x')
  await Promise.resolve()
  await Promise.resolve()
  const lines = trimmedLines(panel, 36)
  const hint = (lines[lines.length - 1] ?? '').trim()
  assert.ok(hint.startsWith('中断失败：'), `long toast keeps its prefix: ${hint}`)
  assert.ok(hint.endsWith('…'), `long toast truncates with an ellipsis: ${hint}`)
  assert.ok(!hint.includes('e/c'), `long toast must not fall back to generic hints: ${hint}`)
  assertLinesFit(panel.render(36), 36)
})

test('losing keyboard focus clears an active subagent modal', () => {
  const turns = [makeTurn('turn-a', [subagentStep()], '委托')]
  const { panel, state } = makePanel({ turns })
  panel.open('process')
  panel.render(64)
  panel.focused = true

  panel.handleInput('i')
  panel.handleInput('draft')
  assert.equal(panel.capturesEscape(), true)
  panel.focused = false
  assert.equal(panel.capturesEscape(), false, 'blur drops the hidden prompt editor')
  panel.focused = true
  panel.render(64)
  panel.handleInput('\r')
  assert.equal(state.prompts.length, 0, 'Enter after blur+focus does not send the dropped draft')

  panel.handleInput('x')
  assert.equal(panel.capturesEscape(), true)
  panel.focused = false
  assert.equal(panel.capturesEscape(), false, 'blur drops the hidden interrupt confirm')
  panel.focused = true
  panel.render(64)
  panel.handleInput('x')
  assert.equal(state.interrupts.length, 0, 'a fresh x only arms the confirm again')
  assert.ok(trimmedLines(panel).join('\n').includes('再次按 x 中断 Subagent calc'))
})

test('closing and reopening the drawer drops a stale prompt draft and interrupt confirm', () => {
  const turns = [makeTurn('turn-a', [subagentStep()], '委托')]
  const { panel, state } = makePanel({ turns })
  panel.open('process')
  panel.render(64)
  panel.handleInput('i')
  panel.handleInput('stale draft')
  assert.equal(panel.capturesEscape(), true)

  panel.closeState()
  assert.equal(panel.capturesEscape(), false)
  panel.open('process')
  panel.render(64)
  panel.handleInput('\r')
  assert.equal(state.prompts.length, 0, 'Enter after reopening toggles the node instead of sending the old draft')
  assert.ok(!trimmedLines(panel).join('\n').includes('插话 calc >'))

  panel.handleInput('x')
  assert.equal(panel.capturesEscape(), true)
  panel.closeState()
  panel.open('process')
  panel.render(64)
  panel.handleInput('x')
  assert.equal(state.interrupts.length, 0)
  assert.ok(trimmedLines(panel).join('\n').includes('再次按 x 中断 Subagent calc'), 'confirm re-arms from scratch')
})

test('switching tabs clears the prompt editor and interrupt confirm', () => {
  const turns = [makeTurn('turn-a', [subagentStep()], '委托')]
  const { panel, state } = makePanel({ turns })
  panel.open('process')
  panel.render(64)
  panel.handleInput('i')
  panel.handleInput('draft')
  assert.equal(panel.capturesEscape(), true)

  panel.switchTab('quotes')
  assert.equal(panel.activeTab, 'quotes')
  assert.equal(panel.capturesEscape(), false)
  panel.switchTab('process')
  panel.render(64)
  panel.handleInput('\r')
  assert.equal(state.prompts.length, 0, 'the hidden editor must not capture Enter after a tab switch')
  assert.ok(!trimmedLines(panel).join('\n').includes('插话 calc >'))

  panel.handleInput('x')
  assert.equal(panel.capturesEscape(), true)
  panel.switchTab('quotes')
  assert.equal(panel.capturesEscape(), false, 'tab switch drops the pending interrupt confirm')
  panel.switchTab('process')
  panel.render(64)
  panel.handleInput('x')
  assert.equal(state.interrupts.length, 0, 'first x only arms a fresh confirm')
  assert.ok(trimmedLines(panel).join('\n').includes('再次按 x 中断 Subagent calc'))
  panel.handleInput('x')
  assert.equal(state.interrupts.length, 1)
})

test('mouse tab clicks while a subagent modal is active reset the modal before switching', () => {
  const store = new QuoteStore()
  store.add('引用')
  const turns = [makeTurn('turn-a', [subagentStep()], '委托')]
  const { panel, state } = makePanel({ turns, store, rows: 12 })
  panel.open('process')
  panel.render(36)
  const click = (x: number): TuiMouseEvent => ({
    type: 'click', button: 'left', x, y: 0, screenX: x, screenY: 0,
    width: 36, height: 12, shift: false, alt: false, ctrl: false, clickCount: 1,
  })

  panel.handleInput('i')
  panel.handleInput('draft')
  assert.equal(panel.capturesEscape(), true)
  assert.deepEqual(panel.handleMouse(click(16)), { handled: true, render: true })
  assert.equal(panel.activeTab, 'quotes')
  assert.equal(panel.capturesEscape(), false, 'mouse tab switch clears the hidden prompt editor')

  panel.switchTab('process')
  panel.render(36)
  panel.handleInput('x')
  assert.equal(panel.capturesEscape(), true)
  assert.deepEqual(panel.handleMouse(click(16)), { handled: true, render: true })
  assert.equal(panel.activeTab, 'quotes')
  assert.equal(panel.capturesEscape(), false, 'mouse tab switch clears the interrupt confirm')
  panel.switchTab('process')
  panel.render(36)
  panel.handleInput('x')
  assert.equal(state.interrupts.length, 0, 'confirm must not survive a mouse tab switch')
})

test('prompt affordance matches bridge: only continuable subagents accept messages; idle nodes ignore x', () => {
  for (const overrides of [{ mode: 'unknown' as const }, { mode: 'external' as const }, {}]) {
    const step = subagentStep(overrides)
    if (step.kind === 'tool' && step.subagent !== undefined && !('mode' in overrides)) delete step.subagent.mode
    const turns = [makeTurn('turn-a', [step], '委托')]
    const { panel, state } = makePanel({ turns })
    panel.open('process')
    panel.render(64)
    const hint = trimmedLines(panel).join('\n')
    assert.ok(hint.includes('不可插话'), hint)
    panel.handleInput('i')
    panel.handleInput('文本')
    panel.handleInput('\r')
    assert.equal(state.prompts.length, 0)
    assert.equal(panel.capturesEscape(), false)
  }

  const idle = makePanel({ turns: [makeTurn('turn-a', [subagentStep({ status: 'completed' })], '委托')] })
  idle.panel.open('process')
  idle.panel.render(64)
  idle.panel.handleInput('x')
  assert.equal(idle.panel.capturesEscape(), false)
  assert.ok(!trimmedLines(idle.panel).join('\n').includes('再次按 x 中断'))
  idle.panel.handleInput('x')
  assert.equal(idle.state.interrupts.length, 0)
})
