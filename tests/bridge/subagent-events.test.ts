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
  DshContext,
  DshSession,
  DshSessionEvent,
} from '../../dist/bridge/dsh-types.js'

type Listener = (...args: unknown[]) => void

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

async function createHarness() {
  const events: BridgeEvent[] = []
  const listeners = new Map<string, Set<Listener>>()
  let createdSession: DshSession | undefined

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
    get() {
      return undefined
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
    buildStatus: async () => baseStatus(),
  })
  const created = await adapter.create({ cwd: '/tmp/test-cwd' })
  events.length = 0

  const emitListener = (event: string, ...args: unknown[]): void => {
    for (const listener of listeners.get(event) ?? []) listener(...args)
  }

  return {
    adapter,
    events,
    sessionId: created.sessionId,
    session: () => createdSession as DshSession,
    emitSession(event: DshSessionEvent, session: DshSession = createdSession as DshSession): void {
      emitListener('session/event', session, event)
    },
    childSession(id: string): DshSession {
      return { id }
    },
  }
}

type Harness = Awaited<ReturnType<typeof createHarness>>

function catalog(childId: string, name: string, label = '计算一个加法问题'): DshSessionEvent {
  return {
    type: 'subagent/catalog',
    data: { version: 3, childId, childCreatedAt: 1, name, mode: 'continuable', label },
  }
}

function delegationCall(turn: number, callId: string, name: string): DshSessionEvent {
  return {
    type: 'tool/call',
    data: { turn, callId, name: 'subagent', arguments: JSON.stringify({ name, description: 'd', prompt: 'p' }) },
  }
}

function childTurnStart(turn: number): DshSessionEvent {
  return { type: 'turn/start', data: { turn } }
}

function childTurnEnd(turn: number, reason: unknown = { kind: 'completed' }): DshSessionEvent {
  return { type: 'turn/end', data: { turn, reason } }
}

function childToolCall(turn: number, callId: string, name: string): DshSessionEvent {
  return { type: 'tool/call', data: { turn, callId, name, arguments: '{"path":"a.ts"}' } }
}

function childToolResult(turn: number, callId: string, text: string, isError = false): DshSessionEvent {
  return {
    type: 'tool/result',
    data: { turn, message: { toolCallId: callId, isError: isError || undefined, content: [{ type: 'text', text }] } },
  }
}

function childAssistant(turn: number, blocks: Array<{ type: string; text: string }>): DshSessionEvent {
  return { type: 'assistant/message', data: { turn, message: { content: blocks } } }
}

function settledNotice(turn: number, body: {
  summary: string
  closing: string
  sender: string
  stopReason?: string
}): DshSessionEvent {
  return {
    type: 'user/message',
    data: {
      turn,
      source: {
        kind: 'subagent-settled',
        form: 'notice',
        summary: body.summary,
        ...(body.stopReason === undefined ? {} : { stopReason: body.stopReason }),
        senderSessionId: body.sender,
      },
      content: [
        { type: 'text', text: body.summary },
        { type: 'text', text: 'Its closing message:' },
        { type: 'text', text: body.closing },
      ],
    },
  }
}

test('catalog registers a child and binds it to the open delegation call', async () => {
  const h = await createHarness()
  h.emitSession({ type: 'turn/start', data: { turn: 1 } })
  h.emitSession(delegationCall(1, 'call-a', 'calc'))
  h.emitSession(catalog('child-1', 'calc'))

  const started = h.events.filter((event) => event.kind === 'subagent.started')
  assert.equal(started.length, 1)
  assert.deepEqual(started[0], {
    kind: 'subagent.started',
    agentSessionId: 'child-1',
    parentSessionId: h.sessionId,
    parentCallId: 'call-a',
    name: 'calc',
    label: '计算一个加法问题',
    depth: 1,
    mode: 'continuable',
  })
})

test('catalog without a matching name falls back to the oldest open delegation call', async () => {
  const h = await createHarness()
  h.emitSession({ type: 'turn/start', data: { turn: 1 } })
  h.emitSession(delegationCall(1, 'call-early', 'one'))
  h.emitSession(delegationCall(1, 'call-late', 'two'))
  h.emitSession(catalog('child-1', 'unrelated-name'))

  const started = h.events.find((event) => event.kind === 'subagent.started')
  assert.ok(started?.kind === 'subagent.started')
  assert.equal(started.parentCallId, 'call-early')
})

test('child session events forward as subagent events with tool names and summaries', async () => {
  const h = await createHarness()
  const child = h.childSession('child-1')
  h.emitSession({ type: 'turn/start', data: { turn: 1 } })
  h.emitSession(delegationCall(1, 'call-a', 'calc'))
  h.emitSession(catalog('child-1', 'calc'))
  h.events.length = 0

  h.emitSession(childTurnStart(1), child)
  h.emitSession(childToolCall(1, 'c-tool', 'read'), child)
  h.emitSession(childToolResult(1, 'c-tool', 'file text'), child)
  h.emitSession(childAssistant(1, [
    { type: 'reasoning', text: 'thinking through' },
    { type: 'text', text: 'the answer is 4' },
  ]), child)
  h.emitSession(childTurnEnd(1), child)

  assert.deepEqual(h.events.map((event) => event.kind), [
    'subagent.turn.started',
    'subagent.tool.started',
    'subagent.tool.finished',
    'subagent.text',
    'subagent.text',
    'subagent.turn.finished',
  ])
  const toolFinished = h.events[2]
  assert.ok(toolFinished?.kind === 'subagent.tool.finished')
  assert.equal(toolFinished.agentSessionId, 'child-1')
  assert.equal(toolFinished.callId, 'c-tool')
  assert.equal(toolFinished.name, 'read')
  assert.equal(toolFinished.ok, true)
  assert.equal(toolFinished.summary, 'file text')
  const text = h.events.filter((event): event is Extract<BridgeEvent, { kind: 'subagent.text' }> => event.kind === 'subagent.text')
  assert.deepEqual(text.map((event) => event.channel), ['thinking', 'assistant'])
  assert.deepEqual(text.map((event) => event.text), ['thinking through', 'the answer is 4'])
  const turnFinished = h.events[5]
  assert.ok(turnFinished?.kind === 'subagent.turn.finished')
  assert.deepEqual(turnFinished, {
    kind: 'subagent.turn.finished',
    agentSessionId: 'child-1',
    turnId: '1',
    reason: 'completed',
  })
})

test('failed child tool result carries error state and unknown names fall back', async () => {
  const h = await createHarness()
  const child = h.childSession('child-1')
  h.emitSession({ type: 'turn/start', data: { turn: 1 } })
  h.emitSession(delegationCall(1, 'call-a', 'calc'))
  h.emitSession(catalog('child-1', 'calc'))
  h.events.length = 0

  h.emitSession(childToolResult(1, 'orphan-call', 'boom', true), child)
  const finished = h.events.find((event): event is Extract<BridgeEvent, { kind: 'subagent.tool.finished' }> => event.kind === 'subagent.tool.finished')
  assert.ok(finished)
  assert.equal(finished.ok, false)
  assert.equal(finished.name, 'unknown')
  assert.equal(finished.summary, 'boom')
})

test('settled notice emits turn.notice and subagent.finished with closing text', async () => {
  const h = await createHarness()
  h.emitSession({ type: 'turn/start', data: { turn: 7 } })
  h.emitSession(delegationCall(7, 'call-a', 'calc'))
  h.emitSession(catalog('child-1', 'calc'))
  h.events.length = 0

  h.emitSession(settledNotice(7, {
    summary: 'Background subagent calc finished.',
    closing: 'CHILD_DONE 4',
    sender: 'child-1',
    stopReason: 'completed',
  }))

  const notice = h.events.find((event): event is Extract<BridgeEvent, { kind: 'turn.notice' }> => event.kind === 'turn.notice')
  assert.ok(notice)
  assert.equal(notice.turnId, '7')
  assert.equal(notice.agentSessionId, 'child-1')
  assert.equal(notice.name, 'calc')
  assert.equal(notice.summary, 'Background subagent calc finished.')
  assert.equal(notice.stopReason, 'completed')
  assert.match(notice.text, /Its closing message:/)
  assert.match(notice.text, /CHILD_DONE 4/)

  const finished = h.events.find((event): event is Extract<BridgeEvent, { kind: 'subagent.finished' }> => event.kind === 'subagent.finished')
  assert.ok(finished)
  assert.deepEqual(finished, {
    kind: 'subagent.finished',
    agentSessionId: 'child-1',
    parentSessionId: h.sessionId,
    name: 'calc',
    label: '计算一个加法问题',
    summary: 'Background subagent calc finished.',
    closingText: 'CHILD_DONE 4',
    stopReason: 'completed',
  })
})

test('settled notice without closing marker omits closingText and dedupes repeats', async () => {
  const h = await createHarness()
  h.emitSession({ type: 'turn/start', data: { turn: 1 } })
  h.emitSession(delegationCall(1, 'call-a', 'calc'))
  h.emitSession(catalog('child-1', 'calc'))
  h.events.length = 0

  const message: DshSessionEvent = {
    type: 'user/message',
    data: {
      turn: 1,
      source: { kind: 'subagent-settled', form: 'notice', summary: 'calc finished.', stopReason: 'aborted', senderSessionId: 'child-1' },
      content: [{ type: 'text', text: 'calc finished. It left no closing message.' }],
    },
  }
  h.emitSession(message)
  assert.equal(h.events.length, 2)
  const finished = h.events.find((event): event is Extract<BridgeEvent, { kind: 'subagent.finished' }> => event.kind === 'subagent.finished')
  assert.ok(finished)
  assert.equal(finished.closingText, undefined)
  assert.equal(finished.stopReason, 'aborted')

  h.events.length = 0
  h.emitSession(message)
  assert.deepEqual(h.events.map((event) => event.kind), ['turn.notice'])
})

test('identical aborted settlements with distinct message ids each emit subagent.finished', async () => {
  const h = await createHarness()
  h.emitSession({ type: 'turn/start', data: { turn: 1 } })
  h.emitSession(delegationCall(1, 'call-a', 'calc'))
  h.emitSession(catalog('child-1', 'calc'))
  h.events.length = 0

  const aborted = (id: string): DshSessionEvent => ({
    type: 'user/message',
    data: {
      id,
      turn: 1,
      source: {
        kind: 'subagent-settled',
        form: 'notice',
        summary: 'Background subagent calc was stopped before it finished.',
        stopReason: 'aborted',
        senderSessionId: 'child-1',
      },
      content: [{ type: 'text', text: 'Background subagent calc was stopped before it finished.' }],
    },
  })

  h.emitSession(aborted('msg-1'))
  h.emitSession(aborted('msg-1'))
  h.emitSession(aborted('msg-2'))
  h.emitSession(aborted('msg-2'))

  const finished = h.events.filter(
    (event): event is Extract<BridgeEvent, { kind: 'subagent.finished' }> => event.kind === 'subagent.finished',
  )
  assert.equal(finished.length, 2)
  assert.deepEqual(
    finished.map((event) => event.stopReason),
    ['aborted', 'aborted'],
  )
  assert.equal(h.events.filter((event) => event.kind === 'turn.notice').length, 4)
})

test('settlement message ids dedupe non-adjacent repeats and keep bounded history', async () => {
  const h = await createHarness()
  h.emitSession({ type: 'turn/start', data: { turn: 1 } })
  h.emitSession(delegationCall(1, 'call-a', 'calc'))
  h.emitSession(catalog('child-1', 'calc'))
  h.events.length = 0

  const notice = (id: string): DshSessionEvent => ({
    type: 'user/message',
    data: {
      id,
      turn: 1,
      source: { kind: 'subagent-settled', form: 'notice', summary: `${id} finished.`, stopReason: 'completed', senderSessionId: 'child-1' },
      content: [{ type: 'text', text: `${id} finished.` }],
    },
  })
  h.emitSession(notice('msg-1'))
  h.emitSession(notice('msg-2'))
  h.emitSession(notice('msg-1'))

  const finished = h.events.filter(
    (event): event is Extract<BridgeEvent, { kind: 'subagent.finished' }> => event.kind === 'subagent.finished',
  )
  assert.deepEqual(
    finished.map((event) => event.summary),
    ['msg-1 finished.', 'msg-2 finished.'],
  )
  assert.equal(h.events.filter((event) => event.kind === 'turn.notice').length, 3)

  // Older ids outside the bounded window may emit again, keeping memory finite.
  h.events.length = 0
  for (let i = 3; i <= 40; i += 1) h.emitSession(notice(`msg-${i}`))
  h.events.length = 0
  h.emitSession(notice('msg-1'))
  assert.equal(
    h.events.filter((event) => event.kind === 'subagent.finished').length,
    1,
    'evicted id is no longer remembered',
  )
})

test('no-id settlement dedupes only adjacent repeats, not a later identical round', async () => {
  const h = await createHarness()
  h.emitSession({ type: 'turn/start', data: { turn: 1 } })
  h.emitSession(delegationCall(1, 'call-a', 'calc'))
  h.emitSession(catalog('child-1', 'calc'))
  h.events.length = 0

  const child = h.childSession('child-1')
  const message: DshSessionEvent = {
    type: 'user/message',
    data: {
      turn: 1,
      source: { kind: 'subagent-settled', form: 'notice', summary: 'stopped.', stopReason: 'aborted', senderSessionId: 'child-1' },
      content: [{ type: 'text', text: 'stopped. It left no closing message.' }],
    },
  }
  h.emitSession(message)
  h.emitSession(message)
  assert.equal(h.events.filter((event) => event.kind === 'subagent.finished').length, 1)

  h.events.length = 0
  h.emitSession(childTurnStart(2), child)
  h.emitSession(childTurnEnd(2, { kind: 'aborted' }), child)
  h.emitSession(message)
  assert.equal(
    h.events.filter((event) => event.kind === 'subagent.finished').length,
    1,
    'an identical settlement in a later round must still settle the subagent',
  )
})

test('each distinct settlement emits subagent.finished while exact repeats stay deduped', async () => {
  const h = await createHarness()
  h.emitSession({ type: 'turn/start', data: { turn: 1 } })
  h.emitSession(delegationCall(1, 'call-a', 'calc'))
  h.emitSession(catalog('child-1', 'calc'))
  h.events.length = 0

  const first = settledNotice(1, {
    summary: 'Background subagent calc finished.',
    closing: 'CHILD_DONE 4',
    sender: 'child-1',
    stopReason: 'completed',
  })
  const second = settledNotice(1, {
    summary: 'Background subagent calc finished.',
    closing: 'SLOW2_DONE',
    sender: 'child-1',
    stopReason: 'completed',
  })
  const third = settledNotice(1, {
    summary: 'Background subagent calc finished.',
    closing: 'SLOW2_DONE',
    sender: 'child-1',
    stopReason: 'aborted',
  })

  h.emitSession(first)
  h.emitSession(first)
  h.emitSession(second)
  h.emitSession(second)
  h.emitSession(third)

  const finished = h.events.filter(
    (event): event is Extract<BridgeEvent, { kind: 'subagent.finished' }> => event.kind === 'subagent.finished',
  )
  assert.deepEqual(
    finished.map((event) => [event.closingText, event.stopReason]),
    [
      ['CHILD_DONE 4', 'completed'],
      ['SLOW2_DONE', 'completed'],
      ['SLOW2_DONE', 'aborted'],
    ],
  )
  assert.equal(h.events.filter((event) => event.kind === 'turn.notice').length, 5)
})

test('ordinary user prompts and unknown sessions emit nothing', async () => {
  const h = await createHarness()
  h.emitSession({
    type: 'user/message',
    data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
  })
  assert.deepEqual(h.events, [])

  const stranger = h.childSession('stranger-session')
  h.emitSession(childTurnStart(1), stranger)
  h.emitSession(childAssistant(1, [{ type: 'text', text: 'unrelated' }]), stranger)
  assert.deepEqual(h.events, [])
})

test('grandchild catalog chains depth and binds inside the child session', async () => {
  const h = await createHarness()
  const child = h.childSession('child-1')
  h.emitSession({ type: 'turn/start', data: { turn: 1 } })
  h.emitSession(delegationCall(1, 'call-a', 'calc'))
  h.emitSession(catalog('child-1', 'calc'))
  h.events.length = 0

  h.emitSession(childToolCall(2, 'child-delegation', 'subagent'), child)
  h.emitSession(catalog('grandchild-1', 'inner'), child)

  const started = h.events.find((event): event is Extract<BridgeEvent, { kind: 'subagent.started' }> => event.kind === 'subagent.started')
  assert.ok(started)
  assert.deepEqual(started, {
    kind: 'subagent.started',
    agentSessionId: 'grandchild-1',
    parentSessionId: 'child-1',
    parentCallId: 'child-delegation',
    name: 'inner',
    label: '计算一个加法问题',
    depth: 2,
    mode: 'continuable',
  })
})

test('turn.notice carries an empty turnId when no parent turn is live', async () => {
  const h = await createHarness()
  h.emitSession(catalog('child-1', 'calc'))
  h.emitSession(settledNotice(0, { summary: 'done.', closing: 'x', sender: 'child-1', stopReason: 'completed' }))
  const notice = h.events.find((event): event is Extract<BridgeEvent, { kind: 'turn.notice' }> => event.kind === 'turn.notice')
  assert.ok(notice)
  assert.equal(notice.turnId, '')
})

test('foreign session subagent/catalog events do not leak into the active session tree', async () => {
  const h = await createHarness()
  const foreign = h.childSession('unrelated-session')
  h.emitSession(catalog('foreign-child', 'spy'), foreign)
  h.emitSession({ type: 'turn/start', data: { turn: 1 } }, h.childSession('foreign-child'))
  assert.equal(
    h.events.some((e) => e.kind === 'subagent.started' || e.kind === 'subagent.turn.started'),
    false,
  )
})
