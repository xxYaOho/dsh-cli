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

