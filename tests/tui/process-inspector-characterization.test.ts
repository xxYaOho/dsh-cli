import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../../dist/protocol/types.js'
import type { ProcessStep, ProcessTurnRecord } from '../../dist/tui/process-store.js'
import { SidebarPanel } from '../../dist/tui/sidebar.js'
import { drawerSelectionBgAnsi } from '../../dist/tui/theme.js'

const BG_DEFAULT = '\x1b[49m'
const DARK_SEL_BG = drawerSelectionBgAnsi('dark')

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
  const panel = new SidebarPanel({
    locale: 'en',
    getTurns: () => state.turns,
    isRunning: () => state.running,
    getRows: () => state.rows,
    getCols: () => state.cols,
    requestRender: () => {
      state.renders += 1
    },
    onRequestClose: () => {
      state.closeCalls += 1
    },
    onToggleZoom: () => {},
  })
  return { panel, state }
}

function openZoom(h: ReturnType<typeof makeHarness>): void {
  h.panel.open()
  h.panel.setZoomed(true)
  h.panel.render(h.state.cols)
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
  const raw = h.panel.render(h.state.cols)
  for (const line of raw) {
    assert.ok(line.startsWith(BG_DEFAULT), 'zoom mode uses terminal-native default background')
  }
  const plain = plainLines(h)
  assert.ok(plain[1]?.includes('Process 4') && plain[1]?.includes('nodes 4/4'), plain[1])
  assert.ok(plain[2]?.includes('━━━━━━━━━─'), plain[2])
  assert.ok(plain[4]?.includes('Turn 1 · turn-a · completed · request'), plain[4])
  assert.ok(plain[5]?.includes('· Assistant · first part second part'), plain[5])
  assert.ok(plain[6]?.includes('○ Thought · 1.2s · mid thought'), plain[6])
  assert.ok(plain[7]?.includes('· Assistant · after think'), plain[7])
  assert.ok(plain[9]?.includes('Turn 2 · turn-b · completed · request'), plain[9])
  assert.ok(plain[10]?.includes('› · Assistant · b answer'), plain[10])
  assert.ok(raw[10]?.includes(DARK_SEL_BG), 'focused zoom row carries neutral blend selection background')

  h.panel.handleInput('k')
  assert.equal(h.panel.focusedNodeId, '0:turn-a:3')
  h.panel.handleInput('k')
  assert.equal(h.panel.focusedNodeId, '0:turn-a:2')
  h.panel.handleInput('k')
  assert.equal(h.panel.focusedNodeId, '0:turn-a:0')
  h.panel.handleInput(' ')
  assert.equal(h.panel.expandedNodeIds.has('0:turn-a:0'), true)

  const after = plainLines(h)
  assert.ok(after[5]?.includes('› · Assistant · first part second part ▾'), after[5])
  assert.ok(after[6]?.includes('│ assistant:'), after[6])
  assert.ok(after[7]?.includes('│   first part second part'), after[7])
  const mergedBodyOccurrences = after.filter((line) => line.includes('│   first part second part')).length
  assert.equal(mergedBodyOccurrences, 1, 'merged body must render exactly once without repeating the first fragment')
})

test('empty-steps turn still renders its turn header with inline-cleaned userText plus a (no process nodes) line; all-empty history renders empty state', () => {
  const mixed = makeHarness([
    makeTurn('turn-x', [], '  hello   world  '),
    makeTurn('turn-y', [assistant('answer')]),
  ], 80, 14)
  openZoom(mixed)

  assert.equal(mixed.panel.focusedNodeId, '1:turn-y:0')
  const mixedText = screenText(mixed)
  assert.ok(mixedText.includes('Turn 1 · turn-x · completed · hello world'))
  assert.ok(mixedText.includes('(no process nodes)'))
  assert.ok(mixedText.includes('Turn 2 · turn-y · completed · request'))
  assert.ok(mixedText.includes('› · Assistant · answer'))

  const empty = makeHarness([makeTurn('empty-1', []), makeTurn('empty-2', [])], 60, 12)
  openZoom(empty)
  assert.equal(empty.panel.focusedNodeId, undefined)
  const emptyText = screenText(empty)
  assert.ok(emptyText.includes('Process') && emptyText.includes('nodes 0/0'))
  assert.ok(emptyText.includes('No process activity yet'))
})

test('tool three-state node rows use distinct styled state glyphs and right-aligned status labels', () => {
  const turns = [makeTurn('turn-t', [
    tool({ callId: 'p', name: 'bash', argumentsJson: '{"command":"sleep 1"}', finished: false, ok: false, summary: '' }),
    tool({ callId: 'f', name: 'read', argumentsJson: '{"path":"a.ts"}', finished: true, ok: false, summary: 'boom', error: 'bad' }),
    tool({ callId: 'd', name: 'glob', argumentsJson: '{"pattern":"*.ts"}', finished: true, ok: true, summary: 'ok' }),
  ])]
  const h = makeHarness(turns, 100, 20)
  openZoom(h)

  assert.equal(h.panel.focusedNodeId, '0:turn-t:2')
  const plain = plainLines(h)
  assert.ok(plain[5]?.includes('◌ bash · sleep 1') && plain[5]?.includes('◌ interrupted/pending'), plain[5])
  assert.ok(plain[6]?.includes('✕ read · a.ts') && plain[6]?.includes('✕ failed'), plain[6])
  assert.ok(plain[7]?.includes('› ✓ glob · *.ts') && plain[7]?.includes('✓ done'), plain[7])

  h.panel.handleInput('k')
  h.panel.handleInput('k')
  assert.equal(h.panel.focusedNodeId, '0:turn-t:0')
  const moved = plainLines(h)
  assert.ok(moved[5]?.includes('› ◌ bash · sleep 1'), moved[5])
  assert.ok(!moved[7]?.includes('› ✓ glob · *.ts'), moved[7])
})

test('expanded tool details keep field order with vertical guide rail and empty-string placeholder rules', () => {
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
  const plain = plainLines(h)
  const detailLines = plain.slice(5, 17).map((l) => l.trim())
  assert.ok(detailLines[0]?.startsWith('› ✓ edit ▾') && detailLines[0]?.includes('✓ done'), detailLines[0])
  assert.equal(detailLines[1], '│ status: ✓ done')
  assert.equal(detailLines[2], '│ argumentsJson:')
  assert.equal(detailLines[3], '│   (not recorded)')
  assert.equal(detailLines[4], '│ summary:')
  assert.equal(detailLines[5], '│   (empty)')
  assert.equal(detailLines[6], '│ error:')
  assert.equal(detailLines[7], '│   (empty)')
  assert.equal(detailLines[8], '│ diff:')
  assert.equal(detailLines[9], '│   ▸ src/a.ts  +1 -1')
  assert.equal(detailLines[10], '│   - line')
  assert.equal(detailLines[11], '│   + new line')
  assert.equal(screenText(h).includes('…'), false, 'diff lines must not carry ellipsis truncation')
})

test('empty thinking and assistant bodies emit a blank detail line after the label with no (empty) placeholder', () => {
  const turns = [makeTurn('turn-f', [thinking('', 500), assistant('')])]
  const h = makeHarness(turns, 60, 18)
  openZoom(h)
  h.panel.handleInput(' ')
  h.panel.handleInput('k')
  h.panel.handleInput(' ')

  const text = screenText(h)
  assert.ok(text.includes('│ thinking:'))
  assert.ok(text.includes('│ assistant:'))
  assert.equal(text.includes('(empty)'), false)
})

test('invalidated focus falls back to the last node (shared drawer/zoom rule) and scroll stays clamped', () => {
  const steps = Array.from({ length: 12 }, (_, index) => thinking(`g2 think ${index}`))
  const turns = [makeTurn('turn-g2', steps)]
  const h = makeHarness(turns, 80, 10)
  openZoom(h)
  for (let index = 0; index < 3; index += 1) h.panel.handleInput('k')
  assert.equal(h.panel.focusedNodeId, '0:turn-g2:8')
  const prevScroll = h.panel.scrollOffset
  assert.ok(prevScroll > 0)
  h.panel.render(80)

  steps.splice(8, 4)
  h.panel.markDirty()
  h.panel.render(80)

  assert.equal(h.panel.focusedNodeId, '0:turn-g2:7')
  assert.ok(plainLines(h)[0]?.includes('nodes 8/8'), plainLines(h)[0])
  assert.ok(h.panel.scrollOffset <= prevScroll, 'scroll clamps to the new maxScroll')
})

test('toggling expansion after a manual scroll re-reveals focus (shared drawer/zoom rule)', () => {
  const steps = Array.from({ length: 30 }, (_, index) => thinking(`n think ${index}`))
  const turns = [makeTurn('turn-n', steps)]
  const h = makeHarness(turns, 80, 12)
  openZoom(h)
  assert.equal(h.panel.focusedNodeId, '0:turn-n:29')
  const initialScroll = h.panel.scrollOffset
  assert.ok(initialScroll > 10)

  h.panel.handleInput('\x1b[5~')
  h.panel.render(80)
  const afterPageUp = h.panel.scrollOffset
  assert.ok(afterPageUp < initialScroll)

  h.panel.handleInput(' ')
  h.panel.render(80)
  assert.equal(h.panel.expandedNodeIds.has('0:turn-n:29'), true)
  assert.ok(h.panel.scrollOffset > afterPageUp, 'toggling expansion reveals the focused details again')
  assert.equal(h.panel.focusedNodeId, '0:turn-n:29')
})

test('PageUp/PageDown scroll by bodyHeight minus one and mouse wheel scrolls by three lines', () => {
  const steps = Array.from({ length: 30 }, (_, index) => thinking(`h3 think ${index}`))
  const turns = [makeTurn('turn-h3', steps)]
  const h = makeHarness(turns, 80, 14)
  openZoom(h)
  const bottomScroll = h.panel.scrollOffset
  assert.ok(bottomScroll > 10)

  h.panel.handleInput('\x1b[5~')
  const upOnce = h.panel.scrollOffset
  assert.ok(upOnce < bottomScroll)
  h.panel.handleInput('\x1b[6~')
  assert.equal(h.panel.scrollOffset, bottomScroll)

  h.panel.handleInput('\x1b[5~')
  assert.equal(h.panel.scrollOffset, upOnce)
  assert.deepEqual(h.panel.handleMouse(wheelEvent(3)), { handled: true, render: true })
  assert.equal(h.panel.scrollOffset, upOnce + 3)
  h.panel.handleMouse(wheelEvent(3))
  assert.equal(h.panel.scrollOffset, upOnce + 6)
  h.panel.handleMouse(wheelEvent(-3))
  assert.equal(h.panel.scrollOffset, upOnce + 3)
})

test('close and reopen keep the expanded set (shared lifecycle), reset focus and scroll', () => {
  const turns = [makeTurn('turn-i', [thinking('t'), assistant('a')])]
  const h = makeHarness(turns)
  openZoom(h)
  h.panel.handleInput(' ')
  h.panel.handleInput('k')
  h.panel.handleInput(' ')
  assert.deepEqual([...h.panel.expandedNodeIds].sort(), ['0:turn-i:0', '0:turn-i:1'])

  h.panel.handleInput('\x1b')
  assert.equal(h.state.closeCalls, 1)
  h.panel.closeState()
  h.panel.open()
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

test('Esc and Shift+Left request close; q, Ctrl+T, Enter, e and c are unbound', () => {
  for (const key of ['\x1b', '\x1b[1;2D']) {
    const h = makeHarness([makeTurn('turn-k', [assistant('ans')])], 60, 12)
    openZoom(h)
    h.panel.handleInput(key)
    assert.equal(h.state.closeCalls, 1, JSON.stringify(key))
    assert.equal(h.panel.active, true, 'the panel itself stays active until the controller closes it')
  }
  for (const key of ['q', '\x14', '\r', 'e', 'c']) {
    const h = makeHarness([makeTurn('turn-k', [assistant('ans')])], 60, 12)
    openZoom(h)
    h.panel.handleInput(key)
    assert.equal(h.state.closeCalls, 0, JSON.stringify(key))
    assert.equal(h.panel.expandedNodeIds.size, 0, JSON.stringify(key))
    assert.equal(h.panel.active, true, JSON.stringify(key))
  }
})

test('Space toggles expansion and thinking titles keep heading extraction with formatted durations', () => {
  const turns = [makeTurn('turn-l', [thinking('## 计划\nstep one', 1500), thinking('plain body', 10500)])]
  const h = makeHarness(turns, 80, 16)
  openZoom(h)

  assert.equal(h.panel.focusedNodeId, '0:turn-l:1')
  const before = plainLines(h)
  assert.ok(before[5]?.includes('○ Thought · 1.5s · 计划'), before[5])
  assert.ok(before[6]?.includes('› ○ Thought · 11s · plain body'), before[6])

  h.panel.handleInput('k')
  h.panel.handleInput(' ')
  assert.equal(h.panel.expandedNodeIds.has('0:turn-l:0'), true)
  const after = plainLines(h)
  assert.ok(after[5]?.includes('› ○ Thought · 1.5s · 计划 ▾'), after[5])
  assert.ok(after[6]?.includes('│ thinking:'), after[6])
  assert.ok(after[7]?.includes('│   ## 计划'), after[7])
  assert.ok(after[8]?.includes('│   step one'), after[8])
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
    h.panel.handleInput(' ')
    h.panel.handleInput('k')
    h.panel.handleInput(' ')
    assertWidths(h, width)
  }
})
