import assert from 'node:assert/strict'
import test from 'node:test'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import type {
  AccountStateResult,
  ProviderCatalogEntry,
} from '../../dist/protocol/types.js'
import { resolveDefaultProviderSelection } from '../../dist/index.js'
import { startAccountSignInFlow } from '../../dist/tui/setting-app.js'

function catalog(
  id: string,
  models: string[],
  extra: Partial<ProviderCatalogEntry> = {},
): ProviderCatalogEntry {
  return {
    id,
    models: models.map((m) => ({ id: m, name: m })),
    ...extra,
  }
}

test('Decisions 2 priority: CLI/Env override beats project config, user defaults, and account', () => {
  const res = resolveDefaultProviderSelection({
    providers: [catalog('proj-gw', ['pm']), catalog('user-gw', ['um']), catalog('deepseek-account', ['deepseek-flash'])],
    cliOverride: { provider: 'cli-gw', model: 'cm', effort: 'high' },
    projectDefaults: { provider: 'proj-gw', model: 'pm' },
    userDefaults: { provider: 'user-gw', model: 'um' },
    providerConfigs: {},
    accountStatus: 'credential-stored',
    configuredRefs: new Set(),
  })
  assert.deepEqual(res, {
    kind: 'selection',
    selection: { provider: 'cli-gw', model: 'cm', effort: 'high' },
  })
})

test('Decisions 2 priority: project config beats user defaults and account; missing model uses catalog first model', () => {
  const res = resolveDefaultProviderSelection({
    providers: [catalog('proj-gw', ['pm1', 'pm2']), catalog('user-gw', ['um']), catalog('deepseek-account', ['deepseek-flash'])],
    cliOverride: {},
    projectDefaults: { provider: 'proj-gw' },
    userDefaults: { provider: 'user-gw', model: 'um' },
    providerConfigs: {},
    accountStatus: 'credential-stored',
    configuredRefs: new Set(),
  })
  assert.deepEqual(res, { kind: 'selection', selection: { provider: 'proj-gw', model: 'pm1' } })
})

test('Decisions 2 fallback: deleted/disabled defaults.provider (deepseek-official) ignored -> credential-stored account -> sorted custom', () => {
  const base = {
    providers: [catalog('zeta-gw', ['z1']), catalog('alpha-gw', ['a1', 'a2']), catalog('deepseek-account', ['ds-m'])],
    cliOverride: {},
    projectDefaults: {},
    providerConfigs: {},
    configuredRefs: new Set<string>(),
  }
  assert.deepEqual(
    resolveDefaultProviderSelection({
      ...base,
      userDefaults: { provider: 'deepseek-official', model: 'deepseek-chat' },
      accountStatus: 'credential-stored',
    }),
    { kind: 'selection', selection: { provider: 'deepseek-account', model: 'ds-m' } },
  )
  assert.deepEqual(
    resolveDefaultProviderSelection({
      ...base,
      userDefaults: { provider: 'deleted-gw' },
      accountStatus: 'signed-out',
    }),
    { kind: 'selection', selection: { provider: 'alpha-gw', model: 'a1' } },
  )
})

test('Decisions 2 custom availability: models non-empty, no error, apiKeyEnv configured when declared; account excluded when signed-out', () => {
  const res = resolveDefaultProviderSelection({
    providers: [
      catalog('a-unconfigured', ['m']),
      catalog('b-empty', []),
      catalog('c-error', ['m'], { error: 'boom' }),
      catalog('d-no-key-ref', ['dm']),
      catalog('deepseek-account', ['ds']),
    ],
    cliOverride: {},
    projectDefaults: {},
    userDefaults: {},
    providerConfigs: {
      'a-unconfigured': { apiKeyEnv: 'MISSING_KEY' },
      'd-no-key-ref': { apiKeyEnv: 'PRESENT_KEY' },
    },
    accountStatus: 'signed-out',
    configuredRefs: new Set(['PRESENT_KEY']),
  })
  assert.deepEqual(res, { kind: 'selection', selection: { provider: 'd-no-key-ref', model: 'dm' } })

  const accountFirst = resolveDefaultProviderSelection({
    providers: [catalog('custom-gw', ['cm']), catalog('deepseek-account', [])],
    cliOverride: {},
    projectDefaults: {},
    userDefaults: { provider: 'deepseek-account' },
    providerConfigs: {},
    accountStatus: 'credential-stored',
    configuredRefs: new Set(),
  })
  assert.deepEqual(accountFirst, {
    kind: 'selection',
    selection: { provider: 'deepseek-account', model: 'deepseek-flash' },
  })
})

test('Decisions 2 terminal fallback: onboarding when no usable provider exists', () => {
  assert.deepEqual(
    resolveDefaultProviderSelection({
      providers: [catalog('deepseek-official', ['x']), catalog('broken', [])],
      cliOverride: {},
      projectDefaults: {},
      userDefaults: { provider: 'deepseek-official' },
      providerConfigs: {},
      accountStatus: 'signed-out',
      configuredRefs: new Set(),
    }),
    { kind: 'onboarding' },
  )
})

test('MAJOR-R2-1 helper: subscribes before accountSignIn, buffers pre-return terminal, ignores stale attempt terminal', async () => {
  const engine = new MockEngine({
    signInMode: 'immediate',
    signInTerminalPhase: 'succeeded',
    accountState: { status: 'signed-out', webServerReady: true },
  })
  let subscribedBeforeSignIn = false
  let listenerActive = false
  const origOnEvent = engine.onEvent.bind(engine)
  engine.onEvent = (listener) => {
    listenerActive = true
    const off = origOnEvent(listener)
    return () => {
      listenerActive = false
      off()
    }
  }
  const origSignIn = engine.accountSignIn.bind(engine)
  engine.accountSignIn = async (params) => {
    subscribedBeforeSignIn = listenerActive
    return origSignIn(params)
  }

  const updates: AccountStateResult[] = []
  const flow = startAccountSignInFlow(engine, { openUrl: async () => true, onUpdate: (s) => updates.push(s) })
  const finalState = await flow.done
  flow.dispose()

  assert.equal(subscribedBeforeSignIn, true, 'engine.onEvent must be registered before accountSignIn is invoked')
  assert.equal(finalState.attempt?.phase, 'succeeded')
  assert.equal(listenerActive, false, 'subscription is cleaned up once terminal state settles')
  assert.ok(updates.length >= 1)
})

test('MAJOR-R2-1 helper: a late cancelled event from an old attempt cannot settle a newer sign-in', async () => {
  const engine = new MockEngine({
    accountState: { status: 'signed-out', webServerReady: true },
    onAccountSignIn: async (ctx) => {
      ctx.emitPhase('waiting-browser', { authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?x=1' })
      await new Promise((r) => setTimeout(r, 60))
      ctx.emitPhase('succeeded')
    },
  })
  let registeredListener: ((event: { kind: string }, seq: number) => void) | undefined
  const origOnEvent = engine.onEvent.bind(engine)
  engine.onEvent = (listener) => {
    registeredListener = listener as unknown as (event: { kind: string }, seq: number) => void
    return origOnEvent(listener)
  }

  const flow = startAccountSignInFlow(engine, { openUrl: async () => true })
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(registeredListener, 'flow registered an account.updated listener')
  // Stale cancelled terminal from an older attempt arrives while the new attempt is waiting.
  ;(registeredListener as (e: unknown, s: number) => void)(
    {
      kind: 'account.updated',
      state: {
        status: 'signed-out',
        webServerReady: true,
        attempt: { id: 'stale-attempt-from-previous-run', phase: 'cancelled' },
      } satisfies AccountStateResult,
    },
    999,
  )
  const finalState = await flow.done
  flow.dispose()
  assert.equal(finalState.attempt?.phase, 'succeeded')
})
