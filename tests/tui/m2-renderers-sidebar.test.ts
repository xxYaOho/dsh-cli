import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../../dist/protocol/types.js'
import type { ProcessStep, ProcessTurnRecord, SubagentActivityRecord } from '../../dist/tui/process-store.js'
import { subagentStatusLabel } from '../../dist/tui/process-store.js'
import { processTreeNodeTitle } from '../../dist/tui/process-tree-model.js'
import * as renderers from '../../dist/tui/renderers.js'
import {
  LiveActivityBar,
  ProcessRowView,
  TranscriptContainer,
  UserMessageBlock,
  createTurnSummaryView,
  formatToolRowLines,
  formatTurnSummaryLine,
  renderScrollToEndIndicator,
} from '../../dist/tui/renderers.js'
import { computeLineChanges as diffLineChangesRef } from '../../dist/tui/diff-lines.js'
import { SidebarPanel } from '../../dist/tui/sidebar.js'

const HAN_RE = /\p{Script=Han}/u

function plain(lines: readonly string[]): string {
  return lines.map((l) => stripTerminalSequences(l)).join('\n')
}

function subagentTurn(status: SubagentActivityRecord['status'] = 'running'): ProcessTurnRecord {
  const sub: SubagentActivityRecord = {
    agentSessionId: 'child-1', name: 'calc', depth: 1, mode: 'continuable', status, text: '', tools: [],
  }
  const tool: HistoryToolEntry = { callId: 'c1', name: 'task', ok: true, finished: true, summary: '', argumentsJson: '{}' }
  return {
    turnId: 'turn-a', userText: 'delegate', status: 'completed', startedAt: 1, endedAt: 5,
    steps: [{ kind: 'tool', tool, durationMs: 10, subagent: sub }],
  }
}

function wheelEvent(delta: number): TuiMouseEvent {
  return {
    type: 'wheel', button: 'none', x: 2, y: 4, screenX: 2, screenY: 4, width: 64, height: 24,
    shift: false, alt: false, ctrl: false, wheelDelta: delta,
  }
}

test('scout SAFE cleanup removed legacy renderers methods/exports while keeping live contracts', () => {
  for (const method of [
    'appendThinking',
    'appendThinkingFolded',
    'appendPhaseSummary',
    'appendExploreGroup',
    'appendEditedSummary',
    'appendToolSummary',
  ]) {
    assert.equal((TranscriptContainer.prototype as unknown as Record<string, unknown>)[method], undefined, method)
  }
  assert.equal((renderers as Record<string, unknown>).FileDiffComponent, undefined)
  assert.equal((renderers as Record<string, unknown>).textBlock, undefined)
  assert.equal((LiveActivityBar.prototype as unknown as Record<string, unknown>).setThinkingText, undefined)
  assert.equal((LiveActivityBar.prototype as unknown as Record<string, unknown>).setAssistantOutput, undefined)

  assert.equal(renderers.computeLineChanges, diffLineChangesRef)
  const editedLines = formatToolRowLines({
    callId: 'e1', name: 'edit', ok: true, finished: true, summary: '',
    argumentsJson: '{"file_path":"a.ts"}', diffs: [{ path: 'a.ts', oldText: '1\n2', newText: '1\n3\n4' }],
  })
  assert.ok(stripTerminalSequences(editedLines[0] ?? '').includes('Edited a.ts'), editedLines.join('|'))
})

test('TranscriptContainer appendLogical maintains children incrementally in O(1) without rebuilding prior spacers', () => {
  const t = new TranscriptContainer('en')
  t.appendBanner({ render: (w: number) => ['banner'.padEnd(w)] } as never)
  const p1 = t.appendProcessRow(new ProcessRowView(['• process one']))
  const p2 = t.appendProcessRow(new ProcessRowView(['• process two']))
  const md = t.appendAssistantMarkdown('hello')
  assert.equal(t.blockCount, 4)
  assert.equal(t.children.length, 6)
  assert.equal(t.children[2], p1)
  assert.equal(t.children[3], p2, 'adjacent process rows have no blank spacer')

  const snapshot = [...t.children]
  t.appendNotice('notice one')
  t.appendNotice('notice two')
  for (let i = 0; i < snapshot.length; i += 1) {
    assert.equal(t.children[i], snapshot[i], `child ${i} reference preserved across later appends (no rebuild)`)
  }
  assert.equal(t.blockCount, 6)
  assert.equal(t.children.length, 10)
  assert.equal(md instanceof Object, true)

  t.clear()
  assert.equal(t.children.length, 0)
  assert.equal(t.blockCount, 0)
  t.appendProcessRow(new ProcessRowView(['• fresh']))
  assert.equal(t.children.length, 1)
  assert.equal(t.blockCount, 1)
})

test('TranscriptContainer removeAssistantMarkdown and process reordering survive stream-reset attempt sequences', () => {
  const buildAttempt = (suffix: string) => {
    const t = new TranscriptContainer('en')
    t.appendUserMessage(`question ${suffix}`)
    const proc = t.appendProcessRow(new ProcessRowView([`• tool ${suffix}`]))
    const md1 = t.appendAssistantMarkdown(`partial answer ${suffix}`)
    const proc2 = t.appendProcessRow(new ProcessRowView([`• tool after md ${suffix}`]))
    return { t, proc, md1, proc2 }
  }

  const live = buildAttempt('attempt1')
  assert.equal(live.t.removeAssistantMarkdown(live.md1), true)
  assert.equal(live.t.removeLogical(live.proc2), true)
  assert.equal(live.t.removeLogical(live.proc), true)
  assert.equal(live.t.blockCount, 1, 'only user message remains after resetting uncommitted attempt')
  assert.equal(live.t.children.length, 1)

  live.t.appendProcessRow(new ProcessRowView(['• tool attempt2']))
  live.t.appendAssistantMarkdown('final answer attempt2')
  live.t.appendProcessRow(new ProcessRowView(['• summary attempt2']))

  const expected = new TranscriptContainer('en')
  expected.appendUserMessage('question attempt1')
  expected.appendProcessRow(new ProcessRowView(['• tool attempt2']))
  expected.appendAssistantMarkdown('final answer attempt2')
  expected.appendProcessRow(new ProcessRowView(['• summary attempt2']))

  assert.deepEqual(live.t.render(80).map(stripTerminalSequences), expected.render(80).map(stripTerminalSequences))
  for (const w of [20, 40, 80]) {
    for (const line of live.t.render(w)) assert.ok(visibleWidth(line) <= w)
  }
})

test('renderers scroll-to-end, turn summary, image and steer copy localize in en and zh', () => {
  const turn: ProcessTurnRecord = {
    turnId: 't1', userText: 'go', status: 'completed', startedAt: 1000, endedAt: 3000,
    steps: [
      { kind: 'thinking', text: 'plan', durationMs: 500 },
      {
        kind: 'tool', durationMs: 100,
        tool: { callId: 'r1', name: 'read', ok: true, finished: true, summary: '', argumentsJson: '{"file_path":"src/a.ts"}' },
      },
    ],
  }
  const summaryEn = formatTurnSummaryLine(turn, 'en')
  assert.ok(summaryEn.includes('⇧→ process') && !HAN_RE.test(summaryEn), summaryEn)
  assert.ok(stripTerminalSequences(formatTurnSummaryLine(turn, 'zh')).includes('⇧→ 过程'))
  assert.ok(!HAN_RE.test(plain(createTurnSummaryView(turn, 'en').render(120))))
  assert.ok(!HAN_RE.test(renderScrollToEndIndicator('en')))
  assert.ok(stripTerminalSequences(renderScrollToEndIndicator('zh')).includes('回到最新'))

  const images = [
    { index: 1, path: '/tmp/one.png', mediaType: 'image/png' },
    { index: 2, path: '/tmp/two.png', mediaType: 'image/png' },
  ] as never
  const imgEn = new UserMessageBlock('look [image-1]', images, false, [], false, 'en')
  const collapsedEn = plain(imgEn.render(100))
  assert.ok(collapsedEn.includes('2 image paths collapsed · Ctrl+O expand') && !HAN_RE.test(collapsedEn), collapsedEn)
  imgEn.setImagesExpanded(true)
  assert.ok(plain(imgEn.render(100)).includes('Ctrl+O collapse image paths'))
  imgEn.setImagesExpanded(false)
  const imgZh = new UserMessageBlock('看 [image-1]', images, false, [], false, 'zh')
  assert.ok(plain(imgZh.render(100)).includes('2 张图片路径已收起 · Ctrl+O 展开'))

  for (const status of ['submitting', 'pending', 'received', 'requeued', 'claimed', 'discarded', 'failed'] as const) {
    const block = new UserMessageBlock('steer', [], false, [], false, 'en')
    block.setSteerStatus(status)
    const text = plain(block.render(100))
    assert.ok(!HAN_RE.test(text), `steer ${status} en must have no CJK: ${text}`)
  }
  const steerZh = new UserMessageBlock('插话', [], false, [], false, 'zh')
  steerZh.setSteerStatus('pending')
  assert.ok(plain(steerZh.render(100)).includes('插话已提交 · 当前步骤结束后生效'))
})

test('processTreeNodeTitle reuses process-store subagentStatusLabel without extra exports', () => {
  for (const [status, label] of [
    ['running', 'running'],
    ['completed', 'done'],
    ['cancelled', 'cancelled'],
    ['error', 'failed'],
  ] as const) {
    const turn = subagentTurn(status)
    const title = processTreeNodeTitle({
      id: '0:turn-a:0:subagent', turnIndex: 0, stepIndex: 0, kind: 'subagent', subagent: turn.steps[0]!.kind === 'tool' ? turn.steps[0]!.subagent : undefined,
    })
    assert.ok(title.endsWith(` · ${subagentStatusLabel(status)}`), title)
    assert.ok(title.includes(label))
  }
})

async function runLateToastScenario(options: {
  kind: 'prompt' | 'interrupt'
  outcome: 'resolve' | 'reject'
  closeBeforeSettle: boolean
}): Promise<{ toast: string; rendersDelta: number }> {
  let settle!: () => void
  let fail!: (reason: unknown) => void
  const deferred = new Promise<void>((resolve, reject) => { settle = resolve; fail = reject })
  let renders = 0
  const panel = new SidebarPanel({
    getTurns: () => [subagentTurn('running')],
    isRunning: () => true,
    getRows: () => 24,
    requestRender: () => { renders += 1 },
    onRequestClose: () => panel.closeState(),
    onToggleZoom: () => {},
    ...(options.kind === 'prompt'
      ? { onSubagentPrompt: () => deferred }
      : { onSubagentInterrupt: () => deferred }),
  })
  panel.open()
  panel.render(64)
  if (options.kind === 'prompt') {
    panel.handleInput('i')
    panel.handleInput('h')
    panel.handleInput('i')
    panel.handleInput('\r')
  } else {
    panel.handleInput('x')
    panel.handleInput('x')
  }
  if (options.closeBeforeSettle) panel.closeState()
  renders = 0
  if (options.outcome === 'resolve') settle()
  else fail(new Error('LATE_RPC_FAIL'))
  await new Promise((r) => setTimeout(r, 30))
  const toast = panel.toast
  panel.closeState()
  return { toast, rendersDelta: renders }
}

test('sidebar ignores late subagent prompt/interrupt toasts after drawer closes and still toasts when open', async () => {
  for (const kind of ['prompt', 'interrupt'] as const) {
    for (const outcome of ['resolve', 'reject'] as const) {
      const closed = await runLateToastScenario({ kind, outcome, closeBeforeSettle: true })
      assert.equal(closed.toast, '', `${kind}/${outcome} after close must not set toast`)
      assert.equal(closed.rendersDelta, 0, `${kind}/${outcome} after close must not trigger repaint`)

      const open = await runLateToastScenario({ kind, outcome, closeBeforeSettle: false })
      assert.notEqual(open.toast, '', `${kind}/${outcome} while open still surfaces toast`)
      assert.ok(open.rendersDelta > 0)
    }
  }
})

test('sidebar single Process header, Esc close, wheel scroll and no phantom tab/close click zones', () => {
  let closedCount = 0
  const panel = new SidebarPanel({
    getTurns: () => [subagentTurn('running')],
    isRunning: () => false,
    getRows: () => 24,
    requestRender: () => {},
    onRequestClose: () => { closedCount += 1 },
    onToggleZoom: () => {},
    locale: 'en',
  })
  panel.open()
  const lines = panel.render(40).map((l) => stripTerminalSequences(l))
  assert.ok(lines[1]?.includes('Process'), lines.join('\n'))
  assert.ok(!lines.join('\n').includes('Esc close'))

  const headerClick = panel.handleMouse?.({
    type: 'click', button: 'left', x: 6, y: 1, screenX: 6, screenY: 1, width: 40, height: 24,
    shift: false, alt: false, ctrl: false,
  })
  assert.equal(headerClick, undefined, 'clicking Process header or phantom close zone does nothing')
  assert.equal(closedCount, 0)

  panel.handleInput('\x1b')
  assert.equal(closedCount, 1, 'keyboard Esc still closes drawer')

  assert.deepEqual(panel.handleMouse?.(wheelEvent(5)), { handled: true, render: true })
  for (const line of panel.render(20)) assert.ok(visibleWidth(line) <= 20)
})

test('sidebar missing argumentsJson placeholder localizes via tui-copy', () => {
  const tool: HistoryToolEntry = { callId: 'c1', name: 'bash', ok: true, finished: true, summary: 'done', argumentsJson: '' }
  const turn: ProcessTurnRecord = {
    turnId: 't1', userText: 'q', status: 'completed', startedAt: 1, endedAt: 2,
    steps: [{ kind: 'tool', tool, durationMs: 10 }],
  }
  for (const [locale, expected] of [['en', '(not recorded)'], ['zh', '(未记录)']] as const) {
    const panel = new SidebarPanel({
      getTurns: () => [turn],
      isRunning: () => false,
      getRows: () => 30,
      requestRender: () => {},
      onRequestClose: () => {},
      onToggleZoom: () => {},
      locale,
    })
    panel.open()
    panel.setZoomed(true)
    panel.handleInput(' ')
    const text = panel.render(60).map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(text.includes(expected), `${locale}: ${text}`)
  }
})
