/**
 * CLI argument parser, subcommand dispatcher (`dsc setting [section]`, `dsc language`,
 * `dsc login`, `dsc logout`, `dsc completion`, `dsc update`, `dsc about`),
 * 5-level priority resolver, and ephemeral preference guard.
 *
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
  type AuxiliarySettings,
  type CustomRouteConfig,
  type LaunchConfig,
  type ModelInputModality,
  type ModelSelectionOverride,
  type PiAiThinkingLevel,
  type SettingSection,
  type SettingsDefaults,
  type SettingsProviderConfig,
  type UpdateCommandOptions,
} from '../protocol/types.js'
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

const SETTING_SECTION_ALIASES: Record<string, SettingSection> = {
  provider: 'provider',
  providers: 'provider',
  default: 'default',
  defaults: 'default',
  mcp: 'mcp',
  path: 'path',
  paths: 'path',
}

export function readCliVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const pkgPath = path.resolve(here, '../../package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string }
  if (!pkg.version) {
    throw new Error(`Missing version in ${pkgPath}`)
  }
  return pkg.version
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

interface LocalizedHelpRow {
  label: string
  en: string
  zh: string
}

interface LocalizedHelpGroup {
  en: string
  zh: string
  rows: readonly LocalizedHelpRow[]
}

function pickText(locale: UiLocale, en: string, zh: string): string {
  return locale === 'zh' ? zh : en
}

function localizedRows(rows: readonly LocalizedHelpRow[], locale: UiLocale, indent = '  '): string[] {
  return formatHelpRows(
    rows.map((row) => ({ label: row.label, description: pickText(locale, row.en, row.zh) })),
    indent,
  )
}

const COMMON_COMMANDS: readonly LocalizedHelpRow[] = [
  { label: 'dsc', en: 'Start an interactive session', zh: '启动交互会话' },
  { label: 'dsc -c', en: 'Continue the latest session', zh: '继续最近一次会话' },
  { label: 'dsc setting [section]', en: 'Open the settings manager', zh: '打开设置面板' },
  { label: 'dsc login', en: 'Sign in to DeepSeek', zh: '登录 DeepSeek 账号' },
]

const OTHER_COMMAND_GROUPS: readonly LocalizedHelpGroup[] = [
  {
    en: 'Account',
    zh: '账号',
    rows: [
      { label: 'dsc logout', en: 'Sign out of DeepSeek', zh: '退出 DeepSeek 账号' },
    ],
  },
  {
    en: 'Settings',
    zh: '设置',
    rows: [
      { label: 'dsc setting provider', en: 'Manage model providers and credentials', zh: '管理模型服务商与凭据' },
      { label: 'dsc setting default', en: 'Set default model, effort, permission, and mode', zh: '设置默认模型、推理强度、权限与模式' },
      { label: 'dsc setting mcp', en: 'Inspect or restart MCP servers', zh: '查看或重启 MCP 服务' },
      { label: 'dsc setting path', en: 'Inspect config, MCP, and DSH paths', zh: '检查配置、MCP 与 DSH 路径' },
      { label: 'dsc language [mode]', en: 'Show or change the language (Auto/Chinese/English)', zh: '查看或切换界面语言（Auto/Chinese/English）' },
    ],
  },
  {
    en: 'Maintenance',
    zh: '维护',
    rows: [
      { label: 'dsc update [options]', en: 'Update dsh-cli from the latest release', zh: '更新 dsh-cli' },
      { label: 'dsc completion [shell]', en: 'Generate shell completion (zsh, bash, fish)', zh: '生成 Shell 补全脚本（zsh、bash、fish）' },
    ],
  },
  {
    en: 'Info',
    zh: '信息',
    rows: [
      { label: 'dsc about', en: 'Show version and about information', zh: '查看版本与关于信息' },
    ],
  },
]

const ROOT_OPTIONS: readonly LocalizedHelpRow[] = [
  { label: '--provider <id>', en: 'Provider ID for this run (default: saved)', zh: '本次运行的 Provider ID（默认：已保存）' },
  { label: '-m, --model <id>', en: 'Model ID for this run (default: saved)', zh: '本次运行的模型 ID（默认：已保存）' },
  { label: '-e, --effort <level>', en: 'Reasoning effort for this run (default: saved)', zh: '本次运行的推理强度（默认：已保存）' },
  { label: '--permission <preset>', en: 'Permission preset: read-only, workspace-write, auto, danger-full-access', zh: '权限预设：read-only、workspace-write、auto、danger-full-access' },
  { label: '--auto', en: 'Shorthand for --permission auto', zh: '--permission auto 的简写' },
  { label: '-c, --continue', en: 'Continue the latest session', zh: '继续最近一次会话' },
  { label: '-r, --resume <sessionId>', en: 'Resume a session by ID', zh: '按会话 ID 恢复会话' },
  { label: '--worktree [name]', en: 'Start in a new or existing Git worktree', zh: '在新建或已有 Git worktree 中启动' },
  { label: '--cwd <dir>', en: 'Working directory for session and project config (default: .)', zh: '会话工作目录及项目配置目录（默认：.）' },
  { label: '--language <mode>', en: 'Temporary language override: auto, chinese, english', zh: '临时覆盖语言：auto、chinese、english' },
  { label: '--dsh-bin <path>', en: 'Path to the dsh binary (default: dsh)', zh: 'dsh 可执行文件路径（默认：dsh）' },
  { label: '--dsh-home <path>', en: 'DSH data root for this run (default: DSH_HOME or ~/.dsh)', zh: '本次运行的 DSH 数据根目录（默认：DSH_HOME 或 ~/.dsh）' },
  { label: '--startup-timeout-ms <n>', en: 'Startup timeout in milliseconds (default: 25000)', zh: '启动超时毫秒数（默认：25000）' },
  { label: '--api-key-env <ENV_NAME>', en: 'Env var holding the API key for a custom route', zh: '自定义路由读取 API Key 的环境变量名' },
  { label: '--base-url <url>', en: 'Base URL for a custom route', zh: '自定义路由的基础 URL' },
  { label: '--api <protocol>', en: 'API protocol for a custom route (default: openai-completions)', zh: '自定义路由的 API 协议（默认：openai-completions）' },
  { label: '--models <csv>', en: 'Extra model IDs for a custom route', zh: '自定义路由的额外模型 ID' },
  { label: '--multimodal', en: 'Enable image input for the current model (text+image)', zh: '开启当前模型的图片输入（text+image）' },
  { label: '--no-multimodal', en: 'Disable image input for the current model (text only)', zh: '关闭当前模型的图片输入（仅 text）' },
  { label: '--input <csv>', en: 'Advanced: explicit input types for custom route models: text, image', zh: '高级用法：自定义路由模型的显式输入类型：text、image' },
  { label: '--default-input <csv>', en: 'Advanced: default input types when a model declares none: text, image', zh: '高级用法：模型未声明输入类型时的默认值：text、image' },
  { label: '--reasoning-efforts <csv>', en: 'Allowed reasoning levels: off, minimal, low, medium, high, xhigh, max', zh: '允许的推理档位：off、minimal、low、medium、high、xhigh、max' },
  { label: '--no-reasoning', en: 'Disable reasoning for a custom route', zh: '禁用自定义路由的推理能力' },
  { label: '--context-window <n>', en: 'Context window size for a custom route', zh: '自定义路由的上下文窗口大小' },
  { label: '--max-tokens <n>', en: 'Max output tokens for a custom route', zh: '自定义路由的最大输出 Token 数' },
  { label: '--env-credentials', en: 'Use environment credentials only (ignore ~/.dsh/.credentials.yaml)', zh: '仅使用环境变量凭据（忽略 ~/.dsh/.credentials.yaml）' },
  { label: '-v, --version', en: 'Print version and exit', zh: '显示版本号并退出' },
  { label: '-h, --help', en: 'Show help and exit', zh: '显示帮助信息并退出' },
]

const UPDATE_OPTIONS: readonly LocalizedHelpRow[] = [
  { label: '-y, --yes', en: 'Non-interactive mode; auto-confirm installing missing dsh', zh: '非交互模式，自动确认安装缺失的 dsh' },
  { label: '--upgrade-dsh', en: 'Switch an incompatible dsh to the recommended version', zh: 'dsh 不兼容时切换到推荐版本' },
  { label: '--skip-dsh', en: 'Skip dsh presence and version checks', zh: '跳过 dsh 检查与版本校验' },
  { label: '--nightly', en: 'Update to the latest main branch development build (cannot be combined with --ref)', zh: '更新到 main 分支最新开发版（不能与 --ref 同时使用）' },
  { label: '--ref <branch|tag>', en: 'Git tag or branch to update to (default: latest release tag)', zh: '更新的 Git 标签或分支（默认：最新正式 tag）' },
  { label: '--proxy <url>', en: 'Proxy URL for update downloads (http/https; overrides proxy env; falls back to direct on failure)', zh: '更新下载使用的代理地址（http/https，优先于代理环境变量，失败时回退直连）' },
  { label: '--dir <path>', en: 'Override install directory', zh: '指定安装目录' },
  { label: '--bin-dir <dir>', en: 'Override dsc symlink directory', zh: '指定 dsc 软链目录' },
  { label: '--repo <url>', en: 'Override Git repository URL', zh: '覆盖 Git 仓库地址' },
  { label: '--script-url <url>', en: 'Override online install.sh URL', zh: '覆盖在线安装脚本地址' },
  { label: '--force', en: 'Allow updating the managed install from a custom checkout', zh: '允许从非托管开发目录更新托管安装' },
  { label: '--language <mode>', en: 'Temporary language override: auto, chinese, english', zh: '临时覆盖语言：auto、chinese、english' },
  { label: '-h, --help', en: 'Show this help and exit', zh: '显示此帮助信息并退出' },
]

const SETTING_SECTION_ROWS: readonly LocalizedHelpRow[] = [
  { label: 'provider', en: 'Manage model providers and credentials', zh: '管理模型服务商与凭据' },
  { label: 'default', en: 'Set default model, effort, permission, and mode', zh: '设置默认模型、推理强度、权限与模式' },
  { label: 'mcp', en: 'Inspect and restart MCP servers', zh: '查看并重启 MCP 服务' },
  { label: 'path', en: 'Inspect config, MCP, and DSH paths', zh: '检查配置、MCP 与 DSH 路径' },
]

const COMMAND_COMMON_OPTIONS: readonly LocalizedHelpRow[] = [
  { label: '--cwd <dir>', en: 'Working directory for session and project config (default: .)', zh: '会话工作目录及项目配置目录（默认：.）' },
  { label: '--dsh-bin <path>', en: 'Path to the dsh binary (default: dsh)', zh: 'dsh 可执行文件路径（默认：dsh）' },
  { label: '--startup-timeout-ms <n>', en: 'Startup timeout in milliseconds (default: 25000)', zh: '启动超时毫秒数（默认：25000）' },
  { label: '--language <mode>', en: 'Temporary language override: auto, chinese, english', zh: '临时覆盖语言：auto、chinese、english' },
  { label: '-h, --help', en: 'Show this help and exit', zh: '显示此帮助信息并退出' },
]

export function formatHelpText(locale: UiLocale = detectTerminalLocale()): string {
  const version = readCliVersion()
  return [
    `dsc v${version} — ${pickText(locale, 'Minimalist terminal client for DeepSeek Harness', '面向 DeepSeek Harness 的极简终端客户端')}`,
    '',
    pickText(locale, 'Usage:', '用法:'),
    '  dsc [options]',
    '  dsc <command> [options]',
    '',
    pickText(locale, 'Examples:', '示例:'),
    '  dsc',
    '  dsc -c',
    '  dsc setting provider',
    '  dsc language chinese',
    '  dsc update --nightly',
    '',
    pickText(locale, 'Common Commands:', '常用命令:'),
    ...localizedRows(COMMON_COMMANDS, locale),
    '',
    pickText(locale, 'Other Commands:', '其它命令:'),
    ...OTHER_COMMAND_GROUPS.flatMap((group) => [
      `  ${pickText(locale, group.en, group.zh)}:`,
      ...localizedRows(group.rows, locale, '    '),
    ]),
    '',
    pickText(locale, 'Options:', '选项:'),
    ...localizedRows(ROOT_OPTIONS, locale),
  ].join('\n')
}

export function formatUpdateHelpText(locale: UiLocale = detectTerminalLocale()): string {
  const version = readCliVersion()
  return [
    locale === 'zh'
      ? `dsc update (v${version}) — 拉取在线安装脚本并更新 dsh-cli`
      : `dsc update (v${version}) — Fetch the latest installer and update dsh-cli`,
    '',
    pickText(locale, 'Usage:', '用法:'),
    '  dsc update [options]',
    '',
    pickText(locale, 'Examples:', '示例:'),
    '  dsc update',
    '  dsc update --yes --upgrade-dsh',
    '  dsc update --nightly --force',
    '',
    pickText(locale, 'Options:', '选项:'),
    ...localizedRows(UPDATE_OPTIONS, locale),
  ].join('\n')
}

export function formatSettingHelpText(locale: UiLocale = detectTerminalLocale()): string {
  const version = readCliVersion()
  return [
    locale === 'zh'
      ? `dsc setting (v${version}) — 打开设置面板`
      : `dsc setting (v${version}) — Open the settings manager`,
    '',
    pickText(locale, 'Usage:', '用法:'),
    '  dsc setting [section] [options]',
    '',
    pickText(locale, 'Examples:', '示例:'),
    '  dsc setting',
    '  dsc setting provider',
    '  dsc setting path',
    '',
    pickText(locale, 'Sections:', '分区:'),
    ...localizedRows(SETTING_SECTION_ROWS, locale),
    '',
    pickText(locale, 'Options:', '选项:'),
    ...localizedRows(COMMAND_COMMON_OPTIONS, locale),
  ].join('\n')
}

export function formatAuthHelpText(command: 'login' | 'logout', locale: UiLocale = detectTerminalLocale()): string {
  const version = readCliVersion()
  const title = command === 'login'
    ? pickText(locale, `dsc login (v${version}) — Sign in to DeepSeek`, `dsc login (v${version}) — 登录 DeepSeek 账号`)
    : pickText(locale, `dsc logout (v${version}) — Sign out of DeepSeek`, `dsc logout (v${version}) — 退出 DeepSeek 账号`)
  return [
    title,
    '',
    pickText(locale, 'Usage:', '用法:'),
    `  dsc ${command} [options]`,
    '',
    pickText(locale, 'Examples:', '示例:'),
    `  dsc ${command}`,
    '',
    pickText(locale, 'Options:', '选项:'),
    ...localizedRows(COMMAND_COMMON_OPTIONS, locale),
  ].join('\n')
}

export function formatAboutHelpText(locale: UiLocale = detectTerminalLocale()): string {
  const version = readCliVersion()
  return [
    locale === 'zh'
      ? `dsc about (v${version}) — 查看版本与关于信息`
      : `dsc about (v${version}) — Show version and about information`,
    '',
    pickText(locale, 'Usage:', '用法:'),
    '  dsc about [options]',
    '',
    pickText(locale, 'Examples:', '示例:'),
    '  dsc about',
    '',
    pickText(locale, 'Options:', '选项:'),
    ...localizedRows([
      { label: '--dsh-bin <path>', en: 'Path to the dsh binary (default: dsh)', zh: 'dsh 可执行文件路径（默认：dsh）' },
      { label: '--language <mode>', en: 'Temporary language override: auto, chinese, english', zh: '临时覆盖语言：auto、chinese、english' },
      { label: '-h, --help', en: 'Show this help and exit', zh: '显示此帮助信息并退出' },
    ], locale),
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
        `Invalid input modality \"${item}\" in ${sourceLabel}; allowed: text, image`,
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

export function parseCliArgs(argv: readonly string[], options: ParseArgsOptions = {}): LaunchConfig {
  const env = options.env ?? process.env
  const home = options.homedir ?? os.homedir()
  const baseCwd = options.cwd ?? process.cwd()

  let showHelp = false
  let showVersion = false
  let settingCommand: { section: SettingSection } | undefined
  let authCommand: 'login' | 'logout' | undefined
  let languageCommand: { preference?: LanguagePreference } | undefined
  let cliLanguage: LanguagePreference | undefined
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

  const parseLanguageOption = (raw: string): LanguagePreference => {
    const parsed = parseLanguagePreference(raw)
    if (!parsed) {
      throw new CliArgError(
        'INVALID_ARG',
        `Unsupported language "${raw}"; expected one of: auto, chinese, english`,
      )
    }
    return parsed
  }

  let parseArgv = argv
  while (parseArgv[0] === '--language') {
    const val = parseArgv[1]
    if (val === undefined || val.startsWith('-')) {
      throw new CliArgError('MISSING_VALUE', 'Option --language requires a value')
    }
    cliLanguage = parseLanguageOption(val)
    parseArgv = parseArgv.slice(2)
  }

  const takeSubValue = (idx: number, flag: string): string => {
    const val = parseArgv[idx + 1]
    if (val === undefined || val.startsWith('-')) {
      throw new CliArgError('MISSING_VALUE', `Option ${flag} requires a value`)
    }
    return val
  }

  let startIdx = 0
  const firstArg = parseArgv[0]
  if (firstArg === 'about') {
    let aboutHelp = false
    let aboutDshBin: string | undefined
    for (let i = 1; i < parseArgv.length; i += 1) {
      const arg = parseArgv[i]!
      if (arg === '-h' || arg === '--help') {
        aboutHelp = true
      } else if (arg === '--dsh-bin') {
        aboutDshBin = takeSubValue(i, arg)
        i += 1
      } else if (arg === '--language') {
        cliLanguage = parseLanguageOption(takeSubValue(i, arg))
        i += 1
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
      aboutCommand: true,
      ...(cliLanguage ? { language: cliLanguage } : {}),
      showHelp: aboutHelp,
      showVersion: false,
    }
  }
  if (firstArg === 'completion') {
    let completionHelp = false
    let shell: 'zsh' | 'bash' | 'fish' | undefined
    for (let i = 1; i < parseArgv.length; i += 1) {
      const arg = parseArgv[i]!
      if (arg === '-h' || arg === '--help') {
        completionHelp = true
      } else if (arg === '--language') {
        cliLanguage = parseLanguageOption(takeSubValue(i, arg))
        i += 1
      } else if (!arg.startsWith('-') && shell === undefined) {
        const norm = arg.trim().toLowerCase()
        if (norm !== 'zsh' && norm !== 'bash' && norm !== 'fish') {
          throw new CliArgError(
            'INVALID_ARG',
            `Unsupported completion shell "${arg}"; expected one of: zsh, bash, fish`,
          )
        }
        shell = norm
      } else {
        throw new CliArgError('UNKNOWN_ARG', `Unknown argument for completion: ${arg}`)
      }
    }
    const resolvedCwd = path.resolve(baseCwd, '.')
    const dshHome = resolveDshHome(env, home)
    const agentsHome = resolveAgentsHome(env, home)
    const { configDir } = resolveCliConfigDir(dshHome, env, home)
    const settingsPath = path.join(configDir, 'settings.json')
    const dshBin = env.DSH_CLI_DSH_BIN?.trim() ?? 'dsh'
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
      completionCommand: { ...(shell !== undefined ? { shell } : {}) },
      ...(cliLanguage ? { language: cliLanguage } : {}),
      showHelp: completionHelp,
      showVersion: false,
    }
  }
  if (firstArg === 'update') {
    const updateOpts: UpdateCommandOptions = {}
    let updateHelp = false
    let updateRefGiven = false
    for (let i = 1; i < parseArgv.length; i += 1) {
      const arg = parseArgv[i]!
      if (arg === '-h' || arg === '--help') {
        updateHelp = true
      } else if (arg === '-y' || arg === '--yes') {
        updateOpts.yes = true
      } else if (arg === '--upgrade-dsh') {
        updateOpts.upgradeDsh = true
      } else if (arg === '--skip-dsh') {
        updateOpts.skipDsh = true
      } else if (arg === '--force') {
        updateOpts.force = true
      } else if (arg === '--nightly') {
        updateOpts.nightly = true
      } else if (arg === '--ref') {
        updateOpts.ref = takeSubValue(i, arg)
        updateRefGiven = true
        i += 1
      } else if (arg === '--proxy') {
        const rawProxy = takeSubValue(i, arg)
        const normalized = normalizeProxyUrl(rawProxy)
        if (!normalized) {
          throw new CliArgError(
            'INVALID_ARG',
            'Invalid proxy URL for --proxy; expected an http:// or https:// URL',
          )
        }
        updateOpts.proxy = normalized
        i += 1
      } else if (arg === '--dir') {
        updateOpts.dir = takeSubValue(i, arg)
        i += 1
      } else if (arg === '--bin-dir') {
        updateOpts.binDir = takeSubValue(i, arg)
        i += 1
      } else if (arg === '--repo') {
        updateOpts.repo = takeSubValue(i, arg)
        i += 1
      } else if (arg === '--script-url') {
        updateOpts.scriptUrl = takeSubValue(i, arg)
        i += 1
      } else if (arg === '--language') {
        cliLanguage = parseLanguageOption(takeSubValue(i, arg))
        i += 1
      } else {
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
      updateCommand: updateOpts,
      ...(cliLanguage ? { language: cliLanguage } : {}),
      showHelp: updateHelp,
      showVersion: false,
    }
  }
  if (firstArg === 'language') {
    let languageHelp = false
    let preference: LanguagePreference | undefined
    for (let i = 1; i < parseArgv.length; i += 1) {
      const arg = parseArgv[i]!
      if (arg === '-h' || arg === '--help') {
        languageHelp = true
      } else if (arg === '--language') {
        cliLanguage = parseLanguageOption(takeSubValue(i, arg))
        i += 1
      } else if (!arg.startsWith('-') && preference === undefined) {
        preference = parseLanguageOption(arg)
      } else {
        throw new CliArgError('UNKNOWN_ARG', `Unknown argument for language: ${arg}`)
      }
    }
    const resolvedCwd = path.resolve(baseCwd, '.')
    const dshHome = resolveDshHome(env, home)
    const agentsHome = resolveAgentsHome(env, home)
    const { configDir } = resolveCliConfigDir(dshHome, env, home)
    const settingsPath = path.join(configDir, 'settings.json')
    const dshBin = env.DSH_CLI_DSH_BIN?.trim() ?? 'dsh'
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
      languageCommand: { ...(preference !== undefined ? { preference } : {}) },
      ...(cliLanguage ? { language: cliLanguage } : {}),
      showHelp: languageHelp,
      showVersion: false,
    }
  }
  if (firstArg === 'login' || firstArg === 'logout' || firstArg === 'setting' || firstArg === 'settings') {
    if (firstArg === 'login' || firstArg === 'logout') {
      authCommand = firstArg
      startIdx = 1
    } else {
      startIdx = 1
      let section: SettingSection = 'home'
      const secondArg = parseArgv[1]
      if (secondArg !== undefined && !secondArg.startsWith('-')) {
        const normalized = SETTING_SECTION_ALIASES[secondArg.toLowerCase()]
        if (!normalized) {
          throw new CliArgError(
            'UNKNOWN_SETTING_SECTION',
            `Unknown setting section "${secondArg}"; expected one of: provider, default, mcp, path`,
          )
        }
        section = normalized
        startIdx = 2
      }
      settingCommand = { section }
    }

    for (let i = startIdx; i < parseArgv.length; i += 1) {
      const arg = parseArgv[i]!
      if (arg === '-h' || arg === '--help') {
        showHelp = true
      } else if (arg === '-v' || arg === '--version') {
        showVersion = true
      } else if (arg === '--cwd') {
        cliCwd = takeSubValue(i, arg)
        i += 1
      } else if (arg === '--dsh-bin') {
        cliDshBin = takeSubValue(i, arg)
        i += 1
      } else if (arg === '--language') {
        cliLanguage = parseLanguageOption(takeSubValue(i, arg))
        i += 1
      } else if (arg === '--startup-timeout-ms') {
        cliStartupTimeoutMs = parsePositiveInt(takeSubValue(i, arg), arg)
        i += 1
      } else {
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
        ...(settingCommand ? { settingCommand } : {}),
        ...(authCommand ? { authCommand } : {}),
        ...(cliLanguage ? { language: cliLanguage } : {}),
        showHelp,
        showVersion,
      }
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

    return {
      resolvedCwd,
      dshBin,
      dshHome,
      agentsHome,
      configDir,
      settingsPath,
      ...(legacyPrefsPath ? { legacyPrefsPath } : {}),
      ...(projectConfigPath ? { projectConfigPath } : {}),
      startupTimeoutMs,
      routeSource: 'dsh default',
      ephemeral: false,
      useEphemeralCredentials: false,
      selection: {},
      providers,
      providerSources,
      continueLatest: false,
      ...(settingCommand ? { settingCommand } : {}),
      ...(authCommand ? { authCommand } : {}),
      ...(cliLanguage ? { language: cliLanguage } : {}),
      showHelp: false,
      showVersion: false,
    }
  }

  for (let i = startIdx; i < parseArgv.length; i += 1) {
    const arg = parseArgv[i]!
    if (arg === '-h' || arg === '--help') {
      showHelp = true
    } else if (arg === '-v' || arg === '--version') {
      showVersion = true
    } else if (arg === '--provider') {
      cliProvider = takeSubValue(i, arg)
      i += 1
    } else if (arg === '-m' || arg === '--model') {
      cliModel = takeSubValue(i, arg)
      i += 1
    } else if (arg === '-e' || arg === '--effort') {
      cliEffort = takeSubValue(i, arg)
      i += 1
    } else if (arg === '--api-key-env') {
      cliApiKeyEnv = takeSubValue(i, arg)
      i += 1
    } else if (arg === '--base-url') {
      cliBaseUrl = takeSubValue(i, arg)
      i += 1
    } else if (arg === '--api') {
      cliApi = takeSubValue(i, arg)
      i += 1
    } else if (arg === '--models') {
      cliModelsCsv = takeSubValue(i, arg)
      i += 1
    } else if (arg === '--multimodal' || arg === '--no-multimodal' || arg.startsWith('--multimodal=')) {
      const next = arg === '--multimodal'
        ? true
        : arg === '--no-multimodal'
          ? false
          : parseStrictBoolValue(arg.slice('--multimodal='.length), '--multimodal')
      if (cliMultimodal !== undefined && cliMultimodal !== next) {
        throw new CliArgError('CONFLICTING_ARGS', 'Cannot combine conflicting --multimodal / --no-multimodal values')
      }
      cliMultimodal = next
    } else if (arg === '--input') {
      cliInputCsv = takeSubValue(i, arg)
      i += 1
    } else if (arg === '--default-input') {
      cliDefaultInputCsv = takeSubValue(i, arg)
      i += 1
    } else if (arg === '--reasoning-efforts') {
      cliReasoningEffortsCsv = takeSubValue(i, arg)
      i += 1
    } else if (arg === '--no-reasoning') {
      cliNoReasoning = true
    } else if (arg === '--context-window') {
      cliContextWindow = parsePositiveInt(takeSubValue(i, arg), arg)
      i += 1
    } else if (arg === '--max-tokens') {
      cliMaxTokens = parsePositiveInt(takeSubValue(i, arg), arg)
      i += 1
    } else if (arg === '--env-credentials') {
      cliEnvCredentials = true
    } else if (arg === '--permission') {
      cliPermission = takeSubValue(i, arg)
      i += 1
    } else if (arg === '--auto') {
      cliPermission = 'auto'
    } else if (arg === '-c' || arg === '--continue') {
      continueLatest = true
    } else if (arg === '-r' || arg === '--resume') {
      const next = parseArgv[i + 1]
      if (next === undefined || next.startsWith('-')) {
        throw new CliArgError(
          'MISSING_SESSION_ID',
          'Option -r/--resume requires <sessionId> (use -c to continue latest session, or /resume inside dsc)',
        )
      }
      resumeSessionId = next
      i += 1
    } else if (arg === '--worktree') {
      const next = parseArgv[i + 1]
      if (next !== undefined && !next.startsWith('-')) {
        worktreeName = next
        i += 1
      } else {
        worktreeName = true
      }
    } else if (arg === '--cwd') {
      cliCwd = takeSubValue(i, arg)
      i += 1
    } else if (arg === '--dsh-bin') {
      cliDshBin = takeSubValue(i, arg)
      i += 1
    } else if (arg === '--language') {
      cliLanguage = parseLanguageOption(takeSubValue(i, arg))
      i += 1
    } else if (arg === '--dsh-home') {
      const value = takeSubValue(i, arg).trim()
      if (value.length === 0) {
        throw new CliArgError('MISSING_VALUE', 'Option --dsh-home requires a non-empty value')
      }
      cliDshHome = value
      i += 1
    } else if (arg === '--startup-timeout-ms') {
      cliStartupTimeoutMs = parsePositiveInt(takeSubValue(i, arg), arg)
      i += 1
    } else {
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

  if (showHelp || showVersion) {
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
      ...(settingCommand ? { settingCommand } : {}),
      ...(authCommand ? { authCommand } : {}),
      ...(cliLanguage ? { language: cliLanguage } : {}),
      showHelp,
      showVersion,
    }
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
          `Option --input requires provider \"${provider}\" to list models in settings.json; add models or use --default-input`,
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
          `${multimodalSource ?? 'multimodal'} requires provider \"${provider}\" to list models in settings.json; add models or use models[].multimodal`,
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
          `Model \"${targetModel}\" is not listed under provider \"${provider}\" in settings.json; add it or use --input/--default-input`,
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

  const isChatBranch = !settingCommand && !authCommand
  let auxiliaryEnv: Record<string, string> | undefined
  let auxiliarySettings: AuxiliarySettings | undefined
  let auxiliaryInitialRows: Array<{ id: string; config: AuxiliaryRowConfig }> | undefined
  if (isChatBranch) {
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

  return {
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
    ...(settingCommand ? { settingCommand } : {}),
    ...(authCommand ? { authCommand } : {}),
    ...(auxiliaryEnv !== undefined ? { auxiliaryEnv } : {}),
    ...(auxiliarySettings !== undefined ? { auxiliarySettings } : {}),
    ...(auxiliaryInitialRows !== undefined ? { auxiliaryInitialRows } : {}),
    ...(cliLanguage ? { language: cliLanguage } : {}),
    showHelp,
    showVersion,
  }
}
