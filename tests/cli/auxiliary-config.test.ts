import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AUXILIARY_ENV_KEYS,
  parseAuxiliaryTarget,
  resolveFinalAuxiliaryRows,
  resolveAuxiliaryValues,
  type AuxiliaryTaskKey,
} from '../../dist/cli/auxiliary-config.js'

const TASK_KEYS: AuxiliaryTaskKey[] = ['title', 'timeline', 'translation', 'autoReview']

test('AUXILIARY_ENV_KEYS maps shared and four task keys to DSH_CLI_AUXILIARY_* names', () => {
  assert.deepEqual({ ...AUXILIARY_ENV_KEYS }, {
    shared: 'DSH_CLI_AUXILIARY_MODEL',
    title: 'DSH_CLI_AUXILIARY_TITLE_MODEL',
    timeline: 'DSH_CLI_AUXILIARY_TIMELINE_MODEL',
    translation: 'DSH_CLI_AUXILIARY_TRANSLATION_MODEL',
    autoReview: 'DSH_CLI_AUXILIARY_AUTO_REVIEW_MODEL',
  })
})

test('parseAuxiliaryTarget handles reserved keywords per scope', () => {
  assert.deepEqual(parseAuxiliaryTarget('primary', 'shared'), { value: { kind: 'primary' } })
  assert.deepEqual(parseAuxiliaryTarget('primary', 'task'), { value: { kind: 'primary' } })
  assert.deepEqual(parseAuxiliaryTarget(' primary ', 'task'), { value: { kind: 'primary' } })

  assert.deepEqual(parseAuxiliaryTarget('auxiliary', 'task'), { value: { kind: 'auxiliary' } })
  assert.ok('error' in parseAuxiliaryTarget('auxiliary', 'shared'))

  assert.deepEqual(parseAuxiliaryTarget('auto', 'shared'), { value: { kind: 'auto' } })
  assert.ok('error' in parseAuxiliaryTarget('auto', 'task'))
})

test('parseAuxiliaryTarget parses model-id, /model-id and provider/model-id strings', () => {
  assert.deepEqual(parseAuxiliaryTarget('deepseek-flash', 'shared'), {
    value: { kind: 'model', model: 'deepseek-flash' },
  })
  assert.deepEqual(parseAuxiliaryTarget('  deepseek-flash  ', 'task'), {
    value: { kind: 'model', model: 'deepseek-flash' },
  })
  assert.deepEqual(parseAuxiliaryTarget('/deepseek-flash', 'shared'), {
    value: { kind: 'model', model: 'deepseek-flash' },
  })
  assert.deepEqual(parseAuxiliaryTarget('/model', 'shared'), {
    value: { kind: 'model', model: 'model' },
  })
  assert.deepEqual(parseAuxiliaryTarget('deepseek-account/deepseek-flash', 'shared'), {
    value: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
  })
  assert.deepEqual(parseAuxiliaryTarget(' gw / ns/model-v2 ', 'task'), {
    value: { kind: 'model', provider: 'gw', model: 'ns/model-v2' },
  })
  assert.deepEqual(parseAuxiliaryTarget('provider/primary', 'task'), {
    value: { kind: 'model', provider: 'provider', model: 'primary' },
  })
  assert.deepEqual(parseAuxiliaryTarget('provider/auto', 'task'), {
    value: { kind: 'model', provider: 'provider', model: 'auto' },
  })
})

test('parseAuxiliaryTarget rejects invalid strings without throwing', () => {
  for (const bad of ['', '   ', '/', ' / ', 'provider/', 'provider/   ', '//model', '/']) {
    const res = parseAuxiliaryTarget(bad, 'shared')
    assert.ok('error' in res, `expected error for ${JSON.stringify(bad)}`)
    assert.equal(typeof res.error, 'string')
    assert.ok(res.error.length > 0)
  }
  assert.ok('error' in parseAuxiliaryTarget('', 'task'))
})

test('parseAuxiliaryTarget handles {provider, model} objects and rejects malformed values', () => {
  assert.deepEqual(
    parseAuxiliaryTarget({ provider: ' deepseek-account ', model: ' flash ' }, 'task'),
    { value: { kind: 'model', provider: 'deepseek-account', model: 'flash' } },
  )
  assert.deepEqual(
    parseAuxiliaryTarget({ provider: 'p', model: 'm', extra: 1 }, 'shared'),
    { value: { kind: 'model', provider: 'p', model: 'm' } },
  )
  for (const bad of [
    null,
    undefined,
    42,
    true,
    [],
    ['p', 'm'],
    {},
    { provider: '', model: 'm' },
    { provider: '  ', model: 'm' },
    { provider: 'p', model: '' },
    { provider: 'p', model: '  ' },
    { provider: 1, model: 'm' },
    { provider: 'p', model: 2 },
  ]) {
    assert.ok('error' in parseAuxiliaryTarget(bad, 'task'), `expected error for ${JSON.stringify(bad)}`)
  }
})

test('resolveAuxiliaryValues defaults to primary with sharedExplicit=false and source=default', () => {
  const res = resolveAuxiliaryValues({})
  assert.deepEqual(res.shared, { value: { kind: 'primary' }, fromEnv: false, warnings: [] })
  assert.equal(res.sharedExplicit, false)
  for (const k of TASK_KEYS) {
    assert.equal(res.taskExplicit[k], false)
    assert.deepEqual(res.tasks[k], { value: { kind: 'primary' }, source: 'default', warnings: [] })
  }
  assert.equal(res.reasoningEffort, undefined)
})

test('resolveAuxiliaryValues treats blank env strings as unset', () => {
  const res = resolveAuxiliaryValues({
    settings: { model: 'settings-shared', title: 'settings-title' },
    env: {
      DSH_CLI_AUXILIARY_MODEL: '   ',
      DSH_CLI_AUXILIARY_TITLE_MODEL: '',
      DSH_CLI_AUXILIARY_TIMELINE_MODEL: '\t',
    },
  })
  assert.equal(res.sharedExplicit, true)
  assert.equal(res.shared.fromEnv, false)
  assert.deepEqual(res.shared.value, { kind: 'model', model: 'settings-shared' })
  assert.deepEqual(res.tasks.title, {
    value: { kind: 'model', model: 'settings-title' },
    source: 'settings',
    warnings: [],
  })
  assert.equal(res.taskExplicit.title, true)
  assert.equal(res.taskExplicit.timeline, false)
  assert.equal(res.tasks.timeline.source, 'shared')
  assert.deepEqual(res.tasks.timeline.value, { kind: 'model', model: 'settings-shared' })
})

test('resolveAuxiliaryValues applies env over settings and tasks inherit shared', () => {
  const res = resolveAuxiliaryValues({
    settings: { model: 'cfg-shared', title: 'cfg-title', timeline: 'auxiliary' },
    env: {
      DSH_CLI_AUXILIARY_MODEL: 'env-shared',
      DSH_CLI_AUXILIARY_TITLE_MODEL: 'env-title',
      DSH_CLI_AUXILIARY_AUTO_REVIEW_MODEL: 'auto',
    },
  })
  assert.equal(res.sharedExplicit, true)
  assert.deepEqual(res.shared, {
    value: { kind: 'model', model: 'env-shared' },
    fromEnv: true,
    warnings: [],
  })
  assert.equal(res.taskExplicit.title, true)
  assert.deepEqual(res.tasks.title, {
    value: { kind: 'model', model: 'env-title' },
    source: 'env',
    warnings: [],
  })
  assert.equal(res.taskExplicit.timeline, true)
  assert.deepEqual(res.tasks.timeline, {
    value: { kind: 'auxiliary' },
    source: 'settings',
    warnings: [],
  })
  assert.equal(res.taskExplicit.translation, false)
  assert.deepEqual(res.tasks.translation, {
    value: { kind: 'model', model: 'env-shared' },
    source: 'shared',
    warnings: [],
  })
  assert.equal(res.taskExplicit.autoReview, true)
  assert.equal(res.tasks.autoReview.source, 'shared')
  assert.deepEqual(res.tasks.autoReview.value, { kind: 'model', model: 'env-shared' })
  assert.equal(res.tasks.autoReview.warnings.length, 1)
})

test('resolveAuxiliaryValues syntax-level fallback: task env invalid falls back to settings[k] then shared', () => {
  const res = resolveAuxiliaryValues({
    settings: { model: 'shared-m', title: 'title-cfg', timeline: '/' },
    env: {
      DSH_CLI_AUXILIARY_TITLE_MODEL: '/',
      DSH_CLI_AUXILIARY_TIMELINE_MODEL: 'auto',
      DSH_CLI_AUXILIARY_TRANSLATION_MODEL: 'auto',
    },
  })
  assert.equal(res.sharedExplicit, true)
  assert.equal(res.taskExplicit.title, true)
  assert.equal(res.tasks.title.source, 'settings')
  assert.deepEqual(res.tasks.title.value, { kind: 'model', model: 'title-cfg' })
  assert.ok(res.tasks.title.warnings.length >= 1)

  assert.equal(res.taskExplicit.timeline, true)
  assert.equal(res.tasks.timeline.source, 'shared')
  assert.deepEqual(res.tasks.timeline.value, { kind: 'model', model: 'shared-m' })
  assert.ok(res.tasks.timeline.warnings.length >= 2, 'both invalid task env and invalid settings timeline warn')

  assert.equal(res.taskExplicit.translation, true)
  assert.equal(res.tasks.translation.source, 'shared')
  assert.deepEqual(res.tasks.translation.value, { kind: 'model', model: 'shared-m' })
  assert.equal(res.tasks.translation.warnings.length, 1)
  assert.ok(res.tasks.translation.warnings[0]!.includes('auto'))
})

test('resolveAuxiliaryValues syntax-level fallback: shared env invalid falls back to settings.model then primary', () => {
  const fallbackToSettings = resolveAuxiliaryValues({
    settings: { model: 'cfg-model' },
    env: { DSH_CLI_AUXILIARY_MODEL: '/' },
  })
  assert.equal(fallbackToSettings.shared.fromEnv, false)
  assert.equal(fallbackToSettings.sharedExplicit, true)
  assert.deepEqual(fallbackToSettings.shared.value, { kind: 'model', model: 'cfg-model' })
  assert.ok(fallbackToSettings.shared.warnings.length >= 1)
  assert.deepEqual(fallbackToSettings.tasks.title.value, { kind: 'model', model: 'cfg-model' })
  assert.equal(fallbackToSettings.tasks.title.source, 'shared')

  const fallbackToPrimary = resolveAuxiliaryValues({
    settings: { model: '/' },
    env: { DSH_CLI_AUXILIARY_MODEL: '/' },
  })
  assert.equal(fallbackToPrimary.shared.fromEnv, false)
  assert.deepEqual(fallbackToPrimary.shared.value, { kind: 'primary' })
  assert.ok(fallbackToPrimary.shared.warnings.length >= 2)
  assert.equal(fallbackToPrimary.sharedExplicit, true)
  assert.equal(fallbackToPrimary.tasks.title.source, 'shared')
  assert.deepEqual(fallbackToPrimary.tasks.title.value, { kind: 'primary' })

  const noExplicitSettingsFallback = resolveAuxiliaryValues({
    settings: { reasoningEffort: 'low' },
  })
  assert.equal(noExplicitSettingsFallback.sharedExplicit, false)
  assert.deepEqual(noExplicitSettingsFallback.shared.value, { kind: 'primary' })
  assert.equal(noExplicitSettingsFallback.tasks.title.source, 'default')
})

test('resolveAuxiliaryValues warns on invalid non-empty settings model and falls back cleanly', () => {
  const res = resolveAuxiliaryValues({
    settings: { model: '/', title: '', timeline: '   ' },
  })
  assert.deepEqual(res.shared.value, { kind: 'primary' })
  assert.equal(res.shared.fromEnv, false)
  assert.ok(res.shared.warnings.length >= 1)
  assert.equal(res.sharedExplicit, true)
  assert.equal(res.taskExplicit.title, true)
  assert.deepEqual(res.tasks.title.value, { kind: 'primary' })
  assert.deepEqual(res.tasks.timeline.value, { kind: 'primary' })
})

test('resolveAuxiliaryValues autoReview omission flags stay false only when task and shared are unset', () => {
  const effortOnly = resolveAuxiliaryValues({ settings: { reasoningEffort: 'high' } })
  assert.equal(effortOnly.taskExplicit.autoReview, false)
  assert.equal(effortOnly.sharedExplicit, false)

  const sharedOnly = resolveAuxiliaryValues({ settings: { model: 'm1' } })
  assert.equal(sharedOnly.taskExplicit.autoReview, false)
  assert.equal(sharedOnly.sharedExplicit, true)

  const taskOnly = resolveAuxiliaryValues({ settings: { autoReview: 'primary' } })
  assert.equal(taskOnly.taskExplicit.autoReview, true)
  assert.equal(taskOnly.sharedExplicit, false)

  const envTask = resolveAuxiliaryValues({ env: { DSH_CLI_AUXILIARY_AUTO_REVIEW_MODEL: 'p/m' } })
  assert.equal(envTask.taskExplicit.autoReview, true)
  assert.equal(envTask.sharedExplicit, false)
})

test('resolveAuxiliaryValues supports task keywords auxiliary (task) and auto (shared)', () => {
  const res = resolveAuxiliaryValues({ settings: { model: 'auto', title: 'auxiliary' } })
  assert.deepEqual(res.shared.value, { kind: 'auto' })
  assert.deepEqual(res.tasks.title.value, { kind: 'auxiliary' })
  assert.equal(res.tasks.title.source, 'settings')

  const invalidSharedKeyword = resolveAuxiliaryValues({ settings: { model: 'auxiliary' } })
  assert.deepEqual(invalidSharedKeyword.shared.value, { kind: 'primary' })
  assert.ok(invalidSharedKeyword.shared.warnings.length >= 1)
})

test('resolveAuxiliaryValues returns reasoningEffort only when non-blank string', () => {
  assert.equal(resolveAuxiliaryValues({ settings: { reasoningEffort: ' high ' } }).reasoningEffort, 'high')
  assert.equal(resolveAuxiliaryValues({ settings: { reasoningEffort: '   ' } }).reasoningEffort, undefined)
  assert.equal(resolveAuxiliaryValues({ settings: {} }).reasoningEffort, undefined)
  assert.equal(
    resolveAuxiliaryValues({ settings: { reasoningEffort: 123 as unknown as string } }).reasoningEffort,
    undefined,
  )
})

const CJK_RE = /[\u3000-\u303F\u3400-\u9FFF\uFF00-\uFFEF]/

test('parseAuxiliaryTarget emits bilingual errors with explicit locale and no CJK for en', () => {
  const cases: Array<[unknown, 'shared' | 'task']> = [
    ['', 'shared'],
    ['   ', 'task'],
    ['auxiliary', 'shared'],
    ['auto', 'task'],
    ['provider/', 'task'],
    ['//model', 'task'],
    [' / ', 'shared'],
    [{ provider: 'p' }, 'task'],
    [{ provider: 'p', model: '' }, 'shared'],
    [42, 'task'],
  ]
  for (const [raw, scope] of cases) {
    const en = parseAuxiliaryTarget(raw, scope, 'en')
    const zh = parseAuxiliaryTarget(raw, scope, 'zh')
    assert.ok('error' in en && 'error' in zh, `expected localized errors for ${JSON.stringify(raw)}`)
    assert.equal(CJK_RE.test(en.error), false, `en error contains CJK: ${en.error}`)
    assert.ok(/[\u3400-\u9FFF]/.test(zh.error), `zh error should contain CJK: ${zh.error}`)
    assert.notEqual(en.error, zh.error)
  }
})

test('resolveAuxiliaryValues and resolveFinalAuxiliaryRows localize warnings and keep fallbacks', () => {
  const env = {
    DSH_CLI_AUXILIARY_MODEL: '/',
    DSH_CLI_AUXILIARY_TITLE_MODEL: 'auto',
    DSH_CLI_AUXILIARY_TIMELINE_MODEL: '//bad',
  }
  const en = resolveAuxiliaryValues({ env, locale: 'en' })
  const zh = resolveAuxiliaryValues({ env, locale: 'zh' })
  assert.deepEqual(en.shared.value, { kind: 'primary' })
  assert.deepEqual(zh.shared.value, { kind: 'primary' })
  assert.ok(en.shared.warnings.length >= 1)
  assert.ok(en.tasks.title.warnings.length >= 1)
  assert.ok(en.tasks.timeline.warnings.length >= 1)
  const enWarnings = [
    ...en.shared.warnings,
    ...en.tasks.title.warnings,
    ...en.tasks.timeline.warnings,
  ]
  const zhWarnings = [
    ...zh.shared.warnings,
    ...zh.tasks.title.warnings,
    ...zh.tasks.timeline.warnings,
  ]
  for (const warning of enWarnings) {
    assert.equal(CJK_RE.test(warning), false, `en warning contains CJK: ${warning}`)
  }
  for (const warning of zhWarnings) {
    assert.ok(/[\u3400-\u9FFF]/.test(warning), `zh warning should contain CJK: ${warning}`)
  }

  const catalog = [
    { id: 'main-p', models: [{ id: 'm1', reasoning: { efforts: [{ id: 'low' }] } }] },
  ]
  const baseInput = {
    settings: { model: 'missing-m', reasoningEffort: 'high', title: 'main-p/m1' },
    initialRows: [],
    userPatchRowIds: new Set<string>(),
    catalogProviders: catalog,
    primaryProvider: 'main-p',
  }
  const finalEn = resolveFinalAuxiliaryRows({ ...baseInput, locale: 'en' })
  const finalZh = resolveFinalAuxiliaryRows({ ...baseInput, locale: 'zh' })
  assert.ok(finalEn.warnings.some((w) => w.includes('missing-m')))
  assert.ok(finalEn.warnings.some((w) => w.includes('reasoningEffort')))
  for (const warning of finalEn.warnings) {
    assert.equal(CJK_RE.test(warning), false, `final en warning contains CJK: ${warning}`)
  }
  for (const warning of finalZh.warnings) {
    assert.ok(/[\u3400-\u9FFF]/.test(warning), `final zh warning should contain CJK: ${warning}`)
  }
})
