import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assistantStreamFirstTokenTime,
  SessionMetricsTracker,
} from '../../dist/bridge/session-metrics.js'
import type { DshSessionEvent } from '../../dist/bridge/dsh-types.js'

function event(type: string, time: number | undefined, data: unknown): DshSessionEvent {
  return time === undefined ? { type, data } : { type, time, data }
}

function turnStart(turn: number, time = 1000): DshSessionEvent {
  return event('turn/start', time, { turn })
}

function stepStart(turn: number, step: number, time: number): DshSessionEvent {
  return event('step/start', time, { turn, step })
}

function stepEnd(turn: number, step: number, time: number): DshSessionEvent {
  return event('step/end', time, { turn, step })
}

function turnEnd(turn: number, time: number): DshSessionEvent {
  return event('turn/end', time, { turn, reason: { kind: 'completed' } })
}

function retryStarted(turn: number, step: number, time: number): DshSessionEvent {
  return event('llm/retry-started', time, { turn, step, retry: 1, retryId: `r-${turn}-${step}` })
}

function textStream(time0: number, dt: readonly number[], texts: readonly string[]) {
  return [{ type: 'text-chunks', time0, dt: [...dt], texts: [...texts] }]
}

function usageChunk(time: number, usage: Record<string, number>) {
  return { type: 'chunk', time, chunk: { type: 'usage', usage } }
}

function finishChunk() {
  return { type: 'chunk', time: 0, chunk: { type: 'finish' } }
}

function assistantMessage(
  turn: number,
  step: number,
  time: number,
  options: { usage?: Record<string, number>; stream?: readonly unknown[] } = {},
): DshSessionEvent {
  return event('assistant/message', time, {
    turn,
    step,
    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    stream: options.stream ?? [],
    ...(options.usage === undefined ? {} : { usage: options.usage }),
  })
}

function assistantAttempt(
  turn: number,
  step: number,
  time: number,
  stream: readonly unknown[],
): DshSessionEvent {
  return event('assistant/attempt', time, { turn, step, stream })
}

function approx(actual: number | undefined, expected: number, message?: string): void {
  assert.ok(actual !== undefined, message ?? `expected ${expected}, got undefined`)
  assert.ok(Math.abs(actual - expected) < 1e-9, message ?? `expected ${expected}, got ${actual}`)
}

test('session metrics: cache hit sums disjoint billed input and requires reported cache tokens', () => {
  const tracker = new SessionMetricsTracker()
  assert.equal(tracker.cacheHitPercent(), undefined, 'no samples yields no cache hit')

  tracker.onEvent(assistantMessage(1, 1, 1000, {
    usage: { inputTokens: 1000, outputTokens: 20, cacheReadTokens: 3000, cacheWriteTokens: 1000 },
  }))
  approx(tracker.cacheHitPercent(), 60, 'cacheRead / (uncached + cacheRead + cacheWrite)')

  // DeepSeek-style usage omits cacheWriteTokens: it counts as zero without hiding the hit.
  tracker.onEvent(assistantMessage(1, 2, 2000, {
    usage: { inputTokens: 500, outputTokens: 10, cacheReadTokens: 500 },
  }))
  approx(tracker.cacheHitPercent(), 3500 / 6000 * 100)

  // A sample without cache reporting makes the aggregate unknown instead of implying 0%.
  tracker.onEvent(assistantMessage(1, 3, 3000, {
    usage: { inputTokens: 500, outputTokens: 10 },
  }))
  assert.equal(tracker.cacheHitPercent(), undefined, 'missing cache report keeps cache hit unavailable')

  tracker.reset()
  assert.equal(tracker.cacheHitPercent(), undefined, 'reset clears prior totals')

  // Reported zero cache reads is a real 0% reading.
  tracker.onEvent(assistantMessage(2, 1, 4000, {
    usage: { inputTokens: 800, outputTokens: 5, cacheReadTokens: 0 },
  }))
  approx(tracker.cacheHitPercent(), 0)
})

test('session metrics: zero billed input or malformed usage yields no cache hit', () => {
  const tracker = new SessionMetricsTracker()
  tracker.onEvent(assistantMessage(1, 1, 1000, {
    usage: { inputTokens: 0, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }))
  assert.equal(tracker.cacheHitPercent(), undefined, 'zero denominator yields no cache hit')

  tracker.onEvent(assistantMessage(1, 2, 2000, {
    usage: { inputTokens: -1, outputTokens: 5, cacheReadTokens: 10 },
  }))
  tracker.onEvent(assistantMessage(1, 3, 3000, {
    usage: { inputTokens: 100, cacheReadTokens: 10 },
  }))
  tracker.onEvent(assistantMessage(1, 4, 4000, {
    usage: { inputTokens: 100, outputTokens: 5, cacheReadTokens: -1 },
  }))
  assert.equal(tracker.cacheHitPercent(), undefined, 'invalid usage samples are ignored')
})

test('session metrics: assistant/message falls back to embedded stream usage', () => {
  const tracker = new SessionMetricsTracker()
  tracker.onEvent(assistantMessage(1, 1, 1000, {
    stream: [usageChunk(950, { inputTokens: 1000, outputTokens: 12, cacheReadTokens: 1000 })],
  }))
  approx(tracker.cacheHitPercent(), 50, 'stream usage chunk is the fallback when top-level usage is absent')
})

test('session metrics: same-step attempt replaces the open slot; retry-started or finish closes it', () => {
  const tracker = new SessionMetricsTracker()
  tracker.onEvent(assistantAttempt(1, 1, 1000, [
    usageChunk(1000, { inputTokens: 1000, outputTokens: 10, cacheReadTokens: 500 }),
  ]))
  approx(tracker.cacheHitPercent(), 500 / 1500 * 100)

  // Same (turn, step) without a slot close replaces the provisional sample.
  tracker.onEvent(assistantAttempt(1, 1, 1100, [
    usageChunk(1100, { inputTokens: 1000, outputTokens: 40, cacheReadTokens: 2000 }),
  ]))
  approx(tracker.cacheHitPercent(), 2000 / 3000 * 100, 'open slot replacement must not double count')

  // llm/retry-started closes the replacement slot so the next attempt adds.
  tracker.onEvent(retryStarted(1, 1, 1200))
  tracker.onEvent(assistantMessage(1, 1, 1500, {
    usage: { inputTokens: 1000, outputTokens: 60, cacheReadTokens: 3000 },
  }))
  approx(tracker.cacheHitPercent(), (2000 + 3000) / (3000 + 4000) * 100)

  // An assistant/attempt carrying a finish chunk also closes the slot.
  tracker.onEvent(assistantAttempt(1, 2, 2000, [
    usageChunk(2000, { inputTokens: 3000, outputTokens: 5, cacheReadTokens: 1000 }),
    finishChunk(),
  ]))
  tracker.onEvent(assistantMessage(1, 2, 2200, {
    usage: { inputTokens: 1000, outputTokens: 5, cacheReadTokens: 1000 },
  }))
  approx(tracker.cacheHitPercent(), (2000 + 3000 + 1000 + 1000) / (3000 + 4000 + 4000 + 2000) * 100)
})

test('session metrics: exact decode speed sums steps and excludes tool wait', () => {
  const tracker = new SessionMetricsTracker()
  tracker.onEvent(turnStart(1, 1000))
  tracker.onEvent(stepStart(1, 1, 1000))
  tracker.onEvent(assistantMessage(1, 1, 1400, {
    usage: { inputTokens: 1000, outputTokens: 30, cacheReadTokens: 0 },
    // Leading empty fragment is skipped; first real token lands at 1100 + 0.
    stream: textStream(1100, [0, 100], ['', 'hello', ' world']),
  }))
  tracker.onEvent(stepEnd(1, 1, 1450))
  tracker.onEvent(event('tool/call', 1500, { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' }))
  tracker.onEvent(event('tool/result', 4000, { turn: 1, step: 1, message: { toolCallId: 'c1' } }))
  tracker.onEvent(stepStart(1, 2, 5000))
  tracker.onEvent(assistantMessage(1, 2, 5800, {
    usage: { inputTokens: 1200, outputTokens: 10, cacheReadTokens: 2400 },
    stream: textStream(5100, [50], ['x', 'y']),
  }))
  tracker.onEvent(stepEnd(1, 2, 5900))

  const metrics = tracker.onEvent(turnEnd(1, 9000))
  assert.deepEqual(metrics, {
    outputTokens: 40,
    decodeMs: 300 + 700,
    tokensPerSecond: 40,
  })

  // Turn accumulators reset: a turn with no timed output yields no metrics.
  tracker.onEvent(turnStart(2, 10000))
  tracker.onEvent(stepStart(2, 1, 10000))
  tracker.onEvent(assistantMessage(2, 1, 11000, {
    usage: { inputTokens: 1000, outputTokens: 12, cacheReadTokens: 0 },
    stream: textStream(10100, [0], ['ok']),
  }))
  assert.equal(tracker.onEvent(turnEnd(2, 11500))?.outputTokens, 12, 'second turn measures its own output')
})

test('session metrics: in-step retry keeps the first token time and sums attempt usage', () => {
  const tracker = new SessionMetricsTracker()
  tracker.onEvent(turnStart(1, 1000))
  tracker.onEvent(stepStart(1, 1, 1000))
  tracker.onEvent(assistantAttempt(1, 1, 1150, [
    ...textStream(1050, [0], ['partial']),
    usageChunk(1140, { inputTokens: 2000, outputTokens: 10, cacheReadTokens: 1500 }),
    finishChunk(),
  ]))
  tracker.onEvent(retryStarted(1, 1, 1200))
  tracker.onEvent(assistantMessage(1, 1, 1600, {
    usage: { inputTokens: 2000, outputTokens: 25, cacheReadTokens: 1800 },
    stream: [usageChunk(1590, { inputTokens: 2000, outputTokens: 25, cacheReadTokens: 1800 })],
  }))
  tracker.onEvent(stepEnd(1, 1, 1650))

  const metrics = tracker.onEvent(turnEnd(1, 2000))
  assert.ok(metrics !== undefined, 'retried step still reports decode metrics')
  assert.equal(metrics.outputTokens, 25, 'decode counts provider output tokens of the committed message')
  assert.equal(metrics.decodeMs, 550, 'decode runs from the first token seen for the step to the message')
  approx(metrics.tokensPerSecond, 25 / 0.55)
  approx(tracker.cacheHitPercent(), (1500 + 1800) / (3500 + 3800) * 100)

  // Retry wait (1200 -> 1600 minus nothing) is measured from the surviving first token.
  tracker.onEvent(turnStart(2, 3000))
  tracker.onEvent(stepStart(2, 1, 3000))
  tracker.onEvent(assistantAttempt(2, 1, 3100, [
    ...textStream(3020, [0], ['early']),
    usageChunk(3090, { inputTokens: 100, outputTokens: 3, cacheReadTokens: 0 }),
    finishChunk(),
  ]))
  tracker.onEvent(retryStarted(2, 1, 3150))
  tracker.onEvent(assistantMessage(2, 1, 3600, {
    usage: { inputTokens: 100, outputTokens: 7, cacheReadTokens: 0 },
    stream: textStream(3500, [0], ['late']),
  }))
  const second = tracker.onEvent(turnEnd(2, 3700))
  assert.equal(second?.decodeMs, 580, 'retry keeps the step first token instead of restarting at the retry')
  assert.equal(second?.outputTokens, 7)
})

test('session metrics: missing boundaries or usage suppress decode metrics', () => {
  const missingUsage = new SessionMetricsTracker()
  missingUsage.onEvent(turnStart(1, 1000))
  missingUsage.onEvent(stepStart(1, 1, 1000))
  missingUsage.onEvent(assistantMessage(1, 1, 1400, { stream: textStream(1100, [0], ['hi']) }))
  assert.equal(missingUsage.onEvent(turnEnd(1, 1500)), undefined, 'no output usage means no exact speed')

  const missingStep = new SessionMetricsTracker()
  missingStep.onEvent(turnStart(1, 1000))
  missingStep.onEvent(assistantMessage(1, 1, 1400, {
    usage: { inputTokens: 100, outputTokens: 20 },
    stream: textStream(1100, [0], ['hi']),
  }))
  assert.equal(missingStep.onEvent(turnEnd(1, 1500)), undefined, 'no step boundary means no decode window')

  const mismatchedStep = new SessionMetricsTracker()
  mismatchedStep.onEvent(turnStart(1, 1000))
  mismatchedStep.onEvent(stepStart(1, 1, 1000))
  mismatchedStep.onEvent(assistantMessage(1, 2, 1400, {
    usage: { inputTokens: 100, outputTokens: 20 },
    stream: textStream(1100, [0], ['hi']),
  }))
  assert.equal(mismatchedStep.onEvent(turnEnd(1, 1500)), undefined, 'message for another step is not timed')

  const noToken = new SessionMetricsTracker()
  noToken.onEvent(turnStart(1, 1000))
  noToken.onEvent(stepStart(1, 1, 1000))
  noToken.onEvent(assistantMessage(1, 1, 1400, {
    usage: { inputTokens: 100, outputTokens: 20 },
    stream: [usageChunk(1390, { inputTokens: 100, outputTokens: 20 })],
  }))
  assert.equal(noToken.onEvent(turnEnd(1, 1500)), undefined, 'no token delta means no first-token time')
})

test('assistantStreamFirstTokenTime reads raw chunks and packed runs', () => {
  assert.equal(assistantStreamFirstTokenTime(undefined), undefined)
  assert.equal(
    assistantStreamFirstTokenTime([
      { type: 'chunk', time: 900, chunk: { type: 'text-delta', text: '' } },
      { type: 'chunk', time: 910, chunk: { type: 'reasoning-delta', text: 'think' } },
    ]),
    910,
  )
  assert.equal(
    assistantStreamFirstTokenTime([
      { type: 'chunk', time: 800, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
      { type: 'text-chunks', time0: 500, dt: [10, 20], texts: ['', 'hi', '!'] },
    ]),
    510,
  )
  assert.equal(
    assistantStreamFirstTokenTime([
      { type: 'tool-call-chunks', time0: 700, name: 'read', args: ['', '{'], dt: [5] },
    ]),
    700,
  )
  assert.equal(
    assistantStreamFirstTokenTime([
      { type: 'tool-call-chunks', time0: 700, args: ['', '{'], dt: [5] },
    ]),
    705,
  )
  assert.equal(
    assistantStreamFirstTokenTime([
      { type: 'tool-call-chunks', time0: 700, args: [''], dt: [5] },
      { type: 'chunk', time: 750, chunk: { type: 'tool-call-delta', argumentsDelta: '{' } },
    ]),
    750,
  )
})

test('session metrics: telemetry folds usage, rhythm, compaction count, MCP tool split, and skill shadowing', () => {
  const tracker = new SessionMetricsTracker()
  assert.deepEqual(tracker.telemetry(), {
    compactionCount: 0,
    skillTokens: { catalogTokens: 0, loadedTokens: 0 },
  })

  // request/header separates mcp__* tools from built-in tools.
  tracker.onEvent(event('request/header', 900, {
    header: {
      tools: [
        { name: 'read_file', description: 'Read a file from disk', inputSchema: { type: 'object' } },
        { name: 'bash', description: 'Run a command', inputSchema: { type: 'object' } },
        { name: 'mcp__github__list_issues', description: 'List GitHub issues', inputSchema: { type: 'object' } },
        { name: 'mcp__github__get_pr', description: 'Get GitHub pull request details', inputSchema: { type: 'object' } },
      ],
    },
  }))

  // System catalog skill block & loaded skill block tracked by seq.
  tracker.onEvent({
    type: 'system/message',
    seq: 1,
    time: 950,
    data: {
      message: {
        role: 'system',
        content: [{ type: 'text', text: '<available_skills>alpha beta gamma delta</available_skills>' }],
      },
    },
  })
  tracker.onEvent({
    type: 'tool/result',
    seq: 5,
    time: 2600,
    data: {
      callId: 'c1',
      message: {
        role: 'tool',
        content: `<skill_content name="alpha">${'x'.repeat(200)}</skill_content>`,
      },
    },
  })

  tracker.onEvent(turnStart(1, 1000))
  tracker.onEvent(stepStart(1, 1, 1000))
  tracker.onEvent(assistantMessage(1, 1, 1800, {
    usage: { inputTokens: 1000, outputTokens: 80, cacheReadTokens: 4000, cacheWriteTokens: 500 },
    stream: textStream(1200, [0, 100], ['hello', ' world']),
  }))
  tracker.onEvent(stepEnd(1, 1, 1850))
  tracker.onEvent(event('tool/call', 2000, { turn: 1, step: 1, callId: 'c2', name: 'bash' }))
  tracker.onEvent(event('tool/result', 3500, { turn: 1, step: 1, callId: 'c2', message: { role: 'tool', content: 'ok' } }))
  tracker.onEvent(turnEnd(1, 3600))

  const beforeCompact = tracker.telemetry()
  assert.deepEqual(beforeCompact.tokenUsage, {
    uncachedInputTokens: 1000,
    cacheReadTokens: 4000,
    cacheWriteTokens: 500,
    outputTokens: 80,
  })
  assert.deepEqual(beforeCompact.sessionRhythm, {
    turns: 1,
    steps: 1,
    llmMs: 800,
    toolMs: 1500,
    ttftMs: 200,
    ttftSteps: 1,
    decodeMs: 600,
    decodeTokens: 80,
  })
  assert.equal(beforeCompact.compactionCount, 0)
  assert.ok((beforeCompact.toolSchemaSplit?.builtinToolsTokens ?? 0) > 0)
  assert.ok((beforeCompact.toolSchemaSplit?.mcpToolsTokens ?? 0) > 0)
  assert.ok(beforeCompact.skillTokens.catalogTokens > 0)
  assert.ok(beforeCompact.skillTokens.loadedTokens > 0)

  // Compaction shadows seq 5 (loaded skill) but preserves seq 1 (catalog) and increments compactionCount.
  tracker.onEvent(event('compaction/summary', 4000, { shadowedSeqs: [5] }))
  const afterCompact = tracker.telemetry()
  assert.equal(afterCompact.compactionCount, 1)
  assert.equal(afterCompact.skillTokens.loadedTokens, 0, 'shadowed skill_content is removed after compaction')
  assert.ok(afterCompact.skillTokens.catalogTokens > 0, 'unshadowed available_skills catalog remains')

  // compaction/prune removes shadowed seqs without incrementing compactionCount.
  tracker.onEvent(event('compaction/prune', 4100, { shadowedSeqs: [1] }))
  assert.equal(tracker.telemetry().compactionCount, 1)
  assert.equal(tracker.telemetry().skillTokens.catalogTokens, 0)

  tracker.reset()
  assert.deepEqual(tracker.telemetry(), {
    compactionCount: 0,
    skillTokens: { catalogTokens: 0, loadedTokens: 0 },
  })
})
