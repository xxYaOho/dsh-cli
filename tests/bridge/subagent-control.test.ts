import assert from 'node:assert/strict'
import test from 'node:test'
import type { BridgeEvent, StatusSnapshot } from '../../dist/protocol/types.js'
import { createSessionAdapter } from '../../dist/bridge/session-adapter.js'
import type {
  DshAgent,
  DshContext,
  DshSession,
  DshSessionEvent,
  DshSubagents,
} from '../../dist/bridge/dsh-types.js'

function baseStatus(): StatusSnapshot {
  return {
    provider: 'test-provider',
    model: 'test-model',
    routeSource: 'test',
    permission: 'workspace-write',
    planMode: false,
    cwd: '/tmp/test-cwd',
  }
}

interface SubagentControlHarness {
  adapter: ReturnType<typeof createSessionAdapter>
  sessionId: string
  parentSession: DshSession
  childSession: DshSession
  grandchildSession: DshSession
  events: BridgeEvent[]
  prompts: Array<{ requestId: string; childSessionId: string; delivery: string; text: string }>
  interrupts: string[]
  /** Make the DSH subagent control service appear or disappear mid-test. */
  setSubagents(subagents: DshSubagents | undefined): void
  emitCatalog(session: DshSession, childId: string, mode: string): void
}

async function createHarness(): Promise<SubagentControlHarness> {
  const events: BridgeEvent[] = []
  const listeners = new Map<string, Set<(session: DshSession, event: DshSessionEvent) => void>>()
  let sessionRef: DshSession | undefined
  const prompts: SubagentControlHarness['prompts'] = []
  const interrupts: string[] = []
  let subagentsService: DshSubagents | undefined

  const ctx = {
    on(event: string, listener: (session: DshSession, event: DshSessionEvent) => void) {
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
      return name === 'subagents' ? subagentsService : undefined
    },
    agents: {
      async create(params: { sessionId: string }) {
        const session: DshSession = { id: params.sessionId }
        const agent = {
          id: params.sessionId,
          ctx,
          session,
          status: 'idle',
          model: {
            current: () => ({ provider: 'test-provider', model: 'test-model' }),
            select: () => {},
          },
          followup: () => {},
          steer: () => {},
          cancel: () => {},
          whenIdle: async () => {},
        } as unknown as DshAgent
        sessionRef = session
        return { agent, dispose: async () => {} }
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
    buildStatus: async () => baseStatus(),
  })
  const created = await adapter.create({ cwd: '/tmp/test-cwd' })
  events.length = 0

  const emitSession = (session: DshSession, event: DshSessionEvent): void => {
    for (const listener of listeners.get('session/event') ?? []) listener(session, event)
  }

  const parentSession: DshSession = { id: created.sessionId }
  const childSession: DshSession = { id: 'child-1' }
  const grandchildSession: DshSession = { id: 'grandchild-1' }

  return {
    adapter,
    sessionId: created.sessionId,
    parentSession,
    childSession,
    grandchildSession,
    events,
    prompts,
    interrupts,
    setSubagents(service: DshSubagents | undefined) {
      subagentsService = service
    },
    emitCatalog(session: DshSession, childId: string, mode: string): void {
      emitSession(session, {
        type: 'subagent/catalog',
        data: { version: 3, childId, childCreatedAt: 1, name: `agent-${childId}`, mode },
      })
    },
  }
}

function recordingSubagents(harness: {
  prompts: SubagentControlHarness['prompts']
  interrupts: SubagentControlHarness['interrupts']
}, options?: { promptError?: unknown }): DshSubagents {
  return {
    async prompt(request) {
      harness.prompts.push({
        requestId: request.requestId,
        childSessionId: request.childSessionId,
        delivery: request.delivery,
        text: request.content.map((part) => part.text).join(''),
      })
      if (options?.promptError !== undefined) throw options.promptError
      return { messageId: `msg-${harness.prompts.length}` }
    },
    interruptByUser(childSessionId: string) {
      harness.interrupts.push(childSessionId)
      return { accepted: true }
    },
  }
}

test('agentSend delivers a steer prompt to a registered continuable child', async () => {
  const h = await createHarness()
  h.setSubagents(recordingSubagents(h))
  h.emitCatalog(h.parentSession, 'child-1', 'continuable')

  const result = await h.adapter.agentSend({
    sessionId: h.sessionId,
    agentSessionId: 'child-1',
    text: '请补充一个反例',
    delivery: 'steer',
  })

  assert.equal(result.messageId, 'msg-1')
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0]?.childSessionId, 'child-1')
  assert.equal(h.prompts[0]?.delivery, 'steer')
  assert.equal(h.prompts[0]?.text, '请补充一个反例')
  assert.match(h.prompts[0]?.requestId ?? '', /[\w-]{8}/)
})

test('agentSend refuses an unregistered target with SUBAGENT_NOT_FOUND', async () => {
  const h = await createHarness()
  h.setSubagents(recordingSubagents(h))
  await assert.rejects(
    () => h.adapter.agentSend({ sessionId: h.sessionId, agentSessionId: 'stranger', text: 'hi', delivery: 'queue' }),
    (error: { code?: string }) => error.code === 'SUBAGENT_NOT_FOUND',
  )
  assert.equal(h.prompts.length, 0)
})

test('agentSend refuses one-shot children with SUBAGENT_NOT_CONTINUABLE', async () => {
  const h = await createHarness()
  h.setSubagents(recordingSubagents(h))
  h.emitCatalog(h.parentSession, 'child-1', 'one-shot')
  await assert.rejects(
    () => h.adapter.agentSend({ sessionId: h.sessionId, agentSessionId: 'child-1', text: 'hi', delivery: 'queue' }),
    (error: { code?: string }) => error.code === 'SUBAGENT_NOT_CONTINUABLE',
  )
  assert.equal(h.prompts.length, 0)
})

test('agentSend reaches a grandchild through its parent catalog chain', async () => {
  const h = await createHarness()
  h.setSubagents(recordingSubagents(h))
  h.emitCatalog(h.parentSession, 'child-1', 'continuable')
  h.emitCatalog(h.childSession, 'grandchild-1', 'continuable')

  const result = await h.adapter.agentSend({
    sessionId: h.sessionId,
    agentSessionId: 'grandchild-1',
    text: '检查上一轮结论',
    delivery: 'queue',
  })

  assert.equal(result.messageId, 'msg-1')
  assert.equal(h.prompts[0]?.childSessionId, 'grandchild-1')
  assert.equal(h.prompts[0]?.delivery, 'queue')
})

test('agentSend rejects another session id even when the target is registered', async () => {
  const h = await createHarness()
  h.setSubagents(recordingSubagents(h))
  h.emitCatalog(h.parentSession, 'child-1', 'continuable')
  await assert.rejects(
    () => h.adapter.agentSend({ sessionId: 'other-session', agentSessionId: 'child-1', text: 'hi', delivery: 'queue' }),
    (error: { code?: string }) => error.code === 'SESSION_NOT_ACTIVE',
  )
})

test('agentSend validates text and delivery before calling the runtime', async () => {
  const h = await createHarness()
  h.setSubagents(recordingSubagents(h))
  h.emitCatalog(h.parentSession, 'child-1', 'continuable')
  const cases: Array<{ text: unknown; delivery: unknown }> = [
    { text: '', delivery: 'steer' },
    { text: '   ', delivery: 'steer' },
    { text: 42, delivery: 'steer' },
    { text: 'hi', delivery: 'later' },
  ]
  for (const params of cases) {
    await assert.rejects(
      () => h.adapter.agentSend({
        sessionId: h.sessionId,
        agentSessionId: 'child-1',
        text: params.text as string,
        delivery: params.delivery as 'steer',
      }),
      (error: { code?: string }) => error.code === 'INVALID_PARAMS',
    )
  }
  assert.equal(h.prompts.length, 0)
})

test('agentSend times out with SUBAGENT_SEND_TIMEOUT and aborts the runtime signal', async (t) => {
  const h = await createHarness()
  let captured: AbortSignal | undefined
  h.setSubagents({
    prompt(_request, signal) {
      captured = signal
      return new Promise((_resolve, reject) => {
        // Real DSH rejects the prompt synchronously when the carrier signal aborts.
        signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('subagent prompt was cancelled'), { code: 'gateway/cancelled' }))
        })
      })
    },
    interruptByUser: () => ({ accepted: true }),
  })
  h.emitCatalog(h.parentSession, 'child-1', 'continuable')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const pending = h.adapter.agentSend({
      sessionId: h.sessionId,
      agentSessionId: 'child-1',
      text: 'hello',
      delivery: 'steer',
    })
    await Promise.resolve()
    assert.equal(captured?.aborted, false)
    t.mock.timers.tick(9_999)
    await Promise.resolve()
    assert.equal(captured?.aborted, false, 'signal stays live before the bridge timeout')
    t.mock.timers.tick(1)
    await assert.rejects(
      pending,
      (error: { code?: string }) => error.code === 'SUBAGENT_SEND_TIMEOUT',
    )
    assert.equal(captured?.aborted, true, 'timeout aborts the runtime prompt signal')
  } finally {
    t.mock.timers.reset()
  }
})

test('agentSend clears its timeout timer after a successful prompt', async (t) => {
  const h = await createHarness()
  let captured: AbortSignal | undefined
  h.setSubagents({
    prompt(_request, signal) {
      captured = signal
      return Promise.resolve({ messageId: 'msg-1' })
    },
    interruptByUser: () => ({ accepted: true }),
  })
  h.emitCatalog(h.parentSession, 'child-1', 'continuable')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const result = await h.adapter.agentSend({
      sessionId: h.sessionId,
      agentSessionId: 'child-1',
      text: 'hello',
      delivery: 'steer',
    })
    assert.equal(result.messageId, 'msg-1')
    t.mock.timers.tick(60_000)
    assert.equal(captured?.aborted, false, 'a cleared timer must not abort the signal later')
  } finally {
    t.mock.timers.reset()
  }
})

test('agentSend maps DSH remote failures to stable protocol codes', async () => {
  const h = await createHarness()
  h.setSubagents(recordingSubagents(h, { promptError: Object.assign(new Error('child is cold'), { code: 'subagent/not-resumable' }) }))
  h.emitCatalog(h.parentSession, 'child-1', 'continuable')
  await assert.rejects(
    () => h.adapter.agentSend({ sessionId: h.sessionId, agentSessionId: 'child-1', text: 'hi', delivery: 'steer' }),
    (error: { code?: string; message?: string }) => error.code === 'SUBAGENT_NOT_RESUMABLE' && error.message === 'child is cold',
  )
})

test('agentSend reports SUBAGENT_CONTROL_UNAVAILABLE when the DSH service is absent', async () => {
  const h = await createHarness()
  h.emitCatalog(h.parentSession, 'child-1', 'continuable')
  await assert.rejects(
    () => h.adapter.agentSend({ sessionId: h.sessionId, agentSessionId: 'child-1', text: 'hi', delivery: 'steer' }),
    (error: { code?: string }) => error.code === 'SUBAGENT_CONTROL_UNAVAILABLE',
  )
})

test('agentInterrupt forwards a user-authority interrupt for any registered descendant', async () => {
  const h = await createHarness()
  h.setSubagents(recordingSubagents(h))
  h.emitCatalog(h.parentSession, 'child-1', 'external')
  const result = await h.adapter.agentInterrupt({ sessionId: h.sessionId, agentSessionId: 'child-1' })
  assert.deepEqual(result, { accepted: true })
  assert.deepEqual(h.interrupts, ['child-1'])
})

test('agentInterrupt refuses targets outside the active session tree', async () => {
  const h = await createHarness()
  h.setSubagents(recordingSubagents(h))
  await assert.rejects(
    () => h.adapter.agentInterrupt({ sessionId: h.sessionId, agentSessionId: 'stranger' }),
    (error: { code?: string }) => error.code === 'SUBAGENT_NOT_FOUND',
  )
  assert.equal(h.interrupts.length, 0)
})

test('agentInterrupt reports SUBAGENT_CONTROL_UNAVAILABLE when the DSH service is absent', async () => {
  const h = await createHarness()
  h.emitCatalog(h.parentSession, 'child-1', 'continuable')
  await assert.rejects(
    () => h.adapter.agentInterrupt({ sessionId: h.sessionId, agentSessionId: 'child-1' }),
    (error: { code?: string }) => error.code === 'SUBAGENT_CONTROL_UNAVAILABLE',
  )
})

test('agentSend still works after descendant tracking is released and re-registered', async () => {
  const h = await createHarness()
  h.setSubagents(recordingSubagents(h))
  h.emitCatalog(h.parentSession, 'child-1', 'continuable')
  const first = await h.adapter.agentSend({
    sessionId: h.sessionId,
    agentSessionId: 'child-1',
    text: 'first',
    delivery: 'steer',
  })
  assert.equal(first.messageId, 'msg-1')

  const next = await h.adapter.create({ cwd: '/tmp/test-cwd' })
  await assert.rejects(
    () => h.adapter.agentSend({
      sessionId: next.sessionId,
      agentSessionId: 'child-1',
      text: 'between',
      delivery: 'steer',
    }),
    (error: { code?: string }) => error.code === 'SUBAGENT_NOT_FOUND',
  )

  h.emitCatalog({ id: next.sessionId }, 'child-1', 'continuable')
  const second = await h.adapter.agentSend({
    sessionId: next.sessionId,
    agentSessionId: 'child-1',
    text: 'second',
    delivery: 'steer',
  })
  assert.equal(second.messageId, 'msg-2')
  assert.equal(h.prompts.length, 2)
})
