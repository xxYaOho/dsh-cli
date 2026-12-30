/**
 * Unified settings.json persistence and path resolution aligned with DSH conventions:
 * - User settings: $DSH_HOME/config/dsh-cli/settings.json (override: $DSH_CLI_CONFIG_DIR)
 *   with read-only fallback from legacy ~/.config/dsh-cli/prefs.json
 * - Project settings: <projectRoot>/.dsh/cli.json > <projectRoot>/.agents/dsh-cli.json > <projectRoot>/.dsh-cli.json
 * - Shared agents root: $DSH_AGENTS_HOME > ~/.agents
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseLanguagePreference, type LanguagePreference } from '../protocol/locale.js'
import {
  PI_AI_THINKING_LEVELS,
  type ModelInputModality,
  type PiAiThinkingLevel,
} from '../protocol/shared-types.js'
import type {
  AuxiliaryModelTarget,
  AuxiliarySettings,
  DshCliSettings,
  SettingsDefaults,
  SettingsModelEntry,
  SettingsProviderConfig,
} from '../protocol/config-types.js'
import { parseAuxiliaryTarget } from './auxiliary-config.js'

export class SettingsStoreError extends Error {
  readonly code: string
  readonly filePath?: string

  constructor(code: string, message: string, filePath?: string) {
    super(message)
    this.name = 'SettingsStoreError'
    this.code = code
    this.filePath = filePath
  }
}

export const SETTINGS_FILENAME = 'settings.json'
export const LEGACY_PREFS_FILENAME = 'prefs.json'
export const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]*$/
export const ENV_VAR_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

const THINKING_LEVEL_SET = new Set<string>(PI_AI_THINKING_LEVELS)

export function deriveProviderApiKeyEnv(providerId: string): string {
  const normalized = providerId
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
  return normalized ? `${normalized}_API_KEY` : 'PROVIDER_API_KEY'
}

export function expandHomePath(raw: string, home = os.homedir()): string {
  if (raw === '~') return home
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(home, raw.slice(2))
  }
  return raw
}

export function resolveDshHome(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
): string {
  const fromEnv = env.DSH_HOME?.trim()
  return path.resolve(expandHomePath(fromEnv || path.join(home, '.dsh'), home))
}

export function resolveAgentsHome(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
): string {
  const fromEnv = env.DSH_AGENTS_HOME?.trim()
  return path.resolve(expandHomePath(fromEnv || path.join(home, '.agents'), home))
}

export function resolveCliConfigDir(
  dshHome: string,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
): { configDir: string; explicitOverride: boolean } {
  const fromEnv = env.DSH_CLI_CONFIG_DIR?.trim()
  if (fromEnv) {
    return {
      configDir: path.resolve(expandHomePath(fromEnv, home)),
      explicitOverride: true,
    }
  }
  return {
    configDir: path.join(dshHome, 'config', 'dsh-cli'),
    explicitOverride: false,
  }
}

export function resolveLegacyPrefsPath(home = os.homedir()): string {
  return path.join(home, '.config', 'dsh-cli', LEGACY_PREFS_FILENAME)
}

export function findProjectRoot(resolvedCwd: string): string {
  let cursor = path.resolve(resolvedCwd)
  while (true) {
    if (fs.existsSync(path.join(cursor, '.git'))) {
      return cursor
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) {
      return path.resolve(resolvedCwd)
    }
    cursor = parent
  }
}

function readJsonObject(filePath: string): Record<string, unknown> {
  let raw: string
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    throw new SettingsStoreError(
      'CONFIG_READ_ERROR',
      `Failed to read config file ${filePath}: ${(err as Error).message}`,
      filePath,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new SettingsStoreError(
      'INVALID_CONFIG',
      `Invalid JSON in ${filePath}: ${(err as Error).message}`,
      filePath,
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SettingsStoreError(
      'INVALID_CONFIG',
      `Config file ${filePath} must contain a JSON object`,
      filePath,
    )
  }
  return parsed as Record<string, unknown>
}

function omitKnownKeys(raw: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw }
  for (const key of keys) delete out[key]
  return out
}

const DEFAULT_KEYS = ['provider', 'model', 'effort', 'permission', 'mode'] as const

function parseDefaultsObject(raw: Record<string, unknown>, preserveUnknown = true): SettingsDefaults {
  const out = (preserveUnknown ? omitKnownKeys(raw, DEFAULT_KEYS) : {}) as SettingsDefaults
  if (typeof raw.provider === 'string' && raw.provider.trim()) out.provider = raw.provider.trim()
  if (typeof raw.model === 'string' && raw.model.trim()) out.model = raw.model.trim()
  if (typeof raw.effort === 'string' && raw.effort.trim()) out.effort = raw.effort.trim()
  if (typeof raw.permission === 'string' && raw.permission.trim()) out.permission = raw.permission.trim()
  if (typeof raw.mode === 'string' && raw.mode.trim()) out.mode = raw.mode.trim()
  return out
}

function parseInputModalities(raw: unknown, filePath: string, label: string): ModelInputModality[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new SettingsStoreError('INVALID_CONFIG', `${filePath}: ${label} must be a non-empty array`, filePath)
  }
  const out: ModelInputModality[] = []
  for (const item of raw) {
    if (item !== 'text' && item !== 'image') {
      throw new SettingsStoreError(
        'INVALID_CONFIG',
        `${filePath}: ${label} contains invalid modality "${String(item)}" (allowed: text, image)`,
        filePath,
      )
    }
    if (!out.includes(item)) out.push(item)
  }
  return out
}

function parseReasoningEfforts(
  raw: unknown,
  filePath: string,
  label: string,
): PiAiThinkingLevel[] | Record<string, string | null> | false {
  if (raw === false) return false
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      throw new SettingsStoreError('INVALID_CONFIG', `${filePath}: ${label} must not be empty`, filePath)
    }
    const list: PiAiThinkingLevel[] = []
    for (const item of raw) {
      if (typeof item !== 'string' || !THINKING_LEVEL_SET.has(item)) {
        throw new SettingsStoreError(
          'INVALID_CONFIG',
          `${filePath}: ${label} contains invalid thinking level "${String(item)}"`,
          filePath,
        )
      }
      const typed = item as PiAiThinkingLevel
      if (!list.includes(typed)) list.push(typed)
    }
    return list
  }
  if (raw && typeof raw === 'object') {
    const map: Record<string, string | null> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (v === null || v === undefined) {
        map[k] = null
      } else if (typeof v === 'string') {
        map[k] = v
      } else {
        throw new SettingsStoreError(
          'INVALID_CONFIG',
          `${filePath}: ${label}.${k} must be a string or null`,
          filePath,
        )
      }
    }
    return map
  }
  throw new SettingsStoreError(
    'INVALID_CONFIG',
    `${filePath}: ${label} must be false, a thinking-level array, or a level mapping object`,
    filePath,
  )
}

function parseModelEntry(
  raw: unknown,
  filePath: string,
  providerId: string,
  index: number,
): string | SettingsModelEntry {
  const label = `providers.${providerId}.models[${index}]`
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) {
      throw new SettingsStoreError('INVALID_CONFIG', `${filePath}: ${label} must be non-empty`, filePath)
    }
    return trimmed
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SettingsStoreError('INVALID_CONFIG', `${filePath}: ${label} must be a string or object`, filePath)
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string' || obj.id.trim().length === 0) {
    throw new SettingsStoreError('INVALID_CONFIG', `${filePath}: ${label}.id must be a non-empty string`, filePath)
  }
  const entry = {
    ...omitKnownKeys(obj, ['id', 'name', 'contextWindow', 'maxTokens', 'reasoningEfforts', 'multimodal', 'input', 'compat']),
    id: obj.id.trim(),
  } as SettingsModelEntry
  if (typeof obj.name === 'string' && obj.name.trim()) entry.name = obj.name.trim()
  if (obj.contextWindow !== undefined) {
    if (typeof obj.contextWindow !== 'number' || !Number.isSafeInteger(obj.contextWindow) || obj.contextWindow <= 0) {
      throw new SettingsStoreError('INVALID_CONFIG', `${filePath}: ${label}.contextWindow must be a positive integer`, filePath)
    }
    entry.contextWindow = obj.contextWindow
  }
  if (obj.maxTokens !== undefined) {
    if (typeof obj.maxTokens !== 'number' || !Number.isSafeInteger(obj.maxTokens) || obj.maxTokens <= 0) {
      throw new SettingsStoreError('INVALID_CONFIG', `${filePath}: ${label}.maxTokens must be a positive integer`, filePath)
    }
    entry.maxTokens = obj.maxTokens
  }
  if (obj.reasoningEfforts !== undefined) {
    entry.reasoningEfforts = parseReasoningEfforts(obj.reasoningEfforts, filePath, `${label}.reasoningEfforts`)
  }
  if (obj.multimodal !== undefined) {
    if (typeof obj.multimodal !== 'boolean') {
      throw new SettingsStoreError(
        'INVALID_CONFIG',
        `${filePath}: ${label}.multimodal must be a boolean`,
        filePath,
      )
    }
    entry.multimodal = obj.multimodal
  }
  if (obj.input !== undefined) {
    entry.input = parseInputModalities(obj.input, filePath, `${label}.input`)
  }
  if (entry.multimodal !== undefined && entry.input !== undefined) {
    throw new SettingsStoreError(
      'INVALID_CONFIG',
      `${filePath}: ${label} cannot set both multimodal (boolean) and input (advanced modality array); choose one`,
      filePath,
    )
  }
  if (obj.compat !== undefined) {
    if (!obj.compat || typeof obj.compat !== 'object' || Array.isArray(obj.compat)) {
      throw new SettingsStoreError('INVALID_CONFIG', `${filePath}: ${label}.compat must be an object`, filePath)
    }
    entry.compat = { ...(obj.compat as Record<string, unknown>) }
  }
  return entry
}

export function validateProviderEntry(
  providerId: string,
  raw: unknown,
  filePath = '<settings>',
): SettingsProviderConfig {
  if (!PROVIDER_ID_PATTERN.test(providerId)) {
    throw new SettingsStoreError(
      'INVALID_CONFIG',
      `${filePath}: provider id "${providerId}" must be lowercase letters/digits/hyphens starting with a letter`,
      filePath,
    )
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SettingsStoreError(
      'INVALID_CONFIG',
      `${filePath}: providers.${providerId} must be an object`,
      filePath,
    )
  }
  const obj = raw as Record<string, unknown>
  const out = omitKnownKeys(obj, [
    'displayName',
    'apiKeyEnv',
    'api',
    'baseURL',
    'models',
    'defaultContextWindow',
    'defaultMaxTokens',
    'multimodal',
    'defaultInput',
    'reasoning',
    'compat',
  ]) as SettingsProviderConfig
  if (typeof obj.displayName === 'string' && obj.displayName.trim()) {
    out.displayName = obj.displayName.trim()
  }
  if (obj.apiKeyEnv !== undefined) {
    if (typeof obj.apiKeyEnv !== 'string' || !ENV_VAR_PATTERN.test(obj.apiKeyEnv.trim())) {
      throw new SettingsStoreError(
        'INVALID_CONFIG',
        `${filePath}: providers.${providerId}.apiKeyEnv must be a valid env var name`,
        filePath,
      )
    }
    out.apiKeyEnv = obj.apiKeyEnv.trim()
  }
  if (obj.api !== undefined) {
    if (typeof obj.api !== 'string' || !obj.api.trim()) {
      throw new SettingsStoreError(
        'INVALID_CONFIG',
        `${filePath}: providers.${providerId}.api must be a non-empty string`,
        filePath,
      )
    }
    out.api = obj.api.trim()
  }
  if (obj.baseURL !== undefined) {
    if (typeof obj.baseURL !== 'string' || !obj.baseURL.trim()) {
      throw new SettingsStoreError(
        'INVALID_CONFIG',
        `${filePath}: providers.${providerId}.baseURL must be a non-empty string`,
        filePath,
      )
    }
    out.baseURL = obj.baseURL.trim()
  }
  if (obj.models !== undefined) {
    if (!Array.isArray(obj.models) || obj.models.length === 0) {
      throw new SettingsStoreError(
        'INVALID_CONFIG',
        `${filePath}: providers.${providerId}.models must be a non-empty array`,
        filePath,
      )
    }
    out.models = obj.models.map((m, idx) => parseModelEntry(m, filePath, providerId, idx))
  }
  if (obj.defaultContextWindow !== undefined) {
    if (
      typeof obj.defaultContextWindow !== 'number' ||
      !Number.isSafeInteger(obj.defaultContextWindow) ||
      obj.defaultContextWindow <= 0
    ) {
      throw new SettingsStoreError(
        'INVALID_CONFIG',
        `${filePath}: providers.${providerId}.defaultContextWindow must be a positive integer`,
        filePath,
      )
    }
    out.defaultContextWindow = obj.defaultContextWindow
  }
  if (obj.defaultMaxTokens !== undefined) {
    if (
      typeof obj.defaultMaxTokens !== 'number' ||
      !Number.isSafeInteger(obj.defaultMaxTokens) ||
      obj.defaultMaxTokens <= 0
    ) {
      throw new SettingsStoreError(
        'INVALID_CONFIG',
        `${filePath}: providers.${providerId}.defaultMaxTokens must be a positive integer`,
        filePath,
      )
    }
    out.defaultMaxTokens = obj.defaultMaxTokens
  }
  if (obj.multimodal !== undefined) {
    if (typeof obj.multimodal !== 'boolean') {
      throw new SettingsStoreError(
        'INVALID_CONFIG',
        `${filePath}: providers.${providerId}.multimodal must be a boolean`,
        filePath,
      )
    }
    out.multimodal = obj.multimodal
  }
  if (obj.defaultInput !== undefined) {
    out.defaultInput = parseInputModalities(obj.defaultInput, filePath, `providers.${providerId}.defaultInput`)
  }
  if (out.multimodal !== undefined && out.defaultInput !== undefined) {
    throw new SettingsStoreError(
      'INVALID_CONFIG',
      `${filePath}: providers.${providerId} cannot set both multimodal (boolean) and defaultInput (advanced modality array); choose one`,
      filePath,
    )
  }
  if (typeof obj.reasoning === 'string' && obj.reasoning.trim()) {
    out.reasoning = obj.reasoning.trim()
  }
  if (obj.compat !== undefined) {
    if (!obj.compat || typeof obj.compat !== 'object' || Array.isArray(obj.compat)) {
      throw new SettingsStoreError(
        'INVALID_CONFIG',
        `${filePath}: providers.${providerId}.compat must be an object`,
        filePath,
      )
    }
    out.compat = { ...(obj.compat as Record<string, unknown>) }
  }
  return out
}

const AUXILIARY_TARGET_KEYS = ['model', 'title', 'timeline', 'translation', 'autoReview'] as const
const AUXILIARY_KNOWN_KEYS = [...AUXILIARY_TARGET_KEYS, 'reasoningEffort'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseStrictAuxiliaryTarget(
  raw: unknown,
  scope: 'shared' | 'task',
  filePath: string,
  field: string,
): AuxiliaryModelTarget {
  const parsed = parseAuxiliaryTarget(raw, scope, 'en')
  if ('error' in parsed) {
    throw new SettingsStoreError(
      'INVALID_CONFIG',
      `${filePath}: auxiliary.${field} is invalid: ${parsed.error}`,
      filePath,
    )
  }
  if (typeof raw === 'string') return raw.trim()
  if (parsed.value.kind !== 'model' || !parsed.value.provider) {
    throw new SettingsStoreError(
      'INVALID_CONFIG',
      `${filePath}: auxiliary.${field} must be a model id, keyword, or {provider, model} object`,
      filePath,
    )
  }
  return { provider: parsed.value.provider, model: parsed.value.model }
}

function parseAuxiliarySettingsStrict(raw: unknown, filePath: string): AuxiliarySettings | undefined {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) {
    throw new SettingsStoreError('INVALID_CONFIG', `${filePath}: "auxiliary" must be an object`, filePath)
  }
  const out: Record<string, unknown> = omitKnownKeys(raw, AUXILIARY_KNOWN_KEYS)
  for (const key of AUXILIARY_TARGET_KEYS) {
    if (!(key in raw)) continue
    out[key] = parseStrictAuxiliaryTarget(
      raw[key],
      key === 'model' ? 'shared' : 'task',
      filePath,
      key,
    )
  }
  if ('reasoningEffort' in raw) {
    const effort = raw.reasoningEffort
    if (typeof effort !== 'string' || !effort.trim()) {
      throw new SettingsStoreError(
        'INVALID_CONFIG',
        `${filePath}: auxiliary.reasoningEffort must be a non-empty string`,
        filePath,
      )
    }
    out.reasoningEffort = effort.trim()
  }
  return Object.keys(out).length > 0 ? (out as AuxiliarySettings) : undefined
}

export function parseSettingsDocument(
  raw: Record<string, unknown>,
  filePath = '<settings>',
): DshCliSettings {
  if (raw.version !== undefined && raw.version !== 1) {
    throw new SettingsStoreError(
      'INVALID_CONFIG',
      `${filePath}: unsupported settings version "${String(raw.version)}" (expected 1)`,
      filePath,
    )
  }

  // Support both flat legacy keys ({ provider, model, effort, permission }) and structured { defaults, providers }
  const flatDefaults = parseDefaultsObject(raw, false)
  let nestedDefaults: SettingsDefaults = {}
  if (raw.defaults !== undefined) {
    if (!raw.defaults || typeof raw.defaults !== 'object' || Array.isArray(raw.defaults)) {
      throw new SettingsStoreError('INVALID_CONFIG', `${filePath}: "defaults" must be an object`, filePath)
    }
    nestedDefaults = parseDefaultsObject(raw.defaults as Record<string, unknown>)
  }
  const mergedDefaults: SettingsDefaults = { ...flatDefaults, ...nestedDefaults }

  const providers: Record<string, SettingsProviderConfig> = {}
  if (raw.providers !== undefined) {
    if (!raw.providers || typeof raw.providers !== 'object' || Array.isArray(raw.providers)) {
      throw new SettingsStoreError('INVALID_CONFIG', `${filePath}: "providers" must be an object`, filePath)
    }
    for (const [id, entry] of Object.entries(raw.providers as Record<string, unknown>)) {
      providers[id] = validateProviderEntry(id, entry, filePath)
    }
  }

  const auxiliary = parseAuxiliarySettingsStrict(raw.auxiliary, filePath)

  let language: LanguagePreference | undefined
  if (raw.language !== undefined) {
    const parsed = typeof raw.language === 'string' ? parseLanguagePreference(raw.language) : undefined
    if (!parsed) {
      throw new SettingsStoreError(
        'INVALID_CONFIG',
        `${filePath}: "language" must be one of auto, chinese, english (or zh, en)`,
        filePath,
      )
    }
    language = parsed
  }

  return {
    ...omitKnownKeys(raw, ['version', 'language', 'defaults', 'providers', 'auxiliary', ...DEFAULT_KEYS]),
    version: 1,
    ...(language ? { language } : {}),
    ...(Object.keys(mergedDefaults).length > 0 ? { defaults: mergedDefaults } : {}),
    ...(Object.keys(providers).length > 0 ? { providers } : {}),
    ...(auxiliary ? { auxiliary } : {}),
  } as DshCliSettings
}

export interface LoadedUserSettings {
  settings: DshCliSettings
  settingsPath: string
  sourcePath: string | null
  legacyFallbackPath?: string
}

export function loadUserSettings(
  configDir: string,
  options: { legacyPrefsPath?: string } = {},
): LoadedUserSettings {
  const settingsPath = path.join(configDir, SETTINGS_FILENAME)
  if (fs.existsSync(settingsPath)) {
    return {
      settings: parseSettingsDocument(readJsonObject(settingsPath), settingsPath),
      settingsPath,
      sourcePath: settingsPath,
    }
  }

  // Compatibility: prefs.json inside the same configDir (e.g. DSH_CLI_CONFIG_DIR)
  const localLegacy = path.join(configDir, LEGACY_PREFS_FILENAME)
  if (fs.existsSync(localLegacy)) {
    return {
      settings: parseSettingsDocument(readJsonObject(localLegacy), localLegacy),
      settingsPath,
      sourcePath: localLegacy,
      legacyFallbackPath: localLegacy,
    }
  }

  // Compatibility: old ~/.config/dsh-cli/prefs.json
  if (options.legacyPrefsPath && fs.existsSync(options.legacyPrefsPath)) {
    return {
      settings: parseSettingsDocument(readJsonObject(options.legacyPrefsPath), options.legacyPrefsPath),
      settingsPath,
      sourcePath: options.legacyPrefsPath,
      legacyFallbackPath: options.legacyPrefsPath,
    }
  }

  return {
    settings: { version: 1 },
    settingsPath,
    sourcePath: null,
  }
}

export function saveUserSettings(configDir: string, settings: DshCliSettings): string {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(configDir, 0o700)
  const settingsPath = path.join(configDir, SETTINGS_FILENAME)
  const payload: DshCliSettings = {
    ...settings,
    version: 1,
    ...(settings.defaults && Object.keys(settings.defaults).length > 0
      ? { defaults: settings.defaults }
      : {}),
    ...(settings.providers && Object.keys(settings.providers).length > 0
      ? { providers: settings.providers }
      : {}),
    ...(settings.auxiliary && Object.keys(settings.auxiliary).length > 0
      ? { auxiliary: settings.auxiliary }
      : {}),
  }
  if (!settings.defaults || Object.keys(settings.defaults).length === 0) delete payload.defaults
  if (!settings.providers || Object.keys(settings.providers).length === 0) delete payload.providers
  if (!settings.auxiliary || Object.keys(settings.auxiliary).length === 0) delete payload.auxiliary
  const tmpPath = `${settingsPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    fs.chmodSync(tmpPath, 0o600)
    fs.renameSync(tmpPath, settingsPath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Best-effort cleanup of a partially written temp file.
    }
    throw err
  }
  return settingsPath
}

export function saveUserLanguage(
  configDir: string,
  language: LanguagePreference,
  options: { legacyPrefsPath?: string } = {},
): DshCliSettings {
  const loaded = loadUserSettings(configDir, options)
  const next: DshCliSettings = { ...loaded.settings, version: 1, language }
  saveUserSettings(configDir, next)
  return next
}

export function saveUserDefaults(
  configDir: string,
  patch: SettingsDefaults,
  options: { ephemeral: boolean; legacyPrefsPath?: string },
): boolean {
  if (options.ephemeral) {
    return false
  }
  const loaded = loadUserSettings(configDir, { legacyPrefsPath: options.legacyPrefsPath })
  const mergedDefaults: SettingsDefaults = {
    ...(loaded.settings.defaults ?? {}),
    ...patch,
  }
  saveUserSettings(configDir, {
    ...loaded.settings,
    defaults: mergedDefaults,
  })
  return true
}

export function patchUserDefaults(
  configDir: string,
  patch: SettingsDefaults,
  options: { legacyPrefsPath?: string } = {},
): DshCliSettings {
  const loaded = loadUserSettings(configDir, options)
  const mergedDefaults: SettingsDefaults = {
    ...(loaded.settings.defaults ?? {}),
    ...patch,
  }
  const next: DshCliSettings = { ...loaded.settings, version: 1 }
  if (Object.keys(mergedDefaults).length > 0) next.defaults = mergedDefaults
  else delete next.defaults
  saveUserSettings(configDir, next)
  return next
}

export function patchUserAuxiliary(
  configDir: string,
  patch: Partial<AuxiliarySettings>,
  options: { legacyPrefsPath?: string } = {},
): DshCliSettings {
  const loaded = loadUserSettings(configDir, options)
  const merged: Record<string, unknown> = { ...(loaded.settings.auxiliary ?? {}) }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) merged[key] = value
  }
  const validated = parseAuxiliarySettingsStrict(
    merged,
    path.join(configDir, SETTINGS_FILENAME),
  )
  const next: DshCliSettings = { ...loaded.settings, version: 1 }
  if (validated && Object.keys(validated).length > 0) next.auxiliary = validated
  else delete next.auxiliary
  saveUserSettings(configDir, next)
  return next
}

export function resetUserAuxiliaryModel(
  configDir: string,
  options: { legacyPrefsPath?: string } = {},
): DshCliSettings {
  const loaded = loadUserSettings(configDir, options)
  const auxiliary: AuxiliarySettings = { ...(loaded.settings.auxiliary ?? {}) }
  delete auxiliary.model
  const next: DshCliSettings = { ...loaded.settings, version: 1 }
  if (Object.keys(auxiliary).length > 0) next.auxiliary = auxiliary
  else delete next.auxiliary
  saveUserSettings(configDir, next)
  return next
}

export function upsertUserProvider(
  configDir: string,
  providerId: string,
  providerConfig: SettingsProviderConfig,
  options: { legacyPrefsPath?: string } = {},
): DshCliSettings {
  const validated = validateProviderEntry(providerId, providerConfig, path.join(configDir, SETTINGS_FILENAME))
  const loaded = loadUserSettings(configDir, options)
  const next: DshCliSettings = {
    ...loaded.settings,
    providers: {
      ...(loaded.settings.providers ?? {}),
      [providerId]: validated,
    },
  }
  saveUserSettings(configDir, next)
  return next
}

export function removeUserProvider(
  configDir: string,
  providerId: string,
  options: { legacyPrefsPath?: string } = {},
): DshCliSettings {
  const loaded = loadUserSettings(configDir, options)
  const nextProviders = { ...(loaded.settings.providers ?? {}) }
  delete nextProviders[providerId]
  const next: DshCliSettings = { ...loaded.settings, version: 1 }
  if (Object.keys(nextProviders).length > 0) next.providers = nextProviders
  else delete next.providers
  saveUserSettings(configDir, next)
  return next
}

export function resetUserDefaultKey(
  configDir: string,
  key: keyof SettingsDefaults,
  options: { legacyPrefsPath?: string } = {},
): DshCliSettings {
  const loaded = loadUserSettings(configDir, options)
  const nextDefaults: SettingsDefaults = { ...(loaded.settings.defaults ?? {}) }
  delete nextDefaults[key]
  const next: DshCliSettings = { ...loaded.settings, version: 1 }
  if (Object.keys(nextDefaults).length > 0) next.defaults = nextDefaults
  else delete next.defaults
  saveUserSettings(configDir, next)
  return next
}

export interface LoadedProjectConfig {
  projectRoot: string
  sourcePath: string | null
  label: string | null
  settings: DshCliSettings
  candidates: Array<{ path: string; label: string; exists: boolean }>
}

/**
 * Project config discovery order (DSH > .agents > legacy root):
 * 1. <projectRoot>/.dsh/cli.json
 * 2. <projectRoot>/.agents/dsh-cli.json
 * 3. Nearest .dsh-cli.json from cwd up to projectRoot (legacy fallback)
 */
export function loadProjectConfig(resolvedCwd: string): LoadedProjectConfig {
  const projectRoot = findProjectRoot(resolvedCwd)
  const dshCliPath = path.join(projectRoot, '.dsh', 'cli.json')
  const agentsCliPath = path.join(projectRoot, '.agents', 'dsh-cli.json')
  const rootLegacyPath = path.join(projectRoot, '.dsh-cli.json')

  let nearestLegacyPath = rootLegacyPath
  let cursor = path.resolve(resolvedCwd)
  while (true) {
    const candidate = path.join(cursor, '.dsh-cli.json')
    if (fs.existsSync(candidate)) {
      nearestLegacyPath = candidate
      break
    }
    if (cursor === projectRoot) break
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }

  const ordered = [
    { path: dshCliPath, label: '.dsh/cli.json' },
    { path: agentsCliPath, label: '.agents/dsh-cli.json' },
    { path: nearestLegacyPath, label: '.dsh-cli.json' },
  ]
  const candidates = ordered.map((item) => ({
    ...item,
    exists: fs.existsSync(item.path),
  }))

  const hit = candidates.find((c) => c.exists)
  if (!hit) {
    return {
      projectRoot,
      sourcePath: null,
      label: null,
      settings: { version: 1 },
      candidates,
    }
  }

  return {
    projectRoot,
    sourcePath: hit.path,
    label: hit.label,
    settings: parseSettingsDocument(readJsonObject(hit.path), hit.path),
    candidates,
  }
}
