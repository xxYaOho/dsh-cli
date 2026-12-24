import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../../dist/protocol/types.js'
import type { ProcessStep, ProcessTurnRecord } from '../../dist/tui/process-store.js'
import { ProcessInspectorController } from '../../dist/tui/process-inspector.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const ENTER_SEQ = '\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h'
const LEAVE_SEQ = '\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l'

function thinking(text: string, durationMs = 1200): ProcessStep {
  return { kind: 'thinking', text, durationMs }
}

function tool(value: HistoryToolEntry): ProcessStep {
  return { kind: 'tool', tool: value, durationMs: 25 }
}

function assistant(text: string): ProcessStep {
  return { kind: 'assistant', text }
}

function makeTurn(turnId: string, steps: ProcessStep[], userText = 'request'): ProcessTurnRecord {
  return {
    turnId,
    userText,
    status: 'completed',
    startedAt: 0,
    endedAt: 1000,
    steps,
  }
}

function makeHarness(turns: ProcessTurnRecord[] = [], cols = 100, rows = 30, manageAltScreen?: boolean) {
  const mt = new MemoryTerminal(cols, rows, false)
  const state = {
    turns,
    running: false,
    cancelCalls: 0,
    closeCalls: 0,
  }
  const controller = new ProcessInspectorController(mt, {
    getTurns: () => state.turns,
    isRunning: () => state.running,
    onCancelTurn: () => {
      state.cancelCalls += 1
    },
    onClose: () => {
      state.closeCalls += 1
    },
    ...(manageAltScreen === undefined ? {} : { manageAltScreen }),
  })
  return { mt, state, controller }
}

function assertSharedAltScreenFrames(output: string, rows: number, minFrames: number): void {
  assert.equal(output.includes('\x1b[?1049h'), false, 'must not enter AltScreen')
  assert.equal(output.includes('\x1b[?1049l'), false, 'must not leave AltScreen')
  assert.equal(output.includes('\x1b[2J'), false, 'must not emit clear2J')
  const frames = [...output.matchAll(/\x1b\[\?2026h([\s\S]*?)\x1b\[\?2026l/g)].map((m) => m[1] ?? '')
  assert.ok(frames.length >= minFrames, `expected >= ${minFrames} DEC 2026 frames, got ${frames.length}`)
  assert.equal(countOccurrences(output, '\x1b[?2026h'), countOccurrences(output, '\x1b[?2026l'))
  for (const frame of frames) {
    for (let row = 1; row <= rows; row += 1) {
      assert.ok(frame.includes(`\x1b[${row};1H\x1b[2K`), `frame missing overwrite for row ${row}`)
    }
  }
}

function plainLines(controller: ProcessInspectorController): string[] {
  return controller.getScreenLines().map((line) => stripTerminalSequences(line))
}

function screenText(controller: ProcessInspectorController): string {
  return plainLines(controller).join('\n')
}

function assertWidths(controller: ProcessInspectorController, width: number): void {
  for (const line of controller.getScreenLines()) {
    assert.ok(
      visibleWidth(line) <= width,
      `line width ${visibleWidth(line)} > ${width}: ${stripTerminalSequences(line)}`,
    )
  }
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1
}

function collectThroughPages(controller: ProcessInspectorController, pages = 20): string[] {
  const snapshots = [screenText(controller)]
  for (let page = 0; page < pages; page += 1) {
    controller.handleInput('\x1b[6~')
    snapshots.push(screenText(controller))
  }
  return snapshots
}

test('open enters alternate screen, focuses latest last node, and closes with an exact idempotent restore', () => {
  const turns = [
    makeTurn('turn-a', [thinking('first')]),
    makeTurn('turn-b', [thinking('second'), assistant('latest answer')]),
  ]
  const h = makeHarness(turns)
  h.controller.open()

  assert.equal(h.mt.started, true)
  assert.equal(h.mt.writes[0], ENTER_SEQ)
  assert.equal(h.controller.active, true)
  assert.equal(h.controller.focusedNodeId, '1:turn-b:1')
  assert.ok(screenText(h.controller).includes('latest answer'))

  const writes = h.mt.writes.join('')
  assert.equal(countOccurrences(writes, '\x1b[?2026h'), countOccurrences(writes, '\x1b[?2026l'))
  assert.equal(writes.includes('\x1b[2026l'), false)

  h.controller.handleInput('q')
  assert.equal(h.controller.active, false)
  assert.equal(h.state.closeCalls, 1)
  assert.equal(h.mt.stopped, true)
  const restored = h.mt.writes.join('')
  assert.equal(countOccurrences(restored, LEAVE_SEQ), 1)

  const writeCount = h.mt.writes.length
  h.controller.close()
  h.controller.dispose()
  assert.equal(h.state.closeCalls, 1)
  assert.equal(h.mt.writes.length, writeCount)
})

test('dispose is idempotent, restores the terminal once, and does not fire onClose', () => {
  const h = makeHarness([makeTurn('turn-a', [assistant('answer')])])
  h.controller.open()
  const writesBefore = h.mt.writes.length
  h.controller.dispose()
  assert.equal(h.controller.active, false)
  assert.equal(h.mt.stopped, true)
  assert.equal(h.state.closeCalls, 0)
  assert.equal(h.mt.writes.length, writesBefore + 1)
  assert.ok(h.mt.writes.at(-1)?.includes(LEAVE_SEQ))

  const countAfterDispose = h.mt.writes.length
  h.controller.dispose()
  assert.equal(h.mt.writes.length, countAfterDispose)
})

test('manageAltScreen false shares outer AltScreen while owning full-row DEC 2026 frames, mouse and cursor cleanup', () => {
  const rows = 22
  const turns = [makeTurn('shared-turn', [thinking('shared thought'), assistant('shared answer')])]

  const closer = makeHarness(turns, 80, rows, false)
  closer.controller.open()
  assert.equal(closer.mt.started, true)
  assert.equal(closer.controller.active, true)
  closer.controller.refresh()
  const openOutput = closer.mt.writes.join('')
  assert.ok(openOutput.startsWith('\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h'), 'hides cursor and enables SGR mouse without 1049h')
  assertSharedAltScreenFrames(openOutput, rows, 2)

  closer.controller.close()
  assert.equal(closer.controller.active, false)
  assert.equal(closer.mt.stopped, true)
  assert.equal(closer.state.closeCalls, 1)
  const closeWrites = closer.mt.writes.slice(closer.mt.writes.length - 1).join('')
  assert.ok(closeWrites.includes('\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h'), 'disables mouse and shows cursor without 1049l')
  assertSharedAltScreenFrames(closer.mt.writes.join(''), rows, 2)
  const afterCloseCount = closer.mt.writes.length
  closer.controller.close()
  closer.controller.dispose()
  assert.equal(closer.mt.writes.length, afterCloseCount)
  assert.equal(closer.state.closeCalls, 1)

  const disposer = makeHarness(turns, 80, rows, false)
  disposer.controller.open()
  disposer.controller.handleInput('\x1b[<65;10;5M')
  disposer.controller.dispose()
  assert.equal(disposer.controller.active, false)
  assert.equal(disposer.mt.stopped, true)
  assert.equal(disposer.state.closeCalls, 0)
  assert.ok(disposer.mt.writes.at(-1)?.includes('\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h'))
  assertSharedAltScreenFrames(disposer.mt.writes.join(''), rows, 2)
})

test('empty process history renders a concise empty state', () => {
  const h = makeHarness([], 60, 12)
  h.controller.open()
  const text = screenText(h.controller)
  assert.ok(text.includes('Process Inspector'))
  assert.ok(text.includes('暂无过程记录'))
  assert.equal(h.controller.focusedNodeId, undefined)
  assertWidths(h.controller, 60)

  h.state.turns.push(makeTurn('late-turn', [thinking('late node'), assistant('late answer')]))
  h.controller.refresh()
  assert.equal(h.controller.focusedNodeId, '0:late-turn:1')
  assert.ok(screenText(h.controller).includes('late answer'))
})

test('keyboard navigation and single/all expansion controls follow the process tree', () => {
  const turns = [makeTurn('turn-a', [
    thinking('THINK_DETAIL'),
    tool({ callId: 'call-a', name: 'read', argumentsJson: '{"path":"a.ts"}', finished: true, ok: true, summary: 'SUMMARY_DETAIL' }),
    assistant('ASSISTANT_DETAIL'),
  ])]
  const h = makeHarness(turns, 80, 30)
  h.controller.open()
  assert.equal(h.controller.focusedNodeId, '0:turn-a:2')

  h.controller.handleInput('k')
  assert.equal(h.controller.focusedNodeId, '0:turn-a:1')
  h.controller.handleInput(' ')
  assert.equal(h.controller.expandedNodeIds.has('0:turn-a:1'), true)
  assert.ok(screenText(h.controller).includes('SUMMARY_DETAIL'))
  h.controller.handleInput(' ')
  assert.equal(h.controller.expandedNodeIds.has('0:turn-a:1'), false)
  h.controller.handleInput('\r')
  assert.equal(h.controller.expandedNodeIds.has('0:turn-a:1'), true)

  h.controller.handleInput('e')
  assert.deepEqual(h.controller.expandedNodeIds, new Set(['0:turn-a:0', '0:turn-a:1', '0:turn-a:2']))
  assert.ok(screenText(h.controller).includes('THINK_DETAIL'))
  assert.ok(screenText(h.controller).includes('ASSISTANT_DETAIL'))
  h.controller.handleInput('c')
  assert.equal(h.controller.expandedNodeIds.size, 0)

  h.controller.handleInput('\x1b[A')
  assert.equal(h.controller.focusedNodeId, '0:turn-a:0')
  h.controller.handleInput('j')
  assert.equal(h.controller.focusedNodeId, '0:turn-a:1')
  h.controller.handleInput('\x1b[B')
  assert.equal(h.controller.focusedNodeId, '0:turn-a:2')
  h.controller.handleInput('\x1b[B')
  assert.equal(h.controller.focusedNodeId, '0:turn-a:2')
})

test('expanded details keep full thinking, arguments, summary, error, assistant text and distinct pending/failed states', () => {
  const turns = [makeTurn('turn-a', [
    thinking('THINK_LINE_1\n思考第二行🚀'),
    tool({
      callId: 'call-pending',
      name: 'bash',
      argumentsJson: '{"command":"sleep 中文🚀"}',
      finished: false,
      ok: false,
      summary: '',
    }),
    tool({
      callId: 'call-failed',
      name: 'read',
      finished: true,
      ok: false,
      summary: 'SUMMARY_LINE_1\nSUMMARY_LINE_2',
      error: 'ERROR_FULL_TEXT',
    }),
    assistant('ASSISTANT_FULL_'),
    assistant('CONTINUED'),
  ])]
  const h = makeHarness(turns, 100, 60)
  h.controller.open()
  h.controller.handleInput('e')
  const text = screenText(h.controller)

  assert.ok(text.includes('THINK_LINE_1'))
  assert.ok(text.includes('思考第二行🚀'))
  assert.ok(text.includes('argumentsJson:'))
  assert.ok(text.includes('sleep 中文🚀'))
  assert.ok(text.includes('(未记录)'))
  assert.ok(text.includes('SUMMARY_LINE_1'))
  assert.ok(text.includes('SUMMARY_LINE_2'))
  assert.ok(text.includes('ERROR_FULL_TEXT'))
  assert.ok(text.includes('ASSISTANT_FULL_CONTINUED'))
  assert.ok(text.includes('interrupted/pending'))
  assert.ok(text.includes('failed'))

  const lines = plainLines(h.controller)
  const pendingHeader = lines.find((line) => line.includes('bash'))
  const failedHeader = lines.find((line) => line.includes('read'))
  assert.ok(pendingHeader?.includes('interrupted/pending'))
  assert.equal(pendingHeader?.includes('failed'), false)
  assert.ok(failedHeader?.includes('✗ failed'))
  assert.equal(failedHeader?.includes('interrupted/pending'), false)
  assert.equal(lines.filter((line) => line.includes('Assistant')).length, 1)
  assertWidths(h.controller, 100)

  h.mt.resize(20, 40)
  assertWidths(h.controller, 20)
})

test('full diff over 150 lines remains reachable without truncation and mouse/page scrolling work', () => {
  const newText = Array.from({ length: 170 }, (_, index) => `line ${String(index).padStart(3, '0')} 中文🚀`).join('\n')
  const turns = [makeTurn('diff-turn', [tool({
    callId: 'diff-call',
    name: 'edit',
    argumentsJson: '{"path":"src/完整补丁.ts"}',
    finished: true,
    ok: true,
    summary: 'applied',
    diffs: [{ path: 'src/完整补丁.ts', oldText: null, newText }],
  })])]
  const h = makeHarness(turns, 120, 24)
  h.controller.open()
  h.controller.handleInput(' ')

  assert.equal(h.controller.scrollOffset, 0)
  h.controller.handleInput('\x1b[<65;20;10M')
  assert.equal(h.controller.scrollOffset, 3)
  h.controller.handleInput('\x1b[<64;20;10M')
  assert.equal(h.controller.scrollOffset, 0)

  const snapshots = collectThroughPages(h.controller, 20)
  const combined = snapshots.join('\n')
  assert.ok(combined.includes('+ line 169 中文🚀'))
  assert.equal(combined.includes('省略'), false)
  assert.ok(h.controller.scrollOffset > 0)
  const bottomScroll = h.controller.scrollOffset
  h.controller.handleInput('\x1b[5~')
  assert.ok(h.controller.scrollOffset < bottomScroll)
  assertWidths(h.controller, 120)
})

test('refresh preserves focus, expansion and scroll while adding background content', () => {
  const steps: ProcessStep[] = Array.from({ length: 30 }, (_, index) => thinking(`prefix ${index}`))
  steps.push(tool({
    callId: 'call-live',
    name: 'bash',
    argumentsJson: '{"command":"echo ok"}',
    finished: true,
    ok: true,
    summary: 'OLD_BACKGROUND_SUMMARY',
  }))
  const turns = [makeTurn('live-turn', steps)]
  const h = makeHarness(turns, 80, 12)
  h.controller.open()
  h.controller.handleInput(' ')
  const focused = h.controller.focusedNodeId
  const scroll = h.controller.scrollOffset
  assert.ok(focused !== undefined)
  assert.ok(scroll > 0)
  assert.ok(h.controller.expandedNodeIds.has(focused))

  const liveTool = steps.at(-1)
  assert.ok(liveTool?.kind === 'tool')
  liveTool.tool.summary = 'NEW_BACKGROUND_SUMMARY'
  h.state.turns.push(makeTurn('new-turn', [assistant('NEW_TURN_ANSWER')]))
  const framesBefore = countOccurrences(h.mt.writes.join(''), '\x1b[?2026h')
  h.controller.refresh()

  assert.equal(h.controller.focusedNodeId, focused)
  assert.equal(h.controller.scrollOffset, scroll)
  assert.equal(h.controller.expandedNodeIds.has(focused), true)
  assert.equal(countOccurrences(h.mt.writes.join(''), '\x1b[?2026h'), framesBefore + 1)
  assert.ok(collectThroughPages(h.controller, 5).join('\n').includes('NEW_BACKGROUND_SUMMARY'))
  assertWidths(h.controller, 80)
})

test('Ctrl+C cancels while running and closes only when idle', () => {
  const h = makeHarness([makeTurn('turn-a', [thinking('running')])], 80, 20)
  h.state.running = true
  h.controller.open()
  h.controller.handleInput('\x03')
  assert.equal(h.state.cancelCalls, 1)
  assert.equal(h.state.closeCalls, 0)
  assert.equal(h.controller.active, true)

  h.state.running = false
  h.controller.handleInput('\x03')
  assert.equal(h.state.cancelCalls, 1)
  assert.equal(h.state.closeCalls, 1)
  assert.equal(h.controller.active, false)
})

test('Esc, Ctrl+T and q each close the inspector', () => {
  for (const key of ['\x1b', '\x14', 'q']) {
    const h = makeHarness([makeTurn('turn-a', [assistant('answer')])], 60, 12)
    h.controller.open()
    h.controller.handleInput(key)
    assert.equal(h.controller.active, false, JSON.stringify(key))
    assert.equal(h.state.closeCalls, 1, JSON.stringify(key))
    assert.equal(h.mt.stopped, true, JSON.stringify(key))
  }
})

test('20/40/80/120 widths and CJK/Emoji wrapping never exceed terminal columns', () => {
  const longToken = `LONG_${'中文🚀'.repeat(18)}_TAIL_CJK_END`
  const turns = [makeTurn('width-turn', [
    thinking('思考内容 with emoji 🚀 and English words that need wrapping'),
    tool({
      callId: 'width-call',
      name: 'bash',
      argumentsJson: JSON.stringify({ command: longToken }),
      finished: true,
      ok: true,
      summary: longToken,
    }),
    assistant(`助手回复 ${longToken}`),
  ])]

  for (const width of [20, 40, 80, 120]) {
    const h = makeHarness(turns, width, 18)
    h.controller.open()
    h.controller.handleInput('e')
    assertWidths(h.controller, width)
    if (width === 20) {
      const all = collectThroughPages(h.controller, 30).join('\n')
      assert.ok(all.includes('TAIL_CJK_END'))
    }
  }
})

test('control sequences in process content are stripped before rendering', () => {
  const h = makeHarness([makeTurn('unsafe', [tool({
    callId: 'unsafe-call',
    name: 'bash',
    argumentsJson: '{"command":"\\u001b[31mred"}',
    finished: true,
    ok: true,
    summary: 'safe \u001b[2J clear',
  })], 'first line\nsecond line')], 80, 20)
  h.controller.open()
  h.controller.handleInput(' ')
  const text = screenText(h.controller)
  assert.equal(text.includes('\x1b[2J'), false)
  assert.ok(text.includes('safe'))
  assert.ok(h.controller.getScreenLines().every((line) => !line.includes('\n')))
  assertWidths(h.controller, 80)
})

test('Kitty key release sequences are ignored so Ctrl+T and Space do not immediately toggle/close', () => {
  const h = makeHarness([makeTurn('kitty-release', [
    { kind: 'thinking', text: 'thought body', durationMs: 1200 },
  ], 'answer')], 80, 20)
  h.controller.open()
  assert.equal(h.controller.active, true)
  // Ctrl+T key release (Kitty flag 2) must not close freshly opened inspector
  h.controller.handleInput('\x1b[116;5:3u')
  assert.equal(h.controller.active, true)
  assert.equal(h.state.closeCalls, 0)
  // Space press expands, Space release must not immediately collapse it back
  h.controller.handleInput(' ')
  assert.equal(h.controller.expandedNodeIds.size, 1)
  h.controller.handleInput('\x1b[32;1:3u')
  assert.equal(h.controller.expandedNodeIds.size, 1)
  // Ctrl+C release while idle must not close
  h.controller.handleInput('\x1b[99;5:3u')
  assert.equal(h.controller.active, true)
  h.controller.dispose()
})
