import assert from 'node:assert/strict'
import test from 'node:test'
import { ProtocolError } from '../../dist/protocol/types.js'
import type { BridgeEvent, StatusSnapshot } from '../../dist/protocol/types.js'
import { createControlAdapter } from '../../dist/bridge/control-adapter.js'
import { createSessionAdapter } from '../../dist/bridge/session-adapter.js'
import type { DshAgent, DshContext, DshSession } from '../../dist/bridge/dsh-types.js'

interface ControlHarnessOptions {
  readonly llmError?: unknown
  readonly llm?: Record<string, unknown>
  readonly services?: Record<string, unknown>
  readonly credentials?: unknown
}

function baseStatus(): StatusSnapshot {
  return {
    provider: 'p',
    model: 'm',
    routeSource: 'test',
    permission: 'workspace-write',
    planMode: false,
    cwd: '/tmp',
  }
}

function createControlHarness(options: ControlHarnessOptions = {}) {
  const events: BridgeEvent[] = []
  const session: DshSession = { id: 's1' }
  const selection = { provider: 'p', model: 'm' }
  const agent = {
    id: 's1',
    ctx: {},
    session,
    status: 'idle',
    model: {
      current: () => selection,
      select: () => {},
    },
    followup: () => {},
    steer: () => {},
    cancel: () => {},
    whenIdle: async () => {},
  } as unknown as DshAgent
  const active = { sessionId: 's1', session, agent }
  const services = new Map<string, unknown>(Object.entries(options.services ?? {}))
  const llm = {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async () => {
      throw options.llmError ?? new Error('resolveModelInfo failed')
    },
    ...(options.llm ?? {}),
  }
  const ctx = {
    on: () => () => {},
    get: (name: string) => services.get(name),
    agentDefaultModel: { currentSelection: () => undefined },
    workingDirectory: {
      get: () => '/tmp',
      ensure: async () => '/tmp',
      set: async () => {},
    },
    llm,
    skills: { list: async () => [] },
    credentials: options.credentials ?? { describe: async () => ({ configured: false, writable: false }) },
  } as unknown as DshContext
  const sessions = {
    active: () => active,
    requireActive: (sessionId: string) => {
      if (sessionId !== active.sessionId) {
        throw new ProtocolError('SESSION_NOT_ACTIVE', `Session ${sessionId} is not the active Bridge session`)
      }
      return active
    },
    getCacheHitPercent: () => undefined,
  } as never
  const control = createControlAdapter(ctx, {
    sessions,
    emit: (event) => events.push(event),
    routeSource: 'test',
    dshVersion: '0.4.0',
  })
  return { control, events }
}

async function assertMappedError(
  promise: Promise<unknown>,
  code: string,
  cause: unknown,
  message?: string,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ProtocolError, `expected ProtocolError, got ${String(error)}`)
    assert.equal(error.code, code)
    assert.equal(error.cause, cause)
    if (message !== undefined) assert.equal(error.message, message)
    return true
  })
}

test('setModel wraps unknown model resolution failures as SET_MODEL_FAILED', async () => {
  const cause = new Error('catalog backend down')
  const h = createControlHarness({ llmError: cause })
  try {
    await assertMappedError(
      h.control.setModel({ sessionId: 's1', provider: 'p', model: 'm' }),
      'SET_MODEL_FAILED',
      cause,
      'catalog backend down',
    )
  } finally {
    h.control.dispose()
  }
})

test('setEffort wraps unknown effort resolution failures as SET_EFFORT_FAILED', async () => {
  const cause = new Error('effort lookup failed')
  const h = createControlHarness({ llmError: cause })
  try {
    await assertMappedError(
      h.control.setEffort({ sessionId: 's1', effort: 'high' }),
      'SET_EFFORT_FAILED',
      cause,
      'effort lookup failed',
    )
  } finally {
    h.control.dispose()
  }
})

test('setPermission wraps unknown failures and passes through typed ProtocolErrors', async () => {
  const cause = new Error('permission store read-only')
  const permissionPresets = {
    current: () => 'workspace-write',
    catalog: () => ({ options: [] }),
    set: () => {
      throw cause
    },
  }
  const h = createControlHarness({ services: { permissionPresets } })
  try {
    await assertMappedError(
      h.control.setPermission({ sessionId: 's1', preset: 'auto' }),
      'SET_PERMISSION_FAILED',
      cause,
      'permission store read-only',
    )
  } finally {
    h.control.dispose()
  }

  const missing = createControlHarness()
  try {
    await assert.rejects(
      missing.control.setPermission({ sessionId: 's1', preset: 'auto' }),
      (error: unknown) => error instanceof ProtocolError && error.code === 'PERMISSION_UNAVAILABLE',
    )
  } finally {
    missing.control.dispose()
  }
})

test('setPlanMode wraps unknown failures as SET_PLAN_MODE_FAILED', async () => {
  const cause = new Error('plan mode write failed')
  const planMode = {
    get: () => ({ active: false }),
    set: () => {
      throw cause
    },
  }
  const h = createControlHarness({ services: { planMode } })
  try {
    await assertMappedError(
      h.control.setPlanMode({ sessionId: 's1', active: true }),
      'SET_PLAN_MODE_FAILED',
      cause,
      'plan mode write failed',
    )
  } finally {
    h.control.dispose()
  }
})

test('runWorktreeAction wraps unknown failures as WORKTREE_ACTION_FAILED', async () => {
  const cause = new Error('worktree create failed')
  const worktrees = {
    create: async () => {
      throw cause
    },
    enter: async () => ({ path: '/tmp' }),
    exit: async () => ({ path: '/tmp' }),
  }
  const h = createControlHarness({ services: { worktrees } })
  try {
    await assertMappedError(
      h.control.runWorktreeAction({ sessionId: 's1', action: 'create', name: 'feature' }),
      'WORKTREE_ACTION_FAILED',
      cause,
      'worktree create failed',
    )
  } finally {
    h.control.dispose()
  }
})

test('mcpStatus wraps unknown restart failures as MCP_STATUS_FAILED', async () => {
  const cause = new Error('mcp restart crashed')
  const mcpManager = {
    list: () => [],
    restart: async () => {
      throw cause
    },
    whenSettled: async () => [],
  }
  const h = createControlHarness({ services: { mcpManager } })
  try {
    await assertMappedError(
      h.control.mcpStatus({ restart: 'server-one' }),
      'MCP_STATUS_FAILED',
      cause,
      'mcp restart crashed',
    )
  } finally {
    h.control.dispose()
  }
})

test('describeCredentials wraps unknown failures as CREDENTIALS_DESCRIBE_FAILED', async () => {
  const cause = new Error('credential backend unavailable')
  const h = createControlHarness({
    credentials: {
      describe: async () => {
        throw cause
      },
    },
  })
  try {
    await assertMappedError(
      h.control.describeCredentials({ refs: ['API_KEY'] }),
      'CREDENTIALS_DESCRIBE_FAILED',
      cause,
      'credential backend unavailable',
    )
  } finally {
    h.control.dispose()
  }
})

test('setCredential wraps unknown failures as CREDENTIALS_SET_FAILED and redacts both raw and trimmed secrets', async () => {
  for (const inputValue of ['sk-live-secret-value-123', '  sk-live-secret-value-123  ']) {
    const normalized = inputValue.trim()
    let thrownCause: Error | undefined
    const h = createControlHarness({
      credentials: {
        describe: async () => ({ configured: true, writable: true }),
        set: async (_ref: string, receivedValue: string) => {
          thrownCause = new Error(`cannot store ${receivedValue} (raw ${inputValue})`)
          throw thrownCause
        },
      },
    })
    try {
      await assert.rejects(
        h.control.setCredential({ ref: 'API_KEY', value: inputValue }),
        (error: unknown) => {
          assert.ok(error instanceof ProtocolError)
          assert.equal(error.code, 'CREDENTIALS_SET_FAILED')
          assert.equal(error.cause, thrownCause)
          assert.equal(error.message.includes(normalized), false)
          assert.equal(error.message.includes(inputValue), false)
          assert.ok(error.message.includes('[redacted]'))
          return true
        },
      )
    } finally {
      h.control.dispose()
    }
  }
})

test('discoverModels redacts every apiKey occurrence and preserves cause', async () => {
  const secret = 'sk-discover-secret-456'
  const cause = new Error(`HTTP 401 for ${secret} and ${secret}`)
  const h = createControlHarness({
    llm: {
      discoverModels: async () => {
        throw cause
      },
    },
  })
  try {
    await assert.rejects(
      h.control.discoverModels({ api: 'openai-completions', baseURL: 'https://api.example.com/v1', apiKey: secret }),
      (error: unknown) => {
        assert.ok(error instanceof ProtocolError)
        assert.equal(error.code, 'MODEL_DISCOVERY_FAILED')
        assert.equal(error.cause, cause)
        assert.equal(error.message.includes(secret), false)
        assert.equal(error.message.split('[redacted]').length - 1, 2)
        return true
      },
    )
  } finally {
    h.control.dispose()
  }
})

test('turn.send wraps steer and followup failures as TURN_SEND_FAILED while keeping typed errors', async () => {
  const followupError = new Error('followup boom')
  const steerError = new Error('steer boom')
  const state: { followupError?: unknown; steerError?: unknown } = {}
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    agents: {
      async create(params: { sessionId: string }) {
        const session: DshSession = { id: params.sessionId }
        const agent = {
          id: params.sessionId,
          ctx: {},
          session,
          status: 'idle',
          model: {
            current: () => ({ provider: 'p', model: 'm' }),
            select: () => {},
          },
          followup: () => {
            if (state.followupError !== undefined) throw state.followupError
          },
          steer: () => {
            if (state.steerError !== undefined) throw state.steerError
          },
          cancel: () => {},
          whenIdle: async () => {},
        } as unknown as DshAgent
        return { agent, dispose: async () => {} }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    sessionQuery: {
      listSessions: async () => [],
      readSession: async () => ({ events: [] }),
    },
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
    emit: () => {},
    buildStatus: async () => baseStatus(),
  })
  try {
    const created = await adapter.create({ cwd: '/tmp' })

    state.followupError = followupError
    await assertMappedError(
      adapter.send({ sessionId: created.sessionId, text: 'hello', mode: 'followup' }),
      'TURN_SEND_FAILED',
      followupError,
      'followup boom',
    )

    state.steerError = steerError
    await assertMappedError(
      adapter.send({ sessionId: created.sessionId, text: 'hello', mode: 'steer', messageId: 'steer-1' }),
      'TURN_SEND_FAILED',
      steerError,
      'steer boom',
    )

    await assert.rejects(
      adapter.send({ sessionId: 'unknown-session', text: 'hello', mode: 'followup' }),
      (error: unknown) => error instanceof ProtocolError && error.code === 'SESSION_NOT_ACTIVE',
    )
  } finally {
    await adapter.dispose()
  }
})
