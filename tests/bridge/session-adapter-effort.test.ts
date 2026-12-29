import assert from 'node:assert/strict'
import test from 'node:test'
import { createSessionAdapter } from '../../dist/bridge/session-adapter.js'
import { ModelEffortPolicy } from '../../dist/protocol/model-effort-policy.js'
import type { DshAgent, DshContext, DshModelSelection, DshSession } from '../../dist/bridge/dsh-types.js'

function makeSessionAdapterHarness(fallbackEffort: string | undefined) {
  const policy = new ModelEffortPolicy()
  const stored = new Map<string, { provider: string; model: string; reasoningEffort?: string }>()
  let nextId = 0
  const makeAgent = (sessionId: string): DshAgent => {
    const session = { id: sessionId } satisfies DshSession
    let selection = stored.get(sessionId)
    return {
      id: sessionId,
      ctx: {} as never,
      session,
      status: 'idle',
      model: {
        current: () => (selection === undefined ? undefined : { ...selection }),
        select: (next: DshModelSelection) => {
          selection = {
            provider: next.provider,
            model: next.model,
            ...(next.reasoningEffort === undefined ? {} : { reasoningEffort: next.reasoningEffort }),
          }
          stored.set(sessionId, selection)
        },
      },
      followup: () => {},
      steer: () => {},
      cancel: () => {},
      whenIdle: async () => {},
    } as unknown as DshAgent
  }
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    agents: {
      create: async (params: { sessionId: string; agentOptions?: DshModelSelection }) => {
        if (params.agentOptions !== undefined) stored.set(params.sessionId, { ...params.agentOptions })
        return { agent: makeAgent(params.sessionId), dispose: async () => {} }
      },
      resume: async (params: { resumeSessionId: string }) => ({
        agent: makeAgent(params.resumeSessionId),
        dispose: async () => {},
      }),
    },
    agentDefaultModel: {
      currentSelection: () => ({
        provider: 'p',
        model: 'sonnet',
        ...(fallbackEffort === undefined ? {} : { reasoningEffort: fallbackEffort }),
      }),
    },
    sessionQuery: {
      listSessions: async () => [],
      readSession: async () => ({ events: [] }),
    },
    workingDirectory: { get: () => '/tmp', ensure: async () => '/tmp', set: async () => {} },
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => { throw new Error('unused') } },
    skills: { list: async () => [] },
    credentials: {},
  } as unknown as DshContext
  const adapter = createSessionAdapter(ctx, {
    emit: () => {},
    buildStatus: async (agent, session) => {
      const current = agent.model.current()
      return {
        provider: current?.provider ?? 'p',
        model: current?.model ?? 'sonnet',
        ...(current?.reasoningEffort === undefined ? {} : { effort: current.reasoningEffort }),
        routeSource: 'test',
        permission: 'workspace-write',
        planMode: false,
        cwd: '/tmp',
      }
    },
    rememberSelection: (sessionId, selection) => policy.rememberSelection(sessionId, selection),
    clearSessionSelection: (sessionId) => policy.clearSession(sessionId),
  })
  return { adapter, policy, stored, makeAgent, nextId: () => String(++nextId) }
}

test('session create records startup effort as sticky desired effort', async () => {
  const h = makeSessionAdapterHarness('high')
  const created = await h.adapter.create({
    cwd: '/tmp',
    initialSelection: { provider: 'p', model: 'sonnet' },
  })
  assert.equal(created.status.effort, 'high')
  assert.equal(
    h.policy.resolveSelection({
      sessionId: created.sessionId,
      current: { provider: 'p', model: 'low-only', effort: 'low' },
      target: { provider: 'p', model: 'sonnet' },
      supported: ['low', 'medium', 'high'],
    }),
    'high',
  )
})

test('resume without override does not fabricate fallback alias effort onto current model', async () => {
  const h = makeSessionAdapterHarness('high')
  h.stored.set('resume-other', { provider: 'p', model: 'other' })
  const resumed = await h.adapter.resume({ sessionId: 'resume-other' })
  assert.equal(resumed.status.provider, 'p')
  assert.equal(resumed.status.model, 'other')
  assert.equal(resumed.status.effort, undefined)
  assert.equal(
    h.policy.resolveSelection({
      sessionId: 'resume-other',
      current: { provider: 'p', model: 'other' },
      target: { provider: 'p', model: 'target' },
      supported: ['low', 'medium', 'high'],
    }),
    'low',
    'the fallback sonnet.high effort must not seed memory for a resume that did not apply it',
  )
})

test('resume without override records the selection actually applied when current model was missing', async () => {
  const h = makeSessionAdapterHarness('high')
  const resumed = await h.adapter.resume({ sessionId: 'blank-session' })
  assert.equal(resumed.status.provider, 'p')
  assert.equal(resumed.status.model, 'sonnet')
  assert.equal(resumed.status.effort, 'high')
  assert.equal(
    h.policy.resolveSelection({
      sessionId: 'blank-session',
      current: { provider: 'p', model: 'other', effort: 'low' },
      target: { provider: 'p', model: 'target' },
      supported: ['low', 'medium', 'high'],
    }),
    'high',
  )
})

test('resume without override keeps sticky desired effort even when current model landed lower', async () => {
  const h = makeSessionAdapterHarness('high')
  h.stored.set('resume-low', { provider: 'p', model: 'low-only', reasoningEffort: 'low' })
  h.policy.rememberSelection('resume-low', { provider: 'p', model: 'sonnet', reasoningEffort: 'high' })
  h.policy.rememberSelection('resume-low', { provider: 'p', model: 'low-only', reasoningEffort: 'low' })
  const resumed = await h.adapter.resume({ sessionId: 'resume-low' })
  assert.equal(resumed.status.model, 'low-only')
  assert.equal(resumed.status.effort, 'low')
  assert.equal(
    h.policy.resolveSelection({
      sessionId: 'resume-low',
      current: { provider: 'p', model: 'low-only', effort: 'low' },
      target: { provider: 'p', model: 'sonnet' },
      supported: ['low', 'medium', 'high'],
    }),
    'high',
  )
})

test('resume keeps sticky desired effort without override and resets it on explicit override selection', async () => {
  const h = makeSessionAdapterHarness('high')
  const created = await h.adapter.create({
    cwd: '/tmp',
    initialSelection: { provider: 'p', model: 'sonnet' },
  })
  h.policy.rememberExplicit(created.sessionId, 'p', 'sonnet', 'low')

  await h.adapter.resume({ sessionId: created.sessionId })
  assert.equal(
    h.policy.resolveSelection({
      sessionId: created.sessionId,
      current: { provider: 'p', model: 'sonnet', effort: 'low' },
      target: { provider: 'p', model: 'other' },
      supported: ['low', 'medium', 'high'],
    }),
    'low',
    'resume without override keeps sticky desired effort',
  )

  const resumed = await h.adapter.resume({
    sessionId: created.sessionId,
    overrideSelection: { provider: 'p', model: 'sonnet', effort: 'medium' },
  })
  assert.equal(resumed.status.effort, 'medium')
  assert.equal(
    h.policy.resolveSelection({
      sessionId: created.sessionId,
      current: { provider: 'p', model: 'sonnet', effort: 'medium' },
      target: { provider: 'p', model: 'other' },
      supported: ['low', 'medium', 'high'],
    }),
    'medium',
    'explicit override resets the previous desired effort',
  )
  assert.equal(
    h.policy.resolveSelection({
      sessionId: created.sessionId,
      current: { provider: 'p', model: 'other', effort: 'high' },
      target: { provider: 'p', model: 'sonnet' },
      supported: ['low', 'medium', 'high'],
    }),
    'medium',
    'the override effort stays sticky across later switches',
  )
})
