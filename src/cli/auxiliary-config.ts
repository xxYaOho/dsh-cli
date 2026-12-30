import type { AuxiliaryRowConfig } from '../protocol/shared-types.js'
import type { AuxiliarySettings } from '../protocol/config-types.js'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import { createCliCopy, type CliCopy } from './cli-copy.js'

export const AUXILIARY_ENV_KEYS = {
  shared: 'DSH_CLI_AUXILIARY_MODEL',
  title: 'DSH_CLI_AUXILIARY_TITLE_MODEL',
  timeline: 'DSH_CLI_AUXILIARY_TIMELINE_MODEL',
  translation: 'DSH_CLI_AUXILIARY_TRANSLATION_MODEL',
  autoReview: 'DSH_CLI_AUXILIARY_AUTO_REVIEW_MODEL',
} as const

export type AuxiliaryTaskKey = 'title' | 'timeline' | 'translation' | 'autoReview'

export type ResolvedAuxiliaryValue =
  | { kind: 'primary' }
  | { kind: 'auxiliary' }
  | { kind: 'auto' }
  | { kind: 'model'; provider?: string; model: string }

const TASK_KEYS: readonly AuxiliaryTaskKey[] = ['title', 'timeline', 'translation', 'autoReview']

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseAuxiliaryTarget(
  raw: unknown,
  scope: 'shared' | 'task',
  locale: UiLocale = detectTerminalLocale(),
): { value: ResolvedAuxiliaryValue } | { error: string } {
  const t = createCliCopy(locale)
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return { error: t('auxiliary.error.empty') }

    if (text === 'primary') return { value: { kind: 'primary' } }
    if (text === 'auxiliary') {
      return scope === 'task'
        ? { value: { kind: 'auxiliary' } }
        : { error: t('auxiliary.error.auxiliaryTaskOnly') }
    }
    if (text === 'auto') {
      return scope === 'shared'
        ? { value: { kind: 'auto' } }
        : { error: t('auxiliary.error.autoSharedOnly') }
    }

    const slashIdx = text.indexOf('/')
    if (slashIdx < 0) {
      return { value: { kind: 'model', model: text } }
    }

    const modelPart = text.slice(slashIdx + 1).trim()
    if (!modelPart) {
      return { error: t('auxiliary.error.missingModel', { raw: text }) }
    }
    if (slashIdx === 0) {
      if (text.startsWith('//')) {
        return { error: t('auxiliary.error.multipleLeadingSlash', { raw: text }) }
      }
      return { value: { kind: 'model', model: modelPart } }
    }

    const providerPart = text.slice(0, slashIdx).trim()
    if (!providerPart) {
      return { error: t('auxiliary.error.missingProvider', { raw: text }) }
    }
    return { value: { kind: 'model', provider: providerPart, model: modelPart } }
  }

  if (isPlainObject(raw)) {
    const provider = raw.provider
    const model = raw.model
    if (typeof provider === 'string' && provider.trim() && typeof model === 'string' && model.trim()) {
      return { value: { kind: 'model', provider: provider.trim(), model: model.trim() } }
    }
  }

  return { error: t('auxiliary.error.invalidTarget') }
}

function readEnvValue(
  env: Record<string, string | undefined> | undefined,
  key: string,
): string | undefined {
  const raw = env?.[key]
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed ? trimmed : undefined
}

function shouldWarnSettings(raw: unknown): boolean {
  return !(typeof raw === 'string' && raw.trim() === '')
}

export function resolveAuxiliaryValues(input: {
  settings?: AuxiliarySettings
  env?: Record<string, string | undefined>
  locale?: UiLocale
}): {
  shared: { value: ResolvedAuxiliaryValue; fromEnv: boolean; warnings: string[] }
  sharedExplicit: boolean
  taskExplicit: Record<AuxiliaryTaskKey, boolean>
  tasks: Record<
    AuxiliaryTaskKey,
    { value: ResolvedAuxiliaryValue; source: 'env' | 'settings' | 'shared' | 'default'; warnings: string[] }
  >
  reasoningEffort?: string
} {
  const settings = input.settings
  const env = input.env
  const locale = input.locale ?? detectTerminalLocale()

  const sharedEnvRaw = readEnvValue(env, AUXILIARY_ENV_KEYS.shared)
  const sharedExplicit = sharedEnvRaw !== undefined || settings?.model !== undefined
  const sharedWarnings: string[] = []
  let sharedValue: ResolvedAuxiliaryValue = { kind: 'primary' }
  let sharedFromEnv = false

  if (sharedEnvRaw !== undefined) {
    const parsedEnv = parseAuxiliaryTarget(sharedEnvRaw, 'shared', locale)
    if ('value' in parsedEnv) {
      sharedValue = parsedEnv.value
      sharedFromEnv = true
    } else {
      sharedWarnings.push(`${AUXILIARY_ENV_KEYS.shared}: ${parsedEnv.error}`)
    }
  }

  if (!sharedFromEnv && settings?.model !== undefined) {
    const parsedSettings = parseAuxiliaryTarget(settings.model, 'shared', locale)
    if ('value' in parsedSettings) {
      sharedValue = parsedSettings.value
    } else {
      if (shouldWarnSettings(settings.model)) {
        sharedWarnings.push(`settings.auxiliary.model: ${parsedSettings.error}`)
      }
      sharedValue = { kind: 'primary' }
    }
  }

  const taskExplicit = {} as Record<AuxiliaryTaskKey, boolean>
  const tasks = {} as Record<
    AuxiliaryTaskKey,
    { value: ResolvedAuxiliaryValue; source: 'env' | 'settings' | 'shared' | 'default'; warnings: string[] }
  >
  const inheritSource: 'shared' | 'default' = sharedExplicit ? 'shared' : 'default'

  for (const key of TASK_KEYS) {
    const envKey = AUXILIARY_ENV_KEYS[key]
    const taskEnvRaw = readEnvValue(env, envKey)
    const settingsRaw = settings?.[key]
    taskExplicit[key] = taskEnvRaw !== undefined || settingsRaw !== undefined
    const warnings: string[] = []

    if (taskEnvRaw !== undefined) {
      const parsedEnv = parseAuxiliaryTarget(taskEnvRaw, 'task', locale)
      if ('value' in parsedEnv) {
        tasks[key] = { value: parsedEnv.value, source: 'env', warnings }
        continue
      }
      warnings.push(`${envKey}: ${parsedEnv.error}`)
    }

    if (settingsRaw !== undefined) {
      const parsedSettings = parseAuxiliaryTarget(settingsRaw, 'task', locale)
      if ('value' in parsedSettings) {
        tasks[key] = { value: parsedSettings.value, source: 'settings', warnings }
        continue
      }
      if (shouldWarnSettings(settingsRaw)) {
        warnings.push(`settings.auxiliary.${key}: ${parsedSettings.error}`)
      }
    }

    tasks[key] = { value: sharedValue, source: inheritSource, warnings }
  }

  const reasoningEffort =
    typeof settings?.reasoningEffort === 'string' && settings.reasoningEffort.trim()
      ? settings.reasoningEffort.trim()
      : undefined

  return {
    shared: { value: sharedValue, fromEnv: sharedFromEnv, warnings: sharedWarnings },
    sharedExplicit,
    taskExplicit,
    tasks,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  }
}

export const AUXILIARY_TASK_ROW_IDS: Record<AuxiliaryTaskKey, string> = {
  title: 'auxiliary-model-session-title',
  timeline: 'auxiliary-model-timeline-report',
  translation: 'auxiliary-model-translation',
  autoReview: 'auxiliary-model-auto-review',
}

const AUXILIARY_SHARED_ROW_ID = 'auxiliary-model'

type AuxiliaryCatalogModel = {
  id: string
  reasoning?: { efforts?: Array<{ id: string }> }
}

type AuxiliaryCatalogProvider = {
  id: string
  models: ReadonlyArray<AuxiliaryCatalogModel>
}

type FixedAuxiliaryModel = { provider: string; model: string }

function findCatalogModel(
  catalogProviders: ReadonlyArray<AuxiliaryCatalogProvider>,
  provider: string | undefined,
  model: string,
): AuxiliaryCatalogModel | undefined {
  if (!provider) return undefined
  const entry = catalogProviders.find((item) => item.id === provider)
  return entry?.models.find((item) => item.id === model)
}

function modelNotFoundWarning(label: string, t: CliCopy): string {
  return t('auxiliary.warning.modelNotFound', { label })
}

export function planAuxiliaryRows(input: {
  settings?: AuxiliarySettings
  env?: Record<string, string | undefined>
  locale?: UiLocale
  userPatchRowIds: ReadonlySet<string>
}): Array<{ id: string; config: AuxiliaryRowConfig }> {
  const resolved = resolveAuxiliaryValues({
    ...(input.settings !== undefined ? { settings: input.settings } : {}),
    ...(input.env !== undefined ? { env: input.env } : {}),
    ...(input.locale !== undefined ? { locale: input.locale } : {}),
  })
  const rows: Array<{ id: string; config: AuxiliaryRowConfig }> = []

  if (
    resolved.taskExplicit.title ||
    resolved.sharedExplicit ||
    !input.userPatchRowIds.has(AUXILIARY_TASK_ROW_IDS.title)
  ) {
    rows.push({ id: AUXILIARY_TASK_ROW_IDS.title, config: { model: 'primary' } })
  }

  for (const key of ['timeline', 'translation', 'autoReview'] as const) {
    if (!resolved.taskExplicit[key] && !resolved.sharedExplicit) continue
    if (!resolved.taskExplicit[key] && input.userPatchRowIds.has(AUXILIARY_TASK_ROW_IDS[key])) continue
    rows.push({ id: AUXILIARY_TASK_ROW_IDS[key], config: { model: 'primary' } })
  }

  return rows
}

export function resolveFinalAuxiliaryRows(input: {
  settings?: AuxiliarySettings
  env?: Record<string, string | undefined>
  locale?: UiLocale
  initialRows: ReadonlyArray<{ id: string; config: AuxiliaryRowConfig }>
  userPatchRowIds: ReadonlySet<string>
  catalogProviders: ReadonlyArray<AuxiliaryCatalogProvider>
  primaryProvider?: string
}): { rows: Array<{ id: string; config: AuxiliaryRowConfig }>; warnings: string[] } {
  const locale = input.locale ?? detectTerminalLocale()
  const t = createCliCopy(locale)
  const resolved = resolveAuxiliaryValues({
    ...(input.settings !== undefined ? { settings: input.settings } : {}),
    ...(input.env !== undefined ? { env: input.env } : {}),
    locale,
  })
  const warnings: string[] = []
  const addWarning = (message: string): void => {
    if (!warnings.includes(message)) warnings.push(message)
  }
  for (const warning of resolved.shared.warnings) addWarning(warning)
  for (const key of TASK_KEYS) {
    for (const warning of resolved.tasks[key].warnings) addWarning(warning)
  }

  let sharedFixed: FixedAuxiliaryModel | undefined
  let sharedAuto = false
  if (resolved.shared.value.kind === 'model') {
    const value = resolved.shared.value
    const provider = value.provider ?? input.primaryProvider
    if (provider && findCatalogModel(input.catalogProviders, provider, value.model)) {
      sharedFixed = { provider, model: value.model }
    } else {
      addWarning(modelNotFoundWarning(provider ? `${provider}/${value.model}` : value.model, t))
    }
  } else if (resolved.shared.value.kind === 'auto') {
    sharedAuto = true
  }

  const rows: Array<{ id: string; config: AuxiliaryRowConfig }> = []
  for (const key of TASK_KEYS) {
    const rowId = AUXILIARY_TASK_ROW_IDS[key]
    if (
      !resolved.taskExplicit[key] &&
      !resolved.sharedExplicit &&
      input.userPatchRowIds.has(rowId)
    ) {
      continue
    }

    const value = resolved.tasks[key].value
    let model: AuxiliaryRowConfig['model']
    if (resolved.taskExplicit[key]) {
      if (value.kind === 'model') {
        const provider = value.provider ?? input.primaryProvider
        if (provider && findCatalogModel(input.catalogProviders, provider, value.model)) {
          model = { provider, model: value.model }
        } else {
          addWarning(modelNotFoundWarning(provider ? `${provider}/${value.model}` : value.model, t))
          model = 'primary'
        }
      } else if (value.kind === 'primary') {
        model = 'primary'
      } else if (sharedFixed) {
        model = { provider: sharedFixed.provider, model: sharedFixed.model }
      } else if (sharedAuto) {
        model = 'auxiliary'
      } else {
        addWarning(t('auxiliary.warning.sharedUnavailable'))
        model = 'primary'
      }
    } else if (sharedFixed) {
      model = { provider: sharedFixed.provider, model: sharedFixed.model }
    } else if (sharedAuto) {
      model = 'auxiliary'
    } else if (key === 'title') {
      model = 'primary'
    } else if (input.initialRows.some((row) => row.id === rowId)) {
      model = 'primary'
    } else {
      continue
    }

    const config: AuxiliaryRowConfig = { model }
    if (
      resolved.reasoningEffort !== undefined &&
      typeof model === 'object' &&
      model !== null
    ) {
      const efforts = findCatalogModel(input.catalogProviders, model.provider, model.model)?.reasoning?.efforts
      if (Array.isArray(efforts) && efforts.some((item) => item.id === resolved.reasoningEffort)) {
        config.reasoningEffort = resolved.reasoningEffort
      } else {
        addWarning(
          t('auxiliary.warning.reasoningEffortUnsupported', {
            model: `${model.provider}/${model.model}`,
            effort: resolved.reasoningEffort,
          }),
        )
      }
    }
    rows.push({ id: rowId, config })
  }

  if (rows.some((row) => row.config.model === 'auxiliary')) {
    rows.push({
      id: AUXILIARY_SHARED_ROW_ID,
      config: {
        model: 'automatic',
        ...(resolved.reasoningEffort !== undefined ? { reasoningEffort: resolved.reasoningEffort } : {}),
      },
    })
  }

  return { rows, warnings }
}

export const AUXILIARY_MANAGED_ROW_IDS: ReadonlySet<string> = new Set([
  AUXILIARY_SHARED_ROW_ID,
  ...Object.values(AUXILIARY_TASK_ROW_IDS),
])

export function diffAuxiliaryRows(
  initialRows: ReadonlyArray<{ id: string; config: AuxiliaryRowConfig }>,
  finalRows: ReadonlyArray<{ id: string; config: AuxiliaryRowConfig }>,
): Array<{ id: string; config: AuxiliaryRowConfig }> {
  const diff: Array<{ id: string; config: AuxiliaryRowConfig }> = []
  for (const row of finalRows) {
    const initial = initialRows.find((item) => item.id === row.id)
    if (!initial || JSON.stringify(initial.config) !== JSON.stringify(row.config)) {
      diff.push({ id: row.id, config: structuredClone(row.config) })
    }
  }
  return diff
}

export function mergeAuxiliaryRowsIntoPatchDocument(
  doc: unknown[],
  finalAppliedRows: Array<{ id: string; config: AuxiliaryRowConfig }>,
  managedIds: ReadonlySet<string>,
): unknown[] {
  const kept = doc.filter((item) => {
    if (!isPlainObject(item)) return true
    const id = item.id
    return !(typeof id === 'string' && managedIds.has(id))
  })
  return [
    ...kept,
    ...finalAppliedRows.map((row) => ({ id: row.id, config: structuredClone(row.config) })),
  ]
}
