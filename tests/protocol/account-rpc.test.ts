import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { NdjsonSocketClient, NdjsonSocketServer, createPrivateSocketPath } from '../../dist/protocol/ndjson.js'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import { createSocketClientEngine } from '../../dist/protocol/socket-engine.js'
import {
  BRIDGE_METHODS,
  ProtocolError,
  type AccountStateResult,
  type BridgeEvent,
} from '../../dist/protocol/types.js'
import { PI_AI_PROTOCOL_OPTIONS } from '../../dist/protocol/shared-types.js'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('PI_AI_PROTOCOL_OPTIONS exposes 4 explicit protocols and BRIDGE_METHODS registers the 6 new RPCs', () => {
  assert.deepEqual(
    PI_AI_PROTOCOL_OPTIONS.map((o) => o.label),
    ['OpenAI (Completions)', 'OpenAI (Responses)', 'Anthropic (Messages)', 'Google (Gemini)'],
  )
  assert.deepEqual(
    PI_AI_PROTOCOL_OPTIONS.map((o) => o.id),
    ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'],
  )
  for (const method of [
    'account.state',
    'account.signIn',
    'account.cancelSignIn',
    'account.signOut',
    'provider.discoverModels',
    'runtime.refreshProviders',
  ]) {
    assert.ok((BRIDGE_METHODS as readonly string[]).includes(method), `${method} missing from BRIDGE_METHODS`)
  }
})

test('createSocketClientEngine routes all 6 new RPCs with 15s timeout', async () => {
  const calls: Array<{ method: string; params: unknown; timeoutMs?: number }> = []
  const fakeClient = {
    onProtocolError() {},
    onEvent() {
      return () => {}
    },
    onDisconnect() {
      return () => {}
    },
    notifyExternalDisconnect() {},
    close() {},
    request(method: string, params: unknown, options?: { timeoutMs?: number }) {
      calls.push({ method, params, timeoutMs: options?.timeoutMs })
      return Promise.resolve({ ok: true })
    },
  } as unknown as NdjsonSocketClient

  const engine = createSocketClientEngine(fakeClient)
  await engine.accountState({ includeDetails: true, locale: 'zh' })
  await engine.accountSignIn({ locale: 'en' })
  await engine.accountCancelSignIn({ attemptId: 'att-1' })
  await engine.accountSignOut({ locale: 'zh' })
  await engine.discoverModels({ api: 'anthropic-messages', baseURL: 'https://api.example.com', apiKey: 'sk-x' })
  await engine.refreshProviders()

  assert.deepEqual(
    calls.map((c) => c.method),
    [
      'account.state',
      'account.signIn',
      'account.cancelSignIn',
      'account.signOut',
      'provider.discoverModels',
      'runtime.refreshProviders',
    ],
  )
  for (const call of calls) {
    assert.equal(call.timeoutMs, 15_000, `${call.method} should use 15s timeout`)
  }
  assert.deepEqual(calls[2]?.params, { attemptId: 'att-1' })
})

test('6 new RPCs and account.updated round-trip over NDJSON Unix Socket with ProtocolError code passthrough', async () => {
  const runDir = createPrivateSocketPath('dsh-acc-')
  const mock = new MockEngine({ signInStepDelayMs: 5 })
  const server = new NdjsonSocketServer(runDir.socketPath)

  server.onRequest(async (method, params) => {
    switch (method) {
      case 'account.state':
        return mock.accountState(params as never) as never
      case 'account.signIn':
        return mock.accountSignIn(params as never) as never
      case 'account.cancelSignIn':
        return mock.accountCancelSignIn(params as never) as never
      case 'account.signOut':
        return mock.accountSignOut(params as never) as never
      case 'provider.discoverModels':
        return mock.discoverModels(params as never) as never
      case 'runtime.refreshProviders':
        return mock.refreshProviders() as never
      default:
        throw new ProtocolError('UNKNOWN_METHOD', `Unexpected ${method}`)
    }
  })

  const mockOff = mock.onEvent((event) => {
    server.emitEvent(event)
  })

  const client = new NdjsonSocketClient(runDir.socketPath)
  const engine = createSocketClientEngine(client)

  try {
    await server.listen()
    await client.connect()

    const events: AccountStateResult[] = []
    const offEvent = engine.onEvent((ev: BridgeEvent, seq) => {
      if (ev.kind === 'account.updated') {
        assert.ok(seq > 0)
        events.push(ev.state)
      }
    })

    const initial = await engine.accountState({ includeDetails: false, locale: 'zh' })
    assert.equal(initial.status, 'signed-out')
    assert.equal(initial.webServerReady, true)

    const signing = await engine.accountSignIn({ locale: 'zh' })
    assert.equal(signing.attempt?.phase, 'waiting-browser')
    assert.ok(signing.attempt?.authorizeUrl)

    await delay(60)
    assert.ok(events.some((s) => s.attempt?.phase === 'exchanging'))
    assert.ok(events.some((s) => s.attempt?.phase === 'succeeded' && s.status === 'credential-stored'))

    const stored = await engine.accountState({ includeDetails: true })
    assert.equal(stored.status, 'credential-stored')
    assert.ok(stored.profile)
    assert.ok(stored.balance)

    const cancelled = await engine.accountCancelSignIn({ attemptId: signing.attempt!.id })
    assert.equal(cancelled.attempt?.phase, 'succeeded')

    const models = await engine.discoverModels({
      api: 'openai-completions',
      baseURL: 'https://api.example.com/v1',
      apiKey: 'sk-test',
    })
    assert.ok(models.models.length >= 1)

    const refreshed = await engine.refreshProviders()
    assert.ok(refreshed.providers.length >= 1)

    const signedOut = await engine.accountSignOut({ locale: 'zh' })
    assert.equal(signedOut.status, 'signed-out')
    assert.equal(signedOut.attempt, null)

    const failing = new MockEngine({
      discoverModelsError: new ProtocolError('MODEL_DISCOVERY_FAILED', 'models endpoint unreachable'),
      onAccountSignIn: async () => {
        throw new ProtocolError('WEBSERVER_UNAVAILABLE', 'webServer is not mounted')
      },
    })
    server.onRequest(async (method, params) => {
      switch (method) {
        case 'provider.discoverModels':
          return failing.discoverModels(params as never) as never
        case 'account.signIn':
          return failing.accountSignIn(params as never) as never
        default:
          throw new ProtocolError('UNKNOWN_METHOD', `Unexpected ${method}`)
      }
    })

    await assert.rejects(
      engine.discoverModels({ api: 'openai-completions', baseURL: 'https://bad.example.com' }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'MODEL_DISCOVERY_FAILED' && err.message === 'models endpoint unreachable',
    )
    await assert.rejects(
      engine.accountSignIn(),
      (err: unknown) => err instanceof ProtocolError && err.code === 'WEBSERVER_UNAVAILABLE' && err.message === 'webServer is not mounted',
    )

    failing.close()
    offEvent()
  } finally {
    engine.close()
    mockOff()
    mock.close()
    await server.close()
    fs.rmSync(runDir.dir, { recursive: true, force: true })
  }
})

test('MockEngine honors injected accountState, deep clones snapshots, and supports stepped/immediate sign-in', async () => {
  const initialProfile = { id: 'u-1', name: 'Yatul', contact: 'yatul@example.com' }
  const engine = new MockEngine({
    accountState: {
      status: 'credential-stored',
      webServerReady: false,
      profile: initialProfile,
      balance: { wallets: [{ currency: 'USD', balance: '5.50' }], bonusWallets: [] },
    },
    signInStepDelayMs: 5,
  })

  const localOnly = await engine.accountState()
  assert.equal(localOnly.status, 'credential-stored')
  assert.equal(localOnly.webServerReady, false)
  assert.equal(localOnly.profile, undefined)
  assert.equal(localOnly.balance, undefined)

  const detailed = await engine.accountState({ includeDetails: true })
  assert.equal(detailed.profile?.name, 'Yatul')
  detailed.profile!.name = 'Mutated'
  detailed.balance!.wallets[0]!.balance = '0'
  const detailedAgain = await engine.accountState({ includeDetails: true })
  assert.equal(detailedAgain.profile?.name, 'Yatul')
  assert.equal(detailedAgain.balance?.wallets[0]?.balance, '5.50')

  const phases: string[] = []
  const off = engine.onEvent((ev) => {
    if (ev.kind === 'account.updated') {
      phases.push(ev.state.attempt?.phase ?? 'none')
      if (ev.state.attempt) ev.state.attempt.phase = 'failed'
    }
  })

  const started = await engine.accountSignIn({})
  assert.equal(started.attempt?.phase, 'waiting-browser')
  assert.ok(started.attempt?.authorizeUrl)
  await delay(50)
  const finalState = await engine.accountState()
  assert.equal(finalState.status, 'credential-stored')
  assert.equal(finalState.attempt?.phase, 'succeeded')
  assert.ok(phases.includes('exchanging'))
  assert.ok(phases.includes('committing'))
  assert.ok(phases.includes('succeeded'))
  off()

  const countAfterOff = phases.length
  engine.emit({ kind: 'account.updated', state: { status: 'signed-out', attempt: null, webServerReady: true } })
  assert.equal(phases.length, countAfterOff)
  engine.close()

  const immediate = new MockEngine({ signInMode: 'immediate', signInStepDelayMs: 50 })
  const immediateEvents: AccountStateResult[] = []
  immediate.onEvent((ev) => {
    if (ev.kind === 'account.updated') immediateEvents.push(ev.state)
  })
  const done = await immediate.accountSignIn()
  assert.equal(done.status, 'credential-stored')
  assert.equal(done.attempt?.phase, 'succeeded')
  assert.ok(immediateEvents.some((s) => s.attempt?.phase === 'succeeded'))
  immediate.close()

  const expiring = new MockEngine({ signInMode: 'immediate', signInTerminalPhase: 'expired' })
  const expired = await expiring.accountSignIn()
  assert.equal(expired.attempt?.phase, 'expired')
  expiring.close()

  const failingSignIn = new MockEngine({ signInMode: 'immediate', signInTerminalPhase: 'failed', signInErrorCode: 'OAUTH_TIMEOUT' })
  const failed = await failingSignIn.accountSignIn()
  assert.equal(failed.attempt?.phase, 'failed')
  assert.equal(failed.attempt?.errorCode, 'OAUTH_TIMEOUT')
  failingSignIn.close()
})

test('MockEngine cancel flow halts further progression, signOut clears grant, custom driver supported', async () => {
  const engine = new MockEngine({ signInStepDelayMs: 40 })
  const phases: string[] = []
  engine.onEvent((ev) => {
    if (ev.kind === 'account.updated' && ev.state.attempt) phases.push(ev.state.attempt.phase)
  })

  const started = await engine.accountSignIn()
  const attemptId = started.attempt!.id
  const cancelled = await engine.accountCancelSignIn({ attemptId })
  assert.equal(cancelled.attempt?.phase, 'cancelled')

  const snapshotCount = phases.length
  await delay(150)
  assert.equal(phases.length, snapshotCount)
  assert.equal((await engine.accountState()).attempt?.phase, 'cancelled')

  await engine.accountSignIn()
  const signedOut = await engine.accountSignOut({})
  assert.equal(signedOut.status, 'signed-out')
  assert.equal(signedOut.attempt, null)
  engine.close()

  const custom = new MockEngine({
    onAccountSignIn: async (ctx) => {
      ctx.emitPhase('waiting-browser', { authorizeUrl: 'https://mock.local/auth' })
      ctx.emitPhase('succeeded')
    },
  })
  const customEvents: string[] = []
  custom.onEvent((ev) => {
    if (ev.kind === 'account.updated') customEvents.push(ev.state.attempt?.phase ?? 'none')
  })
  const customResult = await custom.accountSignIn({ locale: 'en' })
  assert.equal(customResult.attempt?.phase, 'succeeded')
  assert.deepEqual(customEvents, ['initializing', 'waiting-browser', 'succeeded'])
  custom.close()
})

test('MockEngine discoverModels success/failure and refreshProviders are isolated by deep clones', async () => {
  let refreshedOnce = false
  const engine = new MockEngine({
    discoverModelsResult: [{ id: 'dm-1', name: 'DM One', contextWindow: 32_000, inputModalities: ['text', 'image'] }],
    onRefreshProviders: () => {
      refreshedOnce = true
      return [{ id: 'deepseek-account', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] }]
    },
  })

  const first = await engine.discoverModels({ api: 'google-generative-ai', baseURL: 'https://gen.example.com', apiKey: 'secret' })
  first.models[0]!.id = 'mutated'
  const second = await engine.discoverModels({ api: 'google-generative-ai', baseURL: 'https://gen.example.com' })
  assert.equal(second.models[0]?.id, 'dm-1')
  assert.equal(engine.discoverModelCalls.length, 2)
  assert.equal(engine.discoverModelCalls[0]?.apiKey, 'secret')

  const refreshed = await engine.refreshProviders()
  assert.equal(refreshedOnce, true)
  assert.equal(refreshed.providers[0]?.id, 'deepseek-account')
  refreshed.providers[0]!.models[0]!.id = 'mutated'
  assert.equal((await engine.refreshProviders()).providers[0]?.models[0]?.id, 'deepseek-flash')
  engine.close()

  const failString = new MockEngine({ discoverModelsError: 'timeout after 12s' })
  await assert.rejects(
    failString.discoverModels({ api: 'openai-completions', baseURL: 'https://down.example.com' }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'MODEL_DISCOVERY_FAILED' && err.message === 'timeout after 12s',
  )
  failString.close()

  const failPlainError = new MockEngine({ discoverModelsError: new Error('network down') })
  await assert.rejects(failPlainError.discoverModels({ api: 'openai-completions', baseURL: 'https://down.example.com' }), /network down/)
  failPlainError.close()
})
