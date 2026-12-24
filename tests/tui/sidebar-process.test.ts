import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../../dist/protocol/types.js'
import type { ProcessStep, ProcessTurnRecord } from '../../dist/tui/process-store.js'
import { TurnProcessStore } from '../../dist/tui/process-store.js'
import { QuoteStore } from '../../dist/tui/quote-store.js'
import { SidebarController } from '../../dist/tui/sidebar.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const FOCUS_MARKER = '\x1b[1m\x1b[33m▸ '
const BOLD_PRIMARY = '\x1b[1m\x1b[38;2;51;119;255m'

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

function makeSidebar(opts: {
  turns?: ProcessTurnRecord[]
  cols?: number
  rows?: number
  manageAltScreen?: boolean
  isRunning?: () => boolean
}): {
  mt: MemoryTerminal
  state: { turns: ProcessTurnRecord[]; backs: number; cancels: number }
  sidebar: SidebarController
} {
  const mt = new MemoryTerminal(opts.cols ?? 80, opts.rows ?? 24, false)
  const state = { turns: opts.turns ?? [], backs: 0, cancels: 0 }
  const sidebar = new SidebarController(mt, new QuoteStore(), {
    history: [],
    getTurns: () => state.turns,
    ...(opts.manageAltScreen === undefined ? {} : { manageAltScreen: opts.manageAltScreen }),
    ...(opts.isRunning === undefined ? {} : { isRunning: opts.isRunning }),
    onBack: () => {
      state.backs += 1
    },
    onCancelTurn: () => {
      state.cancels += 1
    },
  })
  return { mt, state, sidebar }
}

function rawLines(sidebar: SidebarController): string[] {
  return [...sidebar.getScreenLines()]
}

function plainLines(sidebar: SidebarController): string[] {
  return sidebar.getScreenLines().map((line) => stripTerminalSequences(line))
}

function bodyPlain(sidebar: SidebarController): string[] {
  return plainLines(sidebar).slice(2, 22)
}

function focusedRaw(sidebar: SidebarController): string | undefined {
  return rawLines(sidebar).find((line) => line.includes(FOCUS_MARKER))
}

function assertRowTrimmed(sidebar: SidebarController, row: number, expected: string): void {
  assert.equal(rawLines(sidebar)[row]?.trimEnd(), expected, `row ${row}`)
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

function manyNodeTurns(): ProcessTurnRecord[] {
  const steps: ProcessStep[] = []
  for (let i = 0; i < 25; i += 1) {
    steps.push(thinking(`t${String(i).padStart(2, '0')}`, 0))
    steps.push(assistant(`a${String(i).padStart(2, '0')}`))
  }
  return [makeTurn('turn-a', steps, 'q')]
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
  const { sidebar } = makeSidebar({ turns })
  sidebar.open('process')
  try {
    assert.equal(sidebar.activeTab, 'process')
    assert.equal(sidebar.layoutMode, 'overlay')
    assertRowTrimmed(sidebar, 2, '   \x1b[1mTurn 1\x1b[22m · \x1b[38;5;8m第一个问题\x1b[39m')
    assertRowTrimmed(sidebar, 3, '   ▸ Thought · 1.5s · 计划')
    assertRowTrimmed(sidebar, 4, '   ▸ Assistant · 回答第一段 继续第二段')
    assertRowTrimmed(sidebar, 5, '   ▸ read · src/main.ts')
    assertRowTrimmed(sidebar, 6, '   ▸ Assistant · 间隔后的回答')
    assertRowTrimmed(sidebar, 8, '   \x1b[1mTurn 3\x1b[22m')
    assertRowTrimmed(sidebar, 9, ` ${FOCUS_MARKER}\x1b[0m▸ ${BOLD_PRIMARY}Assistant · turn-b 开头\x1b[0m`)
    const plain = bodyPlain(sidebar).join('\n')
    assert.ok(!plain.includes('Turn 2'), 'empty-steps turn must not emit a Turn 2 header')
    assert.ok(!plain.includes('空 turn'), 'empty turn userText must not leak into the sidebar')
  } finally {
    sidebar.dispose()
  }
})

test('cross-turn adjacent assistant steps stay separate nodes with their own Turn headers', () => {
  const turns = [
    makeTurn('turn-a', [assistant('A 的结尾')], '问题 A'),
    makeTurn('turn-b', [assistant('B 的开头')], '问题 B'),
  ]
  const { sidebar } = makeSidebar({ turns })
  sidebar.open('process')
  try {
    assertRowTrimmed(sidebar, 2, '   \x1b[1mTurn 1\x1b[22m · \x1b[38;5;8m问题 A\x1b[39m')
    assertRowTrimmed(sidebar, 3, '   ▸ Assistant · A 的结尾')
    assertRowTrimmed(sidebar, 5, '   \x1b[1mTurn 2\x1b[22m · \x1b[38;5;8m问题 B\x1b[39m')
    assertRowTrimmed(sidebar, 6, ` ${FOCUS_MARKER}\x1b[0m▸ ${BOLD_PRIMARY}Assistant · B 的开头\x1b[0m`)
  } finally {
    sidebar.dispose()
  }
})

test('e expands all nodes and c collapses all; expanded details carry no label lines', () => {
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
  const { sidebar } = makeSidebar({ turns })
  sidebar.open('process')
  try {
    sidebar.handleInput('k')
    sidebar.handleInput('k')
    assert.equal(focusedRaw(sidebar)?.trimEnd(), ` ${FOCUS_MARKER}\x1b[0m▸ ${BOLD_PRIMARY}read · src/main.ts\x1b[0m`)
    sidebar.handleInput('e')
    const expanded = [
      '   \x1b[1mTurn 1\x1b[22m · \x1b[38;5;8m第一个问题\x1b[39m',
      '   ▾ Thought · 1.5s · 计划',
      '     \x1b[90m## 计划\x1b[0m',
      '     \x1b[90m先想清楚\x1b[0m',
      '   ▾ Assistant · 回答第一段 继续第二段',
      '     回答第一段 继续第二段',
      ` ${FOCUS_MARKER}\x1b[0m▾ ${BOLD_PRIMARY}read · src/main.ts\x1b[0m`,
      '     \x1b[90m读取完成\x1b[0m',
      '   ▾ Assistant · 间隔后的回答',
      '     间隔后的回答',
      '',
      '   \x1b[1mTurn 2\x1b[22m',
      '   ▾ Assistant · turn-b 开头',
      '     turn-b 开头',
    ]
    expanded.forEach((expected, i) => assertRowTrimmed(sidebar, 2 + i, expected))
    sidebar.handleInput('c')
    const collapsed = [
      '   \x1b[1mTurn 1\x1b[22m · \x1b[38;5;8m第一个问题\x1b[39m',
      '   ▸ Thought · 1.5s · 计划',
      '   ▸ Assistant · 回答第一段 继续第二段',
      ` ${FOCUS_MARKER}\x1b[0m▸ ${BOLD_PRIMARY}read · src/main.ts\x1b[0m`,
      '   ▸ Assistant · 间隔后的回答',
      '',
      '   \x1b[1mTurn 2\x1b[22m',
      '   ▸ Assistant · turn-b 开头',
    ]
    collapsed.forEach((expected, i) => assertRowTrimmed(sidebar, 2 + i, expected))
    const plain = plainLines(sidebar).join('\n')
    for (const label of ['thinking:', 'assistant:', 'summary:', 'error:', 'diff:', 'status:', 'argumentsJson:']) {
      assert.ok(!plain.includes(label), `sidebar details must not contain label line "${label}"`)
    }
  } finally {
    sidebar.dispose()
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
  const { sidebar } = makeSidebar({ turns })
  sidebar.open('process')
  try {
    sidebar.handleInput('e')
    const rows = [
      '   ▾ Thought · 0s',
      '     \x1b[90m(empty)\x1b[0m',
      '   ▾ Thought · 0s · a',
      '     \x1b[90ma\x1b[0m',
      '   ▾ Thought · 0s · b',
      '     \x1b[90mb\x1b[0m',
      '   ▾ Thought · 0s · c',
      '     \x1b[90mc\x1b[0m',
      '   ▾ Thought · 500ms · d',
      '     \x1b[90md\x1b[0m',
      '   ▾ Thought · 1.5s · e',
      '     \x1b[90me\x1b[0m',
      ` ${FOCUS_MARKER}\x1b[0m▾ ${BOLD_PRIMARY}Thought · 11s · f\x1b[0m`,
      '     \x1b[90mf\x1b[0m',
    ]
    assertRowTrimmed(sidebar, 2, '   \x1b[1mTurn 1\x1b[22m · \x1b[38;5;8mq\x1b[39m')
    rows.forEach((expected, i) => assertRowTrimmed(sidebar, 3 + i, expected))
  } finally {
    sidebar.dispose()
  }
})

test('sanitization strips ANSI sequences, normalizes CRLF/CR and maps control characters', () => {
  const turns = [
    makeTurn('turn-a', [
      assistant('\x1b[31m红色\x1b[0m\r\n第二\t行\r第三行'),
      thinking('plain', 1),
    ], 'q'),
  ]
  const { sidebar } = makeSidebar({ turns })
  sidebar.open('process')
  try {
    sidebar.handleInput('e')
    assertRowTrimmed(sidebar, 3, '   ▾ Assistant · 红色')
    assertRowTrimmed(sidebar, 4, '     红色')
    assertRowTrimmed(sidebar, 5, '     第二 行')
    assertRowTrimmed(sidebar, 6, '     第三行')
    assertRowTrimmed(sidebar, 7, ` ${FOCUS_MARKER}\x1b[0m▾ ${BOLD_PRIMARY}Thought · 1ms · plain\x1b[0m`)
    assertRowTrimmed(sidebar, 8, '     \x1b[90mplain\x1b[0m')
    for (const line of rawLines(sidebar).slice(4, 7)) {
      assert.ok(!line.includes('\x1b'), `sanitized assistant detail must be ANSI-free: ${JSON.stringify(line)}`)
    }
  } finally {
    sidebar.dispose()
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
  const { sidebar } = makeSidebar({ turns })
  sidebar.open('process')
  try {
    sidebar.handleInput('e')
    assertRowTrimmed(sidebar, 3, '   ▾ write · a.ts')
    assertRowTrimmed(sidebar, 4, '     \x1b[31m写入失败\x1b[0m')
    assertRowTrimmed(sidebar, 5, '   ▾ mystery')
    assertRowTrimmed(sidebar, 6, '     \x1b[90m完成\x1b[0m')
    assertRowTrimmed(sidebar, 7, ` ${FOCUS_MARKER}\x1b[0m▾ ${BOLD_PRIMARY}edit · b.ts\x1b[0m`)
    assertRowTrimmed(sidebar, 8, '     ▸ b.ts  +1 -1')
    assertRowTrimmed(sidebar, 9, '     - old line')
    assertRowTrimmed(sidebar, 10, '     + new line')
    assert.ok(!plainLines(sidebar).join('\n').includes('(未记录)'), 'sidebar must not render an argumentsJson placeholder')
  } finally {
    sidebar.dispose()
  }
})

test('empty assistant text renders bare title and bare (empty) placeholder line', () => {
  const turns = [makeTurn('t', [assistant('')], 'q')]
  const { sidebar } = makeSidebar({ turns })
  sidebar.open('process')
  try {
    sidebar.handleInput('e')
    assertRowTrimmed(sidebar, 3, ` ${FOCUS_MARKER}\x1b[0m▾ ${BOLD_PRIMARY}Assistant\x1b[0m`)
    assertRowTrimmed(sidebar, 4, '     (empty)')
    assert.ok(!rawLines(sidebar)[4]?.includes('\x1b'), 'assistant (empty) line must stay bare')
  } finally {
    sidebar.dispose()
  }
})

test('all-empty turns render blank line plus muted empty-state line, with no Turn headers', () => {
  for (const turns of [
    [makeTurn('t', [], 'x')],
    [] as ProcessTurnRecord[],
  ]) {
    const { sidebar } = makeSidebar({ turns })
    sidebar.open('process')
    try {
      assert.equal(rawLines(sidebar)[2], ' '.repeat(80))
      assertRowTrimmed(sidebar, 3, '   \x1b[90m暂无过程明细（思考 / 工具调用）\x1b[0m')
      assert.ok(!plainLines(sidebar).join('\n').includes('Turn 1'))
    } finally {
      sidebar.dispose()
    }
  }
})

test('space and enter both toggle the focused node caret and detail lines', () => {
  const turns = [makeTurn('turn-a', [thinking('think', 500), assistant('ans')], 'q')]
  const { sidebar } = makeSidebar({ turns })
  sidebar.open('process')
  try {
    sidebar.handleInput('k')
    assert.equal(focusedRaw(sidebar)?.trimEnd(), ` ${FOCUS_MARKER}\x1b[0m▸ ${BOLD_PRIMARY}Thought · 500ms · think\x1b[0m`)
    sidebar.handleInput(' ')
    assertRowTrimmed(sidebar, 3, ` ${FOCUS_MARKER}\x1b[0m▾ ${BOLD_PRIMARY}Thought · 500ms · think\x1b[0m`)
    assertRowTrimmed(sidebar, 4, '     \x1b[90mthink\x1b[0m')
    sidebar.handleInput('\r')
    assertRowTrimmed(sidebar, 3, ` ${FOCUS_MARKER}\x1b[0m▸ ${BOLD_PRIMARY}Thought · 500ms · think\x1b[0m`)
    assertRowTrimmed(sidebar, 4, '   ▸ Assistant · ans')
  } finally {
    sidebar.dispose()
  }
})

test('scroll: viewport follows focus, wheel scrolls by 3 clamped at bounds, release ignored, toggle re-reveals focus', () => {
  const { mt, sidebar } = makeSidebar({ turns: manyNodeTurns() })
  sidebar.open('process')
  try {
    assert.equal(focusedRaw(sidebar)?.trimEnd(), ` ${FOCUS_MARKER}\x1b[0m▸ ${BOLD_PRIMARY}Assistant · a24\x1b[0m`)
    assert.equal(rawLines(sidebar).findIndex((l) => l.includes(FOCUS_MARKER)), 21)
    assert.equal(bodyPlain(sidebar)[0]?.trimEnd(), '   ▸ Thought · 0s · t15')
    for (let i = 0; i < 30; i += 1) sidebar.handleInput('k')
    assert.equal(bodyPlain(sidebar)[0]?.trimEnd(), ' ▸ ▸ Assistant · a09')
    assert.equal(focusedRaw(sidebar)?.trimEnd(), ` ${FOCUS_MARKER}\x1b[0m▸ ${BOLD_PRIMARY}Assistant · a09\x1b[0m`)
    mt.emitInput('\x1b[<65;40;10M')
    mt.emitInput('\x1b[<65;40;10M')
    assert.equal(bodyPlain(sidebar)[0]?.trimEnd(), '   ▸ Assistant · a12')
    assert.equal(focusedRaw(sidebar), undefined, 'focused node scrolled out of view')
    sidebar.handleInput('\r')
    assertRowTrimmed(sidebar, 2, ` ${FOCUS_MARKER}\x1b[0m▾ ${BOLD_PRIMARY}Assistant · a09\x1b[0m`)
    assertRowTrimmed(sidebar, 3, '     a09')
    for (let i = 0; i < 40; i += 1) mt.emitInput('\x1b[<64;40;10M')
    assert.equal(bodyPlain(sidebar)[0]?.trimEnd(), '   Turn 1 · q')
    const before = rawLines(sidebar).join('\n')
    mt.emitInput('\x1b[<65;40;10m')
    assert.equal(rawLines(sidebar).join('\n'), before, 'SGR mouse release must not scroll')
  } finally {
    sidebar.dispose()
  }
})

test('stale focus id falls back to the last node when turns change across refresh', () => {
  const { state, sidebar } = makeSidebar({
    turns: [makeTurn('turn-a', [thinking('t1', 1), assistant('a1')], 'q')],
  })
  sidebar.open('process')
  try {
    sidebar.handleInput('k')
    assert.equal(focusedRaw(sidebar)?.trimEnd(), ` ${FOCUS_MARKER}\x1b[0m▸ ${BOLD_PRIMARY}Thought · 1ms · t1\x1b[0m`)
    state.turns = [makeTurn('turn-b', [assistant('b1'), assistant('b2 tail')], 'q2')]
    sidebar.refresh()
    assert.equal(focusedRaw(sidebar)?.trimEnd(), ` ${FOCUS_MARKER}\x1b[0m▸ ${BOLD_PRIMARY}Assistant · b1b2 tail\x1b[0m`)
  } finally {
    sidebar.dispose()
  }
})

test('expanded set survives esc exit and dispose+open; focus resets to last node; toggle still collapses', () => {
  const turns = [makeTurn('turn-a', [thinking('tt', 1), assistant('aa')], 'q')]
  const { mt, state, sidebar } = makeSidebar({ turns })
  sidebar.open('process')
  try {
    sidebar.handleInput('k')
    sidebar.handleInput('\r')
    assertRowTrimmed(sidebar, 3, ` ${FOCUS_MARKER}\x1b[0m▾ ${BOLD_PRIMARY}Thought · 1ms · tt\x1b[0m`)
    sidebar.handleInput('\x1b')
    assert.equal(sidebar.active, false)
    assert.equal(state.backs, 1)
    assert.ok(mt.writes.at(-1)?.includes('\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l'))
    sidebar.open('process')
    assert.equal(sidebar.active, true)
    assert.equal(sidebar.activeTab, 'process')
    assertRowTrimmed(sidebar, 2, '   \x1b[1mTurn 1\x1b[22m · \x1b[38;5;8mq\x1b[39m')
    assertRowTrimmed(sidebar, 3, '   ▾ Thought · 1ms · tt')
    assertRowTrimmed(sidebar, 4, '     \x1b[90mtt\x1b[0m')
    assertRowTrimmed(sidebar, 5, ` ${FOCUS_MARKER}\x1b[0m▸ ${BOLD_PRIMARY}Assistant · aa\x1b[0m`)
    sidebar.handleInput('k')
    sidebar.handleInput('\r')
    assertRowTrimmed(sidebar, 3, ` ${FOCUS_MARKER}\x1b[0m▸ ${BOLD_PRIMARY}Thought · 1ms · tt\x1b[0m`)
    assertRowTrimmed(sidebar, 4, '   ▸ Assistant · aa')
    sidebar.handleInput('\r')
    sidebar.dispose()
    assert.equal(sidebar.active, false)
    assert.equal(mt.stopped, true)
    sidebar.open('process')
    assertRowTrimmed(sidebar, 3, '   ▾ Thought · 1ms · tt')
    assertRowTrimmed(sidebar, 4, '     \x1b[90mtt\x1b[0m')
  } finally {
    sidebar.dispose()
  }
})

test('left arrow switches back to Quotes tab, right arrow on Process tab is ignored', () => {
  const turns = [makeTurn('t', [assistant('x')], 'q')]
  const { sidebar } = makeSidebar({ turns })
  sidebar.open('process')
  try {
    const before = rawLines(sidebar).join('\n')
    sidebar.handleInput('\x1b[C')
    assert.equal(sidebar.activeTab, 'process')
    assert.equal(rawLines(sidebar).join('\n'), before)
    sidebar.handleInput('\x1b[D')
    assert.equal(sidebar.activeTab, 'quotes')
  } finally {
    sidebar.dispose()
  }
})

test('split layout: sidebar wheel scrolls process view clamped at max, left pane wheel scrolls leftScroll', () => {
  const history = Array.from({ length: 10 }, (_, i) => ({ role: 'user' as const, text: `第 ${i} 行上下文 ${'x'.repeat(80)}` }))
  const mt = new MemoryTerminal(110, 20, false)
  const turns = manyNodeTurns()
  const sidebar = new SidebarController(mt, new QuoteStore(), { history, getTurns: () => turns })
  sidebar.open('process')
  try {
    assert.equal(sidebar.layoutMode, 'split')
    assert.equal(sidebar.leftScroll, 0)
    const sideFirst = () =>
      plainLines(sidebar).slice(2, 19).map((l) => l.slice(67)).find((l) => l.trim() !== '')?.trimEnd()
    mt.emitInput('\x1b[<65;10;5M')
    assert.equal(sidebar.leftScroll, 3)
    mt.emitInput('\x1b[<64;10;5M')
    assert.equal(sidebar.leftScroll, 0)
    assert.equal(sideFirst(), 'Thought · 0s · t17')
    mt.emitInput('\x1b[<65;90;5M')
    assert.equal(sideFirst(), 'Thought · 0s · t17', 'wheel down clamps at processMaxScroll')
    mt.emitInput('\x1b[<64;90;5M')
    assert.equal(sideFirst(), 'Assistant · a15')
  } finally {
    sidebar.dispose()
  }
})

test('manageAltScreen false shares AltScreen: no 1049h/1049l/2J, paired DEC 2026 frames, clean esc teardown', () => {
  const turns = [makeTurn('t', [assistant('x')], 'q')]
  const { mt, sidebar } = makeSidebar({ turns, manageAltScreen: false })
  sidebar.open('process')
  try {
    assert.equal(mt.started, true)
    assert.equal(mt.writes[0], '\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h')
    mt.resize(110, 26)
    sidebar.handleInput('\x1b')
    assert.equal(sidebar.active, false)
    assert.equal(mt.stopped, true)
    const all = mt.writes.join('')
    assert.ok(!all.includes('\x1b[?1049h'))
    assert.ok(!all.includes('\x1b[?1049l'))
    assert.ok(!all.includes('\x1b[2J'))
    assert.equal(countOccurrences(all, '\x1b[?2026h'), countOccurrences(all, '\x1b[?2026l'))
    const frames = [...all.matchAll(/\x1b\[\?2026h([\s\S]*?)\x1b\[\?2026l/g)].map((m) => m[1] ?? '')
    assert.ok(frames.length >= 2, `expected >= 2 frames, got ${frames.length}`)
    for (const frame of frames) {
      for (let row = 1; row <= 24; row += 1) {
        assert.ok(frame.includes(`\x1b[${row};1H\x1b[2K`), `frame missing overwrite for row ${row}`)
      }
    }
    assert.ok(mt.writes.at(-1)?.includes('\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h'))
    assert.ok(!mt.writes.at(-1)?.includes('\x1b[?1049l'))
  } finally {
    sidebar.dispose()
  }
})

test('ctrl+c cancels a running turn from Process tab and exits to back when idle; hint line reflects the mode', () => {
  const turns = manyNodeTurns()
  {
    const { state, sidebar } = makeSidebar({ turns, isRunning: () => true })
    sidebar.open('process')
    try {
      assertRowTrimmed(sidebar, 23, ' \x1b[90m↑↓ 移动 · Enter 展开 · Ctrl+C 取消本轮 · ⇧←/Esc 返回\x1b[0m')
      sidebar.handleInput('\x03')
      assert.equal(sidebar.active, true)
      assert.equal(state.cancels, 1)
      assert.equal(state.backs, 0)
    } finally {
      sidebar.dispose()
    }
  }
  {
    const { state, sidebar } = makeSidebar({ turns, isRunning: () => false })
    sidebar.open('process')
    try {
      assertRowTrimmed(sidebar, 23, ' \x1b[90m↑↓ 移动 · Enter 展开 · e/c 全展/收 · ⇧←/Esc 返回\x1b[0m')
      sidebar.handleInput('\x03')
      assert.equal(sidebar.active, false)
      assert.equal(state.backs, 1)
      assert.equal(state.cancels, 0)
    } finally {
      sidebar.dispose()
    }
  }
})

test('streaming TurnProcessStore: assistant deltas merge, refresh keeps expansion and focus, new turns append below', () => {
  const store = new TurnProcessStore({ now: () => 1000 })
  store.startTurn('turn-a', '第一个问题')
  store.appendAssistantDelta('第一片 ')
  const mt = new MemoryTerminal(80, 24, false)
  const sidebar = new SidebarController(mt, new QuoteStore(), { history: [], getTurns: () => store.turns })
  sidebar.open('process')
  try {
    assert.equal(bodyPlain(sidebar)[0]?.trimEnd(), '   Turn 1 · 第一个问题')
    assert.equal(bodyPlain(sidebar)[1]?.trimEnd(), ' ▸ ▸ Assistant · 第一片')
    sidebar.handleInput('k')
    sidebar.handleInput('\r')
    assertRowTrimmed(sidebar, 3, ` ${FOCUS_MARKER}\x1b[0m▾ ${BOLD_PRIMARY}Assistant · 第一片\x1b[0m`)
    store.appendAssistantDelta('第二片')
    sidebar.refresh()
    assertRowTrimmed(sidebar, 3, ` ${FOCUS_MARKER}\x1b[0m▾ ${BOLD_PRIMARY}Assistant · 第一片 第二片\x1b[0m`)
    assertRowTrimmed(sidebar, 4, '     第一片 第二片')
    store.startTurn('turn-b', '第二个问题')
    store.appendThinkingDelta('想想')
    store.recordToolStarted({ callId: 'c1', name: 'read', argumentsJson: '{"file_path":"x.ts"}' })
    store.recordToolFinished({ callId: 'c1', name: 'read', ok: true, summary: '读完了' })
    store.appendAssistantDelta('turn-b 回答')
    sidebar.refresh()
    const rows = bodyPlain(sidebar).map((l) => l.trimEnd()).slice(0, 8)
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
  } finally {
    sidebar.dispose()
  }
})

test('width matrix 24/36/40/80/120: overlay and split lines never exceed the terminal width', () => {
  const longTurns = [makeTurn('t', [
    thinking('想', 1),
    assistant(`很长的助手回答 ${'x'.repeat(100)}`),
    tool({
      callId: 'c', name: 'edit', argumentsJson: '{"file_path":"very/long/path/to/some/file.ts"}',
      finished: true, ok: true, summary: '',
      diffs: [{ path: 'very/long/path/to/some/file.ts', oldText: 'aaaa', newText: 'bbbb' }],
    }),
  ], '问一个很长的用户问题来测试截断行为是否符合预期')]
  for (const cols of [24, 36, 40, 80, 120]) {
    const { sidebar } = makeSidebar({ turns: longTurns, cols, rows: 20 })
    sidebar.open('process')
    try {
      sidebar.handleInput('e')
      for (const line of sidebar.getScreenLines()) {
        assert.ok(
          visibleWidth(line) <= cols,
          `cols=${cols}: line width ${visibleWidth(line)} exceeds ${cols}: ${stripTerminalSequences(line)}`,
        )
      }
      if (cols === 120) {
        assert.equal(sidebar.layoutMode, 'split')
        assert.equal(plainLines(sidebar)[2]?.slice(73).trimEnd(), '   Turn 1 · 问一个很长的用户问题来测试截断行…')
      } else {
        assert.equal(sidebar.layoutMode, 'overlay')
      }
    } finally {
      sidebar.dispose()
    }
  }
})

test('narrow width 36 columns: truncation bytes with ellipsis, styled close, and wrapped diff header', () => {
  const longTurns = [makeTurn('t', [
    thinking('想', 1),
    assistant(`很长的助手回答 ${'x'.repeat(60)}`),
    tool({
      callId: 'c', name: 'edit', argumentsJson: '{"file_path":"very/long/path/to/some/file.ts"}',
      finished: true, ok: true, summary: '',
      diffs: [{ path: 'very/long/path/to/some/file.ts', oldText: 'aaaa', newText: 'bbbb' }],
    }),
  ], '问一个很长的用户问题来测试截断行为是否符合预期')]
  const { sidebar } = makeSidebar({ turns: longTurns, cols: 36, rows: 16 })
  sidebar.open('process')
  try {
    sidebar.handleInput('e')
    const expected = [
      ` \x1b[90m← 返回 (⇧←/Esc)\x1b[0m \x1b[90m│\x1b[0m \x1b[90m Quotes (0) \x1b[0m \x1b[7m${BOLD_PRIMARY} Pro\x1b[0m`,
      `\x1b[38;2;51;119;255m${'─'.repeat(36)}\x1b[0m`,
      '   \x1b[1mTurn 1\x1b[22m · \x1b[38;5;8m问一个很长的用户问题来\x1b[0m…\x1b[0m',
      '   ▾ Thought · 1ms · 想',
      '     \x1b[90m想\x1b[0m',
      '   ▾ Assistant · 很长的助手回答 xx\x1b[0m…\x1b[0m',
      '     很长的助手回答',
      '     xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      '     xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      ` ${FOCUS_MARKER}\x1b[0m▾ ${BOLD_PRIMARY}edit · very/long/path/to/some\x1b[0m…\x1b[0m`,      '     ▸',
      '     very/long/path/to/some/file.ts',
      '     +1 -1',
      '     - aaaa',
      `\x1b[90m${'─'.repeat(36)}\x1b[0m`,
      ' \x1b[90m↑↓ 移动 · Enter 展开 · e/c 全展/收\x1b[0m',
    ]
    expected.forEach((want, i) => assertRowTrimmed(sidebar, i, want))
  } finally {
    sidebar.dispose()
  }
})

test('narrow width 24 columns: compact chrome, truncated turn header and focused title', () => {
  const longTurns = [makeTurn('t', [
    thinking('想', 1),
    assistant(`很长的助手回答 ${'x'.repeat(60)}`),
  ], '问一个很长的用户问题来测试截断行为是否符合预期')]
  const { sidebar } = makeSidebar({ turns: longTurns, cols: 24, rows: 12 })
  sidebar.open('process')
  try {
    sidebar.handleInput('e')
    const expected = [
      ` \x1b[90m← ⇧←\x1b[0m \x1b[90m Quotes (0) \x1b[0m \x1b[7m${BOLD_PRIMARY} Proc\x1b[0m`,
      `\x1b[38;2;51;119;255m${'─'.repeat(24)}\x1b[0m`,
      '   \x1b[1mTurn 1\x1b[22m · \x1b[38;5;8m问一个很长\x1b[0m…\x1b[0m',
      '   ▾ Thought · 1ms · 想',
      '     \x1b[90m想\x1b[0m',
      ` ${FOCUS_MARKER}\x1b[0m▾ ${BOLD_PRIMARY}Assistant · 很长\x1b[0m…\x1b[0m`,
      '     很长的助手回答',
      '     xxxxxxxxxxxxxxxxxx',
      '     xxxxxxxxxxxxxxxxxx',
      '     xxxxxxxxxxxxxxxxxx',
      `\x1b[90m${'─'.repeat(24)}\x1b[0m`,
      ' \x1b[90m↑↓ 移动 · Enter 展开 ·\x1b[0m',
    ]
    expected.forEach((want, i) => assertRowTrimmed(sidebar, i, want))
  } finally {
    sidebar.dispose()
  }
})
