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

test('setModel keeps one sticky desired effort, clamps deterministically and does not spread off', async () => {
  const { createControlAdapter } = await import('../../dist/bridge/control-adapter.js')
  const { ModelEffortPolicy } = await import('../../dist/protocol/model-effort-policy.js')
  const level = (id: string) => ({ id, name: id })
  const modelInfo = (id: string, effortIds?: string[], defaultEffort?: string) => ({
    provider: 'p',
    id,
    name: id,
    ...(effortIds === undefined
      ? {}
      : {
          reasoning: {
            efforts: effortIds.map(level),
            ...(defaultEffort === undefined ? {} : { defaultEffort }),
          },
        }),
  })
  const models: Record<string, ReturnType<typeof modelInfo>> = {
    'sonnet': modelInfo('sonnet', ['low', 'medium', 'high']),
    'opus': modelInfo('opus', ['low', 'medium', 'high']),
    'low-only': modelInfo('low-only', ['low']),
    'mid-low': modelInfo('mid-low', ['low', 'medium']),
    'off-mixed': modelInfo('off-mixed', ['off', 'low', 'medium', 'high'], 'off'),
    'off-low': modelInfo('off-low', ['off', 'low'], 'off'),
    'off-high': modelInfo('off-high', ['off', 'high'], 'off'),
    'high-max': modelInfo('high-max', ['high', 'max']),
    'max-model': modelInfo('max-model', ['low', 'medium', 'high', 'max']),
    'none-model': modelInfo('none-model', ['none', 'low', 'high']),
    'target': modelInfo('target', ['low', 'medium', 'high']),
    'fresh': modelInfo('fresh', ['off', 'low', 'high']),
    'no-reason': modelInfo('no-reason'),
  }
  let selection: { provider: string; model: string; reasoningEffort?: string } = {
    provider: 'p',
    model: 'sonnet',
    reasoningEffort: 'high',
  }
  const session = { id: 's1' }
  const agent = {
    id: 's1',
    ctx: {},
    session,
    status: 'idle',
    model: {
      current: () => selection,
      select: (next: { provider: string; model: string; reasoningEffort?: string }) => {
        selection = { ...next }
      },
    },
  }
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    llm: {
      listProviders: () => [{ id: 'p', name: 'P' }],
      listModels: async () => [],
      resolveModelInfo: async (_provider: string, model: string) => {
        const info = models[model]
        if (info === undefined) throw new Error(`unknown model ${model}`)
        return info
      },
    },
    skills: { list: async () => [] },
    workingDirectory: { get: () => '/tmp', ensure: async () => '/tmp', set: async () => {} },
  } as never
  const policy = new ModelEffortPolicy()
  const active = { sessionId: 's1', session, agent }
  const control = createControlAdapter(ctx, {
    sessions: { active: () => active, requireActive: () => active } as never,
    emit: () => {},
    routeSource: 'test',
    dshVersion: '0.4.0',
    effortPolicy: policy,
  })
  // Session creation records the startup alias effort as the global desired effort.
  policy.rememberSelection('s1', { provider: 'p', model: 'sonnet', reasoningEffort: 'high' })
  try {
    const inherited = await control.setModel({ sessionId: 's1', provider: 'p', model: 'opus' })
    assert.equal(inherited.status.effort, 'high')

    const clamped = await control.setModel({ sessionId: 's1', provider: 'p', model: 'mid-low' })
    assert.equal(clamped.status.effort, 'medium')

    // Desired high is restored on a supporting model after clamping.
    const restored = await control.setModel({ sessionId: 's1', provider: 'p', model: 'off-mixed' })
    assert.equal(restored.status.effort, 'high', 'desired high clamps to high on a supporting off-mixed model, not off')
    assert.equal(restored.defaultEffort, 'off', 'defaultEffort keeps catalog semantics')

    const aliasBack = await control.setModel({ sessionId: 's1', provider: 'p', model: 'sonnet' })
    assert.equal(aliasBack.status.effort, 'high')

    // Preview RPC uses the same resolver and session state as setModel.
    const previewBefore = control.previewModelEfforts({
      sessionId: 's1',
      targets: [
        { provider: 'p', model: 'sonnet', supported: ['low', 'medium', 'high'] },
        { provider: 'p', model: 'target', supported: ['low', 'medium', 'high'] },
        { provider: 'p', model: 'mid-low', supported: ['low', 'medium'] },
        { provider: 'p', model: 'low-only', supported: ['low'] },
        { provider: 'p', model: 'off-high', supported: ['off', 'high'] },
        { provider: 'p', model: 'no-reason', supported: [] },
      ],
    })
    assert.deepEqual(previewBefore.efforts, {
      p: {
        'sonnet': 'high',
        'target': 'high',
        'mid-low': 'medium',
        'low-only': 'low',
        'off-high': 'high',
      },
    })
    const previewedTarget = await control.setModel({ sessionId: 's1', provider: 'p', model: 'target' })
    assert.equal(previewedTarget.status.effort, previewBefore.efforts.p?.target)

    // Non-reasoning model clears effort; switching away keeps desired high.
    const plain = await control.setModel({ sessionId: 's1', provider: 'p', model: 'no-reason' })
    assert.equal(plain.status.effort, undefined)
    const offLow = await control.setModel({ sessionId: 's1', provider: 'p', model: 'off-low' })
    assert.equal(offLow.status.effort, 'low', 'desired high clamps down to low, not off')
    const offHigh = await control.setModel({ sessionId: 's1', provider: 'p', model: 'off-high' })
    assert.equal(offHigh.status.effort, 'high')

    // Manual effort updates the global desired effort and survives model switches.
    await control.setModel({ sessionId: 's1', provider: 'p', model: 'opus' })
    await control.setEffort({ sessionId: 's1', effort: 'low' })
    const sonnetAfterManualLow = await control.setModel({ sessionId: 's1', provider: 'p', model: 'sonnet' })
    assert.equal(sonnetAfterManualLow.status.effort, 'low', 'manual low stays sticky across models')
    const opusAfterManualLow = await control.setModel({ sessionId: 's1', provider: 'p', model: 'opus' })
    assert.equal(opusAfterManualLow.status.effort, 'low')

    // Manual max keeps max, clamps down on lower models, and restores max on a supporting model.
    await control.setModel({ sessionId: 's1', provider: 'p', model: 'max-model' })
    await control.setEffort({ sessionId: 's1', effort: 'max' })
    const opusClamped = await control.setModel({ sessionId: 's1', provider: 'p', model: 'opus' })
    assert.equal(opusClamped.status.effort, 'high')
    const maxRestored = await control.setModel({ sessionId: 's1', provider: 'p', model: 'max-model' })
    assert.equal(maxRestored.status.effort, 'max')

    // Target without any supported level <= desired picks its lowest supported level,
    // and that fallback does not overwrite the desired effort.
    await control.setModel({ sessionId: 's1', provider: 'p', model: 'sonnet' })
    await control.setEffort({ sessionId: 's1', effort: 'low' })
    const highMaxSelection = await control.setModel({ sessionId: 's1', provider: 'p', model: 'high-max' })
    assert.equal(highMaxSelection.status.effort, 'high')
    const sonnetRestoredLow = await control.setModel({ sessionId: 's1', provider: 'p', model: 'sonnet' })
    assert.equal(sonnetRestoredLow.status.effort, 'low')

    // Manual off/none stays with the model that actually landed on it and never spreads.
    await control.setModel({ sessionId: 's1', provider: 'p', model: 'off-mixed' })
    await control.setEffort({ sessionId: 's1', effort: 'off' })
    const afterOff = await control.setModel({ sessionId: 's1', provider: 'p', model: 'fresh' })
    assert.equal(afterOff.status.effort, 'low', 'off source does not propagate to another model that supports off')
    const offBack = await control.setModel({ sessionId: 's1', provider: 'p', model: 'off-mixed' })
    assert.equal(offBack.status.effort, 'off', 'returning to the off model restores its actual off')

    await control.setModel({ sessionId: 's1', provider: 'p', model: 'none-model' })
    const noneModelFallback = selection
    assert.equal(noneModelFallback.reasoningEffort, 'low', 'off does not spread into none-model defaults')
    await control.setEffort({ sessionId: 's1', effort: 'none' })
    const afterNone = await control.setModel({ sessionId: 's1', provider: 'p', model: 'fresh' })
    assert.equal(afterNone.status.effort, 'low', 'none source does not propagate to another model')
    const noneBack = await control.setModel({ sessionId: 's1', provider: 'p', model: 'none-model' })
    assert.equal(noneBack.status.effort, 'none', 'returning to the none model restores its actual none')

    // Same model with no effort and a fresh policy uses the low fallback.
    policy.clearSession('s1')
    selection = { provider: 'p', model: 'target' }
    const sameNoEffort = await control.setModel({ sessionId: 's1', provider: 'p', model: 'target' })
    assert.equal(sameNoEffort.status.effort, 'low')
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
