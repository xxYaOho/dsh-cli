import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../../dist/protocol/types.js'
import type { ProcessStep, ProcessTurnRecord, SubagentActivityRecord } from '../../dist/tui/process-store.js'
import { TurnProcessStore } from '../../dist/tui/process-store.js'
import { SidebarPanel } from '../../dist/tui/sidebar.js'
import { drawerSelectionBgAnsi, type AppAppearance, type TerminalSurfaceColors } from '../../dist/tui/theme.js'

const BG_DEFAULT = '\x1b[49m'
const DARK_SEL_BG = drawerSelectionBgAnsi('dark')
const LIGHT_SEL_BG = drawerSelectionBgAnsi('light')

function thinking(text: string, durationMs?: number): ProcessStep {
  return { kind: 'thinking', text, durationMs: durationMs as number }
}

function tool(value: HistoryToolEntry, durationMs = 1): ProcessStep {
  return { kind: 'tool', tool: value, durationMs }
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
  rows?: number
  cols?: number
  isRunning?: () => boolean
  appearance?: AppAppearance
  surfaceColors?: TerminalSurfaceColors
  onSubagentPrompt?: (record: SubagentActivityRecord, text: string) => Promise<void> | void
  onSubagentInterrupt?: (record: SubagentActivityRecord) => Promise<void> | void
} = {}) {
  const state = {
    turns: opts.turns ?? [],
    rows: opts.rows ?? 24,
    backs: 0,
    renders: 0,
    zooms: 0,
    running: opts.isRunning ?? (() => false),
    prompts: [] as Array<{ agentSessionId: string; name: string; text: string }>,
    interrupts: [] as Array<{ agentSessionId: string; name: string }>,
  }
  const panel = new SidebarPanel({
    locale: 'en',
    getTurns: opts.getTurns ?? (() => state.turns),
    isRunning: () => state.running(),
    getRows: () => state.rows,
    ...(opts.cols === undefined ? {} : { getCols: () => opts.cols! }),
    requestRender: () => {
      state.renders += 1
    },
    onRequestClose: () => {
      state.backs += 1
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
    ...(opts.surfaceColors === undefined ? {} : { surfaceColors: opts.surfaceColors }),
  })
  return { panel, state }
}

function plainLines(panel: SidebarPanel, width = 64): string[] {
  return panel.render(width).map((line) => stripTerminalSequences(line))
}

function trimmedLines(panel: SidebarPanel, width = 64): string[] {
  return plainLines(panel, width).map((line) => line.trimEnd())
}

function focusedRowText(panel: SidebarPanel, width = 64): string | undefined {
  return plainLines(panel, width).find((line) => line.includes('› '))?.trimEnd()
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

test('grouping: consecutive assistant steps merge, empty-steps turn emits no header, two-line rows show right-aligned metrics', () => {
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
  const { panel } = makePanel({ turns, rows: 30 })
  panel.open()
  const lines = trimmedLines(panel)
  assert.equal(lines.length, 30, 'drawer spans the full terminal height')
  assert.ok(lines[1]?.includes('Process 5'), lines[1])
  assert.ok(lines[2]?.includes('━━━━━━━━━─'), lines[2])
  const joined = lines.join('\n')
  assert.ok(joined.includes('Turn 1 · 第一个问题') && joined.includes('4'), joined)
  assert.ok(joined.includes('○ Thought') && joined.includes('1.5s'), joined)
  assert.ok(joined.includes('计划'), joined)
  assert.ok(joined.includes('· Assistant') && joined.includes('回答第一段 继续第二段'), joined)
  assert.ok(joined.includes('✓ read') && joined.includes('src/main.ts'), joined)
  assert.ok(joined.includes('Turn 3'), joined)
  assert.ok(joined.includes('› · Assistant'), joined)
  assert.ok(joined.includes('turn-b 开头'), joined)
  assert.ok(!joined.includes('Turn 2'), 'empty-steps turn must not emit a Turn 2 header')
  assert.ok(!joined.includes('空 turn'), 'empty turn userText must not leak into the drawer')
})

test('cross-turn adjacent assistant steps stay separate nodes with their own Turn headers', () => {
  const turns = [
    makeTurn('turn-a', [assistant('A 的结尾')], '问题 A'),
    makeTurn('turn-b', [assistant('B 的开头')], '问题 B'),
  ]
  const { panel } = makePanel({ turns })
  panel.open()
  const joined = trimmedLines(panel).join('\n')
  assert.ok(joined.includes('Turn 1 · 问题 A'))
  assert.ok(joined.includes('A 的结尾'))
  assert.ok(joined.includes('Turn 2 · 问题 B'))
  assert.ok(joined.includes('› · Assistant'))
  assert.ok(joined.includes('B 的开头'))
})

test('Space toggles single node expansion with vertical guide rail; Enter and e/c are unbound', () => {
  const turns = [
    makeTurn('turn-a', [
      thinking('## 计划\n先想清楚', 1500),
      tool({ callId: 'c1', name: 'read', argumentsJson: '{"file_path":"src/main.ts"}', finished: true, ok: true, summary: '读取完成' }),
      assistant('间隔后的回答'),
    ], '第一个问题'),
  ]
  const { panel } = makePanel({ turns, rows: 30 })
  panel.open()
  panel.handleInput('k')
  assert.ok(focusedRowText(panel)?.includes('› ✓ read'))

  // Enter, e, and c do not toggle or bulk-expand.
  panel.handleInput('\r')
  assert.equal(panel.expandedNodeIds.size, 0)
  panel.handleInput('e')
  assert.equal(panel.expandedNodeIds.size, 0)

  // Space expands the focused node with a vertical guide rail and no field label lines.
  panel.handleInput(' ')
  assert.equal(panel.expandedNodeIds.has('0:turn-a:1'), true)
  const expanded = trimmedLines(panel).join('\n')
  assert.ok(expanded.includes('› ✓ read ▾'), expanded)
  assert.ok(expanded.includes('│ 读取完成'), expanded)
  for (const label of ['thinking:', 'assistant:', 'summary:', 'error:', 'diff:', 'status:', 'argumentsJson:']) {
    assert.ok(!expanded.includes(label), `drawer details must not contain label line "${label}"`)
  }

  // c does not collapse; Space collapses the focused node.
  panel.handleInput('c')
  assert.equal(panel.expandedNodeIds.has('0:turn-a:1'), true)
  panel.handleInput(' ')
  assert.equal(panel.expandedNodeIds.size, 0)
  assert.ok(!trimmedLines(panel).join('\n').includes('│ 读取完成'))
})

test('thinking durationMs formats positive durations right-aligned and omits non-positive durations', () => {
  const turns = [
    makeTurn('turn-a', [
      thinking('zero', 0),
      thinking('half', 500),
      thinking('one-half', 1500),
      thinking('eleven', 10500),
    ], 'q'),
  ]
  const { panel } = makePanel({ turns, rows: 28 })
  panel.open()
  const text = trimmedLines(panel).join('\n')
  assert.ok(text.includes('500ms'))
  assert.ok(text.includes('1.5s'))
  assert.ok(text.includes('11s'))
  assert.ok(!text.includes('0s'))
})

test('sanitization strips ANSI sequences, normalizes CRLF/CR and maps control characters', () => {
  const turns = [
    makeTurn('turn-a', [
      assistant('\x1b[31m红色\x1b[0m\r\n第二\t行\r第三行'),
      thinking('plain', 1),
    ], 'q'),
  ]
  const { panel } = makePanel({ turns })
  panel.open()
  panel.handleInput('k')
  panel.handleInput(' ')
  const plain = trimmedLines(panel).join('\n')
  assert.ok(plain.includes('│ 红色'))
  assert.ok(plain.includes('│ 第二 行'))
  assert.ok(plain.includes('│ 第三行'))
  const raw = panel.render(64)
  for (const line of raw) {
    assert.ok(line.startsWith(BG_DEFAULT), 'terminal-native default background on every row')
  }
  const detailRaw = raw.find((line) => stripTerminalSequences(line).includes('│ 红色'))
  assert.ok(detailRaw && !detailRaw.includes('\x1b[31m'), 'embedded ANSI is stripped before styling')
})

test('tool details: diff stats right-aligned, muted summary, red error, vertical guide rail, unknown tool has bare name', () => {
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
  const { panel } = makePanel({ turns, rows: 30 })
  panel.open()
  panel.handleInput(' ')
  panel.handleInput('k')
  panel.handleInput(' ')
  panel.handleInput('k')
  panel.handleInput(' ')
  const text = trimmedLines(panel).join('\n')
  assert.ok(text.includes('✕ write') && text.includes('a.ts') && text.includes('│ 写入失败'), text)
  assert.ok(text.includes('✓ mystery') && text.includes('│ 完成'), text)
  assert.ok(text.includes('✓ edit ▾') && text.includes('+1 -1'), text)
  assert.ok(text.includes('│ - old line') && text.includes('│ + new line'), text)
  assert.ok(!text.includes('(未记录)'), 'drawer must not render an argumentsJson placeholder')
})

test('empty assistant text renders bare title and (empty) under vertical guide rail when expanded', () => {
  const turns = [makeTurn('t', [assistant('')], 'q')]
  const { panel } = makePanel({ turns })
  panel.open()
  panel.handleInput(' ')
  const text = trimmedLines(panel).join('\n')
  assert.ok(text.includes('› · Assistant ▾'))
  assert.ok(text.includes('│ (empty)'))
})

test('all-empty turns render native empty state with no Turn headers and context-trimmed footer', () => {
  for (const turns of [
    [makeTurn('t', [], 'x')],
    [] as ProcessTurnRecord[],
  ]) {
    const { panel } = makePanel({ turns })
    panel.open()
    const lines = trimmedLines(panel)
    const text = lines.join('\n')
    assert.ok(text.includes('No process activity yet'))
    assert.ok(!text.includes('Turn 1'))
    const footer = lines.at(-1) ?? ''
    assert.ok(footer.includes('f full') && footer.includes('esc close'), footer)
    assert.equal(footer.includes('space'), false, 'empty footer omits expand hint')
  }
})

test('scroll: viewport follows focus; PageUp/PageDown scroll clamped; Space expanding re-reveals focus', () => {
  const { panel } = makePanel({ turns: manyNodeTurns() })
  panel.open()
  const initial = trimmedLines(panel)
  assert.equal(initial.length, 24)
  assert.ok(initial.join('\n').includes('a24'))
  panel.handleInput('k')
  assert.ok(trimmedLines(panel).join('\n').includes('t24'))
  panel.handleInput('\x1b[5~')
  const afterPageUp = trimmedLines(panel)
  assert.ok(!afterPageUp.join('\n').includes('t24'), 'focus row scrolled out of view')
  panel.handleInput(' ')
  const afterExpand = trimmedLines(panel)
  assert.ok(afterExpand.join('\n').includes('› ○ Thought ▾'), 'toggling focus re-reveals it')
  for (let i = 0; i < 40; i += 1) panel.handleInput('\x1b[6~')
  const atBottom = trimmedLines(panel)
  assert.ok(atBottom.join('\n').includes('a24'), 'PageDown clamps at the last node')
})

test('stale focus id falls back to the last node when turns change across refresh', () => {
  const { panel, state } = makePanel({
    turns: [makeTurn('turn-a', [thinking('t1', 1), assistant('a1')], 'q')],
  })
  panel.open()
  panel.handleInput('k')
  assert.ok(focusedRowText(panel)?.includes('› ○ Thought'))
  state.turns = [makeTurn('turn-b', [assistant('b1'), assistant('b2 tail')], 'q2')]
  panel.markDirty()
  const text = trimmedLines(panel).join('\n')
  assert.ok(text.includes('› · Assistant') && text.includes('b1b2 tail'))
})

test('expanded set survives close and reopen; focus resets to last node; Space collapses', () => {
  const turns = [makeTurn('turn-a', [thinking('tt', 1), assistant('aa')], 'q')]
  const { panel, state } = makePanel({ turns })
  panel.open()
  panel.handleInput('k')
  panel.handleInput(' ')
  assert.ok(trimmedLines(panel).join('\n').includes('│ tt'))
  panel.handleInput('\x1b')
  assert.equal(state.backs, 1)
  panel.closeState()
  panel.open()
  assert.equal(panel.active, true)
  const reopened = trimmedLines(panel).join('\n')
  assert.ok(reopened.includes('○ Thought ▾') && reopened.includes('│ tt'))
  assert.ok(reopened.includes('› · Assistant'))
  panel.handleInput('k')
  panel.handleInput(' ')
  assert.ok(!trimmedLines(panel).join('\n').includes('│ tt'))
})

test('ctrl+c is left to the main screen: the focused panel neither closes nor cancels', () => {
  const turns = manyNodeTurns()
  const { panel, state } = makePanel({ turns, isRunning: () => true })
  panel.open()
  const footer = trimmedLines(panel).at(-1) ?? ''
  assert.ok(footer.includes('↑↓ move') && footer.includes('space expand') && footer.includes('esc close'), footer)
  panel.handleInput('\x03')
  assert.equal(panel.active, true)
  assert.equal(state.backs, 0)
})

test('streaming TurnProcessStore: assistant deltas merge, markDirty keeps expansion and focus, new turns append below', () => {
  const store = new TurnProcessStore({ now: () => 1000 })
  store.startTurn('turn-a', '第一个问题')
  store.appendAssistantDelta('第一片 ')
  const { panel } = makePanel({ getTurns: () => store.turns })
  panel.open()
  assert.ok(trimmedLines(panel).join('\n').includes('第一片'))
  panel.handleInput(' ')
  assert.ok(trimmedLines(panel).join('\n').includes('│ 第一片'))
  store.appendAssistantDelta('第二片')
  panel.markDirty()
  assert.ok(trimmedLines(panel).join('\n').includes('│ 第一片 第二片'))
  store.startTurn('turn-b', '第二个问题')
  store.appendThinkingDelta('想想')
  store.recordToolStarted({ callId: 'c1', name: 'read', argumentsJson: '{"file_path":"x.ts"}' })
  store.recordToolFinished({ callId: 'c1', name: 'read', ok: true, summary: '读完了' })
  store.appendAssistantDelta('turn-b 回答')
  panel.markDirty()
  const text = trimmedLines(panel).join('\n')
  assert.ok(text.includes('Turn 1 · 第一个问题'))
  assert.ok(text.includes('Turn 2 · 第二个问题'))
  assert.ok(text.includes('✓ read') && text.includes('x.ts'))
  assert.ok(text.includes('turn-b 回答'))
})

test('width matrix 24/30/36/40/48/60/80/120: every rendered line fits the panel width and full height', () => {
  const longTurns = [makeTurn('t', [
    thinking('想', 1),
    assistant(`很长的助手回答 ${'x'.repeat(100)}`),
    tool({
      callId: 'c', name: 'edit', argumentsJson: '{"file_path":"very/long/path/to/some/file.ts"}',
      finished: true, ok: true, summary: '',
      diffs: [{ path: 'very/long/path/to/some/file.ts', oldText: 'aaaa', newText: 'bbbb' }],
    }),
  ], '问一个很长的用户问题来测试截断行为是否符合预期')]
  for (const width of [24, 30, 36, 40, 48, 60, 80, 120]) {
    const { panel } = makePanel({ turns: longTurns, rows: 20 })
    panel.open()
    panel.handleInput(' ')
    const lines = panel.render(width)
    assert.equal(lines.length, 20)
    assertLinesFit(lines, width)
    for (const line of lines) {
      assert.ok(line.startsWith(BG_DEFAULT), 'terminal-native default background on every row')
    }
    const plainHeader = stripTerminalSequences(lines[1] ?? '')
    assert.ok(plainHeader.includes('Process'), `width ${width} header keeps Process: ${plainHeader}`)
    assert.equal(plainHeader.includes('Quotes'), false, 'Quotes tab is archived')
    assert.equal(plainHeader.includes('Esc 关闭'), false, 'legacy close keycap is removed')
    const plainRail = stripTerminalSequences(lines[2] ?? '')
    assert.ok(plainRail.includes('━') && plainRail.includes('─'), `width ${width} header carries brand rail`)
  }
})

test('neutral blend 11% selection background adapts to appearance and live OSC 10/11 surface colors', () => {
  const { panel } = makePanel({ turns: [makeTurn('t', [assistant('x')], 'q')], rows: 14 })
  panel.open()
  const dark = panel.render(48)
  assert.equal(dark.length, 14)
  for (const line of dark) {
    assert.equal(visibleWidth(line), 48)
    assert.ok(line.startsWith(BG_DEFAULT))
  }
  assert.ok(dark.some((line) => line.includes(DARK_SEL_BG)), 'dark fallback 11% neutral blend applied to focused row')

  panel.setAppearance('light')
  const light = panel.render(48)
  assert.ok(light.some((line) => line.includes(LIGHT_SEL_BG)), 'light fallback 11% neutral blend applied to focused row')
  assert.ok(!light.some((line) => line.includes(DARK_SEL_BG)))

  const warmSurface: TerminalSurfaceColors = {
    background: { r: 253, g: 246, b: 236 },
    foreground: { r: 43, g: 42, b: 39 },
  }
  panel.setSurfaceColors(warmSurface)
  const warm = panel.render(48)
  const warmExpected = drawerSelectionBgAnsi('light', warmSurface)
  assert.ok(warm.some((line) => line.includes(warmExpected)), 'OSC 10/11 blended highlight applied to focused row')
  assertLinesFit(warm, 48)
})

test('dirty cache: repeated frames reuse one render; markDirty, appearance and surface color changes rebuild once', () => {
  const turns = [makeTurn('t', [assistant('第一条过程')], 'q')]
  const { panel } = makePanel({ turns, rows: 16 })
  panel.open()
  const first = panel.render(48)
  for (let i = 0; i < 40; i += 1) {
    assert.equal(panel.render(48), first, 'unchanged frame returns the cached line array')
  }
  turns.push(makeTurn('t2', [assistant('SECOND_TURN_NODE')], 'q2'))
  panel.markDirty()
  const second = panel.render(48)
  assert.notEqual(second, first)
  assert.ok(plainLines(panel, 48).join('\n').includes('SECOND_TURN_NODE'))
  assert.equal(panel.render(48), second)
  panel.setAppearance('light')
  const light = panel.render(48)
  assert.notEqual(light, second)
  panel.setSurfaceColors({ background: { r: 250, g: 245, b: 235 }, foreground: { r: 35, g: 35, b: 35 } })
  const blended = panel.render(48)
  assert.notEqual(blended, light)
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

function focusSubagentNode(panel: SidebarPanel): void {
  panel.render(64)
  panel.handleInput('\x1b[A')
  panel.render(64)
}

test('i opens the prompt editor on a continuable subagent node and Enter delivers the message', () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')], '委托计算')]
  const { panel, state } = makePanel({ turns })
  panel.open()
  focusSubagentNode(panel)

  panel.handleInput('i')
  panel.handleInput('补')
  panel.handleInput('充')
  const lines = trimmedLines(panel).join('\n')
  assert.ok(lines.includes('Prompt calc'), 'editor line names the focused subagent')
  assert.ok(lines.includes('补充'), 'editor echoes typed text')

  panel.handleInput('\r')
  assert.deepEqual(state.prompts, [{ agentSessionId: 'child-1', name: 'calc', text: '补充' }])
  assert.equal(state.interrupts.length, 0)
})

test('Esc cancels the prompt editor without delivering', () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')])]
  const { panel, state } = makePanel({ turns })
  panel.open()
  focusSubagentNode(panel)

  panel.handleInput('i')
  panel.handleInput('草稿')
  panel.handleInput('\x1b')
  assert.equal(state.prompts.length, 0)
  assert.ok(!trimmedLines(panel).join('\n').includes('Prompt calc'))
})

test('x interrupts only after a second confirm press and other keys cancel it', () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')])]
  const { panel, state } = makePanel({ turns })
  panel.open()
  focusSubagentNode(panel)

  panel.handleInput('x')
  assert.equal(state.interrupts.length, 0)
  assert.ok(trimmedLines(panel).join('\n').includes('Press x again to stop calc'))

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

test('one-shot subagents show read-only affordance and i delivers nothing', () => {
  const turns = [makeTurn('turn-a', [subagentStep({ mode: 'one-shot' }), assistant('父回复')])]
  const { panel, state } = makePanel({ turns })
  panel.open()
  focusSubagentNode(panel)

  assert.ok(trimmedLines(panel).join('\n').includes('read-only'))
  panel.handleInput('i')
  panel.handleInput('试试')
  panel.handleInput('\r')
  assert.equal(state.prompts.length, 0)
})

test('i and x do nothing when focus is not on a subagent node', () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')])]
  const { panel, state } = makePanel({ turns })
  panel.open()
  panel.render(64)

  panel.handleInput('i')
  panel.handleInput('文本')
  panel.handleInput('\r')
  panel.handleInput('x')
  panel.handleInput('x')
  assert.equal(state.prompts.length, 0)
  assert.equal(state.interrupts.length, 0)
})

test('focus on a continuable subagent advertises i prompt and x stop in the drawer hint', () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')])]
  const { panel } = makePanel({ turns })
  panel.open()
  focusSubagentNode(panel)

  const hint = trimmedLines(panel).at(-1) ?? ''
  assert.ok(hint.includes('i prompt'), `hint should advertise prompt: ${hint}`)
  assert.ok(hint.includes('x stop'), `hint should advertise interrupt: ${hint}`)
})

test('subagent hint degrades in narrow drawers instead of vanishing', () => {
  const { panel: idlePanel } = makePanel({
    turns: [makeTurn('turn-a', [subagentStep({ status: 'completed' }), assistant('父回复')])],
  })
  idlePanel.open()
  idlePanel.render(40)
  idlePanel.handleInput('\x1b[A')
  idlePanel.render(40)
  const idleHint = trimmedLines(idlePanel, 40).at(-1) ?? ''
  assert.ok(idleHint.includes('i prompt'), `idle hint keeps the prompt entry: ${idleHint}`)
  assert.ok(!idleHint.includes('x stop'), `idle hint omits the interrupt entry: ${idleHint}`)

  const running = makePanel({ turns: [makeTurn('turn-a', [subagentStep(), assistant('父回复')])] })
  running.panel.open()
  running.panel.render(40)
  running.panel.handleInput('\x1b[A')
  running.panel.render(40)
  const runningHint = trimmedLines(running.panel, 40).at(-1) ?? ''
  assert.ok(runningHint.includes('i prompt'), `running hint keeps the prompt entry: ${runningHint}`)
  assert.ok(runningHint.includes('x stop'), `running hint keeps the interrupt entry: ${runningHint}`)
})

test('action toasts surface in the Process drawer and zoom footer', async () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')])]
  const { panel, state } = makePanel({ turns })
  panel.open()
  focusSubagentNode(panel)

  panel.handleInput('x')
  assert.ok(trimmedLines(panel).join('\n').includes('Press x again to stop calc'))
  panel.handleInput('x')
  const rendersBeforeToast = state.renders
  await Promise.resolve()
  await Promise.resolve()
  assert.ok(state.renders > rendersBeforeToast, 'showing a toast requests a repaint on its own')

  assert.ok((trimmedLines(panel).at(-1) ?? '').includes('Interrupt requested for calc'))

  panel.setZoomed(true)
  assert.ok((trimmedLines(panel).at(-1) ?? '').includes('Interrupt requested for calc'))

  panel.handleInput('x')
  assert.ok((trimmedLines(panel).at(-1) ?? '').includes('Press x again to stop calc'))
  panel.handleInput('\x1b')
  assert.ok((trimmedLines(panel).at(-1) ?? '').includes('Interrupt cancelled'))

  panel.setZoomed(false)
  panel.handleInput('x')
  assert.ok((trimmedLines(panel).at(-1) ?? '').includes('Press x again to stop calc'))
  panel.handleInput('\x1b')
  assert.ok((trimmedLines(panel).at(-1) ?? '').includes('Interrupt cancelled'))
})

test('Escape belongs to the subagent modal states, not to closing the drawer', () => {
  const turns = [makeTurn('turn-a', [subagentStep(), assistant('父回复')])]
  const { panel } = makePanel({ turns })
  panel.open()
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
  promptFail.panel.open()
  promptFail.panel.render(64)
  promptFail.panel.handleInput('i')
  promptFail.panel.handleInput('试')
  promptFail.panel.handleInput('\r')
  await Promise.resolve()
  await Promise.resolve()
  assert.ok((trimmedLines(promptFail.panel).at(-1) ?? '').includes('Send failed: SUBAGENT_NOT_CONTINUABLE'))

  const interruptFail = makePanel({
    turns,
    onSubagentInterrupt: () => Promise.reject(new Error('SUBAGENT_CONTROL_UNAVAILABLE')),
  })
  interruptFail.panel.open()
  interruptFail.panel.render(64)
  interruptFail.panel.handleInput('x')
  interruptFail.panel.handleInput('x')
  await Promise.resolve()
  await Promise.resolve()
  assert.ok((trimmedLines(interruptFail.panel).at(-1) ?? '').includes('Interrupt failed: SUBAGENT_CONTROL_UNAVAILABLE'))
})

test('long failure toasts truncate in narrow drawers instead of falling back to hints', async () => {
  const turns = [makeTurn('turn-a', [subagentStep()], '委托')]
  const { panel } = makePanel({
    turns,
    rows: 14,
    onSubagentInterrupt: () => Promise.reject(new Error('SUBAGENT_CONTROL_UNAVAILABLE backend control service unavailable')),
  })
  panel.open()
  panel.render(36)
  panel.handleInput('x')
  panel.handleInput('x')
  await Promise.resolve()
  await Promise.resolve()
  const hint = (trimmedLines(panel, 36).at(-1) ?? '').replace(/^│\s*/, '').trim()
  assert.ok(hint.startsWith('Interrupt failed:'), `long toast keeps its prefix: ${hint}`)
  assert.ok(hint.endsWith('…'), `long toast truncates with an ellipsis: ${hint}`)
  assert.ok(!hint.includes('space expand'), `long toast must not fall back to generic hints: ${hint}`)
  assertLinesFit(panel.render(36), 36)
})

test('losing keyboard focus clears an active subagent modal', () => {
  const turns = [makeTurn('turn-a', [subagentStep()], '委托')]
  const { panel, state } = makePanel({ turns })
  panel.open()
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
  assert.ok(trimmedLines(panel).join('\n').includes('Press x again to stop calc'))
})

test('closing and reopening the drawer drops a stale prompt draft and interrupt confirm', () => {
  const turns = [makeTurn('turn-a', [subagentStep()], '委托')]
  const { panel, state } = makePanel({ turns })
  panel.open()
  panel.render(64)
  panel.handleInput('i')
  panel.handleInput('stale draft')
  assert.equal(panel.capturesEscape(), true)

  panel.closeState()
  assert.equal(panel.capturesEscape(), false)
  panel.open()
  panel.render(64)
  panel.handleInput('\r')
  assert.equal(state.prompts.length, 0, 'Enter after reopening does not send the old draft')
  assert.ok(!trimmedLines(panel).join('\n').includes('Prompt calc ›'))

  panel.handleInput('x')
  assert.equal(panel.capturesEscape(), true)
  panel.closeState()
  panel.open()
  panel.render(64)
  panel.handleInput('x')
  assert.equal(state.interrupts.length, 0)
  assert.ok(trimmedLines(panel).join('\n').includes('Press x again to stop calc'), 'confirm re-arms from scratch')
})

test('prompt affordance matches bridge: only continuable subagents accept messages; idle nodes ignore x', () => {
  for (const overrides of [{ mode: 'unknown' as const }, { mode: 'external' as const }, {}]) {
    const step = subagentStep(overrides)
    if (step.kind === 'tool' && step.subagent !== undefined && !('mode' in overrides)) delete step.subagent.mode
    const turns = [makeTurn('turn-a', [step], '委托')]
    const { panel, state } = makePanel({ turns })
    panel.open()
    panel.render(64)
    const hint = trimmedLines(panel).join('\n')
    assert.ok(hint.includes('read-only'), hint)
    panel.handleInput('i')
    panel.handleInput('文本')
    panel.handleInput('\r')
    assert.equal(state.prompts.length, 0)
    assert.equal(panel.capturesEscape(), false)
  }

  const idle = makePanel({ turns: [makeTurn('turn-a', [subagentStep({ status: 'completed' })], '委托')] })
  idle.panel.open()
  idle.panel.render(64)
  idle.panel.handleInput('x')
  assert.equal(idle.panel.capturesEscape(), false)
  assert.ok(!trimmedLines(idle.panel).join('\n').includes('Press x again to stop'))
  idle.panel.handleInput('x')
  assert.equal(idle.state.interrupts.length, 0)
})
