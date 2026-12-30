import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  SettingsStoreError,
  loadUserSettings,
  removeUserProvider,
  resetUserDefaultKey,
  saveUserDefaults,
  saveUserLanguage,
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
      language: 'auto',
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
    assert.equal(loaded.settings.language, 'auto')
    assert.deepEqual((loaded.settings as Record<string, unknown>).futureTopLevel, { enabled: true, list: [1, 2] })
    assert.deepEqual(JSON.parse(JSON.stringify(loaded.settings.providers?.gw)).headers, { 'X-Org': 'team-a' })
    assert.equal((loaded.settings.defaults as Record<string, unknown>)?.futureDefault, 'keep-me')

    assert.equal(saveUserDefaults(dir, { model: 'm1-new' }, { ephemeral: false }), true)
    const afterDefaults = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    assert.equal(afterDefaults.language, 'auto')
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
    assert.equal(afterSave.language, 'auto')
  })
})

test('settings store validates and persists language without dropping unrelated fields', () => {
  withTempDir((dir) => {
    const settingsPath = path.join(dir, 'settings.json')
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ version: 1, language: 'Chinese', futureTopLevel: { keep: true } }),
      'utf8',
    )
    const loaded = loadUserSettings(dir)
    assert.equal(loaded.settings.language, 'zh')

    saveUserLanguage(dir, 'en')
    const afterEnglish = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    assert.equal(afterEnglish.language, 'en')
    assert.deepEqual(afterEnglish.futureTopLevel, { keep: true })

    saveUserLanguage(dir, 'auto')
    const afterAuto = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    assert.equal(afterAuto.language, 'auto')
    assert.deepEqual(afterAuto.futureTopLevel, { keep: true })

    fs.writeFileSync(settingsPath, JSON.stringify({ version: 1, language: 'fr' }), 'utf8')
    assert.throws(
      () => loadUserSettings(dir),
      (err: unknown) => err instanceof SettingsStoreError && err.code === 'INVALID_CONFIG' && /language/.test(err.message),
    )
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

test('removeUserProvider and resetUserDefaultKey preserve unknown top-level fields and clean empty containers', () => {
  withTempDir((dir) => {
    const settingsPath = path.join(dir, 'settings.json')
    const base = {
      version: 1,
      futureTopLevel: { keep: [1, 2, 3] },
      defaults: { provider: 'gw', model: 'm1', futureDefault: 'keep' },
      providers: {
        gw: { baseURL: 'https://gw.example.com/v1', headers: { 'X-K': 'v' } },
      },
    }
    fs.writeFileSync(settingsPath, JSON.stringify(base), 'utf8')

    const removed = removeUserProvider(dir, 'gw')
    assert.deepEqual(JSON.parse(JSON.stringify(removed)).futureTopLevel, { keep: [1, 2, 3] })
    const diskAfterRemove = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    assert.deepEqual(diskAfterRemove.futureTopLevel, { keep: [1, 2, 3] })
    assert.deepEqual(diskAfterRemove.providers, undefined)
    assert.equal('providers' in removed, false, 'returned settings omits providers when empty')
    assert.deepEqual(removed.defaults, { provider: 'gw', model: 'm1', futureDefault: 'keep' })

    fs.writeFileSync(settingsPath, JSON.stringify({ ...base, defaults: { model: 'm1', futureDefault: 'keep' } }), 'utf8')
    const reset1 = resetUserDefaultKey(dir, 'model')
    const disk1 = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    assert.deepEqual(disk1.futureTopLevel, { keep: [1, 2, 3] })
    assert.deepEqual(disk1.defaults, { futureDefault: 'keep' })
    assert.deepEqual(reset1.defaults, { futureDefault: 'keep' })
    assert.deepEqual(disk1.providers, base.providers)

    resetUserDefaultKey(dir, 'futureDefault' as never)
    const diskEmptyDefs = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    assert.deepEqual(diskEmptyDefs.futureTopLevel, { keep: [1, 2, 3] })
    assert.equal('defaults' in diskEmptyDefs, false)
  })
})

test('loadUserSettings distinguishes filesystem read errors from invalid JSON', () => {
  withTempDir((dir) => {
    const settingsPath = path.join(dir, 'settings.json')
    fs.mkdirSync(settingsPath)
    assert.throws(
      () => loadUserSettings(dir),
      (err: unknown) => err instanceof SettingsStoreError && err.code === 'CONFIG_READ_ERROR',
    )
  })
})
