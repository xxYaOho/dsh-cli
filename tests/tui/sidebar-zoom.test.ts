import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../../dist/protocol/types.js'
import type { ProcessStep, ProcessTurnRecord } from '../../dist/tui/process-store.js'
import { SidebarPanel } from '../../dist/tui/sidebar.js'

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
  return { turnId, userText, status: 'completed', startedAt: 0, endedAt: 1000, steps }
}

function makeHarness(turns: ProcessTurnRecord[] = [], cols = 100, rows = 30) {
  const state = { turns, running: false, closeCalls: 0, cols, rows }
  const panel = new SidebarPanel({
    locale: 'en',
    getTurns: () => state.turns,
    isRunning: () => state.running,
    getRows: () => state.rows,
    requestRender: () => {},
    onRequestClose: () => {
      state.closeCalls += 1
    },
    onToggleZoom: () => {},
  })
  panel.open()
  panel.setZoomed(true)
  return { panel, state }
}

function plainLines(h: ReturnType<typeof makeHarness>): string[] {
  return h.panel.render(h.state.cols).map((line) => stripTerminalSequences(line).trimEnd())
}

function screenText(h: ReturnType<typeof makeHarness>): string {
  return plainLines(h).join('\n')
}

function assertWidths(h: ReturnType<typeof makeHarness>, width: number): void {
  for (const line of h.panel.render(width)) {
    assert.ok(
      visibleWidth(line) <= width,
      `line width ${visibleWidth(line)} > ${width}: ${stripTerminalSequences(line)}`,
    )
  }
}

function wheelEvent(wheelDelta: number, y = 10): TuiMouseEvent {
  return {
    type: 'wheel',
    button: 'none',
    x: 20,
    y,
    screenX: 20,
    screenY: y,
    width: 120,
    height: 24,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta,
  }
}

test('zoomed process renders full terminal height (rows, not rows-1)', () => {
  const h = makeHarness([makeTurn('turn-a', [assistant('answer')])], 80, 12)
  const lines = h.panel.render(80)
  assert.equal(lines.length, 12, 'zoom covers every row including the status row')
  const header = stripTerminalSequences(lines[1] ?? '')
  assert.ok(header.includes('Process') && header.includes('nodes 1/1'), header)
  assert.ok(stripTerminalSequences(lines.at(-1) ?? '').includes('f drawer'))
})

test('empty process history renders a concise empty state and late turns appear after markDirty', () => {
  const h = makeHarness([], 60, 12)
  const text = screenText(h)
  assert.ok(text.includes('Process') && text.includes('nodes 0/0'))
  assert.ok(text.includes('No process activity yet'))
  assert.equal(h.panel.focusedNodeId, undefined)
  assertWidths(h, 60)

  h.state.turns.push(makeTurn('late-turn', [thinking('late node'), assistant('late answer')]))
  h.panel.markDirty()
  h.panel.render(60)
  assert.equal(h.panel.focusedNodeId, '0:late-turn:1')
  assert.ok(screenText(h).includes('late answer'))
})

test('keyboard navigation and Space expansion follow the process tree without consuming Enter or e/c', () => {
  const turns = [makeTurn('turn-a', [
    thinking('THINK_DETAIL'),
    tool({ callId: 'call-a', name: 'read', argumentsJson: '{"path":"a.ts"}', finished: true, ok: true, summary: 'SUMMARY_DETAIL' }),
    assistant('ASSISTANT_DETAIL'),
  ])]
  const h = makeHarness(turns, 80, 30)
  assert.equal(h.panel.focusedNodeId, '0:turn-a:2')

  h.panel.handleInput('k')
  assert.equal(h.panel.focusedNodeId, '0:turn-a:1')
  h.panel.handleInput(' ')
  assert.equal(h.panel.expandedNodeIds.has('0:turn-a:1'), true)
  assert.ok(screenText(h).includes('SUMMARY_DETAIL'))
  h.panel.handleInput(' ')
  assert.equal(h.panel.expandedNodeIds.has('0:turn-a:1'), false)
  // Enter, e, and c must not toggle or bulk-expand nodes.
  h.panel.handleInput('\r')
  assert.equal(h.panel.expandedNodeIds.size, 0)
  h.panel.handleInput('e')
  assert.equal(h.panel.expandedNodeIds.size, 0)
  h.panel.handleInput(' ')
  assert.equal(h.panel.expandedNodeIds.has('0:turn-a:1'), true)
  h.panel.handleInput('c')
  assert.equal(h.panel.expandedNodeIds.has('0:turn-a:1'), true)

  h.panel.handleInput('\x1b[A')
  assert.equal(h.panel.focusedNodeId, '0:turn-a:0')
  h.panel.handleInput(' ')
  assert.ok(screenText(h).includes('THINK_DETAIL'))
  h.panel.handleInput('j')
  assert.equal(h.panel.focusedNodeId, '0:turn-a:1')
  h.panel.handleInput('\x1b[B')
  assert.equal(h.panel.focusedNodeId, '0:turn-a:2')
  h.panel.handleInput(' ')
  assert.ok(screenText(h).includes('ASSISTANT_DETAIL'))
  h.panel.handleInput('\x1b[B')
  assert.equal(h.panel.focusedNodeId, '0:turn-a:2')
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
  // Expand all 4 nodes individually via Space.
  for (let i = 0; i < 4; i += 1) {
    h.panel.handleInput(' ')
    h.panel.handleInput('k')
  }
  const text = screenText(h)

  assert.ok(text.includes('THINK_LINE_1'))
  assert.ok(text.includes('思考第二行🚀'))
  assert.ok(text.includes('argumentsJson:'))
  assert.ok(text.includes('sleep 中文🚀'))
  assert.ok(text.includes('(not recorded)'))
  assert.ok(text.includes('SUMMARY_LINE_1'))
  assert.ok(text.includes('SUMMARY_LINE_2'))
  assert.ok(text.includes('ERROR_FULL_TEXT'))
  assert.ok(text.includes('ASSISTANT_FULL_CONTINUED'))
  assert.ok(text.includes('interrupted/pending'))
  assert.ok(text.includes('failed'))

  const lines = plainLines(h)
  const pendingHeader = lines.find((line) => line.includes('bash'))
  const failedHeader = lines.find((line) => line.includes('read'))
  assert.ok(pendingHeader?.includes('interrupted/pending'))
  assert.equal(pendingHeader?.includes('failed'), false)
  assert.ok(failedHeader?.includes('✕ failed'))
  assert.equal(failedHeader?.includes('interrupted/pending'), false)
  assert.equal(lines.filter((line) => line.includes('Assistant')).length, 1)
  assertWidths(h, 100)

  h.state.cols = 20
  assertWidths(h, 20)
})

test('full diff over 150 lines remains reachable without truncation; wheel and page scrolling work', () => {
  const newText = Array.from({ length: 170 }, (_, index) => `line ${String(index).padStart(3, '0')} 中文🚀`).join('\n')
  const turns = [makeTurn('diff-turn', [tool({
    callId: 'diff-call',
    name: 'edit',
    argumentsJson: '{"path":"src/完整补丁.ts"}',
    finished: true,
    ok: true,
    summary: 'applied',
    diffs: [{ path: 'src/完整补丁.ts', oldText: null as unknown as string, newText }],
  })])]
  const h = makeHarness(turns, 120, 24)
  h.panel.handleInput(' ')
  h.panel.render(120)

  assert.equal(h.panel.scrollOffset, 0)
  h.panel.handleMouse(wheelEvent(3))
  assert.equal(h.panel.scrollOffset, 3)
  h.panel.handleMouse(wheelEvent(-3))
  assert.equal(h.panel.scrollOffset, 0)

  const snapshots: string[] = []
  for (let page = 0; page < 20; page += 1) {
    snapshots.push(screenText(h))
    h.panel.handleInput('\x1b[6~')
    h.panel.render(120)
  }
  snapshots.push(screenText(h))
  const combined = snapshots.join('\n')
  assert.ok(combined.includes('+ line 169 中文🚀'))
  assert.equal(combined.includes('省略'), false)
  assert.ok(h.panel.scrollOffset > 0)
  const bottomScroll = h.panel.scrollOffset
  h.panel.handleInput('\x1b[5~')
  h.panel.render(120)
  assert.ok(h.panel.scrollOffset < bottomScroll)
  assertWidths(h, 120)
})

test('markDirty preserves focus, expansion and scroll while adding background content', () => {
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
  h.panel.handleInput(' ')
  h.panel.render(80)
  const focused = h.panel.focusedNodeId
  const scroll = h.panel.scrollOffset
  assert.ok(focused !== undefined)
  assert.ok(scroll > 0)
  assert.ok(h.panel.expandedNodeIds.has(focused))

  const liveTool = steps.at(-1)
  assert.ok(liveTool?.kind === 'tool')
  if (liveTool.kind === 'tool') liveTool.tool.summary = 'NEW_BACKGROUND_SUMMARY'
  h.state.turns.push(makeTurn('new-turn', [assistant('NEW_TURN_ANSWER')]))
  h.panel.markDirty()
  h.panel.render(80)

  assert.equal(h.panel.focusedNodeId, focused)
  assert.equal(h.panel.scrollOffset, scroll)
  assert.equal(h.panel.expandedNodeIds.has(focused), true)
  const snapshots: string[] = []
  for (let page = 0; page < 5; page += 1) {
    snapshots.push(screenText(h))
    h.panel.handleInput('\x1b[6~')
    h.panel.render(80)
  }
  assert.ok(snapshots.join('\n').includes('NEW_BACKGROUND_SUMMARY'))
  assertWidths(h, 80)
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
  h.panel.handleInput(' ')
  const text = screenText(h)
  assert.equal(text.includes('\x1b[2J'), false)
  assert.ok(text.includes('safe'))
  assert.ok(h.panel.render(80).every((line) => !stripTerminalSequences(line).includes('\n')))
  assertWidths(h, 80)
})

test('Kitty key release sequences are ignored by the panel input handler', () => {
  const h = makeHarness([makeTurn('kitty-release', [thinking('thought body')], 'answer')], 80, 20)
  const before = screenText(h)
  h.panel.handleInput('\x1b[116;5:3u')
  assert.equal(h.state.closeCalls, 0)
  h.panel.handleInput(' ')
  assert.equal(h.panel.expandedNodeIds.size, 1)
  h.panel.handleInput('\x1b[32;1:3u')
  assert.equal(h.panel.expandedNodeIds.size, 1)
  h.panel.handleInput('\x1b[99;5:3u')
  assert.equal(h.panel.active, true)
  assert.ok(before.includes('Process') && before.includes('nodes 1/1'))
})
