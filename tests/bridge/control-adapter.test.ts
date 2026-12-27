import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeLocalizedText } from '../../dist/bridge/control-adapter.js'

test('normalizeLocalizedText returns strings and prefers locale-matching object values', () => {
  assert.equal(normalizeLocalizedText('plain reason', 'zh'), 'plain reason')
  assert.equal(normalizeLocalizedText({ en: 'Approve?', zh: '允许执行？' }, 'zh'), '允许执行？')
  assert.equal(normalizeLocalizedText({ en: 'Approve?', zh: '允许执行？' }, 'en'), 'Approve?')
  assert.equal(normalizeLocalizedText({ en: 'Approve?', 'zh-CN': '允许？' }, 'zh'), '允许？')
  assert.equal(normalizeLocalizedText({ zh: '   ', en: 'Fallback' }, 'zh'), 'Fallback')
  assert.equal(normalizeLocalizedText({ fr: 'Autoriser ?' }, 'en'), 'Autoriser ?')
  assert.equal(normalizeLocalizedText({ en: 42, zh: '' }, 'en'), undefined)
  assert.equal(normalizeLocalizedText(undefined), undefined)
  assert.equal(normalizeLocalizedText(null), undefined)
  assert.equal(normalizeLocalizedText(['x']), undefined)
})

test('normalizeLocalizedText follows the system locale when no explicit locale is given', () => {
  const previousLcAll = process.env.LC_ALL
  const previousLang = process.env.LANG
  try {
    process.env.LC_ALL = 'zh_CN.UTF-8'
    process.env.LANG = 'zh_CN.UTF-8'
    assert.equal(normalizeLocalizedText({ en: 'Approve?', zh: '允许执行？' }), '允许执行？')
    process.env.LC_ALL = 'en_US.UTF-8'
    process.env.LANG = 'en_US.UTF-8'
    assert.equal(normalizeLocalizedText({ en: 'Approve?', zh: '允许执行？' }), 'Approve?')
  } finally {
    if (previousLcAll === undefined) delete process.env.LC_ALL
    else process.env.LC_ALL = previousLcAll
    if (previousLang === undefined) delete process.env.LANG
    else process.env.LANG = previousLang
  }
})

test('collectRuntimeCatalog exposes resolved inputModalities on provider models', async () => {
  const { createControlAdapter } = await import('../../dist/bridge/control-adapter.js')
  const POOL = {
    'm-image': { provider: 'p-one', id: 'm-image', name: 'Image Model', inputModalities: ['text', 'image'] },
    'm-text': { provider: 'p-one', id: 'm-text', name: 'Text Model', inputModalities: ['text'] },
    'm-unknown': { provider: 'p-one', id: 'm-unknown', name: 'Unknown Model' },
    'm-filtered': { provider: 'p-one', id: 'm-filtered', name: 'Filtered Model', inputModalities: ['text', 'audio', 'image'] },
  } as const
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    llm: {
      listProviders: () => [{ id: 'p-one', name: 'Provider One' }],
      listModels: async () => Object.values(POOL).map(({ provider, id, name }) => ({ provider, id, name })),
      resolveModelInfo: async (_provider: string, modelId: keyof typeof POOL) => POOL[modelId],
    },
    skills: { list: async () => [] },
  } as never
  const control = createControlAdapter(ctx, {
    sessions: { active: () => undefined } as never,
    emit: () => {},
    routeSource: 'test',
    dshVersion: '0.4.0-alpha.1',
  })
  try {
    const catalog = await control.collectRuntimeCatalog()
    const models = catalog.providers[0]?.models ?? []
    assert.deepEqual(
      models.map((model) => [model.id, model.inputModalities]),
      [
        ['m-image', ['text', 'image']],
        ['m-text', ['text']],
        ['m-unknown', undefined],
        ['m-filtered', ['text', 'image']],
      ],
    )
  } finally {
    control.dispose()
  }
})

test('collectRuntimeCatalog filters broken presets and uses upstream custom preset labels (T8)', async () => {
  const { createControlAdapter } = await import('../../dist/bridge/control-adapter.js')
  const presetsService = {
    list: async () => [
      { id: 'standard', name: 'Standard', description: 'Builtin standard' },
      { id: 'cordis', name: 'Cordis' },
      { id: 'broken-preset', broken: 'composition failed to load' },
      { id: 'my-custom', name: 'My Custom Mode', description: 'Custom preset summary' },
      { id: 'plain-custom' },
    ],
  }
  const ctx = {
    on: () => () => {},
    get: (name: string) => (name === 'agentPresets' ? presetsService : undefined),
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => {
        throw new Error('not found')
      },
    },
    skills: { list: async () => [] },
  } as never
  const control = createControlAdapter(ctx, {
    sessions: { active: () => undefined } as never,
    emit: () => {},
    routeSource: 'test',
    dshVersion: '0.4.0-alpha.1',
  })
  try {
    const catalog = await control.collectRuntimeCatalog()
    const ids = (catalog.modes ?? []).map((m) => m.id)
    assert.deepEqual(ids, ['standard', 'my-custom', 'plain-custom'])
    assert.equal(catalog.modes?.[0]?.name, '标准模式')
    assert.equal(catalog.modes?.[1]?.name, 'My Custom Mode')
    assert.equal(catalog.modes?.[1]?.description, 'Custom preset summary')
    assert.equal(catalog.modes?.[2]?.name, 'plain-custom')
  } finally {
    control.dispose()
  }
})
