/**
 * CLI argument parser, 5-level priority resolver, and ephemeral preference guard.
 * Priority: CLI args > DSH_CLI_* env > project config (.dsh-cli.json) > user prefs > DSH default.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PI_AI_THINKING_LEVELS,
  type CustomRouteConfig,
  type LaunchConfig,
  type ModelSelectionOverride,
  type PiAiThinkingLevel,
} from '../protocol/types.js'

export class CliArgError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'CliArgError'
    this.code = code
  }
}

export interface StoredUserPrefs {
  provider?: string
  model?: string
  effort?: string
  permission?: string
}

export const DEFAULT_STARTUP_TIMEOUT_MS = 25_000
const THINKING_LEVEL_SET = new Set<string>(PI_AI_THINKING_LEVELS)

export function readCliVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const pkgPath = path.resolve(here, '../../package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string }
  if (!pkg.version) {
    throw new Error(`Missing version in ${pkgPath}`)
  }
  return pkg.version
}

export function formatHelpText(): string {
  const version = readCliVersion()
  return [
    `dst v${version} — Minimalist inline CLI for DeepSeek Harness`,
    '',
    'Usage: dst [options]',
    '',
    'Options:',
    '  --provider <id>               Provider id for this run (ephemeral)',
    '  -m, --model <id>              Model id for this run (ephemeral)',
    '  -e, --effort <level>          Reasoning effort for this run (ephemeral)',
    '  --api-key-env <ENV_NAME>      Env var holding API key for custom pi-ai route',
    '  --base-url <url>              Base URL for custom pi-ai route',
    '  --api <protocol>              API protocol (default: openai-completions)',
    '  --models <csv>                Extra model ids for custom pi-ai route',
    '  --reasoning-efforts <csv>     Allowed pi-ai thinking levels (off,minimal,low,medium,high,xhigh,max)',
    '  --no-reasoning                Disable reasoning for custom pi-ai route',
    '  --context-window <n>          Context window size for custom pi-ai route',
    '  --max-tokens <n>              Max output tokens for custom pi-ai route',
    '  --env-credentials             Force process env credentials (ignore ~/.dsh/.credentials.yaml)',
    '  --permission <preset>         Permission preset (read-only|workspace-write|auto|danger-full-access)',
    '  --auto                        Shorthand for --permission auto',
    '  -c, --continue                Continue most recent session (or start new if none)',
    '  -r, --resume <sessionId>      Resume specific session by id',
    '  --worktree [name]             Create or enter git worktree on startup',
    '  --cwd <dir>                   Working directory for session & project MCP discovery',
    '  --dsh-bin <path>              Path to dsh binary (default: dsh)',
    '  --startup-timeout-ms <n>      Total startup timeout in ms (default: 25000)',
    '  -v, --version                 Print version and exit',
    '  -h, --help                    Print help and exit',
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

function readJsonObjectIfExists(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (err) {
    throw new CliArgError(
      'INVALID_CONFIG',
      `Invalid JSON in ${filePath}: ${(err as Error).message}`,
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliArgError('INVALID_CONFIG', `Config file ${filePath} must contain a JSON object`)
  }
  return parsed as Record<string, unknown>
}

function parseStoredPrefs(raw: Record<string, unknown>): StoredUserPrefs {
  const prefs: StoredUserPrefs = {}
  if (typeof raw.provider === 'string' && raw.provider.trim()) prefs.provider = raw.provider.trim()
  if (typeof raw.model === 'string' && raw.model.trim()) prefs.model = raw.model.trim()
  if (typeof raw.effort === 'string' && raw.effort.trim()) prefs.effort = raw.effort.trim()
  if (typeof raw.permission === 'string' && raw.permission.trim()) prefs.permission = raw.permission.trim()
  return prefs
}

export function loadUserPrefs(configDir: string): StoredUserPrefs {
  const prefsPath = path.join(configDir, 'prefs.json')
  return parseStoredPrefs(readJsonObjectIfExists(prefsPath))
}

export function saveUserPrefs(
  configDir: string,
  patch: StoredUserPrefs,
  options: { ephemeral: boolean },
): boolean {
  if (options.ephemeral) {
    return false
  }
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 })
  const prefsPath = path.join(configDir, 'prefs.json')
  const existing = loadUserPrefs(configDir)
  const merged: StoredUserPrefs = { ...existing, ...patch }
  fs.writeFileSync(prefsPath, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 })
  return true
}

function findNearestProjectConfig(resolvedCwd: string): StoredUserPrefs {
  let cursor = resolvedCwd
  while (true) {
    const cfgPath = path.join(cursor, '.dsh-cli.json')
    if (fs.existsSync(cfgPath)) {
      return parseStoredPrefs(readJsonObjectIfExists(cfgPath))
    }
    if (fs.existsSync(path.join(cursor, '.git'))) break
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return {}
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
  let cliProvider: string | undefined
  let cliModel: string | undefined
  let cliEffort: string | undefined
  let cliApiKeyEnv: string | undefined
  let cliBaseUrl: string | undefined
  let cliApi: string | undefined
  let cliModelsCsv: string | undefined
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
  let cliStartupTimeoutMs: number | undefined

  const takeValue = (idx: number, flag: string): string => {
    const val = argv[idx + 1]
    if (val === undefined || val.startsWith('-')) {
      throw new CliArgError('MISSING_VALUE', `Option ${flag} requires a value`)
    }
    return val
  }

  for (let i = 0; i < argv.length; i += 1) {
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
          'Option -r/--resume requires <sessionId> (use -c to continue latest session, or /resume inside dst)',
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
    } else if (arg === '--startup-timeout-ms') {
      cliStartupTimeoutMs = parsePositiveInt(takeValue(i, arg), arg)
      i += 1
    } else {
      throw new CliArgError('UNKNOWN_ARG', `Unknown argument: ${arg}`)
    }
  }

  if (showHelp || showVersion) {
    const resolvedCwd = path.resolve(baseCwd, cliCwd ?? '.')
    return {
      resolvedCwd,
      dshBin: cliDshBin ?? env.DSH_CLI_DSH_BIN?.trim() ?? 'dsh',
      dshHome: env.DSH_HOME?.trim() || path.join(home, '.dsh'),
      configDir: env.DSH_CLI_CONFIG_DIR?.trim() || path.join(home, '.config', 'dsh-cli'),
      startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
      routeSource: 'dsh default',
      ephemeral: false,
      useEphemeralCredentials: false,
      selection: {},
      continueLatest: false,
      showHelp,
      showVersion,
    }
  }

  if (continueLatest && resumeSessionId !== undefined) {
    throw new CliArgError('CONFLICTING_ARGS', 'Cannot combine -c/--continue with -r/--resume')
  }

  const resolvedCwd = path.resolve(baseCwd, cliCwd ?? '.')
  const dshHome = env.DSH_HOME?.trim() || path.join(home, '.dsh')
  const configDir = env.DSH_CLI_CONFIG_DIR?.trim() || path.join(home, '.config', 'dsh-cli')
  const dshBin = cliDshBin ?? env.DSH_CLI_DSH_BIN?.trim() ?? 'dsh'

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
  const envReasoningEffortsCsv = env.DSH_CLI_REASONING_EFFORTS?.trim() || undefined
  const envPermission = env.DSH_CLI_PERMISSION?.trim() || undefined
  const envForceCredentials = parseBoolEnv(env.DSH_CLI_ENV_CREDENTIALS)

  const projectPrefs = findNearestProjectConfig(resolvedCwd)
  const userPrefs = loadUserPrefs(configDir)

  // Priority: CLI > DSH_CLI_* env > project config > user prefs > DSH default (undefined here)
  const provider = cliProvider ?? envProvider ?? projectPrefs.provider ?? userPrefs.provider
  const model = cliModel ?? envModel ?? projectPrefs.model ?? userPrefs.model
  const explicitEffort = cliEffort ?? envEffort
  const inheritedEffort = projectPrefs.effort ?? userPrefs.effort
  const permission = cliPermission ?? envPermission ?? projectPrefs.permission ?? userPrefs.permission

  const apiKeyEnv = cliApiKeyEnv ?? envApiKeyEnv
  const baseURL = cliBaseUrl ?? envBaseUrl
  const api = cliApi ?? envApi ?? 'openai-completions'
  const modelsCsv = cliModelsCsv ?? envModelsCsv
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
        // Stale non-pi-ai effort from saved prefs must not crash a custom pi-ai route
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
      contextWindow: cliContextWindow,
      maxTokens: cliMaxTokens,
      reasoningEfforts,
    }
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
      envReasoningEffortsCsv ||
      envForceCredentials,
  )
  const ephemeral = hasCliOverride || hasEnvOverride
  const useEphemeralCredentials = Boolean(customRoute || cliEnvCredentials || envForceCredentials)

  let routeSource = 'dsh default'
  if (hasCliOverride) {
    routeSource = customRoute ? `cli custom (${customRoute.provider})` : 'cli override'
  } else if (hasEnvOverride) {
    routeSource = customRoute ? `env custom (${customRoute.provider})` : 'env override'
  } else if (projectPrefs.provider || projectPrefs.model || projectPrefs.effort) {
    routeSource = 'project .dsh-cli.json'
  } else if (userPrefs.provider || userPrefs.model || userPrefs.effort) {
    routeSource = 'user prefs'
  }

  const selection: ModelSelectionOverride = {}
  if (provider !== undefined) selection.provider = provider
  if (model !== undefined) selection.model = model
  if (effort !== undefined) selection.effort = effort

  return {
    resolvedCwd,
    dshBin,
    dshHome,
    configDir,
    startupTimeoutMs,
    routeSource,
    ephemeral,
    useEphemeralCredentials,
    selection,
    customRoute,
    permission,
    continueLatest,
    resumeSessionId,
    worktreeName,
    showHelp,
    showVersion,
  }
}
