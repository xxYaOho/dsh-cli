/**
 * CLI argument parser, subcommand dispatcher (`dsc setting [section]`, `dsc language`,
 * `dsc login`, `dsc logout`, `dsc completion`, `dsc update`, `dsc about`),
 * 5-level priority resolver, and ephemeral preference guard.
 *
 * Option recognition, help text and completion are driven by cli-spec.ts.
 * Priority:
 *   CLI args > DSH_CLI_* env > project config (.dsh/cli.json > .agents/dsh-cli.json > .dsh-cli.json)
 *   > user settings ($DSH_HOME/config/dsh-cli/settings.json, fallback ~/.config/dsh-cli/prefs.json)
 *   > DSH default.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  detectTerminalLocale,
  parseLanguagePreference,
  type LanguagePreference,
  type UiLocale,
} from '../protocol/locale.js'
import {
  PI_AI_THINKING_LEVELS,
  type AuxiliaryRowConfig,
  type ModelInputModality,
  type ModelSelectionOverride,
  type PiAiThinkingLevel,
} from '../protocol/shared-types.js'
import type {
  AuxiliarySettings,
  CompletionCommandOptions,
  CustomRouteConfig,
  LaunchConfig,
  SettingSection,
  SettingsDefaults,
  SettingsProviderConfig,
  UpdateCommandOptions,
} from '../protocol/config-types.js'
import {
  SettingsStoreError,
  loadProjectConfig,
  loadUserSettings,
  resolveAgentsHome,
  resolveCliConfigDir,
  resolveDshHome,
  resolveLegacyPrefsPath,
  saveUserDefaults,
} from './settings-store.js'
import { AUXILIARY_ENV_KEYS, planAuxiliaryRows } from './auxiliary-config.js'
import { collectUserConfiguredAuxiliaryRowIds } from './auxiliary-patch-file.js'
import { MULTIMODAL_ENV_VARS, modalitiesForMultimodal } from './multimodal.js'
import { normalizeProxyUrl } from './proxy.js'
import { createCliCopy, type CliCopyKey } from './cli-copy.js'
import {
  SETTING_SECTION_ALIASES,
  SETTING_SECTION_VALUES,
  cliOptionHelpRows,
  cliOptionsForCommand,
  findCliCommandByInvocation,
  findCliInlineEqualsOption,
  findCliOptionForToken,
  getCliCommandSpec,
  type CliCommandId,
  type CliOptionSpec,
} from './cli-spec.js'

export class CliArgError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'CliArgError'
    this.code = code
  }
}

export type StoredUserPrefs = SettingsDefaults

export const DEFAULT_STARTUP_TIMEOUT_MS = 25_000
const THINKING_LEVEL_SET = new Set<string>(PI_AI_THINKING_LEVELS)

let cachedCliVersion: string | undefined

export function readCliVersion(): string {
  if (cachedCliVersion !== undefined) return cachedCliVersion
  const here = path.dirname(fileURLToPath(import.meta.url))
  const pkgPath = path.resolve(here, '../../package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string }
  if (!pkg.version) {
    throw new Error(`Missing version in ${pkgPath}`)
  }
  cachedCliVersion = pkg.version
  return cachedCliVersion
}

export interface HelpRow {
  label: string
  description: string
}

export const HELP_DESCRIPTION_COLUMN = 30

export function formatHelpRows(rows: readonly HelpRow[], indent = '  '): string[] {
  const labelWidth = Math.max(0, HELP_DESCRIPTION_COLUMN - indent.length - 2)
  return rows.map((row) => {
    const padding = ' '.repeat(Math.max(0, labelWidth - row.label.length))
    return `${indent}${row.label}${padding}  ${row.description}`.trimEnd()
  })
}

type CliCopyFn = ReturnType<typeof createCliCopy>

function helpRowsForOptions(commandId: CliCommandId, locale: UiLocale): HelpRow[] {
  const t = createCliCopy(locale)
  return cliOptionsForCommand(commandId).flatMap((option) =>
    cliOptionHelpRows(option).map((row) => ({
      label: row.label,
      description: t(row.descriptionKey),
    })),
  )
}

function helpRow(label: string, key: CliCopyKey, t: CliCopyFn): HelpRow {
  return { label, description: t(key) }
}

export function formatHelpText(locale: UiLocale = detectTerminalLocale()): string {
  const version = readCliVersion()
  const t = createCliCopy(locale)
  const otherGroup = (
    headingKey: CliCopyKey,
    rows: readonly HelpRow[],
  ): string[] => [`  ${t(headingKey)}`, ...formatHelpRows(rows, '    ')]
  return [
    `dsc v${version} — ${t('help.root.description')}`,
    '',
    t('heading.usage'),
    '  dsc [options]',
    '  dsc <command> [options]',
    '',
    t('heading.examples'),
    '  dsc',
    '  dsc -c',
    '  dsc setting provider',
    '  dsc language chinese',
    '  dsc update --nightly',
    '',
    t('heading.commonCommands'),
    ...formatHelpRows([
      helpRow('dsc', 'help.root.command.chat', t),
      helpRow('dsc -c', 'help.root.command.continue', t),
      helpRow('dsc setting [section]', 'help.root.command.setting', t),
      helpRow('dsc login', 'help.root.command.login', t),
    ]),
    '',
    t('heading.otherCommands'),
    ...otherGroup('heading.account', [
      helpRow('dsc logout', 'help.root.command.logout', t),
    ]),
    ...otherGroup('heading.settings', [
      helpRow('dsc setting provider', 'help.root.command.settingProvider', t),
      helpRow('dsc setting default', 'help.root.command.settingDefault', t),
      helpRow('dsc setting mcp', 'help.root.command.settingMcp', t),
      helpRow('dsc setting path', 'help.root.command.settingPath', t),
      helpRow('dsc language [mode]', 'help.root.command.language', t),
    ]),
    ...otherGroup('heading.maintenance', [
      helpRow('dsc update [options]', 'help.root.command.update', t),
      helpRow('dsc completion [shell]', 'help.root.command.completion', t),
    ]),
    ...otherGroup('heading.info', [
      helpRow('dsc about', 'help.root.command.about', t),
    ]),
    '',
    t('heading.options'),
    ...formatHelpRows(helpRowsForOptions('chat', locale)),
  ].join('\n')
}

export function formatUpdateHelpText(locale: UiLocale = detectTerminalLocale()): string {
  const version = readCliVersion()
  const t = createCliCopy(locale)
  return [
    t('help.title.update', { version }),
    '',
    t('heading.usage'),
    '  dsc update [options]',
    '',
    t('heading.examples'),
    '  dsc update',
    '  dsc update --yes --upgrade-dsh',
    '  dsc update --nightly --force',
    '',
    t('heading.options'),
    ...formatHelpRows(helpRowsForOptions('update', locale)),
  ].join('\n')
}

export function formatSettingHelpText(locale: UiLocale = detectTerminalLocale()): string {
  const version = readCliVersion()
  const t = createCliCopy(locale)
  const positional = getCliCommandSpec('setting').positionals?.[0]
  const sectionRows: HelpRow[] = (positional?.allowedValues ?? []).flatMap((value) => {
    const key = positional?.valueDescriptionKeys?.[value]
    return key ? [{ label: value, description: t(key) }] : []
  })
  return [
    t('help.title.setting', { version }),
    '',
    t('heading.usage'),
    '  dsc setting [section] [options]',
    '',
    t('heading.examples'),
    '  dsc setting',
    '  dsc setting provider',
    '  dsc setting path',
    '',
    t('heading.sections'),
    ...formatHelpRows(sectionRows),
    '',
    t('heading.options'),
    ...formatHelpRows(helpRowsForOptions('setting', locale)),
  ].join('\n')
}

export function formatAuthHelpText(command: 'login' | 'logout', locale: UiLocale = detectTerminalLocale()): string {
  const version = readCliVersion()
  const t = createCliCopy(locale)
  const titleKey: CliCopyKey = command === 'login' ? 'help.title.login' : 'help.title.logout'
  return [
    t(titleKey, { version }),
    '',
    t('heading.usage'),
    `  dsc ${command} [options]`,
    '',
    t('heading.examples'),
    `  dsc ${command}`,
    '',
    t('heading.options'),
    ...formatHelpRows(helpRowsForOptions(command, locale)),
  ].join('\n')
}

export function formatAboutHelpText(locale: UiLocale = detectTerminalLocale()): string {
  const version = readCliVersion()
  const t = createCliCopy(locale)
  return [
    t('help.title.about', { version }),
    '',
    t('heading.usage'),
    '  dsc about [options]',
    '',
    t('heading.examples'),
    '  dsc about',
    '',
    t('heading.options'),
    ...formatHelpRows(helpRowsForOptions('about', locale)),
  ].join('\n')
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false
  const norm = raw.trim().toLowerCase()
  return norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on'
}

function parseStrictBoolValue(raw: string, sourceLabel: string): boolean {
  const norm = raw.trim().toLowerCase()
  if (norm === 'true') return true
  if (norm === 'false') return false
  throw new CliArgError('INVALID_ARG', `${sourceLabel} must be true or false, got "${raw}"`)
}

function readMultimodalEnv(env: NodeJS.ProcessEnv): { value?: boolean; source?: string } {
  const entries: Array<{ name: string; value: boolean }> = []
  for (const name of MULTIMODAL_ENV_VARS) {
    const raw = env[name]
    if (raw === undefined || raw.trim() === '') continue
    entries.push({ name, value: parseStrictBoolValue(raw, name) })
  }
  if (entries.length === 0) return {}
  const first = entries[0]!
  for (const entry of entries.slice(1)) {
    if (entry.value !== first.value) {
      throw new CliArgError(
        'CONFLICTING_ARGS',
        `Conflicting ${first.name}=${String(first.value)} and ${entry.name}=${String(entry.value)}; set only one or make them agree`,
      )
    }
  }
  return { value: first.value, source: first.name }
}

function parsePositiveInt(raw: string, flag: string): number {
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new CliArgError('INVALID_ARG', `${flag} must be a positive integer, got "${raw}"`)
  }
  return num
}

function parseLanguageOption(raw: string): LanguagePreference {
  const parsed = parseLanguagePreference(raw)
  if (!parsed) {
    throw new CliArgError(
      'INVALID_ARG',
      `Unsupported language "${raw}"; expected one of: auto, chinese, english`,
    )
  }
  return parsed
}

function parseThinkingLevelsCsv(raw: string, sourceLabel: string): PiAiThinkingLevel[] {
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (items.length === 0) {
    throw new CliArgError('INVALID_ARG', `${sourceLabel} must list at least one thinking level`)
  }
  const unique: PiAiThinkingLevel[] = []
  for (const item of items) {
    if (!THINKING_LEVEL_SET.has(item)) {
      throw new CliArgError(
        'INVALID_ARG',
        `Invalid thinking level "${item}" in ${sourceLabel}; allowed: ${PI_AI_THINKING_LEVELS.join(', ')}`,
      )
    }
    const typed = item as PiAiThinkingLevel
    if (!unique.includes(typed)) unique.push(typed)
  }
  return unique
}

function parseInputModalitiesCsv(raw: string, sourceLabel: string): ModelInputModality[] {
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (items.length === 0) {
    throw new CliArgError('INVALID_ARG', `${sourceLabel} must list at least one input modality (text,image)`)
  }
  const unique: ModelInputModality[] = []
  for (const item of items) {
    if (item !== 'text' && item !== 'image') {
      throw new CliArgError(
        'INVALID_ARG',
        `Invalid input modality "${item}" in ${sourceLabel}; allowed: text, image`,
      )
    }
    if (!unique.includes(item)) unique.push(item)
  }
  return unique
}

function wrapSettingsError<T>(fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    if (err instanceof SettingsStoreError) {
      throw new CliArgError(err.code, err.message)
    }
    throw err
  }
}

export function loadUserPrefs(configDir: string, options?: { legacyPrefsPath?: string }): StoredUserPrefs {
  return wrapSettingsError(() => loadUserSettings(configDir, options).settings.defaults ?? {})
}

export function saveUserPrefs(
  configDir: string,
  patch: StoredUserPrefs,
  options: { ephemeral: boolean; legacyPrefsPath?: string },
): boolean {
  return wrapSettingsError(() => saveUserDefaults(configDir, patch, options))
}

export interface ParseArgsOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  homedir?: string
}

export type CliSelectionOverride = ModelSelectionOverride

export interface ParsedCliArgsWithSelection {
  config: LaunchConfig
  /** Effective CLI/env provider/model/effort override without rescanning argv. */
  cliSelectionOverride: CliSelectionOverride
}

interface LaunchConfigBaseInput {
  resolvedCwd: string
  dshBin: string
  dshHome: string
  agentsHome: string
  configDir: string
  settingsPath: string
  legacyPrefsPath?: string
  projectConfigPath?: string
  startupTimeoutMs?: number
  routeSource?: string
  ephemeral?: boolean
  useEphemeralCredentials?: boolean
  selection?: ModelSelectionOverride
  providers?: Record<string, SettingsProviderConfig>
  providerSources?: Record<string, 'user' | 'project'>
  customRoute?: CustomRouteConfig
  permission?: string
  mode?: string
  continueLatest?: boolean
  resumeSessionId?: string
  worktreeName?: string | true
  settingCommand?: { section: SettingSection }
  authCommand?: 'login' | 'logout'
  aboutCommand?: true
  updateCommand?: UpdateCommandOptions
  completionCommand?: CompletionCommandOptions
  auxiliaryEnv?: Record<string, string>
  auxiliarySettings?: AuxiliarySettings
  auxiliaryInitialRows?: Array<{ id: string; config: AuxiliaryRowConfig }>
  language?: LanguagePreference
  languageCommand?: { preference?: LanguagePreference }
  showHelp?: boolean
  showVersion?: boolean
}

function buildBaseLaunchConfig(input: LaunchConfigBaseInput): LaunchConfig {
  const {
    resolvedCwd,
    dshBin,
    dshHome,
    agentsHome,
    configDir,
    settingsPath,
    ...rest
  } = input
  const extras: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rest)) {
    if (value !== undefined) extras[key] = value
  }
  return {
    resolvedCwd,
    dshBin,
    dshHome,
    agentsHome,
    configDir,
    settingsPath,
    startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
    routeSource: 'dsh default',
    ephemeral: false,
    useEphemeralCredentials: false,
    selection: {},
    providers: {},
    providerSources: {},
    continueLatest: false,
    showHelp: false,
    showVersion: false,
    ...extras,
  } as LaunchConfig
}

interface ScannedOptionArg {
  option: CliOptionSpec
  token: string
  negated: boolean
  value?: string
  hasValue: boolean
  nextIndex: number
}

function scanOptionArg(
  commandId: CliCommandId,
  argv: readonly string[],
  index: number,
): ScannedOptionArg | undefined {
  const token = argv[index]!
  const inline = findCliInlineEqualsOption(commandId, token)
  if (inline) {
    return {
      option: inline.option,
      token,
      negated: false,
      value: inline.value,
      hasValue: true,
      nextIndex: index,
    }
  }
  const option = findCliOptionForToken(commandId, token)
  if (!option) return undefined
  if (option.valueKind === 'flag') {
    return {
      option,
      token,
      negated: option.negatedLong !== undefined && token === option.negatedLong,
      hasValue: false,
      nextIndex: index,
    }
  }
  if (option.valueKind === 'tri-bool') {
    if (option.negatedLong !== undefined && token === option.negatedLong) {
      return { option, token, negated: true, hasValue: false, nextIndex: index }
    }
    return { option, token, negated: false, hasValue: false, nextIndex: index }
  }
  if (option.valueKind === 'optional-string') {
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith('-')) {
      return { option, token, negated: false, value: next, hasValue: true, nextIndex: index + 1 }
    }
    return { option, token, negated: false, hasValue: false, nextIndex: index }
  }
  if (option.long === '--resume') {
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('-')) {
      throw new CliArgError(
        'MISSING_SESSION_ID',
        'Option -r/--resume requires <sessionId> (use -c to continue latest session, or /resume inside dsc)',
      )
    }
    return { option, token, negated: false, value: next, hasValue: true, nextIndex: index + 1 }
  }
  const next = argv[index + 1]
  if (next === undefined || next.startsWith('-')) {
    throw new CliArgError('MISSING_VALUE', `Option ${token} requires a value`)
  }
  return { option, token, negated: false, value: next, hasValue: true, nextIndex: index + 1 }
}

function buildSelectionOverride(
  cli: { provider?: string; model?: string; effort?: string },
  env: NodeJS.ProcessEnv,
): CliSelectionOverride {
  const provider = cli.provider ?? (env.DSH_CLI_PROVIDER?.trim() || undefined)
  const model = cli.model ?? (env.DSH_CLI_MODEL?.trim() || undefined)
  const effort = cli.effort ?? (env.DSH_CLI_EFFORT?.trim() || undefined)
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  }
}

export function parseCliArgs(argv: readonly string[], options: ParseArgsOptions = {}): LaunchConfig {
  return parseCliArgsWithSelection(argv, options).config
}

export function parseCliArgsWithSelection(
  argv: readonly string[],
  options: ParseArgsOptions = {},
): ParsedCliArgsWithSelection {
  const env = options.env ?? process.env
  const home = options.homedir ?? os.homedir()
  const baseCwd = options.cwd ?? process.cwd()

  let cliLanguage: LanguagePreference | undefined
  let parseArgv = argv
  while (parseArgv[0] === '--language') {
    const val = parseArgv[1]
    if (val === undefined || val.startsWith('-')) {
      throw new CliArgError('MISSING_VALUE', 'Option --language requires a value')
    }
    cliLanguage = parseLanguageOption(val)
    parseArgv = parseArgv.slice(2)
  }

  const invokedCommand = findCliCommandByInvocation(parseArgv[0])
  const commandId = invokedCommand && invokedCommand.id !== 'chat' ? invokedCommand.id : undefined

  if (commandId === 'about') {
    let aboutHelp = false
    let aboutDshBin: string | undefined
    for (let i = 1; i < parseArgv.length; i += 1) {
      const arg = parseArgv[i]!
      const scanned = scanOptionArg('about', parseArgv, i)
      if (!scanned) {
        throw new CliArgError('UNKNOWN_ARG', `Unknown argument for about: ${arg}`)
      }
      i = scanned.nextIndex
      if (scanned.option.long === '--help') {
        aboutHelp = true
      } else if (scanned.option.long === '--dsh-bin') {
        aboutDshBin = scanned.value
      } else if (scanned.option.long === '--language') {
        cliLanguage = parseLanguageOption(scanned.value!)
      } else {
        throw new CliArgError('UNKNOWN_ARG', `Unknown argument for about: ${arg}`)
      }
    }
    const resolvedCwd = path.resolve(baseCwd, '.')
    const dshHome = resolveDshHome(env, home)
    const agentsHome = resolveAgentsHome(env, home)
    const { configDir } = resolveCliConfigDir(dshHome, env, home)
    const settingsPath = path.join(configDir, 'settings.json')
    const dshBin = aboutDshBin ?? env.DSH_CLI_DSH_BIN?.trim() ?? 'dsh'
    const config = buildBaseLaunchConfig({
      resolvedCwd,
      dshBin,
      dshHome,
      agentsHome,
      configDir,
      settingsPath,
      aboutCommand: true,
      ...(cliLanguage ? { language: cliLanguage } : {}),
      showHelp: aboutHelp,
      showVersion: false,
    })
    return { config, cliSelectionOverride: {} }
  }

  if (commandId === 'completion') {
    let completionHelp = false
    let shell: 'zsh' | 'bash' | 'fish' | undefined
    const allowedShells = getCliCommandSpec('completion').positionals?.[0]?.allowedValues ?? []
    for (let i = 1; i < parseArgv.length; i += 1) {
      const arg = parseArgv[i]!
      const scanned = scanOptionArg('completion', parseArgv, i)
      if (scanned) {
        i = scanned.nextIndex
        if (scanned.option.long === '--help') {
          completionHelp = true
        } else if (scanned.option.long === '--language') {
          cliLanguage = parseLanguageOption(scanned.value!)
        } else {
          throw new CliArgError('UNKNOWN_ARG', `Unknown argument for completion: ${arg}`)
        }
        continue
      }
      if (!arg.startsWith('-') && shell === undefined) {
        const norm = arg.trim().toLowerCase()
        if (!allowedShells.includes(norm)) {
          throw new CliArgError(
            'INVALID_ARG',
            `Unsupported completion shell "${arg}"; expected one of: ${allowedShells.join(', ')}`,
          )
        }
        shell = norm as 'zsh' | 'bash' | 'fish'
        continue
      }
      throw new CliArgError('UNKNOWN_ARG', `Unknown argument for completion: ${arg}`)
    }
    const resolvedCwd = path.resolve(baseCwd, '.')
    const dshHome = resolveDshHome(env, home)
    const agentsHome = resolveAgentsHome(env, home)
    const { configDir } = resolveCliConfigDir(dshHome, env, home)
    const settingsPath = path.join(configDir, 'settings.json')
    const dshBin = env.DSH_CLI_DSH_BIN?.trim() ?? 'dsh'
    const config = buildBaseLaunchConfig({
      resolvedCwd,
      dshBin,
      dshHome,
      agentsHome,
      configDir,
      settingsPath,
      completionCommand: { ...(shell !== undefined ? { shell } : {}) },
      ...(cliLanguage ? { language: cliLanguage } : {}),
      showHelp: completionHelp,
      showVersion: false,
    })
    return { config, cliSelectionOverride: {} }
  }

  if (commandId === 'update') {
    const updateOpts: UpdateCommandOptions = {}
    let updateHelp = false
    let updateRefGiven = false
    for (let i = 1; i < parseArgv.length; i += 1) {
      const arg = parseArgv[i]!
      const scanned = scanOptionArg('update', parseArgv, i)
      if (!scanned) {
        throw new CliArgError('UNKNOWN_ARG', `Unknown argument for update: ${arg}`)
      }
      i = scanned.nextIndex
      const value = scanned.value
      switch (scanned.option.long) {
        case '--help':
          updateHelp = true
          break
        case '--yes':
          updateOpts.yes = true
          break
        case '--upgrade-dsh':
          updateOpts.upgradeDsh = true
          break
        case '--skip-dsh':
          updateOpts.skipDsh = true
          break
        case '--force':
          updateOpts.force = true
          break
        case '--nightly':
          updateOpts.nightly = true
          break
        case '--ref':
          updateOpts.ref = value!
          updateRefGiven = true
          break
        case '--proxy': {
          const normalized = normalizeProxyUrl(value!)
          if (!normalized) {
            throw new CliArgError(
              'INVALID_ARG',
              'Invalid proxy URL for --proxy; expected an http:// or https:// URL',
            )
          }
          updateOpts.proxy = normalized
          break
        }
        case '--dir':
          updateOpts.dir = value!
          break
        case '--bin-dir':
          updateOpts.binDir = value!
          break
        case '--repo':
          updateOpts.repo = value!
          break
        case '--script-url':
          updateOpts.scriptUrl = value!
          break
        case '--language':
          cliLanguage = parseLanguageOption(value!)
          break
        default:
          throw new CliArgError('UNKNOWN_ARG', `Unknown argument for update: ${arg}`)
      }
    }
    if (updateOpts.nightly && updateRefGiven) {
      throw new CliArgError(
        'CONFLICTING_ARGS',
        'Cannot combine --nightly with --ref; use --nightly for main or --ref <branch|tag> for another ref',
      )
    }
    const resolvedCwd = path.resolve(baseCwd, '.')
    const dshHome = resolveDshHome(env, home)
    const agentsHome = resolveAgentsHome(env, home)
    const { configDir } = resolveCliConfigDir(dshHome, env, home)
    const settingsPath = path.join(configDir, 'settings.json')
    const dshBin = env.DSH_CLI_DSH_BIN?.trim() ?? 'dsh'
    const config = buildBaseLaunchConfig({
      resolvedCwd,
      dshBin,
      dshHome,
      agentsHome,
      configDir,
      settingsPath,
      updateCommand: updateOpts,
      ...(cliLanguage ? { language: cliLanguage } : {}),
      showHelp: updateHelp,
      showVersion: false,
    })
    return { config, cliSelectionOverride: {} }
  }

  if (commandId === 'language') {
    let languageHelp = false
    let preference: LanguagePreference | undefined
    for (let i = 1; i < parseArgv.length; i += 1) {
      const arg = parseArgv[i]!
      const scanned = scanOptionArg('language', parseArgv, i)
      if (scanned) {
        i = scanned.nextIndex
        if (scanned.option.long === '--help') {
          languageHelp = true
        } else if (scanned.option.long === '--language') {
          cliLanguage = parseLanguageOption(scanned.value!)
        } else {
          throw new CliArgError('UNKNOWN_ARG', `Unknown argument for language: ${arg}`)
        }
        continue
      }
      if (!arg.startsWith('-') && preference === undefined) {
        preference = parseLanguageOption(arg)
        continue
      }
      throw new CliArgError('UNKNOWN_ARG', `Unknown argument for language: ${arg}`)
    }
    const resolvedCwd = path.resolve(baseCwd, '.')
    const dshHome = resolveDshHome(env, home)
    const agentsHome = resolveAgentsHome(env, home)
    const { configDir } = resolveCliConfigDir(dshHome, env, home)
    const settingsPath = path.join(configDir, 'settings.json')
    const dshBin = env.DSH_CLI_DSH_BIN?.trim() ?? 'dsh'
    const config = buildBaseLaunchConfig({
      resolvedCwd,
      dshBin,
      dshHome,
      agentsHome,
      configDir,
      settingsPath,
      languageCommand: { ...(preference !== undefined ? { preference } : {}) },
      ...(cliLanguage ? { language: cliLanguage } : {}),
      showHelp: languageHelp,
      showVersion: false,
    })
    return { config, cliSelectionOverride: {} }
  }

  if (commandId === 'login' || commandId === 'logout' || commandId === 'setting') {
    let settingCommand: { section: SettingSection } | undefined
    let authCommand: 'login' | 'logout' | undefined
    let startIdx = 1
    if (commandId === 'login' || commandId === 'logout') {
      authCommand = commandId
    } else {
      let section: SettingSection = 'home'
      const secondArg = parseArgv[1]
      if (secondArg !== undefined && !secondArg.startsWith('-')) {
        const normalized = SETTING_SECTION_ALIASES[secondArg.toLowerCase()]
        if (!normalized) {
          throw new CliArgError(
            'UNKNOWN_SETTING_SECTION',
            `Unknown setting section "${secondArg}"; expected one of: ${SETTING_SECTION_VALUES.join(', ')}`,
          )
        }
        section = normalized
        startIdx = 2
      }
      settingCommand = { section }
    }

    let showHelp = false
    let showVersion = false
    let cliCwd: string | undefined
    let cliDshBin: string | undefined
    let cliStartupTimeoutMs: number | undefined
    for (let i = startIdx; i < parseArgv.length; i += 1) {
      const arg = parseArgv[i]!
      const scanned = scanOptionArg(commandId, parseArgv, i)
      if (!scanned) {
        throw new CliArgError('UNKNOWN_ARG', `Unknown argument: ${arg}`)
      }
      i = scanned.nextIndex
      switch (scanned.option.long) {
        case '--help':
          showHelp = true
          break
        case '--version':
          showVersion = true
          break
        case '--cwd':
          cliCwd = scanned.value
          break
        case '--dsh-bin':
          cliDshBin = scanned.value
          break
        case '--language':
          cliLanguage = parseLanguageOption(scanned.value!)
          break
        case '--startup-timeout-ms':
          cliStartupTimeoutMs = parsePositiveInt(scanned.value!, scanned.token)
          break
        default:
          throw new CliArgError('UNKNOWN_ARG', `Unknown argument: ${arg}`)
      }
    }

    const resolvedCwd = path.resolve(baseCwd, cliCwd ?? '.')
    const dshHome = resolveDshHome(env, home)
    const agentsHome = resolveAgentsHome(env, home)
    const { configDir, explicitOverride: explicitConfigDir } = resolveCliConfigDir(dshHome, env, home)
    const legacyPrefsCandidate = explicitConfigDir ? undefined : resolveLegacyPrefsPath(home)
    const settingsPath = path.join(configDir, 'settings.json')
    const dshBin = cliDshBin ?? env.DSH_CLI_DSH_BIN?.trim() ?? 'dsh'

    if (showHelp || showVersion) {
      const config = buildBaseLaunchConfig({
        resolvedCwd,
        dshBin,
        dshHome,
        agentsHome,
        configDir,
        settingsPath,
        ...(settingCommand ? { settingCommand } : {}),
        ...(authCommand ? { authCommand } : {}),
        ...(cliLanguage ? { language: cliLanguage } : {}),
        showHelp,
        showVersion,
      })
      return { config, cliSelectionOverride: {} }
    }

    const envStartupTimeout = env.DSH_CLI_STARTUP_TIMEOUT_MS?.trim()
    const startupTimeoutMs =
      cliStartupTimeoutMs ??
      (envStartupTimeout ? parsePositiveInt(envStartupTimeout, 'DSH_CLI_STARTUP_TIMEOUT_MS') : DEFAULT_STARTUP_TIMEOUT_MS)

    const providers: Record<string, SettingsProviderConfig> = {}
    const providerSources: Record<string, 'user' | 'project'> = {}
    let legacyPrefsPath: string | undefined
    let projectConfigPath: string | undefined
    if (settingCommand) {
      const loadedProject = wrapSettingsError(() => loadProjectConfig(resolvedCwd))
      const loadedUser = wrapSettingsError(() =>
        loadUserSettings(configDir, { legacyPrefsPath: legacyPrefsCandidate }),
      )
      legacyPrefsPath = loadedUser.legacyFallbackPath
      projectConfigPath = loadedProject.sourcePath ?? undefined
      for (const [id, spec] of Object.entries(loadedUser.settings.providers ?? {})) {
        providers[id] = spec
        providerSources[id] = 'user'
      }
      for (const [id, spec] of Object.entries(loadedProject.settings.providers ?? {})) {
        providers[id] = spec
        providerSources[id] = 'project'
      }
    }

    const config = buildBaseLaunchConfig({
      resolvedCwd,
      dshBin,
      dshHome,
      agentsHome,
      configDir,
      settingsPath,
      ...(legacyPrefsPath ? { legacyPrefsPath } : {}),
      ...(projectConfigPath ? { projectConfigPath } : {}),
      startupTimeoutMs,
      providers,
      providerSources,
      ...(settingCommand ? { settingCommand } : {}),
      ...(authCommand ? { authCommand } : {}),
      ...(cliLanguage ? { language: cliLanguage } : {}),
      showHelp: false,
      showVersion: false,
    })
    return { config, cliSelectionOverride: {} }
  }

  let showHelp = false
  let showVersion = false
  let cliProvider: string | undefined
  let cliModel: string | undefined
  let cliEffort: string | undefined
  let cliApiKeyEnv: string | undefined
  let cliBaseUrl: string | undefined
  let cliApi: string | undefined
  let cliModelsCsv: string | undefined
  let cliMultimodal: boolean | undefined
  let cliInputCsv: string | undefined
  let cliDefaultInputCsv: string | undefined
  let cliReasoningEffortsCsv: string | undefined
  let cliNoReasoning = false
  let cliContextWindow: number | undefined
  let cliMaxTokens: number | undefined
  let cliEnvCredentials = false
  let cliPermission: string | undefined
  let continueLatest = false
  let resumeSessionId: string | undefined
  let worktreeName: string | true | undefined
  let cliCwd: string | undefined
  let cliDshBin: string | undefined
  let cliDshHome: string | undefined
  let cliStartupTimeoutMs: number | undefined

  for (let i = 0; i < parseArgv.length; i += 1) {
    const arg = parseArgv[i]!
    const scanned = scanOptionArg('chat', parseArgv, i)
    if (!scanned) {
      throw new CliArgError('UNKNOWN_ARG', `Unknown argument: ${arg}`)
    }
    i = scanned.nextIndex
    const value = scanned.value
    switch (scanned.option.long) {
      case '--help':
        showHelp = true
        break
      case '--version':
        showVersion = true
        break
      case '--provider':
        cliProvider = value
        break
      case '--model':
        cliModel = value
        break
      case '--effort':
        cliEffort = value
        break
      case '--api-key-env':
        cliApiKeyEnv = value
        break
      case '--base-url':
        cliBaseUrl = value
        break
      case '--api':
        cliApi = value
        break
      case '--models':
        cliModelsCsv = value
        break
      case '--multimodal': {
        let next: boolean
        if (scanned.negated) next = false
        else if (scanned.hasValue) next = parseStrictBoolValue(value!, '--multimodal')
        else next = true
        if (cliMultimodal !== undefined && cliMultimodal !== next) {
          throw new CliArgError('CONFLICTING_ARGS', 'Cannot combine conflicting --multimodal / --no-multimodal values')
        }
        cliMultimodal = next
        break
      }
      case '--input':
        cliInputCsv = value
        break
      case '--default-input':
        cliDefaultInputCsv = value
        break
      case '--reasoning-efforts':
        cliReasoningEffortsCsv = value
        break
      case '--no-reasoning':
        cliNoReasoning = true
        break
      case '--context-window':
        cliContextWindow = parsePositiveInt(value!, scanned.token)
        break
      case '--max-tokens':
        cliMaxTokens = parsePositiveInt(value!, scanned.token)
        break
      case '--env-credentials':
        cliEnvCredentials = true
        break
      case '--permission':
        cliPermission = value
        break
      case '--auto':
        cliPermission = 'auto'
        break
      case '--continue':
        continueLatest = true
        break
      case '--resume':
        resumeSessionId = value
        break
      case '--worktree':
        worktreeName = scanned.hasValue ? value : true
        break
      case '--cwd':
        cliCwd = value
        break
      case '--dsh-bin':
        cliDshBin = value
        break
      case '--language':
        cliLanguage = parseLanguageOption(value!)
        break
      case '--dsh-home': {
        const trimmed = value!.trim()
        if (trimmed.length === 0) {
          throw new CliArgError('MISSING_VALUE', 'Option --dsh-home requires a non-empty value')
        }
        cliDshHome = trimmed
        break
      }
      case '--startup-timeout-ms':
        cliStartupTimeoutMs = parsePositiveInt(value!, scanned.token)
        break
      default:
        throw new CliArgError('UNKNOWN_ARG', `Unknown argument: ${arg}`)
    }
  }

  const resolvedCwd = path.resolve(baseCwd, cliCwd ?? '.')
  const dshHome =
    cliDshHome !== undefined
      ? resolveDshHome({ ...env, DSH_HOME: cliDshHome }, home)
      : resolveDshHome(env, home)
  const agentsHome = resolveAgentsHome(env, home)
  const { configDir, explicitOverride: explicitConfigDir } = resolveCliConfigDir(dshHome, env, home)
  const legacyPrefsCandidate = explicitConfigDir ? undefined : resolveLegacyPrefsPath(home)
  const settingsPath = path.join(configDir, 'settings.json')
  const dshBin = cliDshBin ?? env.DSH_CLI_DSH_BIN?.trim() ?? 'dsh'
  const cliSelectionOverride = buildSelectionOverride(
    { provider: cliProvider, model: cliModel, effort: cliEffort },
    env,
  )

  if (showHelp || showVersion) {
    const config = buildBaseLaunchConfig({
      resolvedCwd,
      dshBin,
      dshHome,
      agentsHome,
      configDir,
      settingsPath,
      ...(cliLanguage ? { language: cliLanguage } : {}),
      showHelp,
      showVersion,
    })
    return { config, cliSelectionOverride }
  }

  if (continueLatest && resumeSessionId !== undefined) {
    throw new CliArgError('CONFLICTING_ARGS', 'Cannot combine -c/--continue with -r/--resume')
  }

  const envStartupTimeout = env.DSH_CLI_STARTUP_TIMEOUT_MS?.trim()
  const startupTimeoutMs =
    cliStartupTimeoutMs ??
    (envStartupTimeout ? parsePositiveInt(envStartupTimeout, 'DSH_CLI_STARTUP_TIMEOUT_MS') : DEFAULT_STARTUP_TIMEOUT_MS)

  const envProvider = env.DSH_CLI_PROVIDER?.trim() || undefined
  const envModel = env.DSH_CLI_MODEL?.trim() || undefined
  const envEffort = env.DSH_CLI_EFFORT?.trim() || undefined
  const envApiKeyEnv = env.DSH_CLI_API_KEY_ENV?.trim() || undefined
  const envBaseUrl = env.DSH_CLI_BASE_URL?.trim() || undefined
  const envApi = env.DSH_CLI_API?.trim() || undefined
  const envModelsCsv = env.DSH_CLI_MODELS?.trim() || undefined
  const envInputCsv = env.DSH_CLI_INPUT?.trim() || undefined
  const envDefaultInputCsv = env.DSH_CLI_DEFAULT_INPUT?.trim() || undefined
  const envReasoningEffortsCsv = env.DSH_CLI_REASONING_EFFORTS?.trim() || undefined
  const envPermission = env.DSH_CLI_PERMISSION?.trim() || undefined
  const envForceCredentials = parseBoolEnv(env.DSH_CLI_ENV_CREDENTIALS)
  const envMultimodal = readMultimodalEnv(env)

  const loadedProject = wrapSettingsError(() => loadProjectConfig(resolvedCwd))
  const loadedUser = wrapSettingsError(() =>
    loadUserSettings(configDir, { legacyPrefsPath: legacyPrefsCandidate }),
  )

  const projectPrefs = loadedProject.settings.defaults ?? {}
  const userPrefs = loadedUser.settings.defaults ?? {}

  const providers: Record<string, SettingsProviderConfig> = {}
  const providerSources: Record<string, 'user' | 'project'> = {}
  for (const [id, spec] of Object.entries(loadedUser.settings.providers ?? {})) {
    providers[id] = spec
    providerSources[id] = 'user'
  }
  for (const [id, spec] of Object.entries(loadedProject.settings.providers ?? {})) {
    providers[id] = spec
    providerSources[id] = 'project'
  }

  // Priority: CLI > DSH_CLI_* env > project config > user settings > DSH default (undefined here)
  const provider = cliProvider ?? envProvider ?? projectPrefs.provider ?? userPrefs.provider
  const model = cliModel ?? envModel ?? projectPrefs.model ?? userPrefs.model
  const explicitEffort = cliEffort ?? envEffort
  const inheritedEffort = projectPrefs.effort ?? userPrefs.effort
  const permission = cliPermission ?? envPermission ?? projectPrefs.permission ?? userPrefs.permission
  const mode = projectPrefs.mode ?? userPrefs.mode

  const apiKeyEnv = cliApiKeyEnv ?? envApiKeyEnv
  const baseURL = cliBaseUrl ?? envBaseUrl
  const api = cliApi ?? envApi ?? 'openai-completions'
  const modelsCsv = cliModelsCsv ?? envModelsCsv
  const inputCsv = cliInputCsv ?? envInputCsv
  const defaultInputCsv = cliDefaultInputCsv ?? envDefaultInputCsv
  const parsedInput = inputCsv === undefined
    ? undefined
    : parseInputModalitiesCsv(inputCsv, cliInputCsv !== undefined ? '--input' : 'DSH_CLI_INPUT')
  const parsedDefaultInput = defaultInputCsv === undefined
    ? undefined
    : parseInputModalitiesCsv(defaultInputCsv, cliDefaultInputCsv !== undefined ? '--default-input' : 'DSH_CLI_DEFAULT_INPUT')
  const reasoningEffortsCsv = cliReasoningEffortsCsv ?? envReasoningEffortsCsv
  const multimodalValue = cliMultimodal ?? envMultimodal.value
  const multimodalSource = cliMultimodal !== undefined
    ? (cliMultimodal ? '--multimodal' : '--no-multimodal')
    : envMultimodal.source
  if (multimodalValue !== undefined && inputCsv !== undefined) {
    const inputSource = cliInputCsv !== undefined ? '--input' : 'DSH_CLI_INPUT'
    throw new CliArgError(
      'CONFLICTING_ARGS',
      `Cannot combine ${multimodalSource ?? 'multimodal'} with ${inputSource}; the boolean switch sets model input to text or text+image, while ${inputSource} is the advanced modality array`,
    )
  }

  if (cliNoReasoning && reasoningEffortsCsv !== undefined) {
    throw new CliArgError('CONFLICTING_ARGS', 'Cannot combine --no-reasoning with --reasoning-efforts')
  }
  if (cliNoReasoning && explicitEffort !== undefined) {
    throw new CliArgError('CONFLICTING_ARGS', 'Cannot combine --no-reasoning with -e/--effort or DSH_CLI_EFFORT')
  }

  let parsedEfforts: PiAiThinkingLevel[] | undefined
  if (reasoningEffortsCsv !== undefined) {
    parsedEfforts = parseThinkingLevelsCsv(reasoningEffortsCsv, '--reasoning-efforts')
    if (explicitEffort !== undefined && !parsedEfforts.includes(explicitEffort as PiAiThinkingLevel)) {
      throw new CliArgError(
        'CONFLICTING_ARGS',
        `Requested effort "${explicitEffort}" is not included in --reasoning-efforts (${parsedEfforts.join(', ')})`,
      )
    }
  }

  // Resolve effective effort without letting stale saved prefs break explicit custom route constraints.
  let effort: string | undefined
  if (cliNoReasoning) {
    effort = undefined
  } else if (explicitEffort !== undefined) {
    effort = explicitEffort
  } else if (parsedEfforts !== undefined) {
    effort =
      inheritedEffort !== undefined && parsedEfforts.includes(inheritedEffort as PiAiThinkingLevel)
        ? inheritedEffort
        : undefined
  } else {
    effort = inheritedEffort
  }

  const hasCustomRouteSignal = Boolean(apiKeyEnv || baseURL || cliApi || envApi)
  let customRoute: CustomRouteConfig | undefined
  if (hasCustomRouteSignal) {
    if (!provider || !model || !baseURL || !apiKeyEnv) {
      throw new CliArgError(
        'INCOMPLETE_CUSTOM_ROUTE',
        'Custom route requires --provider, --model, --base-url, and --api-key-env (or equivalent DSH_CLI_* env vars)',
      )
    }
    const modelList = [model]
    if (modelsCsv) {
      for (const extra of modelsCsv.split(',').map((s) => s.trim()).filter(Boolean)) {
        if (!modelList.includes(extra)) modelList.push(extra)
      }
    }

    let reasoningEfforts: PiAiThinkingLevel[] | false
    if (cliNoReasoning) {
      reasoningEfforts = false
    } else if (parsedEfforts) {
      reasoningEfforts = parsedEfforts
    } else {
      const defaults: PiAiThinkingLevel[] = ['low', 'medium', 'high']
      if (explicitEffort !== undefined) {
        if (!THINKING_LEVEL_SET.has(explicitEffort)) {
          throw new CliArgError(
            'INVALID_ARG',
            `Effort "${explicitEffort}" for custom pi-ai route must be one of: ${PI_AI_THINKING_LEVELS.join(', ')}`,
          )
        }
        const typedEffort = explicitEffort as PiAiThinkingLevel
        if (!defaults.includes(typedEffort)) defaults.push(typedEffort)
      } else if (effort !== undefined && !THINKING_LEVEL_SET.has(effort)) {
        effort = undefined
      } else if (effort !== undefined && !defaults.includes(effort as PiAiThinkingLevel)) {
        defaults.push(effort as PiAiThinkingLevel)
      }
      reasoningEfforts = defaults
    }

    customRoute = {
      provider,
      displayName: provider,
      apiKeyEnv,
      api,
      baseURL,
      models: modelList,
      ...(parsedInput !== undefined ? { input: parsedInput } : {}),
      ...(multimodalValue !== undefined ? { modelInputs: { [model]: modalitiesForMultimodal(multimodalValue) } } : {}),
      ...(parsedDefaultInput !== undefined ? { defaultInput: parsedDefaultInput } : {}),
      contextWindow: cliContextWindow,
      maxTokens: cliMaxTokens,
      reasoningEfforts,
    }
  } else if (parsedInput !== undefined || parsedDefaultInput !== undefined || multimodalValue !== undefined) {
    // CLI/env input overrides may target a persisted dsh-cli provider without
    // turning it into an ephemeral custom route; require that provider to exist.
    if (provider === undefined || providers[provider] === undefined) {
      throw new CliArgError(
        'INVALID_ARG',
        'Options --multimodal/--no-multimodal, --input, and --default-input require a custom route (--api-key-env and --base-url) or a provider configured in dsh-cli settings.json',
      )
    }
    const currentProvider = providers[provider]
    const nextProvider: SettingsProviderConfig = { ...currentProvider }
    if (parsedDefaultInput !== undefined) {
      delete nextProvider.multimodal
      nextProvider.defaultInput = parsedDefaultInput
    }
    if (parsedInput !== undefined) {
      if (currentProvider.models === undefined || currentProvider.models.length === 0) {
        throw new CliArgError(
          'INVALID_ARG',
          `Option --input requires provider "${provider}" to list models in settings.json; add models or use --default-input`,
        )
      }
      nextProvider.models = currentProvider.models.map((entry) => {
        if (typeof entry === 'string') return { id: entry, input: parsedInput }
        const { multimodal: _multimodal, ...rest } = entry
        return { ...rest, input: parsedInput }
      })
    }
    if (multimodalValue !== undefined) {
      if (model === undefined) {
        throw new CliArgError(
          'INVALID_ARG',
          `${multimodalSource ?? 'multimodal'} requires a model; pass -m/--model or save defaults.model`,
        )
      }
      if (currentProvider.models === undefined || currentProvider.models.length === 0) {
        throw new CliArgError(
          'INVALID_ARG',
          `${multimodalSource ?? 'multimodal'} requires provider "${provider}" to list models in settings.json; add models or use models[].multimodal`,
        )
      }
      const targetModel = model
      let matched = false
      nextProvider.models = currentProvider.models.map((entry) => {
        const id = typeof entry === 'string' ? entry : entry.id
        if (id !== targetModel) return entry
        matched = true
        const modalities = modalitiesForMultimodal(multimodalValue)
        if (typeof entry === 'string') return { id: entry, input: modalities }
        const { multimodal: _multimodal, ...rest } = entry
        return { ...rest, input: modalities }
      })
      if (!matched) {
        throw new CliArgError(
          'INVALID_ARG',
          `Model "${targetModel}" is not listed under provider "${provider}" in settings.json; add it or use --input/--default-input`,
        )
      }
    }
    providers[provider] = nextProvider
  }

  const hasCliOverride = Boolean(
    cliProvider ||
      cliModel ||
      cliEffort ||
      cliPermission ||
      cliApiKeyEnv ||
      cliBaseUrl ||
      cliApi ||
      cliModelsCsv ||
      cliMultimodal !== undefined ||
      cliInputCsv ||
      cliDefaultInputCsv ||
      cliReasoningEffortsCsv ||
      cliNoReasoning ||
      cliContextWindow !== undefined ||
      cliMaxTokens !== undefined ||
      cliEnvCredentials,
  )
  const hasEnvOverride = Boolean(
    envProvider ||
      envModel ||
      envEffort ||
      envPermission ||
      envApiKeyEnv ||
      envBaseUrl ||
      envApi ||
      envModelsCsv ||
      envMultimodal.value !== undefined ||
      envInputCsv ||
      envDefaultInputCsv ||
      envReasoningEffortsCsv ||
      envForceCredentials,
  )
  const ephemeral = hasCliOverride || hasEnvOverride
  // Persisted settings.json providers intentionally share ~/.dsh/.credentials.yaml;
  // only CLI/env custom routes or explicit --env-credentials isolate credentials to process.env.
  const useEphemeralCredentials = Boolean(customRoute || cliEnvCredentials || envForceCredentials)

  let routeSource = 'dsh default'
  if (hasCliOverride) {
    routeSource = customRoute ? `cli custom (${customRoute.provider})` : 'cli override'
  } else if (hasEnvOverride) {
    routeSource = customRoute ? `env custom (${customRoute.provider})` : 'env override'
  } else if (projectPrefs.provider || projectPrefs.model || projectPrefs.effort) {
    routeSource = `project ${loadedProject.label ?? '.dsh/cli.json'}`
  } else if (userPrefs.provider || userPrefs.model || userPrefs.effort) {
    routeSource = loadedUser.legacyFallbackPath ? 'user prefs (legacy)' : 'user settings'
  }

  const selection: ModelSelectionOverride = {}
  if (provider !== undefined) selection.provider = provider
  if (model !== undefined) selection.model = model
  if (effort !== undefined) selection.effort = effort

  let auxiliaryEnv: Record<string, string> | undefined
  let auxiliarySettings: AuxiliarySettings | undefined
  let auxiliaryInitialRows: Array<{ id: string; config: AuxiliaryRowConfig }> | undefined
  {
    auxiliaryEnv = {}
    for (const key of Object.values(AUXILIARY_ENV_KEYS)) {
      const trimmed = env[key]?.trim()
      if (trimmed) auxiliaryEnv[key] = trimmed
    }
    auxiliarySettings = loadedUser.settings.auxiliary
    auxiliaryInitialRows = planAuxiliaryRows({
      ...(auxiliarySettings !== undefined ? { settings: auxiliarySettings } : {}),
      env: auxiliaryEnv,
      userPatchRowIds: collectUserConfiguredAuxiliaryRowIds(dshHome),
    })
  }

  const config = buildBaseLaunchConfig({
    resolvedCwd,
    dshBin,
    dshHome,
    agentsHome,
    configDir,
    settingsPath,
    ...(loadedUser.legacyFallbackPath ? { legacyPrefsPath: loadedUser.legacyFallbackPath } : {}),
    ...(loadedProject.sourcePath ? { projectConfigPath: loadedProject.sourcePath } : {}),
    startupTimeoutMs,
    routeSource,
    ephemeral,
    useEphemeralCredentials,
    selection,
    providers,
    providerSources,
    customRoute,
    permission,
    ...(mode !== undefined ? { mode } : {}),
    continueLatest,
    resumeSessionId,
    worktreeName,
    ...(auxiliaryEnv !== undefined ? { auxiliaryEnv } : {}),
    ...(auxiliarySettings !== undefined ? { auxiliarySettings } : {}),
    ...(auxiliaryInitialRows !== undefined ? { auxiliaryInitialRows } : {}),
    ...(cliLanguage ? { language: cliLanguage } : {}),
    showHelp,
    showVersion,
  })
  return { config, cliSelectionOverride }
}
