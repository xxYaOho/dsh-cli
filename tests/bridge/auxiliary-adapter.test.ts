import assert from 'node:assert/strict'
import test from 'node:test'
import { applyAuxiliaryRows } from '../../dist/bridge/auxiliary-adapter.js'
import type { DshContext, DshLoaderEntry } from '../../dist/bridge/dsh-types.js'
import type { AuxiliaryRowConfig } from '../../dist/protocol/shared-types.js'

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
const SHARED_NAME = '@deepseek-ai/dsh-auxiliary-model'
const SLOT_NAME = '@deepseek-ai/dsh-auxiliary-model/slot'
const SHARED_ID = 'auxiliary-model'
const TITLE_ID = 'auxiliary-model-session-title'
const TIMELINE_ID = 'auxiliary-model-timeline-report'
const TRANSLATION_ID = 'auxiliary-model-translation'
const AUTO_REVIEW_ID = 'auxiliary-model-auto-review'

type MockVolatile = {
  get(): unknown
  [key: symbol]: (value: unknown) => void
}

function makeVolatile(initial: unknown): MockVolatile {
  let current = initial
  return Object.freeze({
    get: () => current,
    [VOLATILE_WRITE]: (value: unknown) => {
      current = value
    },
  })
}

function isRoute(value: unknown): value is { provider: string; model: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { provider?: unknown }).provider === 'string' &&
    (value as { provider: string }).provider.length > 0 &&
    typeof (value as { model?: unknown }).model === 'string' &&
    (value as { model: string }).model.length > 0
  )
}

interface FakeEntryOptions {
  id: string
  name?: string
  rawConfig?: Record<string, unknown>
  disabled?: boolean
  omitFiber?: boolean
  uid?: number | null
  failResolve?: boolean
  dropEffortRef?: boolean
}

function createFakeEntry(opts: FakeEntryOptions) {
  const traps = { update: 0 }
  let initialized = false
  const resolveRaw = (raw: unknown): Record<string, unknown> => {
    if (opts.failResolve && initialized) throw new Error(`schema rejected ${opts.id}`)
    const input = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const model = input.model
    if (opts.name === SHARED_NAME) {
      if (model !== undefined && model !== 'automatic' && !isRoute(model)) {
        throw new Error(`invalid shared model ${String(model)}`)
      }
    } else if (model !== undefined && model !== 'primary' && model !== 'auxiliary' && !isRoute(model)) {
      throw new Error(`invalid slot model ${String(model)}`)
    }
    const resolved: Record<string, unknown> = {
      model: makeVolatile(model),
      reasoningEffort: makeVolatile(input.reasoningEffort),
    }
    if (opts.dropEffortRef && initialized) delete resolved.reasoningEffort
    if (input.candidates !== undefined) resolved.candidates = input.candidates
    return resolved
  }

  const fiber = opts.omitFiber
    ? undefined
    : {
        uid: opts.uid === undefined ? 7 : opts.uid,
        rawConfig: opts.rawConfig ?? {},
        effectiveConfig: undefined as unknown,
        resolveConfig: resolveRaw,
      }
  if (fiber) {
    fiber.effectiveConfig = resolveRaw(fiber.rawConfig)
    initialized = true
  }

  const entry = {
    options: { id: opts.id, name: opts.name, config: opts.rawConfig },
    disabled: opts.disabled,
    fiber,
    update: async () => {
      traps.update += 1
      throw new Error('entry.update must not be called')
    },
  }
  return { entry: entry as unknown as DshLoaderEntry, rawEntry: entry, traps }
}

function makeHarness(entries: DshLoaderEntry[], withEntriesMethod = true) {
  const traps = { resolve: 0, loaderUpdate: 0, settingsUpdate: 0, configEditorEdit: 0 }
  const loader: Record<string, unknown> = {
    resolve: () => {
      traps.resolve += 1
      throw new Error('loader.resolve bare id is forbidden')
    },
    update: async () => {
      traps.loaderUpdate += 1
      throw new Error('loader.update must not be called')
    },
  }
  if (withEntriesMethod) loader.entries = () => entries
  const ctx = {
    get: (name: string) => {
      if (name === 'loader') return loader
      if (name === 'settings') {
        return { update: async () => { traps.settingsUpdate += 1; throw new Error('settings.update forbidden') } }
      }
      if (name === 'configEditor') {
        return { edit: async () => { traps.configEditorEdit += 1; throw new Error('configEditor.edit forbidden') } }
      }
      return undefined
    },
  } as unknown as DshContext
  return { ctx, traps }
}

test('applyAuxiliaryRows updates nested volatile refs in memory without write APIs', async () => {
  const shared = createFakeEntry({
    id: SHARED_ID,
    name: SHARED_NAME,
    rawConfig: { model: 'automatic', candidates: [{ provider: 'keep-p', model: 'keep-m' }] },
  })
  const title = createFakeEntry({ id: TITLE_ID, name: SLOT_NAME })
  const wrongName = createFakeEntry({ id: TRANSLATION_ID, name: 'other-plugin' })
  const disabled = createFakeEntry({ id: TIMELINE_ID, name: SLOT_NAME, disabled: true })
  const noFiber = createFakeEntry({ id: AUTO_REVIEW_ID, name: SLOT_NAME, omitFiber: true })

  const entries = [
    { options: { id: 'include', name: 'cordis:include' } },
    title.entry,
    shared.entry,
    wrongName.entry,
    disabled.entry,
    noFiber.entry,
  ] as DshLoaderEntry[]
  const { ctx, traps } = makeHarness(entries)

  const titleConfig: AuxiliaryRowConfig = {
    model: { provider: 'p1', model: 'm1' },
    reasoningEffort: 'high',
  }
  const sharedConfig: AuxiliaryRowConfig = { model: 'automatic', reasoningEffort: 'low' }
  const result = await applyAuxiliaryRows(ctx, {
    rows: [
      { id: TITLE_ID, config: titleConfig },
      { id: SHARED_ID, config: sharedConfig },
      { id: TRANSLATION_ID, config: { model: 'primary' } },
      { id: TIMELINE_ID, config: { model: 'primary' } },
      { id: AUTO_REVIEW_ID, config: { model: 'primary' } },
      { id: 'not-whitelisted', config: { model: 'primary' } },
      { id: SHARED_ID, config: { model: 'primary' } },
      { id: TITLE_ID, config: { model: 'automatic' } },
    ],
  })

  assert.deepEqual(result.applied, [TITLE_ID, SHARED_ID])
  assert.deepEqual(result.missing, [
    TRANSLATION_ID,
    TIMELINE_ID,
    AUTO_REVIEW_ID,
    'not-whitelisted',
    SHARED_ID,
    TITLE_ID,
  ])
  assert.deepEqual(result.appliedConfigs, {
    [TITLE_ID]: titleConfig,
    [SHARED_ID]: sharedConfig,
  })
  assert.deepEqual(result.effectiveModels, {
    [TITLE_ID]: { provider: 'p1', model: 'm1' },
    [SHARED_ID]: 'automatic',
  })

  const titleFiber = title.entry.fiber!
  const titleEffective = titleFiber.effectiveConfig as {
    model: MockVolatile
    reasoningEffort: MockVolatile
  }
  assert.deepEqual(titleEffective.model.get(), { provider: 'p1', model: 'm1' })
  assert.equal(titleEffective.reasoningEffort.get(), 'high')
  assert.deepEqual(titleFiber.rawConfig, titleConfig)

  const sharedEffective = shared.entry.fiber!.effectiveConfig as {
    model: MockVolatile
    reasoningEffort: MockVolatile
    candidates: unknown[]
  }
  assert.equal(sharedEffective.model.get(), 'automatic')
  assert.equal(sharedEffective.reasoningEffort.get(), 'low')
  assert.deepEqual(sharedEffective.candidates, [{ provider: 'keep-p', model: 'keep-m' }])
  assert.deepEqual(result.appliedRawConfigs?.[SHARED_ID], shared.entry.fiber!.rawConfig)
  assert.ok(
    (result.appliedRawConfigs?.[SHARED_ID] as unknown as { candidates?: unknown[] })?.candidates?.length === 1,
  )

  assert.equal(traps.resolve, 0)
  assert.equal(traps.loaderUpdate, 0)
  assert.equal(traps.settingsUpdate, 0)
  assert.equal(traps.configEditorEdit, 0)
  for (const fixture of [title, shared, wrongName, disabled, noFiber]) {
    assert.equal(fixture.traps.update, 0)
  }
})

test('applyAuxiliaryRows isolates uid, schema and volatile-path mismatches without partial writes', async () => {
  for (const mode of ['uid', 'schema', 'paths'] as const) {
    const fixture = createFakeEntry({
      id: TITLE_ID,
      name: SLOT_NAME,
      rawConfig: { model: 'primary' },
      uid: mode === 'uid' ? null : 3,
      failResolve: mode === 'schema',
      dropEffortRef: mode === 'paths',
    })
    const fiber = fixture.entry.fiber!
    const beforeModel = (fiber.effectiveConfig as { model: MockVolatile }).model.get()
    const { ctx } = makeHarness([fixture.entry])
    const result = await applyAuxiliaryRows(ctx, {
      rows: [{ id: TITLE_ID, config: { model: { provider: 'p', model: 'next' } } }],
    })
    assert.deepEqual(result.applied, [], mode)
    assert.deepEqual(result.missing, [TITLE_ID], mode)
    assert.deepEqual(fiber.rawConfig, { model: 'primary' }, mode)
    assert.equal(
      (fiber.effectiveConfig as { model: MockVolatile }).model.get(),
      beforeModel,
      mode,
    )
    assert.equal(fixture.traps.update, 0)
  }
})

test('applyAuxiliaryRows handles missing loader entries or loader lookup errors without throwing', async () => {
  const { ctx } = makeHarness([], false)
  const res = await applyAuxiliaryRows(ctx, {
    rows: [{ id: TITLE_ID, config: { model: 'primary' } }],
  })
  assert.deepEqual(res.applied, [])
  assert.deepEqual(res.missing, [TITLE_ID])

  const throwingCtx = {
    get: () => { throw new Error('loader unavailable') },
  } as unknown as DshContext
  const res2 = await applyAuxiliaryRows(throwingCtx, {
    rows: [{ id: TITLE_ID, config: { model: 'primary' } }],
  })
  assert.deepEqual(res2.applied, [])
  assert.deepEqual(res2.missing, [TITLE_ID])
})

test('applyAuxiliaryRows clears prior reasoningEffort when omitted and rolls back partial volatile writes', async () => {
  const title = createFakeEntry({
    id: TITLE_ID,
    name: SLOT_NAME,
    rawConfig: { model: { provider: 'p1', model: 'm1' }, reasoningEffort: 'high' },
  })
  const { ctx } = makeHarness([title.entry])
  const res = await applyAuxiliaryRows(ctx, {
    rows: [{ id: TITLE_ID, config: { model: 'primary' } }],
  })
  assert.deepEqual(res.applied, [TITLE_ID])
  const fiber = title.entry.fiber!
  assert.equal('reasoningEffort' in (fiber.rawConfig as Record<string, unknown>), false)
  assert.equal((fiber.effectiveConfig as { reasoningEffort: MockVolatile }).reasoningEffort.get(), undefined)

  // Partial write failure must roll back earlier volatile ref writes
  const failing = createFakeEntry({
    id: TIMELINE_ID,
    name: SLOT_NAME,
    rawConfig: { model: 'primary', reasoningEffort: 'low' },
  })
  const eff = failing.entry.fiber!.effectiveConfig as { model: MockVolatile; reasoningEffort: MockVolatile }
  const origModel = eff.model.get()
  eff.reasoningEffort = Object.freeze({
    get: () => 'low',
    [VOLATILE_WRITE]: () => {
      throw new Error('volatile write boom')
    },
  })
  const { ctx: ctx2 } = makeHarness([failing.entry])
  const res2 = await applyAuxiliaryRows(ctx2, {
    rows: [{ id: TIMELINE_ID, config: { model: 'auxiliary', reasoningEffort: 'high' } }],
  })
  assert.deepEqual(res2.applied, [])
  assert.deepEqual(res2.missing, [TIMELINE_ID])
  assert.equal(eff.model.get(), origModel)
})
