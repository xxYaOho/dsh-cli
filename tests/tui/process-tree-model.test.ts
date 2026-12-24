import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../../dist/protocol/types.js'
import type { ProcessStep, ProcessTurnRecord } from '../../dist/tui/process-store.js'
import * as model from '../../dist/tui/process-tree-model.js'
import type { ProcessTreeNode } from '../../dist/tui/process-tree-model.js'

const EXPECTED_EXPORT_KEYS = [
  'buildProcessTreeNodes',
  'computeProcessViewportScroll',
  'inlineProcessText',
  'processTreeNodeTitle',
  'sanitizeProcessText',
].sort()

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
    Object.freeze(value)
  }
  return value
}

function toolEntry(partial: Partial<HistoryToolEntry> = {}): HistoryToolEntry {
  return { callId: 'c1', name: 'tool', ok: true, summary: '', ...partial }
}

function thinkingStep(text: string, durationMs: number): ProcessStep {
  return { kind: 'thinking', text, durationMs }
}

function assistantStep(text: string): ProcessStep {
  return { kind: 'assistant', text }
}

function toolStep(tool: HistoryToolEntry): ProcessStep {
  return { kind: 'tool', tool, durationMs: 0 }
}

function turn(turnId: string, steps: ProcessStep[]): ProcessTurnRecord {
  return { turnId, userText: '', status: 'completed', startedAt: 0, steps }
}

test('module exports exactly the five frozen value functions', () => {
  assert.deepEqual(Object.keys(model).sort(), EXPECTED_EXPORT_KEYS)
})

test('buildProcessTreeNodes splits, merges and ids nodes per contract', () => {
  const tool = toolEntry({ name: 'read', argumentsJson: '{"file_path":"a.ts"}' })
  const turns = deepFreeze([
    turn('t0', [
      assistantStep('A1'),
      assistantStep('A2'),
      thinkingStep('想想', 500),
      assistantStep('B1'),
      toolStep(tool),
      assistantStep('C1'),
    ]),
    turn('t1', [assistantStep('X')]),
  ])

  const nodes = model.buildProcessTreeNodes(turns)

  assert.equal(nodes.length, 6)
  assert.deepEqual(nodes[0], {
    id: '0:t0:0',
    turnIndex: 0,
    stepIndex: 0,
    kind: 'assistant',
    assistantText: 'A1A2',
  })
  assert.deepEqual(nodes[1], {
    id: '0:t0:2',
    turnIndex: 0,
    stepIndex: 2,
    kind: 'thinking',
    thinkingText: '想想',
    thinkingDurationMs: 500,
  })
  assert.deepEqual(nodes[2], {
    id: '0:t0:3',
    turnIndex: 0,
    stepIndex: 3,
    kind: 'assistant',
    assistantText: 'B1',
  })
  assert.deepEqual(nodes[3], {
    id: '0:t0:4',
    turnIndex: 0,
    stepIndex: 4,
    kind: 'tool',
    tool,
  })
  assert.deepEqual(nodes[4], {
    id: '0:t0:5',
    turnIndex: 0,
    stepIndex: 5,
    kind: 'assistant',
    assistantText: 'C1',
  })
  assert.deepEqual(nodes[5], {
    id: '1:t1:0',
    turnIndex: 1,
    stepIndex: 0,
    kind: 'assistant',
    assistantText: 'X',
  })
})

test('buildProcessTreeNodes does not mutate frozen input and returns fresh objects', () => {
  const turns = deepFreeze([
    turn('t0', [assistantStep('A1'), assistantStep('A2'), thinkingStep('T', 1)]),
  ])
  const before = JSON.parse(JSON.stringify(turns))

  const nodes = model.buildProcessTreeNodes(turns)

  assert.deepEqual(JSON.parse(JSON.stringify(turns)), before)
  assert.notEqual(nodes, turns as unknown as object)
  const stepRefs = turns.flatMap((t) => t.steps)
  for (const n of nodes) assert.equal(stepRefs.includes(n as unknown as ProcessStep), false)
  nodes[0]!.assistantText = 'mutated'
  const firstStep = turns[0]!.steps[0]!
  assert.equal(firstStep.kind === 'assistant' ? firstStep.text : '', 'A1')
})

test('buildProcessTreeNodes keeps thinkingDurationMs key even when undefined', () => {
  const step = { kind: 'thinking', text: '', durationMs: undefined } as unknown as ProcessStep
  const turns = deepFreeze([turn('t0', [step])])
  const nodes = model.buildProcessTreeNodes(turns)
  assert.equal(nodes.length, 1)
  assert.ok('thinkingDurationMs' in (nodes[0] as object))
  assert.equal((nodes[0] as { thinkingDurationMs?: number }).thinkingDurationMs, undefined)
})

test('buildProcessTreeNodes returns empty array for empty turns', () => {
  assert.deepEqual(model.buildProcessTreeNodes([]), [])
  assert.deepEqual(model.buildProcessTreeNodes(deepFreeze([turn('t0', [])])), [])
})

function node(partial: Partial<ProcessTreeNode> & Pick<ProcessTreeNode, 'kind'>): ProcessTreeNode {
  return { id: '0:t:0', turnIndex: 0, stepIndex: 0, ...partial }
}

test('processTreeNodeTitle formats thinking titles with heading, fallback and duration', () => {
  assert.equal(
    model.processTreeNodeTitle(node({ kind: 'thinking', thinkingText: '## 计划\n正文', thinkingDurationMs: 1500 })),
    'Thought · 1.5s · 计划',
  )
  assert.equal(
    model.processTreeNodeTitle(node({ kind: 'thinking', thinkingText: '第一行\n第二行', thinkingDurationMs: 500 })),
    'Thought · 500ms · 第一行',
  )
  assert.equal(
    model.processTreeNodeTitle(node({ kind: 'thinking', thinkingText: '  \n ', thinkingDurationMs: 10500 })),
    'Thought · 11s',
  )
})

test('processTreeNodeTitle handles thinking duration boundaries', () => {
  const base = { kind: 'thinking' as const, thinkingText: '' }
  assert.equal(model.processTreeNodeTitle(node({ ...base, thinkingDurationMs: undefined })), 'Thought · 0s')
  assert.equal(model.processTreeNodeTitle(node({ ...base, thinkingDurationMs: 0 })), 'Thought · 0s')
  assert.equal(model.processTreeNodeTitle(node({ ...base, thinkingDurationMs: -5 })), 'Thought · 0s')
  assert.equal(model.processTreeNodeTitle(node({ ...base, thinkingDurationMs: NaN })), 'Thought · 0s')
  assert.equal(model.processTreeNodeTitle(node({ ...base, thinkingDurationMs: 1 })), 'Thought · 1ms')
  assert.equal(model.processTreeNodeTitle(node({ ...base, thinkingDurationMs: 999.6 })), 'Thought · 1000ms')
  assert.equal(model.processTreeNodeTitle(node({ ...base, thinkingDurationMs: 1000 })), 'Thought · 1.0s')
  assert.equal(model.processTreeNodeTitle(node({ ...base, thinkingDurationMs: 9999 })), 'Thought · 10.0s')
  assert.equal(model.processTreeNodeTitle(node({ ...base, thinkingDurationMs: 10000 })), 'Thought · 10s')
})

test('processTreeNodeTitle formats assistant titles and sanitizes text', () => {
  assert.equal(model.processTreeNodeTitle(node({ kind: 'assistant', assistantText: '   \n ' })), 'Assistant')
  assert.equal(
    model.processTreeNodeTitle(node({ kind: 'assistant', assistantText: 'hello\nworld' })),
    'Assistant · hello',
  )
  assert.equal(
    model.processTreeNodeTitle(node({ kind: 'assistant', assistantText: 'a\x1b[31mb' })),
    'Assistant · ab',
  )
})

test('processTreeNodeTitle formats tool titles with and without target', () => {
  assert.equal(model.processTreeNodeTitle(node({ kind: 'tool' })), 'Tool')
  assert.equal(
    model.processTreeNodeTitle(node({ kind: 'tool', tool: toolEntry({ name: 'mystery' }) })),
    'mystery',
  )
  assert.equal(
    model.processTreeNodeTitle(
      node({
        kind: 'tool',
        tool: toolEntry({ name: 'grep', argumentsJson: '{"pattern":"foo","path":"src"}' }),
      }),
    ),
    'grep · foo in src',
  )
})

test('sanitizeProcessText normalizes newlines and strips ANSI and control characters', () => {
  assert.equal(model.sanitizeProcessText('l1\r\nl2\rl3'), 'l1\nl2\nl3')
  assert.equal(model.sanitizeProcessText('a\x1b[31mb\x1b[0m'), `a${stripTerminalSequences('\x1b[31m')}b`)
  assert.equal(model.sanitizeProcessText('x\x1b]8;;http://e\x1b\\link\x1b]8;;\x1b\\y'), 'xlinky')
  assert.equal(model.sanitizeProcessText('a\u0007b'), 'a b')
})

test('inlineProcessText collapses whitespace onto one sanitized line', () => {
  assert.equal(model.inlineProcessText('  a\r\n  b \n c '), 'a b c')
  assert.equal(model.inlineProcessText('a\x1b[31m b\x1b[0m'), 'a b')
  assert.equal(model.inlineProcessText(''), '')
})

test('computeProcessViewportScroll honors revealFocus branches in order', () => {
  // revealFocus disabled: scroll unchanged, clamped to [0, maxScroll]
  assert.deepEqual(
    model.computeProcessViewportScroll({
      scroll: 2, bodyHeight: 5, lineCount: 20, focusRange: { start: 10, end: 10 }, revealFocus: false,
    }),
    { scroll: 2, maxScroll: 15 },
  )
  // revealFocus enabled but no focusRange: unchanged
  assert.deepEqual(
    model.computeProcessViewportScroll({
      scroll: 2, bodyHeight: 5, lineCount: 20, focusRange: undefined, revealFocus: true,
    }),
    { scroll: 2, maxScroll: 15 },
  )
  // bodyHeight 0 disables reveal correction entirely
  assert.deepEqual(
    model.computeProcessViewportScroll({
      scroll: 3, bodyHeight: 0, lineCount: 10, focusRange: { start: 0, end: 0 }, revealFocus: true,
    }),
    { scroll: 3, maxScroll: 10 },
  )
  // upper out-of-range correction; second if must not re-trigger on updated scroll
  assert.deepEqual(
    model.computeProcessViewportScroll({
      scroll: 10, bodyHeight: 5, lineCount: 30, focusRange: { start: 3, end: 4 }, revealFocus: true,
    }),
    { scroll: 3, maxScroll: 25 },
  )
  // lower out-of-range only: first if does not fire, second does
  assert.deepEqual(
    model.computeProcessViewportScroll({
      scroll: 0, bodyHeight: 5, lineCount: 30, focusRange: { start: 12, end: 13 }, revealFocus: true,
    }),
    { scroll: 8, maxScroll: 25 },
  )
  // focus already visible: no correction
  assert.deepEqual(
    model.computeProcessViewportScroll({
      scroll: 4, bodyHeight: 5, lineCount: 30, focusRange: { start: 6, end: 6 }, revealFocus: true,
    }),
    { scroll: 4, maxScroll: 25 },
  )
})

test('computeProcessViewportScroll clamps and never mutates its input', () => {
  assert.deepEqual(
    model.computeProcessViewportScroll({
      scroll: 50, bodyHeight: 5, lineCount: 10, revealFocus: false,
    }),
    { scroll: 5, maxScroll: 5 },
  )
  assert.deepEqual(
    model.computeProcessViewportScroll({
      scroll: -1, bodyHeight: 5, lineCount: 10, revealFocus: false,
    }),
    { scroll: 0, maxScroll: 5 },
  )
  const input = deepFreeze({
    scroll: 10, bodyHeight: 5, lineCount: 30, focusRange: { start: 3, end: 4 }, revealFocus: true,
  })
  const result = model.computeProcessViewportScroll(input)
  assert.deepEqual(result, { scroll: 3, maxScroll: 25 })
  assert.deepEqual(input, { scroll: 10, bodyHeight: 5, lineCount: 30, focusRange: { start: 3, end: 4 }, revealFocus: true })
  const again = model.computeProcessViewportScroll(input)
  assert.notEqual(result, again)
  assert.deepEqual(result, again)
})
