import type { AuxiliarySettings } from '../protocol/types.js'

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
): { value: ResolvedAuxiliaryValue } | { error: string } {
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return { error: '辅助模型设置不能为空字符串' }

    if (text === 'primary') return { value: { kind: 'primary' } }
    if (text === 'auxiliary') {
      return scope === 'task'
        ? { value: { kind: 'auxiliary' } }
        : { error: "'auxiliary' 仅可用于任务级辅助模型设置，共享级不支持" }
    }
    if (text === 'auto') {
      return scope === 'shared'
        ? { value: { kind: 'auto' } }
        : { error: "'auto' 仅可用于共享辅助模型设置，任务级请使用 'auxiliary'" }
    }

    const slashIdx = text.indexOf('/')
    if (slashIdx < 0) {
      return { value: { kind: 'model', model: text } }
    }

    const modelPart = text.slice(slashIdx + 1).trim()
    if (!modelPart) {
      return { error: `无效的模型写法 "${text}"：缺少 model id` }
    }
    if (slashIdx === 0) {
      if (text.startsWith('//')) {
        return { error: `无效的模型写法 "${text}"：不允许多个前导斜杠` }
      }
      return { value: { kind: 'model', model: modelPart } }
    }

    const providerPart = text.slice(0, slashIdx).trim()
    if (!providerPart) {
      return { error: `无效的模型写法 "${text}"：缺少 provider` }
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

  return { error: '辅助模型设置必须是 model-id、provider/model-id、合法关键字或 {provider, model} 对象' }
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

  const sharedEnvRaw = readEnvValue(env, AUXILIARY_ENV_KEYS.shared)
  const sharedExplicit = sharedEnvRaw !== undefined || settings?.model !== undefined
  const sharedWarnings: string[] = []
  let sharedValue: ResolvedAuxiliaryValue = { kind: 'primary' }
  let sharedFromEnv = false

  if (sharedEnvRaw !== undefined) {
    const parsedEnv = parseAuxiliaryTarget(sharedEnvRaw, 'shared')
    if ('value' in parsedEnv) {
      sharedValue = parsedEnv.value
      sharedFromEnv = true
    } else {
      sharedWarnings.push(`${AUXILIARY_ENV_KEYS.shared}: ${parsedEnv.error}`)
    }
  }

  if (!sharedFromEnv && settings?.model !== undefined) {
    const parsedSettings = parseAuxiliaryTarget(settings.model, 'shared')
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
      const parsedEnv = parseAuxiliaryTarget(taskEnvRaw, 'task')
      if ('value' in parsedEnv) {
        tasks[key] = { value: parsedEnv.value, source: 'env', warnings }
        continue
      }
      warnings.push(`${envKey}: ${parsedEnv.error}`)
    }

    if (settingsRaw !== undefined) {
      const parsedSettings = parseAuxiliaryTarget(settingsRaw, 'task')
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
