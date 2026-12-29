import assert from 'node:assert/strict'
import test from 'node:test'
import type { BridgeEvent, StatusSnapshot } from '../../dist/protocol/types.js'
import {
  createSessionAdapter,
  type SessionAdapterDeps,
} from '../../dist/bridge/session-adapter.js'
import type {
  DshAgent,
  DshAgentHandle,
  DshAssistantStreamEvent,
  DshCompaction,
  DshCompactionResult,
  DshContext,
  DshSession,
  DshSessionEvent,
} from '../../dist/bridge/dsh-types.js'

type Listener = (...args: unknown[]) => void

interface HarnessOptions {
  compactNow?: () => Promise<DshCompactionResult | null>
  buildStatus?: () => Promise<StatusSnapshot>
}

function baseStatus(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    provider: 'test-provider',
    model: 'test-model',
    routeSource: 'test',
    permission: 'workspace-write',
    planMode: false,
    cwd: '/tmp/test-cwd',
    ...overrides,
  }
}

async function createHarness(options: HarnessOptions = {}) {
  const events: BridgeEvent[] = []
  const listeners = new Map<string, Set<Listener>>()
  const services = new Map<string, unknown>()
  let createdAgent: DshAgent | undefined
  let createdSession: DshSession | undefined
  let buildStatusCalls = 0

  if (options.compactNow !== undefined) {
    services.set('compaction', { compactNow: options.compactNow } as DshCompaction)
  }

  const buildStatus: SessionAdapterDeps['buildStatus'] = async () => {
    buildStatusCalls += 1
    return activeBuildStatus()
  }
  let activeBuildStatus = async (): Promise<StatusSnapshot> => baseStatus()

  const ctx = {
    on(event: string, listener: Listener) {
      let set = listeners.get(event)
      if (set === undefined) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
      }
    },
    get(name: string) {
      return services.get(name)
    },
    agents: {
      async create(params: { sessionId: string }) {
        const session: DshSession = { id: params.sessionId }
        const agent = {
          id: params.sessionId,
          ctx,
          session,
          status: 'idle',
          inbox: { nextStep: [], nextTurn: [] },
          model: {
            current: () => ({ provider: 'test-provider', model: 'test-model' }),
            select: () => {},
          },
          followup: () => {},
          steer: () => {},
          cancel: () => {},
          whenIdle: async () => {},
        } as unknown as DshAgent
        createdAgent = agent
        createdSession = session
        return { agent, dispose: async () => {} } satisfies DshAgentHandle
      },
      async resume() {
        throw new Error('resume is not used in these tests')
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }),
    },
    sessionQuery: {
      listSessions: async () => [],
      readSession: async () => ({ events: [] }),
    },
    workingDirectory: {
      get: () => '/tmp/test-cwd',
      ensure: async () => '/tmp/test-cwd',
      set: async () => {},
    },
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => {
        throw new Error('resolveModelInfo is not used in these tests')
      },
    },
    skills: { list: async () => [] },
    credentials: {},
  } as unknown as DshContext

  const adapter = createSessionAdapter(ctx, {
    emit: (event) => events.push(event),
    buildStatus,
  })
  const created = await adapter.create({ cwd: '/tmp/test-cwd' })
  if (options.buildStatus !== undefined) activeBuildStatus = options.buildStatus
  events.length = 0
  buildStatusCalls = 0

  const emitListener = (event: string, ...args: unknown[]): void => {
    for (const listener of listeners.get(event) ?? []) listener(...args)
  }

  return {
    adapter,
    events,
    sessionId: created.sessionId,
    session: () => createdSession as DshSession,
    agent: () => createdAgent as DshAgent,
    buildStatusCalls: () => buildStatusCalls,
    emitSession(event: DshSessionEvent, session: DshSession = createdSession as DshSession): void {
      emitListener('session/event', session, event)
    },
    emitAgentEvent(event: string, payload: unknown): void {
      emitListener(event, payload)
    },
    emitStream(
      frame: DshAssistantStreamEvent['frame'],
      agent: DshAgent = createdAgent as DshAgent,
    ): void {
      emitListener('agent/assistant-stream', { agent, frame })
    },
  }
}

type Harness = Awaited<ReturnType<typeof createHarness>>

function turnStart(h: Harness, turn: number | string): void {
  h.emitSession({ type: 'turn/start', data: { turn } })
}

function turnEnd(h: Harness, turn: number | string): void {
  h.emitSession({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
}

function textOf(events: readonly BridgeEvent[]): string {
  return events
    .filter((event): event is Extract<BridgeEvent, { kind: 'text.delta' }> => event.kind === 'text.delta')
    .map((event) => event.text)
    .join('')
}

function resetsOf(events: readonly BridgeEvent[]): Array<Extract<BridgeEvent, { kind: 'turn.stream-reset' }>> {
  return events.filter(
    (event): event is Extract<BridgeEvent, { kind: 'turn.stream-reset' }> => event.kind === 'turn.stream-reset',
  )
}

test('same-attempt chunks with increasing revision never reset and concatenate text', async () => {
  const h = await createHarness()
  turnStart(h, 1)
  h.emitStream({ type: 'start', turn: 1, attemptId: 'a1', revision: 1 })
  h.emitStream({ type: 'chunk', attemptId: 'a1', revision: 2, chunk: { type: 'text-delta', text: 'Hel' } })
  h.emitStream({ type: 'chunk', attemptId: 'a1', revision: 3, chunk: { type: 'text-delta', text: 'lo ' } })
  h.emitStream({ type: 'chunk', attemptId: 'a1', revision: 4, chunk: { type: 'tool-call-delta', id: 'c1', name: 'read', argumentsDelta: '{' } })
  h.emitStream({ type: 'chunk', attemptId: 'a1', revision: 5, chunk: { type: 'tool-call-delta', id: 'c1', argumentsDelta: '}' } })
  h.emitStream({ type: 'end', attemptId: 'a1', revision: 6 })

  assert.deepEqual(resetsOf(h.events), [])
  assert.equal(textOf(h.events), 'Hello ')
  assert.deepEqual(
    h.events.filter((event) => event.kind === 'text.delta').map((event) => event.kind === 'text.delta' ? event.turnId : ''),
    ['1', '1'],
  )
})

test('switching attemptId inside one turn emits reset before the new chunk event', async () => {
  const h = await createHarness()
  turnStart(h, 1)
  h.emitStream({ type: 'start', turn: 1, attemptId: 'a1', revision: 1 })
  h.emitStream({ type: 'chunk', attemptId: 'a1', revision: 2, chunk: { type: 'text-delta', text: 'old' } })
  h.emitStream({ type: 'start', turn: 1, attemptId: 'a2', revision: 3 })
  h.emitStream({ type: 'chunk', attemptId: 'a2', revision: 4, chunk: { type: 'text-delta', text: 'new' } })
  h.emitStream({ type: 'chunk', attemptId: 'a2', revision: 5, chunk: { type: 'text-delta', text: ' more' } })

  assert.deepEqual(resetsOf(h.events), [{ kind: 'turn.stream-reset', turnId: '1' }])
  const resetIndex = h.events.findIndex((event) => event.kind === 'turn.stream-reset')
  const newDeltaIndex = h.events.findIndex((event) => event.kind === 'text.delta' && event.text === 'new')
  assert.ok(resetIndex !== -1 && newDeltaIndex > resetIndex, 'reset must precede the first chunk of the new attempt')
  assert.deepEqual(
    h.events.map((event) => event.kind),
    ['turn.started', 'text.delta', 'turn.stream-reset', 'text.delta', 'text.delta'],
  )
  assert.equal(textOf(h.events), 'oldnew more')
})

test('attempt switch is detected from chunk frames alone and from tool-call deltas', async () => {
  const h = await createHarness()
  turnStart(h, 2)
  h.emitStream({ type: 'chunk', attemptId: 'a1', revision: 1, chunk: { type: 'text-delta', text: 'first' } })
  h.emitStream({ type: 'chunk', attemptId: 'a2', revision: 2, chunk: { type: 'text-delta', text: 'second' } })
  assert.deepEqual(resetsOf(h.events), [{ kind: 'turn.stream-reset', turnId: '2' }])

  h.events.length = 0
  turnStart(h, 3)
  h.emitStream({ type: 'chunk', attemptId: 'b1', revision: 1, chunk: { type: 'tool-call-delta', id: 'call-1', name: 'read', argumentsDelta: '{' } })
  h.emitStream({ type: 'chunk', attemptId: 'b2', revision: 2, chunk: { type: 'text-delta', text: 'after retry' } })
  assert.deepEqual(resetsOf(h.events), [{ kind: 'turn.stream-reset', turnId: '3' }])
  assert.deepEqual(
    h.events.map((event) => event.kind),
    ['turn.started', 'tool.call.delta', 'turn.stream-reset', 'text.delta'],
  )
})

test('previous attempt without emitted deltas updates tracking without reset', async () => {
  const h = await createHarness()
  turnStart(h, 1)
  h.emitStream({ type: 'start', turn: 1, attemptId: 'a1', revision: 1 })
  h.emitStream({ type: 'start', turn: 1, attemptId: 'a2', revision: 2 })
  h.emitStream({ type: 'chunk', attemptId: 'a2', revision: 3, chunk: { type: 'text-delta', text: 'only' } })
  h.emitStream({ type: 'chunk', attemptId: 'a3', revision: 4, chunk: { type: 'text-delta', text: ' next' } })

  // a2 emitted a delta, so switching to a3 now resets; no reset happened for a1 -> a2.
  assert.deepEqual(resetsOf(h.events), [{ kind: 'turn.stream-reset', turnId: '1' }])
  assert.equal(textOf(h.events), 'only next')
})

test('empty or missing attemptId frames keep legacy behavior and never trigger reset by themselves', async () => {
  const h = await createHarness()
  turnStart(h, 1)
  h.emitStream({ type: 'start', turn: 1 })
  h.emitStream({ type: 'chunk', turn: 1, chunk: { type: 'text-delta', text: 'legacy ' } })
  h.emitStream({ type: 'chunk', turn: 1, chunk: { type: 'text-delta', text: 'stream' } })
  assert.deepEqual(resetsOf(h.events), [])
  assert.equal(textOf(h.events), 'legacy stream')

  h.events.length = 0
  turnStart(h, 2)
  h.emitStream({ type: 'chunk', attemptId: 'a1', revision: 1, chunk: { type: 'text-delta', text: 'one' } })
  h.emitStream({ type: 'chunk', attemptId: '', revision: 2, chunk: { type: 'text-delta', text: ' empty' } })
  h.emitStream({ type: 'chunk', revision: 3, chunk: { type: 'text-delta', text: ' missing' } })
  assert.deepEqual(resetsOf(h.events), [])
  assert.equal(textOf(h.events), 'one empty missing')
  h.emitStream({ type: 'chunk', attemptId: 'a2', revision: 4, chunk: { type: 'text-delta', text: ' switched' } })
  assert.deepEqual(resetsOf(h.events), [{ kind: 'turn.stream-reset', turnId: '2' }])
})

test('turn/start and turn/end reset attempt tracking', async () => {
  const h = await createHarness()
  turnStart(h, 1)
  h.emitStream({ type: 'chunk', attemptId: 'a1', revision: 1, chunk: { type: 'text-delta', text: 'turn one' } })
  turnEnd(h, 1)
  turnStart(h, 2)
  h.emitStream({ type: 'chunk', attemptId: 'a2', revision: 1, chunk: { type: 'text-delta', text: 'turn two' } })
  assert.deepEqual(resetsOf(h.events), [])

  h.events.length = 0
  turnStart(h, 3)
  h.emitStream({ type: 'chunk', attemptId: 'b1', revision: 1, chunk: { type: 'text-delta', text: 'x' } })
  turnStart(h, 4)
  h.emitStream({ type: 'chunk', attemptId: 'b2', revision: 1, chunk: { type: 'text-delta', text: 'y' } })
  turnEnd(h, 4)
  assert.deepEqual(resetsOf(h.events), [])
  assert.deepEqual(
    h.events.filter((event) => event.kind === 'turn.finished').map((event) => event.kind === 'turn.finished' ? event.turnId : ''),
    ['4'],
  )
})

test('durable session events and fold unaffected paths do not emit stream resets', async () => {
  const h = await createHarness()
  turnStart(h, 1)
  h.emitSession({
    type: 'assistant/message',
    data: { turn: 1, message: { content: [{ type: 'text', text: 'durable' }] } },
  })
  h.emitStream({ type: 'chunk', attemptId: 'a1', revision: 1, chunk: { type: 'text-delta', text: 'live' } })
  assert.deepEqual(resetsOf(h.events), [])
  assert.deepEqual(h.events.map((event) => event.kind), ['turn.started', 'text.delta'])
})

test('other sessions and session switches cannot leak attempt tracking', async () => {
  const h = await createHarness()
  const otherAgent = { id: 'other-session' } as unknown as DshAgent
  const otherSession: DshSession = { id: 'other-session' }
  turnStart(h, 1)
  h.emitStream({ type: 'chunk', attemptId: 'a1', revision: 1, chunk: { type: 'text-delta', text: 'old' } })
  h.emitStream({ type: 'chunk', attemptId: 'a2', revision: 2, chunk: { type: 'text-delta', text: 'ignored' } }, otherAgent)
  h.emitSession({ type: 'turn/start', data: { turn: 9 } }, otherSession)
  h.emitStream({ type: 'chunk', attemptId: 'a3', revision: 3, chunk: { type: 'text-delta', text: 'ignored' } }, otherAgent)
  assert.deepEqual(resetsOf(h.events), [])
  assert.equal(textOf(h.events), 'old')

  const second = await h.adapter.create({ cwd: '/tmp/other-cwd' })
  h.events.length = 0
  turnStart(h, 1)
  h.emitStream({ type: 'chunk', attemptId: 'a1', revision: 1, chunk: { type: 'text-delta', text: 'fresh' } })
  assert.deepEqual(resetsOf(h.events), [])
  assert.equal(textOf(h.events), 'fresh')
  assert.notEqual(second.sessionId, h.sessionId)
})

test('turn/end metrics and session cache hit follow durable usage and reset across sessions', async () => {
  const h = await createHarness()
  const firstSession = h.session()
  assert.equal(h.adapter.getCacheHitPercent?.(firstSession), undefined, 'fresh session has no cache reading')

  turnStart(h, 1)
  h.emitSession({ type: 'step/start', time: 1000, data: { turn: 1, step: 1 } })
  h.emitSession({
    type: 'assistant/message',
    time: 1250,
    data: {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      stream: [{ type: 'text-chunks', time0: 1100, dt: [0], texts: ['hi', '!'] }],
      usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 3000 },
    },
  })
  assert.equal(h.adapter.getCacheHitPercent?.(firstSession), 75)

  h.emitSession({ type: 'turn/end', time: 1500, data: { turn: 1, reason: { kind: 'completed' } } })
  const finished = h.events.find((event) => event.kind === 'turn.finished')
  assert.ok(finished !== undefined && finished.kind === 'turn.finished')
  assert.deepEqual(finished.metrics, {
    outputTokens: 50,
    decodeMs: 150,
    tokensPerSecond: 50 / 0.15,
  })

  h.events.length = 0
  await h.adapter.create({ cwd: '/tmp/other-cwd' })
  assert.equal(h.adapter.getCacheHitPercent?.(firstSession), undefined, 'previous session reading is not exposed')
  assert.equal(h.adapter.getCacheHitPercent?.(h.session()), undefined, 'new session starts with no cache reading')

  turnStart(h, 1)
  h.emitSession({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  const noMetrics = h.events.find((event) => event.kind === 'turn.finished')
  assert.ok(noMetrics !== undefined && noMetrics.kind === 'turn.finished')
  assert.equal(noMetrics.metrics, undefined, 'turn without timed output omits metrics')
})

test('compact emits refreshed status before resolving a successful result', async () => {
  const refreshed = baseStatus({ contextPercent: 42, contextTokens: 4200, contextWindow: 10000 })
  let releaseStatus!: () => void
  const pendingStatus = new Promise<StatusSnapshot>((resolve) => {
    releaseStatus = () => resolve(refreshed)
  })
  let compactCalls = 0
  const h = await createHarness({
    compactNow: async () => {
      compactCalls += 1
      return { summarySeq: 7, shadowedTokenCount: 1234 }
    },
    buildStatus: () => pendingStatus,
  })

  const pending = h.adapter.compact({ sessionId: h.sessionId })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(compactCalls, 1)
  assert.equal(h.buildStatusCalls(), 1)
  assert.deepEqual(h.events, [], 'compact must wait for the refreshed status before emitting or returning')

  releaseStatus()
  const result = await pending
  assert.deepEqual(result, { compacted: true, summarySeq: 7, shadowedTokenCount: 1234 })
  assert.deepEqual(h.events, [{ kind: 'status.updated', status: refreshed }])
})

test('compact with null result neither reports success nor re-emits status', async () => {
  const h = await createHarness({
    compactNow: async () => null,
  })
  const result = await h.adapter.compact({ sessionId: h.sessionId })
  assert.deepEqual(result, { compacted: false })
  assert.equal(h.buildStatusCalls(), 0)
  assert.deepEqual(h.events, [])
})

test('compact still resolves successfully when status refresh throws', async () => {
  const h = await createHarness({
    compactNow: async () => ({ summarySeq: 3 }),
    buildStatus: async () => {
      throw new Error('status unavailable')
    },
  })
  const result = await h.adapter.compact({ sessionId: h.sessionId })
  assert.deepEqual(result, { compacted: true, summarySeq: 3 })
  assert.equal(h.buildStatusCalls(), 1)
  assert.deepEqual(h.events, [])
})

test('turn.send routes mode steer to agent.steer and followup to agent.followup', async () => {
  const h = await createHarness()
  const calls: Array<{ mode: 'steer' | 'followup'; text: string; id: string }> = []
  const agent = h.agent()
  agent.steer = (message) => {
    calls.push({ mode: 'steer', text: message.content[0]?.text ?? '', id: message.id })
  }
  agent.followup = (message) => {
    calls.push({ mode: 'followup', text: message.content[0]?.text ?? '', id: message.id })
  }

  const steerResult = await h.adapter.send({
    sessionId: h.sessionId,
    text: '插话当前轮',
    files: [],
    messageId: 'client-steer-1',
    mode: 'steer',
  })
  const followResult = await h.adapter.send({ sessionId: h.sessionId, text: '排队下一轮', files: [], mode: 'followup' })
  assert.deepEqual(calls.map(({ mode, text }) => ({ mode, text })), [
    { mode: 'steer', text: '插话当前轮' },
    { mode: 'followup', text: '排队下一轮' },
  ])
  assert.equal(steerResult.messageId, 'client-steer-1')
  assert.equal(calls[0]?.id, 'client-steer-1')
  assert.equal(followResult.messageId, calls[1]?.id)
  assert.ok(calls.every((call) => call.id.length > 0))
})

test('step/start emits turn.step-started, resets attempt tracking, and keeps same-step retry resets', async () => {
  const h = await createHarness()
  turnStart(h, 1)
  h.emitSession({ type: 'step/start', data: { turn: 1, step: 1 } })
  h.emitStream({ type: 'chunk', attemptId: 'a1', revision: 1, chunk: { type: 'text-delta', text: 'step one' } })
  // Same step retry still resets the current attempt.
  h.emitStream({ type: 'chunk', attemptId: 'a2', revision: 2, chunk: { type: 'text-delta', text: ' retry' } })
  h.emitSession({ type: 'step/start', data: { turn: 1, step: 2 } })
  h.emitStream({ type: 'chunk', attemptId: 'b1', revision: 3, chunk: { type: 'text-delta', text: ' step two' } })

  assert.deepEqual(resetsOf(h.events), [{ kind: 'turn.stream-reset', turnId: '1' }])
  assert.deepEqual(
    h.events.map((event) => event.kind),
    ['turn.started', 'turn.step-started', 'text.delta', 'turn.stream-reset', 'text.delta', 'turn.step-started', 'text.delta'],
  )
  assert.deepEqual(
    h.events.filter((event) => event.kind === 'turn.step-started'),
    [
      { kind: 'turn.step-started', turnId: '1', step: 1 },
      { kind: 'turn.step-started', turnId: '1', step: 2 },
    ],
  )
  assert.equal(textOf(h.events), 'step one retry step two')
})

function setInbox(h: Harness, queues: { nextStep?: unknown[]; nextTurn?: unknown[] }): void {
  ;(h.agent() as unknown as { inbox: { nextStep: readonly unknown[]; nextTurn: readonly unknown[] } }).inbox = {
    nextStep: queues.nextStep ?? [],
    nextTurn: queues.nextTurn ?? [],
  }
}

test('steer inbox events stay non-terminal until user/message and discard still wins after received', async () => {
  const h = await createHarness()
  const steered: Array<{ id: string }> = []
  const followed: Array<{ id: string }> = []
  const agent = h.agent()
  agent.steer = (message) => {
    steered.push({ id: message.id })
  }
  agent.followup = (message) => {
    followed.push({ id: message.id })
  }

  const first = await h.adapter.send({
    sessionId: h.sessionId,
    text: '第一条插话',
    files: [],
    messageId: 'steer-client-1',
    mode: 'steer',
  })
  const followup = await h.adapter.send({ sessionId: h.sessionId, text: '排队消息', files: [], mode: 'followup' })
  assert.equal(first.messageId, 'steer-client-1')
  assert.equal(steered[0]?.id, 'steer-client-1')
  assert.equal(followup.messageId, followed[0]?.id)

  // Ignore other sessions, follow-up messages, and unknown message ids.
  h.emitAgentEvent('agent/inbox/claimed', { agent: { id: 'other-session' }, message: { id: first.messageId }, turn: 1 })
  h.emitAgentEvent('agent/inbox/claimed', { agent: { id: h.sessionId }, message: { id: followup.messageId }, turn: 1 })
  h.emitAgentEvent('agent/inbox/claimed', { agent: { id: h.sessionId }, message: { id: 'unknown-message' }, turn: 1 })
  assert.equal(h.events.length, 0)

  // Pre-step claim is only an intermediate receipt; it is not a terminal read.
  h.emitAgentEvent('agent/inbox/claimed', { agent: h.agent(), message: { id: first.messageId }, turn: 1 })
  assert.deepEqual(h.events, [{ kind: 'steer.received', messageId: first.messageId }])

  // A message received then discarded (for example cancelled during pre-step) is terminal.
  h.emitAgentEvent('agent/inbox/discarded', { agent: h.agent(), message: { id: first.messageId } })
  assert.deepEqual(h.events, [
    { kind: 'steer.received', messageId: first.messageId },
    { kind: 'steer.discarded', messageId: first.messageId },
  ])
  const afterDiscard = h.events.length
  h.emitAgentEvent('agent/inbox/claimed', { agent: h.agent(), message: { id: first.messageId }, turn: 2 })
  h.emitAgentEvent('agent/inbox/inserted', { agent: h.agent(), message: { id: first.messageId } })
  assert.equal(h.events.length, afterDiscard)

  // A failed pre-step returns the message to the queue; a later claim + user/message settles the read.
  h.events.length = 0
  const second = await h.adapter.send({
    sessionId: h.sessionId,
    text: '第二条插话',
    files: [],
    messageId: 'steer-client-2',
    mode: 'steer',
  })
  h.emitAgentEvent('agent/inbox/claimed', { agent: h.agent(), message: { id: second.messageId }, turn: 1 })
  h.emitAgentEvent('agent/inbox/inserted', { agent: h.agent(), message: { id: second.messageId } })
  h.emitAgentEvent('agent/inbox/claimed', { agent: h.agent(), message: { id: second.messageId }, turn: 2 })
  assert.deepEqual(h.events, [
    { kind: 'steer.received', messageId: second.messageId },
    { kind: 'steer.requeued', messageId: second.messageId },
    { kind: 'steer.received', messageId: second.messageId },
  ])
  h.emitSession({
    type: 'user/message',
    data: {
      id: second.messageId,
      role: 'user',
      content: [{ type: 'text', text: '第二条插话' }],
      source: { kind: 'user' },
    },
  })
  assert.deepEqual(h.events.at(-1), { kind: 'steer.claimed', messageId: second.messageId })
  const afterClaim = h.events.length
  h.emitAgentEvent('agent/inbox/discarded', { agent: h.agent(), message: { id: second.messageId } })
  h.emitAgentEvent('agent/inbox/claimed', { agent: h.agent(), message: { id: second.messageId }, turn: 3 })
  assert.equal(h.events.length, afterClaim, 'user/message settles the steer read state')
})

test('turn/end discards tracked steers missing from inbox queues and keeps queued ones', async () => {
  const h = await createHarness()
  h.agent().steer = () => {}

  const missing = await h.adapter.send({
    sessionId: h.sessionId,
    text: '静默丢弃的插话',
    files: [],
    messageId: 'steer-missing',
    mode: 'steer',
  })
  const queued = await h.adapter.send({
    sessionId: h.sessionId,
    text: '归还队列的插话',
    files: [],
    messageId: 'steer-queued',
    mode: 'steer',
  })
  h.emitAgentEvent('agent/inbox/claimed', { agent: h.agent(), message: { id: missing.messageId }, turn: 1 })
  h.events.length = 0
  setInbox(h, { nextTurn: [{ id: queued.messageId }] })
  h.emitSession({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
  assert.deepEqual(
    h.events.map((event) => event.kind === 'steer.discarded' ? `discard:${event.messageId}` : event.kind),
    [`discard:${missing.messageId}`, 'turn.finished'],
  )
  assert.equal(h.events[0]?.kind === 'steer.discarded' ? h.events[0].messageId : '', missing.messageId)

  // The queued identity survives turn/end and settles on its later user/message.
  h.emitSession({
    type: 'user/message',
    data: {
      id: queued.messageId,
      role: 'user',
      content: [{ type: 'text', text: '归还队列的插话' }],
      source: { kind: 'user' },
    },
  })
  assert.deepEqual(h.events.at(-1), { kind: 'steer.claimed', messageId: queued.messageId })

  // A received message missing from both queues at turn/end is discarded (claim cancelled during pre-step).
  const cancelledInPreStep = await h.adapter.send({
    sessionId: h.sessionId,
    text: '预占后取消的插话',
    files: [],
    messageId: 'steer-pre-step-cancel',
    mode: 'steer',
  })
  h.emitAgentEvent('agent/inbox/claimed', { agent: h.agent(), message: { id: cancelledInPreStep.messageId }, turn: 2 })
  h.events.length = 0
  setInbox(h, {})
  h.emitSession({ type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted' } } })
  assert.deepEqual(
    h.events.map((event) => event.kind === 'steer.discarded' ? `discard:${event.messageId}` : event.kind),
    [`discard:${cancelledInPreStep.messageId}`, 'turn.finished'],
  )
})

test('switching sessions drops pending steer tracking from the previous session', async () => {
  const h = await createHarness()
  h.agent().steer = () => {}
  const steer = await h.adapter.send({
    sessionId: h.sessionId,
    text: '切换前的插话',
    files: [],
    messageId: 'steer-before-switch',
    mode: 'steer',
  })
  await h.adapter.create({ cwd: '/tmp/other-cwd' })
  h.events.length = 0
  h.emitAgentEvent('agent/inbox/claimed', { agent: { id: h.sessionId }, message: { id: steer.messageId }, turn: 1 })
  h.emitAgentEvent('agent/inbox/discarded', { agent: { id: h.sessionId }, message: { id: steer.messageId } })
  assert.equal(h.events.length, 0)
})
