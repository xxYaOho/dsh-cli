import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  SettingsStoreError,
  loadProjectConfig,
  loadUserSettings,
  parseSettingsDocument,
  saveUserSettings,
} from '../../dist/cli/settings-store.js'
import type { AuxiliarySettings } from '../../dist/protocol/types.js'

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-settings-auxiliary-'))
  try {
    fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function assertNeverSettingsStoreError(raw: Record<string, unknown>): void {
  try {
    parseSettingsDocument(raw, '/tmp/test-settings.json')
  } catch (err) {
    if (err instanceof SettingsStoreError) {
      assert.fail(`auxiliary must never cause SettingsStoreError, got: ${err.message}`)
    }
    throw err
  }
}

test('parseSettingsDocument keeps valid auxiliary values, trims strings and preserves unknown subkeys', () => {
  const parsed = parseSettingsDocument({
    version: 1,
    auxiliary: {
      model: '  deepseek-flash  ',
      reasoningEffort: ' high ',
      title: { provider: ' deepseek-account ', model: ' deepseek-flash ', extraKey: 'drop-me' },
      timeline: 'primary',
      translation: 'auto',
      autoReview: { provider: 'p', model: 'm' },
      futureTaskKey: { nested: true },
      customFlag: 'keep-raw',
    },
  })
  assert.deepEqual(parsed.auxiliary, {
    model: 'deepseek-flash',
    reasoningEffort: 'high',
    title: { provider: 'deepseek-account', model: 'deepseek-flash' },
    timeline: 'primary',
    translation: 'auto',
    autoReview: { provider: 'p', model: 'm' },
    futureTaskKey: { nested: true },
    customFlag: 'keep-raw',
  })
})

test('parseSettingsDocument ignores non-plain-object auxiliary without throwing', () => {
  for (const bad of [null, 'string', 123, true, ['a'], false]) {
    assertNeverSettingsStoreError({ auxiliary: bad })
    const parsed = parseSettingsDocument({ auxiliary: bad, futureTop: { ok: 1 } })
    assert.equal(parsed.auxiliary, undefined)
    assert.deepEqual((parsed as Record<string, unknown>).futureTop, { ok: 1 })
  }
})

test('parseSettingsDocument tolerates malformed auxiliary subfields and ignores empty strings', () => {
  assertNeverSettingsStoreError({
    auxiliary: {
      model: '',
      title: '   ',
      timeline: 123,
      translation: null,
      autoReview: { provider: 'p' },
      reasoningEffort: '',
    },
  })
  const parsed = parseSettingsDocument({
    auxiliary: {
      model: '',
      title: '   ',
      timeline: 123,
      translation: null,
      autoReview: { provider: 'p' },
      reasoningEffort: 42,
      extraUnknown: 'still-kept',
    },
  })
  assert.deepEqual(parsed.auxiliary, { extraUnknown: 'still-kept' })

  const onlyBad = parseSettingsDocument({
    auxiliary: { model: '', title: { model: 'm' }, reasoningEffort: ' ' },
  })
  assert.equal(onlyBad.auxiliary, undefined)
})

test('parseSettingsDocument never throws SettingsStoreError across extreme malformed auxiliary shapes', () => {
  const weirdTargets: unknown[] = [
    undefined,
    '',
    '   ',
    0,
    -1,
    1.5,
    NaN,
    true,
    false,
    null,
    [],
    [{}],
    { provider: '', model: '' },
    { provider: '   ', model: 'x' },
    { provider: 'x', model: 0 },
    { provider: 'x' },
    { model: 'x' },
    { provider: () => 'x', model: 'y' },
    { toString: null },
  ]
  for (const val of weirdTargets) {
    for (const key of ['model', 'title', 'timeline', 'translation', 'autoReview', 'reasoningEffort'] as const) {
      assertNeverSettingsStoreError({ auxiliary: { [key]: val } })
      const parsed = parseSettingsDocument({ auxiliary: { [key]: val } })
      if (key !== 'reasoningEffort' && typeof val === 'string' && val.trim()) {
        assert.equal(parsed.auxiliary?.[key], val.trim())
      }
    }
  }
})

test('project-level .dsh/cli.json with malformed auxiliary parses via parseSettingsDocument and loadProjectConfig', () => {
  withTempDir((root) => {
    const projectRoot = path.join(root, 'repo')
    fs.mkdirSync(path.join(projectRoot, '.git'), { recursive: true })
    fs.mkdirSync(path.join(projectRoot, '.dsh'), { recursive: true })
    const projectConfigPath = path.join(projectRoot, '.dsh', 'cli.json')
    fs.writeFileSync(
      projectConfigPath,
      JSON.stringify({
        version: 1,
        auxiliary: {
          model: { bad: true },
          title: 12345,
          timeline: 'keep-valid-syntax-string',
          reasoningEffort: [],
        },
      }),
      { mode: 0o600 },
    )
    const raw = JSON.parse(fs.readFileSync(projectConfigPath, 'utf8')) as Record<string, unknown>
    const parsed = parseSettingsDocument(raw, projectConfigPath)
    assert.deepEqual(parsed.auxiliary, { timeline: 'keep-valid-syntax-string' })

    const loadedProject = loadProjectConfig(projectRoot)
    assert.equal(loadedProject.sourcePath, projectConfigPath)
    assert.deepEqual(loadedProject.settings.auxiliary, { timeline: 'keep-valid-syntax-string' })
  })
})

test('loadUserSettings + saveUserSettings round-trip auxiliary and preserve providers, defaults and unknown keys', () => {
  withTempDir((dir) => {
    const settingsPath = path.join(dir, 'settings.json')
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        unknownTop: { keep: true },
        defaults: { provider: 'gw', model: 'm0' },
        providers: {
          gw: { baseURL: 'https://gw.example.com/v1', models: ['m0'] },
        },
        auxiliary: {
          model: 'shared-model',
          reasoningEffort: 'low',
          title: { provider: 'p', model: 't' },
          unknownAux: { nested: 1 },
        },
      }),
      { mode: 0o600 },
    )

    const loaded = loadUserSettings(dir).settings
    assert.deepEqual(loaded.auxiliary, {
      model: 'shared-model',
      reasoningEffort: 'low',
      title: { provider: 'p', model: 't' },
      unknownAux: { nested: 1 },
    })

    const nextAux: AuxiliarySettings = {
      ...loaded.auxiliary,
      model: 'other-model',
    }
    saveUserSettings(dir, { ...loaded, auxiliary: nextAux })
    const onDisk = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    assert.deepEqual(onDisk.auxiliary, {
      model: 'other-model',
      reasoningEffort: 'low',
      title: { provider: 'p', model: 't' },
      unknownAux: { nested: 1 },
    })
    assert.deepEqual(onDisk.unknownTop, { keep: true })
    assert.deepEqual(onDisk.defaults, { provider: 'gw', model: 'm0' })
    assert.deepEqual(onDisk.providers, {
      gw: { baseURL: 'https://gw.example.com/v1', models: ['m0'] },
    })

    const statMode = fs.statSync(settingsPath).mode & 0o777
    assert.equal(statMode, 0o600)
  })
})

test('saveUserSettings omits empty auxiliary object while preserving providers/defaults/unknown keys', () => {
  withTempDir((dir) => {
    saveUserSettings(dir, {
      version: 1,
      auxiliary: {},
      defaults: { model: 'm1' },
      providers: { p: { models: ['m1'] } },
      ...({ unknownTop: 'yes' } as Record<string, unknown>),
    })
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as Record<string, unknown>
    assert.equal('auxiliary' in onDisk, false)
    assert.deepEqual(onDisk.defaults, { model: 'm1' })
    assert.deepEqual(onDisk.providers, { p: { models: ['m1'] } })
    assert.equal(onDisk.unknownTop, 'yes')

    saveUserSettings(dir, { version: 1, auxiliary: undefined, ...({ unknownTop: 'yes' } as Record<string, unknown>) })
    const onDisk2 = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as Record<string, unknown>
    assert.equal('auxiliary' in onDisk2, false)
    assert.equal(onDisk2.unknownTop, 'yes')
  })
})
