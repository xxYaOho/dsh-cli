import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  SettingsStoreError,
  loadUserSettings,
  saveUserDefaults,
  saveUserSettings,
  upsertUserProvider,
} from '../../dist/cli/settings-store.js'

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-settings-store-'))
  try {
    fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('settings round-trip preserves unknown provider, model, defaults and top-level fields (T2)', () => {
  withTempDir((dir) => {
    const settingsPath = path.join(dir, 'settings.json')
    const original = {
      version: 1,
      futureTopLevel: { enabled: true, list: [1, 2] },
      defaults: { provider: 'gw', model: 'm1', futureDefault: 'keep-me' },
      providers: {
        gw: {
          displayName: 'Gateway',
          api: 'openai-completions',
          baseURL: 'https://gw.example.com/v1',
          apiKeyEnv: 'GW_API_KEY',
          headers: { 'X-Org': 'team-a' },
          retryPolicy: { maxRetries: 5 },
          modelOverrides: { m1: { reasoning: false } },
          models: [
            { id: 'm1', name: 'M1', customModelFlag: true, compat: { thinkingFormat: 'openai' } },
          ],
        },
      },
    }
    fs.writeFileSync(settingsPath, JSON.stringify(original, null, 2), { mode: 0o600 })

    const loaded = loadUserSettings(dir)
    assert.deepEqual((loaded.settings as Record<string, unknown>).futureTopLevel, { enabled: true, list: [1, 2] })
    assert.deepEqual(JSON.parse(JSON.stringify(loaded.settings.providers?.gw)).headers, { 'X-Org': 'team-a' })
    assert.equal((loaded.settings.defaults as Record<string, unknown>)?.futureDefault, 'keep-me')

    assert.equal(saveUserDefaults(dir, { model: 'm1-new' }, { ephemeral: false }), true)
    const afterDefaults = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    assert.deepEqual(afterDefaults.futureTopLevel, { enabled: true, list: [1, 2] })
    assert.deepEqual(afterDefaults.defaults, {
      provider: 'gw',
      model: 'm1-new',
      futureDefault: 'keep-me',
    })
    assert.deepEqual(afterDefaults.providers.gw.headers, { 'X-Org': 'team-a' })
    assert.deepEqual(afterDefaults.providers.gw.retryPolicy, { maxRetries: 5 })
    assert.deepEqual(afterDefaults.providers.gw.modelOverrides, { m1: { reasoning: false } })
    assert.equal(afterDefaults.providers.gw.models[0].customModelFlag, true)
    assert.deepEqual(afterDefaults.providers.gw.models[0].compat, { thinkingFormat: 'openai' })

    upsertUserProvider(dir, 'other-gw', { api: 'openai-completions', baseURL: 'https://other.example.com/v1' })
    const afterUpsert = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    assert.deepEqual(afterUpsert.providers.gw.headers, { 'X-Org': 'team-a' })
    assert.deepEqual(afterUpsert.providers.gw.retryPolicy, { maxRetries: 5 })
    assert.equal(afterUpsert.providers.gw.models[0].customModelFlag, true)
    assert.deepEqual(afterUpsert.futureTopLevel, { enabled: true, list: [1, 2] })

    saveUserSettings(dir, loadUserSettings(dir).settings)
    const afterSave = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    assert.deepEqual(afterSave.providers.gw.modelOverrides, { m1: { reasoning: false } })
  })
})

test('settings validation still rejects invalid known fields when preserving unknown keys (T2)', () => {
  withTempDir((dir) => {
    const settingsPath = path.join(dir, 'settings.json')
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        providers: { gw: { apiKeyEnv: 'bad env name!', unknownField: 1 } },
      }),
    )
    assert.throws(() => loadUserSettings(dir), SettingsStoreError)

    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        providers: { gw: { models: [], unknownField: 1 } },
      }),
    )
    assert.throws(() => loadUserSettings(dir), SettingsStoreError)
  })
})
