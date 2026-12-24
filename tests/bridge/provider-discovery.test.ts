import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { ProtocolError } from '../../dist/protocol/types.js'
import { NdjsonSocketClient, createPrivateSocketPath } from '../../dist/protocol/ndjson.js'
import { createSocketClientEngine } from '../../dist/protocol/socket-engine.js'
import type { BridgeEvent, ProviderDiscoverModelsParams } from '../../dist/protocol/types.js'
import { createControlAdapter } from '../../dist/bridge/control-adapter.js'
import type { ControlAdapterDeps } from '../../dist/bridge/control-adapter.js'
import { apply } from '../../dist/bridge/index.js'
import type { DshContext, DshDeepSeekAccount, DshLlm } from '../../dist/bridge/dsh-types.js'

function makeContext(overrides: Partial<DshContext> & { get?: (name: string) => unknown }): DshContext {
  return {
    on: () => () => {},
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => { throw new Error('not found') },
    },
    skills: { list: async () => [] },
    ...overrides,
  } as unknown as DshContext
}

function makeDeps(overrides: Partial<ControlAdapterDeps> = {}) {
  const events: BridgeEvent[] = []
  const deps: ControlAdapterDeps = {
    sessions: {} as ControlAdapterDeps['sessions'],
    emit: (event) => events.push(event),
    routeSource: 'test',
    dshVersion: '1.2.3',
    ...overrides,
  }
  return { deps, events }
}

test('discoverModels calls llm.discoverModels with llm-pi-ai and maps returned metadata', async () => {
  let seenNs: string | undefined
  let seenRequest: unknown
  let seenSignal: AbortSignal | undefined
  const llm: DshLlm = {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async () => { throw new Error('unused') },
    discoverModels: async (ns, request, signal) => {
      seenNs = ns
      seenRequest = request
      seenSignal = signal
      return [
        { id: 'm-1', name: 'Model One', contextWindow: 64_000, maxTokens: 8_192, inputModalities: ['text', 'image'] },
        { id: 'm-2' },
      ]
    },
  }
  const control = createControlAdapter(makeContext({ llm }), makeDeps().deps)
  const params: ProviderDiscoverModelsParams = {
    api: 'openai-completions',
    baseURL: 'https://api.example.com/v1',
    apiKey: 'sk-draft',
    provider: 'my-provider',
  }
  const result = await control.discoverModels(params)
  assert.equal(seenNs, 'llm-pi-ai')
  assert.deepEqual(seenRequest, {
    api: 'openai-completions',
    baseURL: 'https://api.example.com/v1',
    apiKey: 'sk-draft',
    provider: 'my-provider',
  })
  assert.ok(seenSignal instanceof AbortSignal)
  assert.deepEqual(result, {
    models: [
      { id: 'm-1', name: 'Model One', contextWindow: 64_000, maxTokens: 8_192, inputModalities: ['text', 'image'] },
      { id: 'm-2' },
    ],
  })
  control.dispose()
})

test('discoverModels wraps failures in MODEL_DISCOVERY_FAILED and never echoes apiKey', async () => {
  const secret = 'sk-super-secret-token-999'
  const llm: DshLlm = {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async () => { throw new Error('unused') },
    discoverModels: async () => {
      throw new Error(`HTTP 401: invalid api key ${secret} (Authorization: Bearer ${secret})`)
    },
  }
  const control = createControlAdapter(makeContext({ llm }), makeDeps().deps)
  await assert.rejects(
    control.discoverModels({ api: 'openai-completions', baseURL: 'https://api.example.com/v1', apiKey: secret }),
    (error: unknown) => {
      assert.ok(error instanceof ProtocolError)
      assert.equal(error.code, 'MODEL_DISCOVERY_FAILED')
      assert.equal(error.message.includes(secret), false)
      assert.ok(error.message.includes('[redacted]'))
      return true
    },
  )
  control.dispose()

  const missingControl = createControlAdapter(makeContext({}), makeDeps().deps)
  await assert.rejects(
    missingControl.discoverModels({ api: 'openai-completions', baseURL: 'https://api.example.com/v1' }),
    (error: unknown) => {
      assert.ok(error instanceof ProtocolError && error.code === 'MODEL_DISCOVERY_FAILED')
      return true
    },
  )
  missingControl.dispose()
})

test('MAJOR-R2-3: refreshProviders collects in parallel under one shared deadline', async () => {
  const started: string[] = []
  const llm: DshLlm = {
    listProviders: () => [
      { id: 'slow-a', name: 'Slow A' },
      { id: 'slow-b', name: 'Slow B' },
      { id: 'fast', name: 'Fast Provider' },
      { id: 'broken' },
    ],
    listModels: (provider) => {
      started.push(provider)
      if (provider === 'slow-a' || provider === 'slow-b') return new Promise(() => {})
      if (provider === 'broken') return Promise.reject(new Error('catalog boom'))
      return Promise.resolve([{ provider, id: 'm-fast', name: 'Fast Model' }])
    },
    resolveModelInfo: async (provider, model) => ({
      provider,
      id: model,
      name: 'Fast Model',
      context: { contextWindow: 32_000 },
    }),
  }
  const { deps } = makeDeps({ providerCatalogTimeoutMs: 250 })
  const control = createControlAdapter(makeContext({ llm }), deps)
  const start = Date.now()
  const result = await control.refreshProviders()
  const elapsed = Date.now() - start

  assert.ok(elapsed < 800, `refreshProviders took ${elapsed}ms (must share one deadline, not sum timeouts)`)
  assert.deepEqual(started, ['slow-a', 'slow-b', 'fast', 'broken'])
  assert.equal(result.providers.length, 4)
  assert.equal(result.providers[0]?.id, 'slow-a')
  assert.ok(result.providers[0]?.error)
  assert.deepEqual(result.providers[0]?.models, [])
  assert.equal(result.providers[1]?.id, 'slow-b')
  assert.ok(result.providers[1]?.error)
  assert.deepEqual(result.providers[1]?.models, [])
  assert.equal(result.providers[3]?.error, 'catalog boom')

  const fast = result.providers[2]
  assert.equal(fast?.id, 'fast')
  assert.equal(fast?.displayName, 'Fast Provider')
  assert.equal(fast?.error, undefined)
  assert.deepEqual(fast?.models, [{ id: 'm-fast', name: 'Fast Model', contextWindow: 32_000 }])
  control.dispose()
})

test('refreshProviders default 10s shared timeout keeps RPC inside 15s client budget', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const llm: DshLlm = {
    listProviders: () => [{ id: 'p1' }, { id: 'p2' }],
    listModels: () => new Promise(() => {}),
    resolveModelInfo: async () => { throw new Error('unused') },
  }
  const control = createControlAdapter(makeContext({ llm }), makeDeps().deps)
  let settled = false
  const pending = control.refreshProviders().then((value) => {
    settled = true
    return value
  })
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
  t.mock.timers.tick(9_999)
  await Promise.resolve()
  assert.equal(settled, false)
  t.mock.timers.tick(1)
  const result = await pending
  assert.equal(result.providers.length, 2)
  assert.ok(result.providers[0]?.error)
  assert.ok(result.providers[1]?.error)
  control.dispose()
})

test('bridge RPC routes delegate account and provider methods and dispose aborts active watch', async () => {
  let watchAborted = false
  let effectDisposer: (() => Promise<void>) | undefined
  let signedOutState = false
  const account: DshDeepSeekAccount = {
    getState: async () => signedOutState
      ? { status: 'signed-out', attempt: null }
      : { status: 'credential-stored', attempt: { id: 'cur', phase: 'succeeded' } },
    getProfile: async () => ({ status: 'ready', value: { id: 'u1', name: 'Yatul', contact: 'y@example.com' } }),
    getBalance: async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: '5.00' }], bonusWallets: [] }),
    startSignIn: async () => ({ status: 'credential-stored', attempt: { id: 'att-live', phase: 'waiting-browser', authorizeUrl: 'https://auth.example/x' } }),
    cancelSignIn: async (id) => ({ status: 'signed-out', attempt: { id, phase: 'cancelled' } }),
    signOut: async () => {
      signedOutState = true
      return { status: 'signed-out', attempt: null }
    },
    watch: (signal) => (async function* () {
      try {
        while (!signal.aborted) {
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve()
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
        }
      } finally {
        watchAborted = true
      }
    })(),
  }
  const llm: DshLlm = {
    listProviders: () => [{ id: 'prov-1', name: 'Prov 1' }],
    listModels: async () => [{ provider: 'prov-1', id: 'm1', name: 'M1' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: 'M1' }),
    discoverModels: async () => [{ id: 'disc-1', name: 'Discovered' }],
  }
  const ctx = makeContext({
    llm,
    get: (name) => {
      if (name === 'deepseekAccount') return account
      if (name === 'webServer') return { getOrigin: () => 'http://127.0.0.1:3123' }
      return undefined
    },
    effect: (callback: () => (() => Promise<void>) | Promise<() => Promise<void>>) => {
      void Promise.resolve(callback()).then((dispose) => {
        effectDisposer = dispose
      })
    },
  } as Partial<DshContext>)

  const run = createPrivateSocketPath('dsh-bridge-test-')
  const client = new NdjsonSocketClient(run.socketPath)
  try {
    await apply(ctx, { socketPath: run.socketPath, dshVersion: '9.9.9' })
    await client.connect()
    const engine = createSocketClientEngine(client)

    const initial = await engine.accountState()
    assert.equal(initial.status, 'credential-stored')
    assert.equal(initial.webServerReady, true)

    const details = await engine.accountState({ includeDetails: true })
    assert.equal(details.profile?.name, 'Yatul')
    assert.equal(details.balance?.wallets[0]?.balance, '5.00')

    const signingIn = await engine.accountSignIn({ locale: 'zh' })
    assert.equal(signingIn.attempt?.id, 'att-live')

    const cancelled = await engine.accountCancelSignIn({ attemptId: 'att-live' })
    assert.equal(cancelled.attempt?.phase, 'cancelled')

    const signedOut = await engine.accountSignOut()
    assert.equal(signedOut.status, 'signed-out')

    const discovered = await engine.discoverModels({ api: 'openai-completions', baseURL: 'https://api.example.com/v1' })
    assert.deepEqual(discovered, { models: [{ id: 'disc-1', name: 'Discovered' }] })

    const refreshed = await engine.refreshProviders()
    assert.equal(refreshed.providers[0]?.id, 'prov-1')
    assert.equal(refreshed.providers[0]?.models[0]?.id, 'm1')

    assert.ok(effectDisposer !== undefined)
    await effectDisposer()
    const deadline = Date.now() + 1_000
    while (!watchAborted && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(watchAborted, true)
  } finally {
    client.close()
    try {
      await new Promise((resolve) => setTimeout(resolve, 20))
    } finally {
      fs.rmSync(run.dir, { recursive: true, force: true })
    }
  }
})
