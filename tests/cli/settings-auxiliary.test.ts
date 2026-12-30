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
import type { AuxiliarySettings } from '../../dist/protocol/config-types.js'

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-settings-auxiliary-'))
  try {
    fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function assertInvalidAuxiliary(raw: Record<string, unknown>, fieldPattern: RegExp): void {
  assert.throws(
    () => parseSettingsDocument(raw, '/tmp/test-settings.json'),
    (err: unknown) =>
      err instanceof SettingsStoreError &&
      err.code === 'INVALID_CONFIG' &&
      err.filePath === '/tmp/test-settings.json' &&
      fieldPattern.test(err.message),
  )
}

test('parseSettingsDocument keeps valid auxiliary values, trims strings and preserves unknown subkeys', () => {
  const parsed = parseSettingsDocument({
    version: 1,
    auxiliary: {
      model: '  deepseek-flash  ',
      reasoningEffort: ' high ',
      title: { provider: ' deepseek-account ', model: ' deepseek-flash ', extraKey: 'drop-me' },
      timeline: 'primary',
      translation: 'auxiliary',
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
    translation: 'auxiliary',
    autoReview: { provider: 'p', model: 'm' },
    futureTaskKey: { nested: true },
    customFlag: 'keep-raw',
  })
})

test('parseSettingsDocument rejects non-plain-object auxiliary with INVALID_CONFIG', () => {
  for (const bad of [null, 'string', 123, true, false, ['a']]) {
    assertInvalidAuxiliary({ auxiliary: bad }, /auxiliary.*must be an object/i)
  }
})

test('parseSettingsDocument rejects malformed or scope-invalid auxiliary target values and reasoningEffort', () => {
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
    {},
    { provider: '', model: '' },
    { provider: '   ', model: 'x' },
    { provider: 'x', model: 0 },
    { provider: 'x' },
    { model: 'x' },
    { provider: () => 'x', model: 'y' },
    { toString: null },
  ]
  for (const key of ['model', 'title', 'timeline', 'translation', 'autoReview'] as const) {
    for (const value of weirdTargets) {
      assertInvalidAuxiliary({ auxiliary: { [key]: value } }, new RegExp(`auxiliary\\.${key}`))
    }
  }

  for (const badString of ['/', ' / ', 'provider/', 'provider/   ', '//model']) {
    assertInvalidAuxiliary({ auxiliary: { model: badString } }, /auxiliary\.model/)
  }
  // Shared 'model' rejects task-only keyword, task keys reject shared-only keyword.
  assertInvalidAuxiliary({ auxiliary: { model: 'auxiliary' } }, /auxiliary\.model/)
  for (const key of ['title', 'timeline', 'translation', 'autoReview'] as const) {
    assertInvalidAuxiliary({ auxiliary: { [key]: 'auto' } }, new RegExp(`auxiliary\\.${key}`))
  }
  // Task keys accept 'auxiliary'; shared accepts 'auto'.
  const valid = parseSettingsDocument({
    auxiliary: { model: 'auto', title: 'auxiliary', timeline: '/m', autoReview: 'provider/model' },
  })
  assert.deepEqual(valid.auxiliary, {
    model: 'auto',
    title: 'auxiliary',
    timeline: '/m',
    autoReview: 'provider/model',
  })

  for (const badEffort of ['', '   ', 42, null, [], {}]) {
    assertInvalidAuxiliary(
      { auxiliary: { reasoningEffort: badEffort } },
      /auxiliary\.reasoningEffort/,
    )
  }
})

test('parseSettingsDocument allows empty auxiliary and preserves unknown subkeys without known fields', () => {
  const empty = parseSettingsDocument({ auxiliary: {}, futureTop: { ok: 1 } })
  assert.equal(empty.auxiliary, undefined)
  assert.deepEqual((empty as Record<string, unknown>).futureTop, { ok: 1 })

  const unknownOnly = parseSettingsDocument({
    auxiliary: { extraUnknown: 'still-kept', futureTaskKey: { nested: true } },
  })
  assert.deepEqual(unknownOnly.auxiliary, {
    extraUnknown: 'still-kept',
    futureTaskKey: { nested: true },
  })
})

test('project-level .dsh/cli.json with malformed auxiliary rejects via parseSettingsDocument and loadProjectConfig', () => {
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
    assert.throws(
      () => parseSettingsDocument(raw, projectConfigPath),
      (err: unknown) =>
        err instanceof SettingsStoreError &&
        err.code === 'INVALID_CONFIG' &&
        err.message.includes(projectConfigPath) &&
        /auxiliary\.model/.test(err.message),
    )
    assert.throws(
      () => loadProjectConfig(projectRoot),
      (err: unknown) => err instanceof SettingsStoreError && err.code === 'INVALID_CONFIG',
    )
  })
})

test('loadUserSettings rejects malformed auxiliary on disk with INVALID_CONFIG', () => {
  withTempDir((dir) => {
    const settingsPath = path.join(dir, 'settings.json')
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ version: 1, auxiliary: { title: { provider: 'p' } } }),
      { mode: 0o600 },
    )
    assert.throws(
      () => loadUserSettings(dir),
      (err: unknown) =>
        err instanceof SettingsStoreError &&
        err.code === 'INVALID_CONFIG' &&
        err.filePath === settingsPath &&
        /auxiliary\.title/.test(err.message),
    )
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
