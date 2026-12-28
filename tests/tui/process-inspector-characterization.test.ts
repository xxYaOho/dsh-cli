import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../../dist/protocol/types.js'
import type { ProcessStep, ProcessTurnRecord } from '../../dist/tui/process-store.js'
import { QuoteStore } from '../../dist/tui/quote-store.js'
import { SidebarPanel } from '../../dist/tui/sidebar.js'

const DARK_BG = '\x1b[48;2;35;39;46m'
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
  const state = {
    turns,
    running: false,
    closeCalls: 0,
    renders: 0,
    cols,
    rows,
  }
  const panel = new SidebarPanel(new QuoteStore(), {
    getTurns: () => state.turns,
    isRunning: () => state.running,
    getRows: () => state.rows,
    requestRender: () => {
      state.renders += 1
    },
    onRequestClose: () => {
      state.closeCalls += 1
    },
    onRequestSend: () => {},
    onToggleZoom: () => {},
  })
  return { panel, state }
}

function openZoom(h: ReturnType<typeof makeHarness>): void {
  h.panel.open('process')
  h.panel.setZoomed(true)
  h.panel.render(h.state.cols)
}

function normalizeLine(line: string): string {
  assert.ok(line.startsWith(DARK_BG), 'zoom mode paints the drawer surface background')
  let body = line.slice(DARK_BG.length)
  if (body.endsWith('\x1b[0m')) body = body.slice(0, -4)
  body = body.split(`\x1b[0m${DARK_BG}`).join('\x1b[0m')
  return body.trimEnd()
}

function lines(h: ReturnType<typeof makeHarness>): string[] {
  return h.panel.render(h.state.cols).map(normalizeLine)
}

function plainLines(h: ReturnType<typeof makeHarness>): string[] {
  return h.panel.render(h.state.cols).map((line) => stripTerminalSequences(line))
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

function wheelEvent(wheelDelta: number): TuiMouseEvent {
  return {
    type: 'wheel',
    button: 'none',
    x: 10,
    y: 5,
    screenX: 10,
    screenY: 5,
    width: 80,
    height: 12,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta,
  }
}

test('node merging: consecutive same-turn assistant fragments merge under the first stepIndex id, while cross-turn and tool-separated fragments stay separate nodes', () => {
  const turns = [
    makeTurn('turn-a', [assistant('first part '), assistant('second part'), thinking('mid thought'), assistant('after think')]),
    makeTurn('turn-b', [assistant('b answer')]),
  ]
  const h = makeHarness(turns)
  openZoom(h)

  assert.equal(h.panel.focusedNodeId, '1:turn-b:0')
  assert.deepEqual(lines(h).slice(0, 8), [
    `${ACCENT_BOLD('Process Inspector')} ${MUTED('nodes 4/4')}${MUTED(' ○ idle')}`,
    `${ACCENT_BOLD('Turn 1')} ${MUTED('turn-a')} · completed · request`,
    `  ▸ ${ACCENT('•')} Assistant · first part second part`,
    `  ▸ ${ACCENT('●')} Thought · 1.2s · mid thought`,
    `  ▸ ${ACCENT('•')} Assistant · after think`,
    '',
    `${ACCENT_BOLD('Turn 2')} ${MUTED('turn-b')} · completed · request`,
    `${ACCENT_BOLD('›')} ▸ ${ACCENT('•')} ${BOLD('Assistant · b answer')}`,
  ])

  h.panel.handleInput('k')
  assert.equal(h.panel.focusedNodeId, '0:turn-a:3')
  h.panel.handleInput('k')
  assert.equal(h.panel.focusedNodeId, '0:turn-a:2')
  h.panel.handleInput('k')
  assert.equal(h.panel.focusedNodeId, '0:turn-a:0')
  h.panel.handleInput(' ')
  assert.equal(h.panel.expandedNodeIds.has('0:turn-a:0'), true)

  assert.deepEqual(lines(h).slice(1, 7), [
    `${ACCENT_BOLD('Turn 1')} ${MUTED('turn-a')} · completed · request`,
    `${ACCENT_BOLD('›')} ▾ ${ACCENT('•')} ${BOLD('Assistant · first part second part')}`,
    MUTED('    assistant:'),
    '    first part second part',
    `  ▸ ${ACCENT('●')} Thought · 1.2s · mid thought`,
    `  ▸ ${ACCENT('•')} Assistant · after think`,
  ])
  const mergedBodyOccurrences = plainLines(h)
    .map((line) => line.trimEnd())
    .filter((line) => line === '    first part second part')
    .length
  assert.equal(mergedBodyOccurrences, 1, 'merged body must render exactly once without repeating the first fragment')
})

test('empty-steps turn still renders its turn header with inline-cleaned userText plus a (no process nodes) line; all-empty history renders the single empty-state line', () => {
  const mixed = makeHarness([
    makeTurn('turn-x', [], '  hello   world  '),
    makeTurn('turn-y', [assistant('answer')]),
  ], 80, 12)
  openZoom(mixed)

  assert.equal(mixed.panel.focusedNodeId, '1:turn-y:0')
  assert.deepEqual(lines(mixed).slice(1, 6), [
    `${ACCENT_BOLD('Turn 1')} ${MUTED('turn-x')} · completed · hello world`,
    MUTED('  (no process nodes)'),
    '',
    `${ACCENT_BOLD('Turn 2')} ${MUTED('turn-y')} · completed · request`,
    `${ACCENT_BOLD('›')} ▸ ${ACCENT('•')} ${BOLD('Assistant · answer')}`,
  ])

  const empty = makeHarness([makeTurn('empty-1', []), makeTurn('empty-2', [])], 60, 12)
  openZoom(empty)
  assert.equal(empty.panel.focusedNodeId, undefined)
  assert.deepEqual(lines(empty).slice(0, 2), [
    `${ACCENT_BOLD('Process Inspector')} ${MUTED('nodes 0/0')}${MUTED(' ○ idle')}`,
    MUTED('暂无过程记录 · Run a turn to see process details.'),
  ])
})

test('tool three-state node rows use distinct styled state glyphs and the focused row carries the accentBold marker with a bold title', () => {
  const turns = [makeTurn('turn-t', [
    tool({ callId: 'p', name: 'bash', argumentsJson: '{"command":"sleep 1"}', finished: false, ok: false, summary: '' }),
    tool({ callId: 'f', name: 'read', argumentsJson: '{"path":"a.ts"}', finished: true, ok: false, summary: 'boom', error: 'bad' }),
    tool({ callId: 'd', name: 'glob', argumentsJson: '{"pattern":"*.ts"}', finished: true, ok: true, summary: 'ok' }),
  ])]
  const h = makeHarness(turns, 100, 20)
  openZoom(h)

  assert.equal(h.panel.focusedNodeId, '0:turn-t:2')
  assert.deepEqual(lines(h).slice(1, 5), [
    `${ACCENT_BOLD('Turn 1')} ${MUTED('turn-t')} · completed · request`,
    `  ▸ ${WARNING('◌ interrupted/pending')} bash · sleep 1`,
    `  ▸ ${ERROR_RED('✗ failed')} read · a.ts`,
    `${ACCENT_BOLD('›')} ▸ ${SUCCESS('✓ done')} ${BOLD('glob · *.ts')}`,
  ])

  h.panel.handleInput('k')
  h.panel.handleInput('k')
  assert.equal(h.panel.focusedNodeId, '0:turn-t:0')
  assert.deepEqual(lines(h).slice(1, 5), [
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
  openZoom(h)
  h.panel.handleInput(' ')

  assert.equal(h.panel.expandedNodeIds.has('0:turn-e:0'), true)
  assert.deepEqual(lines(h).slice(2, 12), [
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
  assert.deepEqual(lines(h).slice(12, 14), [
    '    - line',
    '    + new line',
  ])
  const detailBlock = plainLines(h).join('\n')
  assert.equal(detailBlock.includes('…'), false, 'diff lines must not carry ellipsis truncation')
})

test('empty thinking and assistant bodies emit a blank detail line after the label with no (empty) placeholder', () => {
  const turns = [makeTurn('turn-f', [thinking('', 500), assistant('')])]
  const h = makeHarness(turns, 60, 14)
  openZoom(h)
  h.panel.handleInput('e')

  assert.deepEqual(lines(h).slice(2, 8), [
    `  ▾ ${ACCENT('●')} Thought · 500ms`,
    MUTED('    thinking:'),
    '',
    `${ACCENT_BOLD('›')} ▾ ${ACCENT('•')} ${BOLD('Assistant')}`,
    MUTED('    assistant:'),
    '',
  ])
  assert.equal(screenText(h).includes('(empty)'), false)
})

test('invalidated focus falls back to the last node (shared drawer/zoom rule) and scroll stays clamped', () => {
  const steps = Array.from({ length: 12 }, (_, index) => thinking(`g2 think ${index}`))
  const turns = [makeTurn('turn-g2', steps)]
  const h = makeHarness(turns, 80, 8)
  openZoom(h)
  for (let index = 0; index < 3; index += 1) h.panel.handleInput('k')
  assert.equal(h.panel.focusedNodeId, '0:turn-g2:8')
  assert.equal(h.panel.scrollOffset, 7)
  h.panel.render(80)

  steps.splice(8, 4)
  h.panel.markDirty()
  h.panel.render(80)

  assert.equal(h.panel.focusedNodeId, '0:turn-g2:7')
  assert.ok(lines(h)[0]?.includes('nodes 8/8'), lines(h)[0])
  assert.equal(h.panel.scrollOffset, 3, 'scroll clamps to the new maxScroll')
})

test('toggling expansion after a manual scroll re-reveals focus (shared drawer/zoom rule); manual page scroll hides it again', () => {
  const steps = Array.from({ length: 30 }, (_, index) => thinking(`n think ${index}`))
  const turns = [makeTurn('turn-n', steps)]
  const h = makeHarness(turns, 80, 10)
  openZoom(h)
  assert.equal(h.panel.focusedNodeId, '0:turn-n:29')
  assert.equal(h.panel.scrollOffset, 23)

  h.panel.handleInput('\x1b[5~')
  h.panel.render(80)
  assert.equal(h.panel.scrollOffset, 16)

  h.panel.handleInput(' ')
  h.panel.render(80)
  assert.equal(h.panel.expandedNodeIds.has('0:turn-n:29'), true)
  assert.ok(h.panel.scrollOffset > 16, 'toggling expansion reveals the focused details again')
  assert.equal(h.panel.focusedNodeId, '0:turn-n:29')
})

test('PageUp/PageDown scroll by bodyHeight minus one and mouse wheel scrolls by three lines', () => {
  const steps = Array.from({ length: 30 }, (_, index) => thinking(`h3 think ${index}`))
  const turns = [makeTurn('turn-h3', steps)]
  const h = makeHarness(turns, 80, 12)
  openZoom(h)
  assert.equal(h.panel.scrollOffset, 21)

  h.panel.handleInput('\x1b[5~')
  assert.equal(h.panel.scrollOffset, 12)
  h.panel.handleInput('\x1b[6~')
  assert.equal(h.panel.scrollOffset, 21)

  h.panel.handleInput('\x1b[5~')
  assert.equal(h.panel.scrollOffset, 12)
  assert.deepEqual(h.panel.handleMouse(wheelEvent(3)), { handled: true, render: true })
  assert.equal(h.panel.scrollOffset, 15)
  h.panel.handleMouse(wheelEvent(3))
  assert.equal(h.panel.scrollOffset, 18)
  h.panel.handleMouse(wheelEvent(-3))
  assert.equal(h.panel.scrollOffset, 15)
})

test('close and reopen keep the expanded set (shared lifecycle), reset focus and scroll', () => {
  const turns = [makeTurn('turn-i', [thinking('t'), assistant('a')])]
  const h = makeHarness(turns)
  openZoom(h)
  h.panel.handleInput('e')
  assert.deepEqual([...h.panel.expandedNodeIds].sort(), ['0:turn-i:0', '0:turn-i:1'])

  h.panel.handleInput('\x1b')
  assert.equal(h.state.closeCalls, 1)
  h.panel.closeState()
  h.panel.open('process')
  h.panel.setZoomed(true)

  assert.deepEqual([...h.panel.expandedNodeIds].sort(), ['0:turn-i:0', '0:turn-i:1'])
  assert.equal(h.panel.focusedNodeId, '0:turn-i:1')
  assert.equal(h.panel.scrollOffset, 0)
  assert.equal(h.panel.active, true)
})

test('ctrl+c is left to the main screen: the zoomed panel neither closes nor cancels', () => {
  const h = makeHarness([makeTurn('turn-j', [assistant('ans')])], 60, 12)
  h.state.running = true
  openZoom(h)
  h.panel.handleInput('\x03')
  assert.equal(h.panel.active, true)
  assert.equal(h.state.closeCalls, 0)
})

test('Esc and Shift+Left request close; q and Ctrl+T are unbound', () => {
  for (const key of ['\x1b', '\x1b[1;2D']) {
    const h = makeHarness([makeTurn('turn-k', [assistant('ans')])], 60, 12)
    openZoom(h)
    h.panel.handleInput(key)
    assert.equal(h.state.closeCalls, 1, JSON.stringify(key))
    assert.equal(h.panel.active, true, 'the panel itself stays active until the controller closes it')
  }
  for (const key of ['q', '\x14']) {
    const h = makeHarness([makeTurn('turn-k', [assistant('ans')])], 60, 12)
    openZoom(h)
    h.panel.handleInput(key)
    assert.equal(h.state.closeCalls, 0, JSON.stringify(key))
    assert.equal(h.panel.active, true, JSON.stringify(key))
  }
})

test('Enter toggles expansion and thinking titles keep heading extraction with formatted durations', () => {
  const turns = [makeTurn('turn-l', [thinking('## 计划\nstep one', 1500), thinking('plain body', 10500)])]
  const h = makeHarness(turns, 80, 12)
  openZoom(h)

  assert.equal(h.panel.focusedNodeId, '0:turn-l:1')
  assert.deepEqual(lines(h).slice(1, 5), [
    `${ACCENT_BOLD('Turn 1')} ${MUTED('turn-l')} · completed · request`,
    `  ▸ ${ACCENT('●')} Thought · 1.5s · 计划`,
    `${ACCENT_BOLD('›')} ▸ ${ACCENT('●')} ${BOLD('Thought · 11s · plain body')}`,
    '',
  ])

  h.panel.handleInput('k')
  h.panel.handleInput('\r')
  assert.equal(h.panel.expandedNodeIds.has('0:turn-l:0'), true)
  assert.deepEqual(lines(h).slice(2, 7), [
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
    openZoom(h)
    h.panel.handleInput('e')
    assertWidths(h, width)
  }
})
