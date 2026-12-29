import assert from 'node:assert/strict'
import test from 'node:test'
import { probeStartupAvailability, resolveDefaultProviderSelection } from '../../dist/index.js'
import { ProtocolError, type ProviderCatalogEntry } from '../../dist/protocol/types.js'

function catalog(id: string, models: string[]): ProviderCatalogEntry {
  return { id, models: models.map((m) => ({ id: m, name: m })) }
}

test('model-only CLI override wins over project, user, account, and fallback custom defaults (T3)', () => {
  const base = {
    providers: [
      catalog('proj-gw', ['pm1', 'pm2']),
      catalog('user-gw', ['um1']),
      catalog('deepseek-account', ['ds1']),
      catalog('alpha-gw', ['a1']),
    ],
    providerConfigs: {},
    configuredRefs: new Set<string>(),
  }
  assert.deepEqual(
    resolveDefaultProviderSelection({
      ...base,
      cliOverride: { model: 'picked-model' },
      projectDefaults: { provider: 'proj-gw', model: 'pm1' },
      userDefaults: { provider: 'user-gw', model: 'um1' },
      accountStatus: 'signed-out',
    }),
    { kind: 'selection', selection: { provider: 'proj-gw', model: 'picked-model' } },
  )
  assert.deepEqual(
    resolveDefaultProviderSelection({
      ...base,
      cliOverride: { model: 'picked-model' },
      projectDefaults: {},
      userDefaults: { provider: 'user-gw', model: 'um1' },
      accountStatus: 'signed-out',
    }),
    { kind: 'selection', selection: { provider: 'user-gw', model: 'picked-model' } },
  )
  assert.deepEqual(
    resolveDefaultProviderSelection({
      ...base,
      cliOverride: { model: 'picked-model' },
      projectDefaults: {},
      userDefaults: {},
      accountStatus: 'credential-stored',
    }),
    { kind: 'selection', selection: { provider: 'deepseek-account', model: 'picked-model' } },
  )
  assert.deepEqual(
    resolveDefaultProviderSelection({
      ...base,
      providers: [catalog('alpha-gw', ['a1']), catalog('beta-gw', ['b1'])],
      cliOverride: { model: 'picked-model' },
      projectDefaults: {},
      userDefaults: {},
      accountStatus: 'signed-out',
    }),
    { kind: 'selection', selection: { provider: 'alpha-gw', model: 'picked-model' } },
  )
  assert.deepEqual(
    resolveDefaultProviderSelection({
      ...base,
      cliOverride: {},
      projectDefaults: { provider: 'proj-gw', model: 'pm2' },
      userDefaults: {},
      accountStatus: 'signed-out',
    }),
    { kind: 'selection', selection: { provider: 'proj-gw', model: 'pm2' } },
  )
})

test('saved defaults effort fills provider selection when CLI/env effort is absent', () => {
  const base = {
    providers: [
      catalog('proj-gw', ['pm1']),
      catalog('user-gw', ['um1']),
    ],
    providerConfigs: {},
    configuredRefs: new Set<string>(),
  }
  assert.deepEqual(
    resolveDefaultProviderSelection({
      ...base,
      cliOverride: {},
      projectDefaults: { provider: 'proj-gw', model: 'pm1', effort: 'high' },
      userDefaults: { provider: 'user-gw', model: 'um1', effort: 'low' },
      accountStatus: 'signed-out',
    }),
    { kind: 'selection', selection: { provider: 'proj-gw', model: 'pm1', effort: 'high' } },
  )
  assert.deepEqual(
    resolveDefaultProviderSelection({
      ...base,
      cliOverride: {},
      projectDefaults: { provider: 'proj-gw', model: 'pm1' },
      userDefaults: { provider: 'user-gw', model: 'um1', effort: 'low' },
      accountStatus: 'signed-out',
    }),
    { kind: 'selection', selection: { provider: 'proj-gw', model: 'pm1', effort: 'low' } },
  )
  assert.deepEqual(
    resolveDefaultProviderSelection({
      ...base,
      cliOverride: { provider: 'proj-gw', model: 'pm1', effort: 'max' },
      projectDefaults: { provider: 'proj-gw', model: 'pm1', effort: 'high' },
      userDefaults: { provider: 'user-gw', model: 'um1', effort: 'low' },
      accountStatus: 'signed-out',
    }),
    { kind: 'selection', selection: { provider: 'proj-gw', model: 'pm1', effort: 'max' } },
  )
  assert.deepEqual(
    resolveDefaultProviderSelection({
      ...base,
      providers: [catalog('deepseek-account', ['ds'])],
      cliOverride: {},
      projectDefaults: {},
      userDefaults: { effort: 'high' },
      accountStatus: 'credential-stored',
    }),
    { kind: 'selection', selection: { provider: 'deepseek-account', model: 'ds', effort: 'high' } },
  )
})

test('startup availability probe propagates accountState RPC failures instead of faking signed-out (T5)', async () => {
  const failure = new ProtocolError('INTERNAL', 'socket closed unexpectedly')
  await assert.rejects(
    probeStartupAvailability(
      {
        accountState: async () => {
          throw failure
        },
        describeCredentials: async () => ({ items: {} }),
      },
      [],
      {},
    ),
    (err: unknown) => err === failure,
  )
})

test('startup availability probe propagates describeCredentials failures and skips when no refs (T5)', async () => {
  const credError = new ProtocolError('INTERNAL', 'credential service unavailable')
  await assert.rejects(
    probeStartupAvailability(
      {
        accountState: async () => ({ status: 'credential-stored', attempt: null, webServerReady: true }),
        describeCredentials: async () => {
          throw credError
        },
      },
      [catalog('custom-gw', ['m1'])],
      { 'custom-gw': { apiKeyEnv: 'CUSTOM_GW_API_KEY' } },
    ),
    (err: unknown) => err === credError,
  )

  let describeCalls = 0
  const ok = await probeStartupAvailability(
    {
      accountState: async () => ({ status: 'signed-out', attempt: null, webServerReady: true }),
      describeCredentials: async ({ refs }: { refs: string[] }) => {
        describeCalls += 1
        return { items: Object.fromEntries(refs.map((r) => [r, { ref: r, configured: r === 'B_KEY', writable: true }])) }
      },
    },
    [catalog('custom-gw', ['m1'])],
    { 'custom-gw': { apiKeyEnv: 'B_KEY' } },
  )
  assert.equal(describeCalls, 1)
  assert.deepEqual([...ok.configuredRefs], ['B_KEY'])
  assert.equal(ok.accountState.status, 'signed-out')

  const noRefs = await probeStartupAvailability(
    {
      accountState: async () => ({ status: 'signed-out', attempt: null, webServerReady: true }),
      describeCredentials: async () => {
        describeCalls += 1
        return { items: {} }
      },
    },
    [],
    {},
  )
  assert.equal(describeCalls, 1)
  assert.equal(noRefs.configuredRefs.size, 0)
})
