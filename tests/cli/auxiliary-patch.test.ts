import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  AUXILIARY_MANAGED_ROW_IDS,
  diffAuxiliaryRows,
  mergeAuxiliaryRowsIntoPatchDocument,
  planAuxiliaryRows,
  resolveFinalAuxiliaryRows,
} from '../../dist/cli/auxiliary-config.js'
import { collectUserConfiguredAuxiliaryRowIds } from '../../dist/cli/auxiliary-patch-file.js'
import type { AuxiliaryRowConfig } from '../../dist/protocol/shared-types.js'

const TITLE = 'auxiliary-model-session-title'
const TIMELINE = 'auxiliary-model-timeline-report'
const TRANSLATION = 'auxiliary-model-translation'
const AUTO_REVIEW = 'auxiliary-model-auto-review'
const SHARED = 'auxiliary-model'

const CATALOG = [
  {
    id: 'main-p',
    models: [
      { id: 'shared-m', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
      { id: 'effortless' },
    ],
  },
  {
    id: 'p2',
    models: [{ id: 'm2', reasoning: { efforts: [{ id: 'low' }] } }],
  },
]

function byId(rows: ReadonlyArray<{ id: string; config: AuxiliaryRowConfig }>, id: string) {
  return rows.find((row) => row.id === id)?.config
}

test('collectUserConfiguredAuxiliaryRowIds scans block, flow, quoted and commented YAML read-only', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-aux-patch-'))
  try {
    const profileDir = path.join(tmp, 'profiles', 'dsh-cli')
    fs.mkdirSync(profileDir, { recursive: true })
    const homePatch = path.join(tmp, 'cordis.patch.yml')
    const profilePatch = path.join(profileDir, 'cordis.patch.yml')
    const homeText = [
      '# - id: auxiliary-model-timeline-report',
      '- id: auxiliary-model-session-title # user override',
      '-',
      "    'id': \"auxiliary-model-translation\"",
      "- { id: 'auxiliary-model', config: { model: automatic } }",
      'insert:',
      '  - { "id": "auxiliary-model-auto-review", name: "x" }',
      '- id: auxiliary-model-unrelated',
      '- id: other-row',
      '',
    ].join('\n')
    fs.writeFileSync(homePatch, homeText)
    fs.writeFileSync(profilePatch, '- id: auxiliary-model-timeline-report\n')

    const ids = collectUserConfiguredAuxiliaryRowIds(tmp)
    assert.deepEqual([...ids].sort(), [SHARED, TITLE, TIMELINE, TRANSLATION, AUTO_REVIEW].sort())
    assert.equal(fs.readFileSync(homePatch, 'utf8'), homeText)

    const emptyHome = path.join(tmp, 'empty-home')
    assert.deepEqual([...collectUserConfiguredAuxiliaryRowIds(emptyHome)], [])
    fs.mkdirSync(path.join(emptyHome, 'cordis.patch.yml'), { recursive: true })
    assert.deepEqual([...collectUserConfiguredAuxiliaryRowIds(emptyHome)], [])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('planAuxiliaryRows emits only safe primary placeholders and respects user patch skip rules', () => {
  const defaults = planAuxiliaryRows({ userPatchRowIds: new Set() })
  assert.deepEqual(defaults, [{ id: TITLE, config: { model: 'primary' } }])

  const protectedTitle = planAuxiliaryRows({ userPatchRowIds: new Set([TITLE, TIMELINE]) })
  assert.deepEqual(protectedTitle, [])

  const taskOnly = planAuxiliaryRows({
    settings: { title: 'some-model' },
    userPatchRowIds: new Set([TITLE, TIMELINE]),
  })
  assert.deepEqual(taskOnly, [{ id: TITLE, config: { model: 'primary' } }])

  const sharedOnly = planAuxiliaryRows({
    settings: { model: 'some-model' },
    userPatchRowIds: new Set([TIMELINE]),
  })
  assert.deepEqual(sharedOnly.map((row) => row.id), [TITLE, TRANSLATION, AUTO_REVIEW])
  for (const row of sharedOnly) {
    assert.deepEqual(row.config, { model: 'primary' })
    assert.notEqual(row.id, SHARED)
  }

  const envDriven = planAuxiliaryRows({
    env: { DSH_CLI_AUXILIARY_AUTO_REVIEW_MODEL: 'p/m' },
    userPatchRowIds: new Set([TITLE]),
  })
  assert.deepEqual(envDriven.map((row) => row.id), [AUTO_REVIEW])
})

test('resolveFinalAuxiliaryRows expands fixed models self-contained and validates catalog fallback', () => {
  const initialRows = planAuxiliaryRows({ settings: { model: 'shared-m' }, userPatchRowIds: new Set() })
  const fixed = resolveFinalAuxiliaryRows({
    settings: { model: 'shared-m' },
    initialRows,
    userPatchRowIds: new Set(),
    catalogProviders: CATALOG,
    locale: 'en',
    primaryProvider: 'main-p',
  })
  assert.deepEqual(fixed.warnings, [])
  assert.equal(fixed.rows.length, 4)
  for (const key of [TITLE, TIMELINE, TRANSLATION, AUTO_REVIEW]) {
    assert.deepEqual(byId(fixed.rows, key), { model: { provider: 'main-p', model: 'shared-m' } })
  }
  assert.equal(byId(fixed.rows, SHARED), undefined)

  const missingShared = resolveFinalAuxiliaryRows({
    settings: { model: 'typo-model' },
    initialRows,
    userPatchRowIds: new Set(),
    catalogProviders: CATALOG,
    locale: 'en',
    primaryProvider: 'main-p',
  })
  for (const key of [TITLE, TIMELINE, TRANSLATION, AUTO_REVIEW]) {
    assert.deepEqual(byId(missingShared.rows, key), { model: 'primary' })
  }
  assert.ok(
    missingShared.warnings.some((w) => w.includes('typo-model') && w.includes('fell back to the primary model (primary)')),
  )

  const noPrimary = resolveFinalAuxiliaryRows({
    settings: { title: 'shared-m' },
    initialRows: planAuxiliaryRows({ settings: { title: 'shared-m' }, userPatchRowIds: new Set() }),
    userPatchRowIds: new Set(),
    catalogProviders: CATALOG,
    locale: 'en',
  })
  assert.deepEqual(byId(noPrimary.rows, TITLE), { model: 'primary' })
  assert.ok(
    noPrimary.warnings.some((w) => w.includes('shared-m') && w.includes('fell back to the primary model (primary)')),
  )

  const taskMissNotInheritShared = resolveFinalAuxiliaryRows({
    settings: { model: 'main-p/shared-m', title: 'p2/missing' },
    initialRows: [],
    userPatchRowIds: new Set(),
    catalogProviders: CATALOG,
    locale: 'en',
    primaryProvider: 'main-p',
  })
  assert.deepEqual(byId(taskMissNotInheritShared.rows, TITLE), { model: 'primary' })
  assert.deepEqual(byId(taskMissNotInheritShared.rows, TIMELINE), { model: { provider: 'main-p', model: 'shared-m' } })
})

test('resolveFinalAuxiliaryRows handles auto/auxiliary keywords, shared automatic row and warnings', () => {
  const auto = resolveFinalAuxiliaryRows({
    settings: { model: 'auto', reasoningEffort: 'low', title: 'auxiliary' },
    initialRows: [],
    userPatchRowIds: new Set(),
    catalogProviders: CATALOG,
    locale: 'en',
    primaryProvider: 'main-p',
  })
  for (const key of [TITLE, TIMELINE, TRANSLATION, AUTO_REVIEW]) {
    assert.deepEqual(byId(auto.rows, key), { model: 'auxiliary' })
  }
  assert.deepEqual(byId(auto.rows, SHARED), { model: 'automatic', reasoningEffort: 'low' })
  assert.deepEqual(auto.warnings, [])

  const auxInheritsFixed = resolveFinalAuxiliaryRows({
    settings: { model: 'p2/m2', title: 'auxiliary' },
    initialRows: [],
    userPatchRowIds: new Set(),
    catalogProviders: CATALOG,
    locale: 'en',
    primaryProvider: 'main-p',
  })
  assert.deepEqual(byId(auxInheritsFixed.rows, TITLE), { model: { provider: 'p2', model: 'm2' } })
  assert.equal(byId(auxInheritsFixed.rows, SHARED), undefined)

  const orphanAux = resolveFinalAuxiliaryRows({
    settings: { title: 'auxiliary', autoReview: 'auxiliary' },
    initialRows: planAuxiliaryRows({ settings: { title: 'auxiliary', autoReview: 'auxiliary' }, userPatchRowIds: new Set() }),
    userPatchRowIds: new Set(),
    catalogProviders: CATALOG,
    locale: 'en',
    primaryProvider: 'main-p',
  })
  assert.deepEqual(byId(orphanAux.rows, TITLE), { model: 'primary' })
  assert.deepEqual(byId(orphanAux.rows, AUTO_REVIEW), { model: 'primary' })
  assert.equal(byId(orphanAux.rows, SHARED), undefined)
  assert.ok(
    orphanAux.warnings.some((w) => w.includes('shared auxiliary model') && w.includes('(primary)')),
  )

  const primaryShared = resolveFinalAuxiliaryRows({
    settings: { model: 'primary' },
    initialRows: planAuxiliaryRows({ settings: { model: 'primary' }, userPatchRowIds: new Set() }),
    userPatchRowIds: new Set(),
    catalogProviders: CATALOG,
    locale: 'en',
  })
  assert.equal(byId(primaryShared.rows, SHARED), undefined)
  assert.equal(byId(primaryShared.rows, TITLE)?.model, 'primary')
})

test('resolveFinalAuxiliaryRows protects handwritten rows, omits unconfigured optional rows and checks effort', () => {
  const handwritten = resolveFinalAuxiliaryRows({
    settings: {},
    initialRows: [],
    userPatchRowIds: new Set([TITLE, TIMELINE]),
    catalogProviders: CATALOG,
    locale: 'en',
    primaryProvider: 'main-p',
  })
  assert.deepEqual(handwritten.rows, [])

  const initial = planAuxiliaryRows({ settings: { model: 'auto' }, userPatchRowIds: new Set() })
  assert.ok(initial.length > 1)
  const partialInheritance = resolveFinalAuxiliaryRows({
    settings: { model: 'primary' },
    initialRows: [{ id: TIMELINE, config: { model: 'primary' } }],
    userPatchRowIds: new Set(),
    catalogProviders: CATALOG,
    locale: 'en',
  })
  assert.deepEqual(byId(partialInheritance.rows, TIMELINE), { model: 'primary' })
  assert.equal(byId(partialInheritance.rows, TRANSLATION), undefined)
  assert.equal(byId(partialInheritance.rows, AUTO_REVIEW), undefined)
  assert.ok(byId(partialInheritance.rows, TITLE))

  const explicitSharedOverridesHandwritten = resolveFinalAuxiliaryRows({
    settings: { model: 'p2/m2' },
    initialRows: [],
    userPatchRowIds: new Set([TITLE, TIMELINE]),
    catalogProviders: CATALOG,
    locale: 'en',
    primaryProvider: 'main-p',
  })
  assert.deepEqual(byId(explicitSharedOverridesHandwritten.rows, TITLE), { model: { provider: 'p2', model: 'm2' } })
  assert.deepEqual(byId(explicitSharedOverridesHandwritten.rows, TIMELINE), { model: { provider: 'p2', model: 'm2' } })

  const effort = resolveFinalAuxiliaryRows({
    settings: {
      reasoningEffort: 'high',
      title: 'main-p/shared-m',
      timeline: 'main-p/effortless',
      translation: 'primary',
      autoReview: 'p2/m2',
    },
    initialRows: [],
    userPatchRowIds: new Set(),
    catalogProviders: CATALOG,
    locale: 'en',
    primaryProvider: 'main-p',
  })
  assert.deepEqual(byId(effort.rows, TITLE), {
    model: { provider: 'main-p', model: 'shared-m' },
    reasoningEffort: 'high',
  })
  assert.deepEqual(byId(effort.rows, TIMELINE), { model: { provider: 'main-p', model: 'effortless' } })
  assert.deepEqual(byId(effort.rows, TRANSLATION), { model: 'primary' })
  assert.deepEqual(byId(effort.rows, AUTO_REVIEW), { model: { provider: 'p2', model: 'm2' } })
  assert.ok(effort.warnings.some((w) => w.includes('reasoningEffort') && w.includes('was ignored')))

  const explicitPrimaryShared = resolveFinalAuxiliaryRows({
    settings: { model: 'primary', title: 'primary' },
    initialRows: [],
    userPatchRowIds: new Set(),
    catalogProviders: CATALOG,
    locale: 'en',
  })
  assert.ok(!byId(explicitPrimaryShared.rows, SHARED))
})

test('diffAuxiliaryRows compares config JSON by id and returns changed or new final rows in order', () => {
  const initial = [
    { id: TITLE, config: { model: 'primary' as const } },
    { id: TIMELINE, config: { model: { provider: 'p1', model: 'm1' } } },
  ]
  const final = [
    { id: TIMELINE, config: { model: { provider: 'p1', model: 'm1' } } },
    { id: TITLE, config: { model: { provider: 'p1', model: 'm2' } } },
    { id: TRANSLATION, config: { model: 'primary' as const } },
  ]
  const diff = diffAuxiliaryRows(initial, final)
  assert.deepEqual(diff, [
    { id: TITLE, config: { model: { provider: 'p1', model: 'm2' } } },
    { id: TRANSLATION, config: { model: 'primary' } },
  ])
  assert.deepEqual(diffAuxiliaryRows(initial, initial), [])
})

test('mergeAuxiliaryRowsIntoPatchDocument replaces only managed top-level rows and never touches insert or non-managed rows', () => {
  const insertBlock = {
    insert: [
      { id: TITLE, config: { model: 'keep-inside-insert' } },
      { id: 'other-plugin', name: 'x' },
    ],
  }
  const nonAuxRow = { id: 'agent-default-model', config: { provider: 'p', model: 'm' } }
  const handwrittenAux = { id: SHARED, config: { model: 'automatic', candidates: [{ provider: 'p', model: 'm' }] } }
  const doc: unknown[] = [
    { id: TITLE, config: { model: 'primary' } },
    insertBlock,
    nonAuxRow,
    handwrittenAux,
    'literal-row',
    null,
  ]
  const snapshotDoc = structuredClone(doc)
  const merged = mergeAuxiliaryRowsIntoPatchDocument(
    doc,
    [{ id: TITLE, config: { model: { provider: 'p1', model: 'm2' } } }],
    new Set([TITLE]),
  )

  assert.notEqual(merged, doc)
  assert.deepEqual(doc, snapshotDoc, 'input doc must not be mutated')
  assert.ok(merged.includes(insertBlock), 'insert block reference preserved untouched')
  assert.ok(merged.includes(nonAuxRow), 'non-aux row preserved')
  assert.ok(merged.includes(handwrittenAux), 'aux row not in managedIds preserved untouched')
  assert.ok(merged.includes('literal-row') && merged.includes(null))
  assert.equal(merged.filter((r) => (r as { id?: string })?.id === TITLE).length, 1)
  assert.deepEqual(merged.at(-1), { id: TITLE, config: { model: { provider: 'p1', model: 'm2' } } })
  assert.deepEqual(
    [...AUXILIARY_MANAGED_ROW_IDS].sort(),
    [SHARED, TITLE, TIMELINE, TRANSLATION, AUTO_REVIEW].sort(),
  )
})
