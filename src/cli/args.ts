/**
 * CLI argument parser, subcommand dispatcher (`dsc setting [section]`, `dsc login`, `dsc logout`, `dsc completion`),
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
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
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

export function formatHelpText(locale: UiLocale = detectTerminalLocale()): string {
  const version = readCliVersion()
  if (locale === 'zh') {
    return [
      `dsc v${version} — 面向 DeepSeek Harness 的极简终端客户端`,
      '',
      '用法:',
      '  dsc [options]                   启动交互会话',
      '  dsc login                       登录 DeepSeek 账号（自动拉起浏览器授权）',
      '  dsc logout                      退出 DeepSeek 账号登录',
      '  dsc setting [section] [options] 打开独立 Inline TUI 设置面板',
      '  dsc update [options]            拉取在线最新 install.sh 并更新 dsh-cli',
      '  dsc completion [zsh|bash|fish]  生成 Shell Tab 补全脚本',
      '  dsc about                       显示关于页面与版本信息',
      '',
      '设置分区:',
      '  provider                        管理模型提供商与 DSH 凭据 (~/.dsh/.credentials.yaml)',
      '  default                         配置默认模型、推理强度、权限预设与模式',
      '  mcp                             查看生效的 MCP 服务、来源层并重启',
      '  path                            检查配置、MCP 与 DSH 路径优先级及命中状态',
      '',
      '选项:',
      '  --provider <id>                 指定本次运行的 Provider ID（临时覆盖）',
      '  -m, --model <id>                指定本次运行的模型 ID（临时覆盖）',
      '  -e, --effort <level>            指定本次运行的推理强度（临时覆盖）',
      '  --api-key-env <ENV_NAME>        自定义 pi-ai 路由读取密钥的环境变量名',
      '  --base-url <url>                自定义 pi-ai 路由的基础 URL',
      '  --api <protocol>                自定义路由 API 协议（默认: openai-completions）',
      '  --models <csv>                  自定义路由额外可选模型 ID（逗号分隔）',
      '  --input <csv>                   自定义路由模型的输入能力（text,image；覆盖目录声明）',
      '  --default-input <csv>           自定义路由默认输入能力（模型无 input 且未命中目录时生效）',
      '  --reasoning-efforts <csv>       允许的 pi-ai 推理档位（off,minimal,low,medium,high,xhigh,max）',
      '  --no-reasoning                  禁用自定义路由的推理能力',
      '  --context-window <n>            自定义路由上下文窗口大小',
      '  --max-tokens <n>                自定义路由最大输出 Token 数',
      '  --env-credentials               强制使用进程环境变量凭据（忽略 ~/.dsh/.credentials.yaml）',
      '  --permission <preset>           权限预设（read-only|workspace-write|auto|danger-full-access）',
      '  --auto                          --permission auto 的简写',
      '  -c, --continue                  继续最近一次历史会话（无历史则新建）',
      '  -r, --resume <sessionId>        按会话 ID 恢复指定历史会话',
      '  --worktree [name]               启动时新建或进入 Git worktree',
      '  --cwd <dir>                     会话工作目录及项目配置/MCP 发现目录',
      '  --dsh-bin <path>                dsh 可执行文件路径（默认: dsh）',
      '  --dsh-home <path>               本次运行的 DSH 数据根目录（默认: DSH_HOME 或 ~/.dsh）',
      '  --startup-timeout-ms <n>        启动总超时毫秒数（默认: 25000）',
      '  -v, --version                   显示版本号并退出',
      '  -h, --help                      显示帮助信息并退出',
    ].join('\n')
  }
  return [
    `dsc v${version} — Minimalist CLI for DeepSeek Harness`,
    '',
    'Usage:',
    '  dsc [options]                   Start interactive session',
    '  dsc login                       Sign in to DeepSeek account (opens browser)',
    '  dsc logout                      Sign out of DeepSeek account',
    '  dsc setting [section] [options] Open inline TUI settings manager',
    '  dsc update [options]            Fetch latest online install.sh and update dsh-cli',
    '  dsc completion [zsh|bash|fish]  Generate shell Tab completion script',
    '  dsc about                       Show about screen and version info',
    '',
    'Setting Sections:',
    '  provider                        Manage providers & DSH credentials (~/.dsh/.credentials.yaml)',
    '  default                         Configure default model, effort, permission & mode',
    '  mcp                             Inspect active MCP servers, sources & restart',
    '  path                            Inspect resolved config/MCP/DSH paths & precedence',
    '',
    'Options:',
    '  --provider <id>                 Provider id for this run (ephemeral)',
    '  -m, --model <id>                Model id for this run (ephemeral)',
    '  -e, --effort <level>            Reasoning effort for this run (ephemeral)',
    '  --api-key-env <ENV_NAME>        Env var holding API key for custom pi-ai route',
    '  --base-url <url>                Base URL for custom pi-ai route',
    '  --api <protocol>                API protocol (default: openai-completions)',
    '  --models <csv>                  Extra model ids for custom pi-ai route',
    '  --input <csv>                   Input modalities for custom route models (text,image; overrides catalog)',
    '  --default-input <csv>           Default input modalities for custom route when neither input nor catalog applies',
    '  --reasoning-efforts <csv>       Allowed pi-ai thinking levels (off,minimal,low,medium,high,xhigh,max)',
    '  --no-reasoning                  Disable reasoning for custom pi-ai route',
    '  --context-window <n>            Context window size for custom pi-ai route',
    '  --max-tokens <n>                Max output tokens for custom pi-ai route',
    '  --env-credentials               Force process env credentials (ignore ~/.dsh/.credentials.yaml)',
    '  --permission <preset>           Permission preset (read-only|workspace-write|auto|danger-full-access)',
    '  --auto                          Shorthand for --permission auto',
    '  -c, --continue                  Continue most recent session (or start new if none)',
    '  -r, --resume <sessionId>        Resume specific session by id',
    '  --worktree [name]               Create or enter git worktree on startup',
    '  --cwd <dir>                     Working directory for session & project config/MCP discovery',
    '  --dsh-bin <path>                Path to dsh binary (default: dsh)',
    '  --dsh-home <path>               DSH data root for this run (default: DSH_HOME or ~/.dsh)',
    '  --startup-timeout-ms <n>        Total startup timeout in ms (default: 25000)',
    '  -v, --version                   Print version and exit',
    '  -h, --help                      Print help and exit',
  ].join('\n')
}

export function formatUpdateHelpText(locale: UiLocale = detectTerminalLocale()): string {
  const version = readCliVersion()
  if (locale === 'zh') {
    return [
      `dsc update (v${version}) — 拉取在线最新 install.sh 并更新 dsh-cli`,
      '',
      '用法:',
      '  dsc update [options]',
      '',
      '选项:',
      '  -y, --yes                       非交互模式，自动确认安装缺失的 dsh',
      '  --upgrade-dsh                   当检测到不兼容的 dsh 时切换至推荐版本',
      '  --skip-dsh                      跳过 dsh 检查与版本校验',
      '  --ref <branch|tag>              指定更新的 Git 标签或分支（默认: 最新正式 tag；--ref main 为开发版）',
      '  --dir <path>                    指定安装目录',
      '  --bin-dir <dir>                 指定 dsc 软链目录',
      '  --repo <url>                    覆盖 Git 仓库地址',
      '  --script-url <url>              覆盖在线 install.sh 下载地址',
      '  --force                         允许从非托管开发目录触发托管目录更新',
      '  -h, --help                      显示此帮助信息',
    ].join('\n')
  }
  return [
    `dsc update (v${version}) — Fetch latest online install.sh and update dsh-cli`,
    '',
    'Usage:',
    '  dsc update [options]',
    '',
    'Options:',
    '  -y, --yes                       Non-interactive mode; auto-confirm installing missing dsh',
    '  --upgrade-dsh                   Switch incompatible dsh to recommended version',
    '  --skip-dsh                      Skip dsh presence and version checks',
    '  --ref <branch|tag>              Git tag or branch to update to (default: latest release tag; --ref main for dev)',
    '  --dir <path>                    Override install directory',
    '  --bin-dir <dir>                 Override dsc symlink directory',
    '  --repo <url>                    Override Git repository URL',
    '  --script-url <url>              Override online install.sh URL',
    '  --force                         Allow updating managed directory from a custom checkout',
    '  -h, --help                      Show this help message',
  ].join('\n')
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false
  const norm = raw.trim().toLowerCase()
  return norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on'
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
  let cliProvider: string | undefined
  let cliModel: string | undefined
  let cliEffort: string | undefined
  let cliApiKeyEnv: string | undefined
  let cliBaseUrl: string | undefined
  let cliApi: string | undefined
  let cliModelsCsv: string | undefined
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

  const takeValue = (idx: number, flag: string): string => {
    const val = argv[idx + 1]
    if (val === undefined || val.startsWith('-')) {
      throw new CliArgError('MISSING_VALUE', `Option ${flag} requires a value`)
    }
    return val
  }

  let startIdx = 0
  const firstArg = argv[0]
  if (firstArg === 'about') {
    let aboutHelp = false
    let aboutDshBin: string | undefined
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i]!
      if (arg === '-h' || arg === '--help') {
        aboutHelp = true
      } else if (arg === '--dsh-bin') {
        aboutDshBin = takeValue(i, arg)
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
      showHelp: aboutHelp,
      showVersion: false,
    }
  }
  if (firstArg === 'completion') {
    let completionHelp = false
    let shell: 'zsh' | 'bash' | 'fish' | undefined
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i]!
      if (arg === '-h' || arg === '--help') {
        completionHelp = true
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
      showHelp: completionHelp,
      showVersion: false,
    }
  }
  if (firstArg === 'update') {
    const updateOpts: UpdateCommandOptions = {}
    let updateHelp = false
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i]!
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
      } else if (arg === '--ref') {
        updateOpts.ref = takeValue(i, arg)
        i += 1
      } else if (arg === '--dir') {
        updateOpts.dir = takeValue(i, arg)
        i += 1
      } else if (arg === '--bin-dir') {
        updateOpts.binDir = takeValue(i, arg)
        i += 1
      } else if (arg === '--repo') {
        updateOpts.repo = takeValue(i, arg)
        i += 1
      } else if (arg === '--script-url') {
        updateOpts.scriptUrl = takeValue(i, arg)
        i += 1
      } else {
        throw new CliArgError('UNKNOWN_ARG', `Unknown argument for update: ${arg}`)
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
      updateCommand: updateOpts,
      showHelp: updateHelp,
      showVersion: false,
    }
  }
  if (firstArg === 'login' || firstArg === 'logout') {
    authCommand = firstArg
    startIdx = 1
  } else if (firstArg === 'setting' || firstArg === 'settings') {
    startIdx = 1
    let section: SettingSection = 'home'
    const secondArg = argv[1]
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

  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '-h' || arg === '--help') {
      showHelp = true
    } else if (arg === '-v' || arg === '--version') {
      showVersion = true
    } else if (arg === '--provider') {
      cliProvider = takeValue(i, arg)
      i += 1
    } else if (arg === '-m' || arg === '--model') {
      cliModel = takeValue(i, arg)
      i += 1
    } else if (arg === '-e' || arg === '--effort') {
      cliEffort = takeValue(i, arg)
      i += 1
    } else if (arg === '--api-key-env') {
      cliApiKeyEnv = takeValue(i, arg)
      i += 1
    } else if (arg === '--base-url') {
      cliBaseUrl = takeValue(i, arg)
      i += 1
    } else if (arg === '--api') {
      cliApi = takeValue(i, arg)
      i += 1
    } else if (arg === '--models') {
      cliModelsCsv = takeValue(i, arg)
      i += 1
    } else if (arg === '--input') {
      cliInputCsv = takeValue(i, arg)
      i += 1
    } else if (arg === '--default-input') {
      cliDefaultInputCsv = takeValue(i, arg)
      i += 1
    } else if (arg === '--reasoning-efforts') {
      cliReasoningEffortsCsv = takeValue(i, arg)
      i += 1
    } else if (arg === '--no-reasoning') {
      cliNoReasoning = true
    } else if (arg === '--context-window') {
      cliContextWindow = parsePositiveInt(takeValue(i, arg), arg)
      i += 1
    } else if (arg === '--max-tokens') {
      cliMaxTokens = parsePositiveInt(takeValue(i, arg), arg)
      i += 1
    } else if (arg === '--env-credentials') {
      cliEnvCredentials = true
    } else if (arg === '--permission') {
      cliPermission = takeValue(i, arg)
      i += 1
    } else if (arg === '--auto') {
      cliPermission = 'auto'
    } else if (arg === '-c' || arg === '--continue') {
      continueLatest = true
    } else if (arg === '-r' || arg === '--resume') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('-')) {
        throw new CliArgError(
          'MISSING_SESSION_ID',
          'Option -r/--resume requires <sessionId> (use -c to continue latest session, or /resume inside dsc)',
        )
      }
      resumeSessionId = next
      i += 1
    } else if (arg === '--worktree') {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('-')) {
        worktreeName = next
        i += 1
      } else {
        worktreeName = true
      }
    } else if (arg === '--cwd') {
      cliCwd = takeValue(i, arg)
      i += 1
    } else if (arg === '--dsh-bin') {
      cliDshBin = takeValue(i, arg)
      i += 1
    } else if (arg === '--dsh-home') {
      if (settingCommand || authCommand) {
        throw new CliArgError('UNKNOWN_ARG', `Unknown argument: ${arg}`)
      }
      const value = takeValue(i, arg).trim()
      if (value.length === 0) {
        throw new CliArgError('MISSING_VALUE', 'Option --dsh-home requires a non-empty value')
      }
      cliDshHome = value
      i += 1
    } else if (arg === '--startup-timeout-ms') {
      cliStartupTimeoutMs = parsePositiveInt(takeValue(i, arg), arg)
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
      ...(parsedDefaultInput !== undefined ? { defaultInput: parsedDefaultInput } : {}),
      contextWindow: cliContextWindow,
      maxTokens: cliMaxTokens,
      reasoningEfforts,
    }
  } else if (parsedInput !== undefined || parsedDefaultInput !== undefined) {
    // CLI/env input overrides may target a persisted dsh-cli provider without
    // turning it into an ephemeral custom route; require that provider to exist.
    if (provider === undefined || providers[provider] === undefined) {
      throw new CliArgError(
        'INVALID_ARG',
        'Options --input/--default-input require a custom route (--api-key-env and --base-url) or a provider configured in dsh-cli settings.json',
      )
    }
    const currentProvider = providers[provider]
    const nextProvider: SettingsProviderConfig = { ...currentProvider }
    if (parsedDefaultInput !== undefined) nextProvider.defaultInput = parsedDefaultInput
    if (parsedInput !== undefined) {
      if (currentProvider.models === undefined || currentProvider.models.length === 0) {
        throw new CliArgError(
          'INVALID_ARG',
          `Option --input requires provider \"${provider}\" to list models in settings.json; add models or use --default-input`,
        )
      }
      nextProvider.models = currentProvider.models.map((entry) =>
        typeof entry === 'string' ? { id: entry, input: parsedInput } : { ...entry, input: parsedInput },
      )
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
    showHelp,
    showVersion,
  }
}
