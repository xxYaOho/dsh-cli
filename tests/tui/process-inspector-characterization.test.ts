import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../../dist/protocol/types.js'
import type { ProcessStep, ProcessTurnRecord } from '../../dist/tui/process-store.js'
import { ProcessInspectorController } from '../../dist/tui/process-inspector.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const MUTED = (s: string) => `\x1b[38;5;8m${s}\x1b[39m`
const ACCENT = (s: string) => `\x1b[38;5;6m${s}\x1b[39m`
const ACCENT_BOLD = (s: string) => `\x1b[38;5;6m\x1b[1m${s}\x1b[22m\x1b[39m`
const BOLD = (s: string) => `\x1b[1m${s}\x1b[22m`
const WARNING = (s: string) => `\x1b[38;5;3m${s}\x1b[39m`
const ERROR_RED = (s: string) => `\x1b[38;5;1m${s}\x1b[39m`
const SUCCESS = (s: string) => `\x1b[38;5;2m${s}\x1b[39m`

function thinking(text: string, durationMs = 1200): ProcessStep {
  return { kind: 'thinking', text, durationMs }
}

function tool(value: HistoryToolEntry): ProcessStep {
  return { kind: 'tool', tool: value, durationMs: 25 }
}

function assistant(text: string): ProcessStep {
  return { kind: 'assistant', text }
}

function makeTurn(turnId: string, steps: ProcessStep[], userText = 'request', status: ProcessTurnRecord['status'] = 'completed'): ProcessTurnRecord {
  return {
    turnId,
    userText,
    status,
    startedAt: 0,
    endedAt: 1000,
    steps,
  }
}

function makeHarness(turns: ProcessTurnRecord[] = [], cols = 100, rows = 30) {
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
  })
  return { mt, state, controller }
}

function lines(controller: ProcessInspectorController): readonly string[] {
  return controller.getScreenLines()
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

test('node merging: consecutive same-turn assistant fragments merge under the first stepIndex id, while cross-turn and tool-separated fragments stay separate nodes', () => {
  const turns = [
    makeTurn('turn-a', [assistant('first part '), assistant('second part'), thinking('mid thought'), assistant('after think')]),
    makeTurn('turn-b', [assistant('b answer')]),
  ]
  const h = makeHarness(turns)
  h.controller.open()

  assert.equal(h.controller.focusedNodeId, '1:turn-b:0')
  assert.deepEqual(lines(h.controller).slice(0, 8), [
    `${ACCENT_BOLD('Process Inspector')} ${MUTED('nodes 4/4')}${MUTED(' ○ idle')}`,
    `${ACCENT_BOLD('Turn 1')} ${MUTED('turn-a')} · completed · request`,
    `  ▸ ${ACCENT('•')} Assistant · first part second part`,
    `  ▸ ${ACCENT('●')} Thought · 1.2s · mid thought`,
    `  ▸ ${ACCENT('•')} Assistant · after think`,
    '',
    `${ACCENT_BOLD('Turn 2')} ${MUTED('turn-b')} · completed · request`,
    `${ACCENT_BOLD('›')} ▸ ${ACCENT('•')} ${BOLD('Assistant · b answer')}`,
  ])

  h.controller.handleInput('k')
  assert.equal(h.controller.focusedNodeId, '0:turn-a:3')
  h.controller.handleInput('k')
  assert.equal(h.controller.focusedNodeId, '0:turn-a:2')
  h.controller.handleInput('k')
  assert.equal(h.controller.focusedNodeId, '0:turn-a:0')
  h.controller.handleInput(' ')
  assert.equal(h.controller.expandedNodeIds.has('0:turn-a:0'), true)

  assert.deepEqual(lines(h.controller).slice(1, 7), [
    `${ACCENT_BOLD('Turn 1')} ${MUTED('turn-a')} · completed · request`,
    `${ACCENT_BOLD('›')} ▾ ${ACCENT('•')} ${BOLD('Assistant · first part second part')}`,
    MUTED('    assistant:'),
    '    first part second part',
    `  ▸ ${ACCENT('●')} Thought · 1.2s · mid thought`,
    `  ▸ ${ACCENT('•')} Assistant · after think`,
  ])
  const mergedBodyOccurrences = plainLines(h.controller)
    .filter((line) => line === '    first part second part')
    .length
  assert.equal(mergedBodyOccurrences, 1, 'merged body must render exactly once without repeating the first fragment')
})

test('empty-steps turn still renders its turn header with inline-cleaned userText plus a (no process nodes) line; all-empty history renders the single empty-state line', () => {
  const mixed = makeHarness([
    makeTurn('turn-x', [], '  hello   world  '),
    makeTurn('turn-y', [assistant('answer')]),
  ], 80, 12)
  mixed.controller.open()

  assert.equal(mixed.controller.focusedNodeId, '1:turn-y:0')
  assert.deepEqual(lines(mixed.controller).slice(1, 6), [
    `${ACCENT_BOLD('Turn 1')} ${MUTED('turn-x')} · completed · hello world`,
    MUTED('  (no process nodes)'),
    '',
    `${ACCENT_BOLD('Turn 2')} ${MUTED('turn-y')} · completed · request`,
    `${ACCENT_BOLD('›')} ▸ ${ACCENT('•')} ${BOLD('Assistant · answer')}`,
  ])

  const empty = makeHarness([makeTurn('empty-1', []), makeTurn('empty-2', [])], 60, 12)
  empty.controller.open()
  assert.equal(empty.controller.focusedNodeId, undefined)
  assert.deepEqual(lines(empty.controller).slice(0, 2), [
    `${ACCENT_BOLD('Process Inspector')} ${MUTED('nodes 0/0')}${MUTED(' ○ idle')}`,
    MUTED('暂无过程记录 · Run a turn, then press Ctrl+T again.'),
  ])
})

test('tool three-state node rows use distinct styled state glyphs and the focused row carries the accentBold marker with a bold title', () => {
  const turns = [makeTurn('turn-t', [
    tool({ callId: 'p', name: 'bash', argumentsJson: '{"command":"sleep 1"}', finished: false, ok: false, summary: '' }),
    tool({ callId: 'f', name: 'read', argumentsJson: '{"path":"a.ts"}', finished: true, ok: false, summary: 'boom', error: 'bad' }),
    tool({ callId: 'd', name: 'glob', argumentsJson: '{"pattern":"*.ts"}', finished: true, ok: true, summary: 'ok' }),
  ])]
  const h = makeHarness(turns, 100, 20)
  h.controller.open()

  assert.equal(h.controller.focusedNodeId, '0:turn-t:2')
  assert.deepEqual(lines(h.controller).slice(1, 5), [
    `${ACCENT_BOLD('Turn 1')} ${MUTED('turn-t')} · completed · request`,
    `  ▸ ${WARNING('◌ interrupted/pending')} bash · sleep 1`,
    `  ▸ ${ERROR_RED('✗ failed')} read · a.ts`,
    `${ACCENT_BOLD('›')} ▸ ${SUCCESS('✓ done')} ${BOLD('glob · *.ts')}`,
  ])

  h.controller.handleInput('k')
  h.controller.handleInput('k')
  assert.equal(h.controller.focusedNodeId, '0:turn-t:0')
  assert.deepEqual(lines(h.controller).slice(1, 5), [
    `${ACCENT_BOLD('Turn 1')} ${MUTED('turn-t')} · completed · request`,
    `${ACCENT_BOLD('›')} ▸ ${WARNING('◌ interrupted/pending')} ${BOLD('bash · sleep 1')}`,
    `  ▸ ${ERROR_RED('✗ failed')} read · a.ts`,
    `  ▸ ${SUCCESS('✓ done')} glob · *.ts`,
  ])
})

test('expanded tool details keep field order with status, argumentsJson, summary, error and diff labels plus their empty-string placeholder rules', () => {
  const turns = [makeTurn('turn-e', [
    tool({
      callId: 'x',
      name: 'edit',
      argumentsJson: '',
      finished: true,
      ok: true,
      summary: '',
      error: '',
      diffs: [{ path: 'src/a.ts', oldText: 'old\nline', newText: 'old\nnew line' }],
    }),
  ])]
  const h = makeHarness(turns, 80, 24)
  h.controller.open()
  h.controller.handleInput(' ')

  assert.equal(h.controller.expandedNodeIds.has('0:turn-e:0'), true)
  assert.deepEqual(lines(h.controller).slice(2, 12), [
    `${ACCENT_BOLD('›')} ▾ ${SUCCESS('✓ done')} ${BOLD('edit')}`,
    `${MUTED('    status:')} ${SUCCESS('✓ done')}`,
    MUTED('    argumentsJson:'),
    '    (未记录)',
    MUTED('    summary:'),
    '    (empty)',
    MUTED('    error:'),
    '    (empty)',
    MUTED('    diff:'),
    '    ▸ src/a.ts  +1 -1',
  ])
  assert.deepEqual(lines(h.controller).slice(12, 14), [
    '    - line',
    '    + new line',
  ])
  const detailBlock = plainLines(h.controller).join('\n')
  assert.equal(detailBlock.includes('…'), false, 'diff lines must not carry ellipsis truncation')
})

test('empty thinking and assistant bodies emit one exact four-space raw line after the label with no (empty) placeholder', () => {
  const turns = [makeTurn('turn-f', [thinking('', 500), assistant('')])]
  const h = makeHarness(turns, 60, 14)
  h.controller.open()
  h.controller.handleInput('e')

  assert.deepEqual(lines(h.controller).slice(2, 8), [
    `  ▾ ${ACCENT('●')} Thought · 500ms`,
    MUTED('    thinking:'),
    '    ',
    `${ACCENT_BOLD('›')} ▾ ${ACCENT('•')} ${BOLD('Assistant')}`,
    MUTED('    assistant:'),
    '    ',
  ])
  assert.ok(lines(h.controller).includes('    '))
  assert.equal(screenText(h.controller).includes('(empty)'), false)
})

test('invalidated focus recovers by clamping previousFocusIndex to the same list position instead of jumping to the last node', () => {
  const steps = Array.from({ length: 6 }, (_, index) => thinking(`g3 think ${index}`))
  const turns = [makeTurn('turn-g3', steps)]
  const h = makeHarness(turns, 80, 8)
  h.controller.open()
  for (let index = 0; index < 4; index += 1) h.controller.handleInput('k')
  assert.equal(h.controller.focusedNodeId, '0:turn-g3:1')
  assert.equal(h.controller.scrollOffset, 1)

  steps.splice(1, 1)
  h.controller.refresh()

  assert.equal(h.controller.focusedNodeId, '0:turn-g3:1')
  assert.notEqual(h.controller.focusedNodeId, '0:turn-g3:4', 'focus must not fall back to the last node id')
  assert.equal(h.controller.scrollOffset, 0)
  assert.deepEqual(lines(h.controller).slice(1, 5), [
    `${ACCENT_BOLD('Turn 1')} ${MUTED('turn-g3')} · completed · request`,
    `  ▸ ${ACCENT('●')} Thought · 1.2s · g3 think 0`,
    `${ACCENT_BOLD('›')} ▸ ${ACCENT('●')} ${BOLD('Thought · 1.2s · g3 think 2')}`,
    `  ▸ ${ACCENT('●')} Thought · 1.2s · g3 think 3`,
  ])
})

test('invalidated focus near the end clamps within the shrunken list and scroll clamps to the new maxScroll', () => {
  const steps = Array.from({ length: 12 }, (_, index) => thinking(`g2 think ${index}`))
  const turns = [makeTurn('turn-g2', steps)]
  const h = makeHarness(turns, 80, 8)
  h.controller.open()
  for (let index = 0; index < 3; index += 1) h.controller.handleInput('k')
  assert.equal(h.controller.focusedNodeId, '0:turn-g2:8')
  assert.equal(h.controller.scrollOffset, 7)

  steps.splice(8, 1)
  h.controller.refresh()

  assert.equal(h.controller.focusedNodeId, '0:turn-g2:8')
  assert.notEqual(h.controller.focusedNodeId, '0:turn-g2:11')
  assert.equal(h.controller.scrollOffset, 6)
  assert.deepEqual(lines(h.controller).slice(0, 5), [
    `${ACCENT_BOLD('Process Inspector')} ${MUTED('nodes 9/11')}${MUTED(' ○ idle')}`,
    `  ▸ ${ACCENT('●')} Thought · 1.2s · g2 think 5`,
    `  ▸ ${ACCENT('●')} Thought · 1.2s · g2 think 6`,
    `  ▸ ${ACCENT('●')} Thought · 1.2s · g2 think 7`,
    `${ACCENT_BOLD('›')} ▸ ${ACCENT('●')} ${BOLD('Thought · 1.2s · g2 think 9')}`,
  ])
})

test('toggling expansion after a manual scroll does not reveal focus again, while moving focus does', () => {
  const steps = Array.from({ length: 30 }, (_, index) => thinking(`n think ${index}`))
  const turns = [makeTurn('turn-n', steps)]
  const h = makeHarness(turns, 80, 10)
  h.controller.open()
  assert.equal(h.controller.focusedNodeId, '0:turn-n:29')
  assert.equal(h.controller.scrollOffset, 23)

  h.controller.handleInput('\x1b[5~')
  assert.equal(h.controller.scrollOffset, 16)

  h.controller.handleInput(' ')
  assert.equal(h.controller.expandedNodeIds.has('0:turn-n:29'), true)
  assert.equal(h.controller.scrollOffset, 16, 'toggle must not scroll back to the focused node')
  assert.equal(h.controller.focusedNodeId, '0:turn-n:29')

  h.controller.handleInput('j')
  assert.equal(h.controller.scrollOffset, 23, 'moveFocus must reveal the focused node again')
})

test('PageUp/PageDown scroll by bodyHeight minus one and SGR mouse wheel scrolls by three lines', () => {
  const steps = Array.from({ length: 30 }, (_, index) => thinking(`h3 think ${index}`))
  const turns = [makeTurn('turn-h3', steps)]
  const h = makeHarness(turns, 80, 12)
  h.controller.open()
  assert.equal(h.controller.scrollOffset, 21)

  h.controller.handleInput('\x1b[5~')
  assert.equal(h.controller.scrollOffset, 12)
  h.controller.handleInput('\x1b[6~')
  assert.equal(h.controller.scrollOffset, 21)

  h.controller.handleInput('\x1b[5~')
  assert.equal(h.controller.scrollOffset, 12)
  h.controller.handleInput('\x1b[<65;10;5M')
  assert.equal(h.controller.scrollOffset, 15)
  h.controller.handleInput('\x1b[<65;10;5M')
  assert.equal(h.controller.scrollOffset, 18)
  h.controller.handleInput('\x1b[<64;10;5M')
  assert.equal(h.controller.scrollOffset, 15)
})

test('open() clears the expanded set and resets scroll even after a previous session expanded nodes', () => {
  const turns = [makeTurn('turn-i', [thinking('t'), assistant('a')])]
  const h = makeHarness(turns)
  h.controller.open()
  h.controller.handleInput('e')
  assert.deepEqual([...h.controller.expandedNodeIds].sort(), ['0:turn-i:0', '0:turn-i:1'])

  h.controller.close()
  assert.equal(h.state.closeCalls, 1)
  h.controller.open()

  assert.deepEqual([...h.controller.expandedNodeIds], [])
  assert.equal(h.controller.focusedNodeId, '0:turn-i:1')
  assert.equal(h.controller.scrollOffset, 0)
  assert.equal(h.controller.active, true)
})

test('Ctrl+C cancels a running turn and closes an idle inspector', () => {
  const h = makeHarness([makeTurn('turn-j', [assistant('ans')])], 60, 12)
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
  assert.equal(h.mt.stopped, true)
})

test('q, Esc and Ctrl+T each close the inspector', () => {
  for (const key of ['\x1b', '\x14', 'q']) {
    const h = makeHarness([makeTurn('turn-k', [assistant('ans')])], 60, 12)
    h.controller.open()
    h.controller.handleInput(key)
    assert.equal(h.controller.active, false, JSON.stringify(key))
    assert.equal(h.state.closeCalls, 1, JSON.stringify(key))
    assert.equal(h.mt.stopped, true, JSON.stringify(key))
  }
})

test('Enter toggles expansion and thinking titles keep heading extraction with formatted durations', () => {
  const turns = [makeTurn('turn-l', [thinking('## 计划\nstep one', 1500), thinking('plain body', 10500)])]
  const h = makeHarness(turns, 80, 12)
  h.controller.open()

  assert.equal(h.controller.focusedNodeId, '0:turn-l:1')
  assert.deepEqual(lines(h.controller).slice(1, 5), [
    `${ACCENT_BOLD('Turn 1')} ${MUTED('turn-l')} · completed · request`,
    `  ▸ ${ACCENT('●')} Thought · 1.5s · 计划`,
    `${ACCENT_BOLD('›')} ▸ ${ACCENT('●')} ${BOLD('Thought · 11s · plain body')}`,
    '',
  ])

  h.controller.handleInput('k')
  h.controller.handleInput('\r')
  assert.equal(h.controller.expandedNodeIds.has('0:turn-l:0'), true)
  assert.deepEqual(lines(h.controller).slice(2, 7), [
    `${ACCENT_BOLD('›')} ▾ ${ACCENT('●')} ${BOLD('Thought · 1.5s · 计划')}`,
    MUTED('    thinking:'),
    '    ## 计划',
    '    step one',
    `  ▸ ${ACCENT('●')} Thought · 11s · plain body`,
  ])
})

test('20/40/80/120 column widths with CJK and emoji content never exceed terminal columns', () => {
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
  }
})
