import assert from 'node:assert/strict'
import test from 'node:test'
import { createControlAdapter } from '../../dist/bridge/control-adapter.js'
import { createSessionAdapter } from '../../dist/bridge/session-adapter.js'
import type { BridgeEvent, StatusSnapshot } from '../../dist/protocol/types.js'
import type {
  DshAgent,
  DshContext,
  DshDeepSeekAccount,
  DshSession,
  DshSessionEvent,
} from '../../dist/bridge/dsh-types.js'

interface TimerRecord {
  readonly ms: number | undefined
  unrefCalled: boolean
}

async function withTimerSpy<T>(fn: (timers: TimerRecord[]) => Promise<T>): Promise<T> {
  const originalSetTimeout = globalThis.setTimeout
  const timers: TimerRecord[] = []
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const tracked: TimerRecord = { ms, unrefCalled: false }
    timers.push(tracked)
    const timer = originalSetTimeout(callback, ms, ...args)
    const originalUnref = timer.unref.bind(timer)
    timer.unref = () => {
      tracked.unrefCalled = true
      return originalUnref()
    }
    return timer
  }) as typeof setTimeout
  try {
    return await fn(timers)
  } finally {
    globalThis.setTimeout = originalSetTimeout
  }
}

test('account detail, sign-out grace, and provider catalog timeout timers are unref-ed', async () => {
  const account: DshDeepSeekAccount = {
    getState: async () => ({ status: 'credential-stored', attempt: null }),
    getProfile: () => new Promise(() => {}),
    getBalance: async () => null,
    startSignIn: async () => ({ status: 'signed-out', attempt: null }),
    cancelSignIn: async () => ({ status: 'signed-out', attempt: null }),
    signOut: async () => ({ status: 'signed-out', attempt: null }),
    watch: async function* () {},
  }
  const services = new Map<string, unknown>([
    ['deepseekAccount', account],
    ['webServer', { getOrigin: () => 'http://127.0.0.1:8080' }],
  ])
  const ctx = {
    on: () => () => {},
    get: (name: string) => services.get(name),
    agentDefaultModel: { currentSelection: () => undefined },
    workingDirectory: { get: () => '/tmp', ensure: async () => '/tmp', set: async () => {} },
    llm: {
      listProviders: () => [{ id: 'provider-one', name: 'Provider One' }],
      listModels: () => new Promise(() => {}),
      resolveModelInfo: async () => {
        throw new Error('unused')
      },
    },
    skills: { list: async () => [] },
    credentials: {},
  } as unknown as DshContext
  const control = createControlAdapter(ctx, {
    sessions: { active: () => undefined } as never,
    emit: () => {},
    routeSource: 'test',
    dshVersion: '0.4.0',
    accountDetailsTimeoutMs: 21,
    logoutGraceMs: 22,
    providerCatalogTimeoutMs: 23,
  })

  try {
    await withTimerSpy(async (timers) => {
      await control.accountState({ includeDetails: true })
      await control.accountSignOut()
      await control.refreshProviders()

      for (const expectedMs of [21, 22, 23]) {
        const matching = timers.filter((timer) => timer.ms === expectedMs)
        assert.ok(matching.length > 0, `expected a ${expectedMs}ms timer`)
        assert.ok(
          matching.every((timer) => timer.unrefCalled),
          `all ${expectedMs}ms timers must call unref()`,
        )
      }
      const detailTimers = timers.filter((timer) => timer.ms === 21)
      assert.equal(detailTimers.length, 2, 'profile and balance timeouts are both tracked')
    })
  } finally {
    control.dispose()
  }
})

test('session agentSend timeout timer is unref-ed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const mockSetTimeout = globalThis.setTimeout
  let capturedMs: number | undefined
  let unrefCalled = false
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const timer = mockSetTimeout(callback, ms, ...args) as unknown as ReturnType<typeof setTimeout>
    const originalUnref = timer.unref.bind(timer)
    timer.unref = () => {
      if (ms === 10_000) unrefCalled = true
      return originalUnref()
    }
    if (ms === 10_000) capturedMs = ms
    return timer
  }) as typeof setTimeout

  const events: BridgeEvent[] = []
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  let activeSession: DshSession | undefined
  const subagentsService = {
    prompt: () => new Promise(() => {}),
    interruptByUser: () => ({ accepted: true }),
  }
  const services = new Map<string, unknown>([['subagents', subagentsService]])
  const ctx = {
    on(event: string, listener: (...args: unknown[]) => void) {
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
    get: (name: string) => services.get(name),
    agents: {
      async create(params: { sessionId: string }) {
        const session: DshSession = { id: params.sessionId }
        activeSession = session
        const agent = {
          id: params.sessionId,
          ctx,
          session,
          status: 'idle',
          model: {
            current: () => ({ provider: 'p', model: 'm' }),
            select: () => {},
          },
          followup: () => {},
          steer: () => {},
          cancel: () => {},
          whenIdle: async () => {},
        } as unknown as DshAgent
        return { agent, dispose: async () => {} }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    sessionQuery: { listSessions: async () => [], readSession: async () => ({ events: [] }) },
    workingDirectory: { get: () => '/tmp', ensure: async () => '/tmp', set: async () => {} },
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => {
        throw new Error('unused')
      },
    },
    skills: { list: async () => [] },
    credentials: {},
  } as unknown as DshContext
  const adapter = createSessionAdapter(ctx, {
    emit: (event) => events.push(event),
    buildStatus: async (): Promise<StatusSnapshot> => ({
      provider: 'p',
      model: 'm',
      routeSource: 'test',
      permission: 'workspace-write',
      planMode: false,
      cwd: '/tmp',
    }),
  })

  try {
    const created = await adapter.create({ cwd: '/tmp' })
    const catalogEvent: DshSessionEvent = {
      type: 'subagent/catalog',
      data: { version: 3, childId: 'child-1', childCreatedAt: 1, name: 'child', mode: 'continuable' },
    }
    for (const listener of listeners.get('session/event') ?? []) listener(activeSession, catalogEvent)

    const pending = adapter.agentSend({
      sessionId: created.sessionId,
      agentSessionId: 'child-1',
      text: 'hello',
      delivery: 'steer',
    })
    await Promise.resolve()
    assert.equal(capturedMs, 10_000)
    assert.equal(unrefCalled, true, 'the agentSend timeout timer must call unref()')
    t.mock.timers.tick(10_000)
    await assert.rejects(pending, (error: unknown) => {
      return (error as { code?: string }).code === 'SUBAGENT_SEND_TIMEOUT'
    })
  } finally {
    globalThis.setTimeout = mockSetTimeout
    t.mock.timers.reset()
    await adapter.dispose()
  }
})
