/**
 * Top-level entrypoint wiring CLI args, multi-layer MCP compilation,
 * standalone `dsc login`/`logout` auth commands, `dsc setting` inline TUI,
 * DSH POSIX process-group supervisor, deterministic provider fallback,
 * first-run onboarding, and @earendil-works/pi-tui inline chat app.
 *
 * Never enters TTY raw mode until argument validation, MCP compilation,
 * backend handshake, and initial session creation/resume all succeed.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProcessTerminal, type Terminal } from '@earendil-works/pi-tui'
import {
  formatAboutHelpText,
  formatAuthHelpText,
  formatHelpText,
  formatSettingHelpText,
  formatUpdateHelpText,
  parseCliArgs,
  readCliVersion,
  saveUserPrefs,
} from './cli/args.js'
import { formatAccountPhaseLabel } from './cli/i18n.js'
import {
  formatLanguageHelpText,
  formatLanguageStatusText,
  resolveCliLanguage,
  type ResolvedCliLanguage,
} from './cli/language.js'
import type { UiLocale } from './protocol/locale.js'
import { runUpdateCommand } from './cli/update.js'
import {
  detectCompletionShell,
  formatCompletionHelpText,
  generateCompletionScript,
} from './cli/completion.js'
import { compileProjectMcp } from './cli/mcp-compiler.js'
import { DSH_CLI_PROFILE_NAME } from './cli/profile-bootstrap.js'
import {
  loadProjectConfig,
  loadUserSettings,
  removeUserProvider,
  resetUserDefaultKey,
  resolveLegacyPrefsPath,
  saveUserLanguage,
  saveUserSettings,
  upsertUserProvider,
} from './cli/settings-store.js'
import { DshSupervisor, type RunningBackend } from './cli/supervisor.js'
import { resumeSessionWithReclaim } from './cli/session-lock.js'
import {
  AUXILIARY_MANAGED_ROW_IDS,
  diffAuxiliaryRows,
  mergeAuxiliaryRowsIntoPatchDocument,
  resolveFinalAuxiliaryRows,
} from './cli/auxiliary-config.js'
import { collectUserConfiguredAuxiliaryRowIds } from './cli/auxiliary-patch-file.js'
import {
  type AccountStateResult,
  type AuxiliaryRowConfig,
  type AuxiliarySettings,
  type ClientEngine,
  type DshCliSettings,
  type LaunchConfig,
  type ModelSelectionOverride,
  type ProviderCatalogEntry,
  type RuntimeApplyAuxiliaryResult,
  type SessionCreateResult,
  type SessionResumeResult,
  type SettingsDefaults,
  type SettingsProviderConfig,
} from './protocol/types.js'
import { DshTuiApp } from './tui/app.js'
import {
  AboutScreenController,
  createAboutAuthAdapter,
  detectAppearanceFromEnv,
  formatStaticAboutText,
  mapAccountStatusToAboutPhase,
  probeCoreVersion,
} from './tui/about-screen.js'
import {
  DshSettingApp,
  buildSettingPathEntries,
  startAccountSignInFlow,
  type AccountSignInFlowHandle,
} from './tui/setting-app.js'

export interface RunCliOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  homedir?: string
  terminal?: Terminal
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  /** Register process signal / fatal error handlers and wait until exit (default: true). */
  attachProcessHandlers?: boolean
  keepLogsOnExit?: boolean
  presetFiles?: string[]
  /** Browser opener override (used by `dsc login`, `dsc setting`, and onboarding). */
  openUrl?: (url: string) => Promise<boolean>
  /** Explicit TTY decision for first-run onboarding (default: options.terminal present or real stdio TTY). */
  isTty?: boolean
}

function writeFatalError(text: string): void {
  try {
    fs.writeSync(2, text)
  } catch {
    try {
      process.stderr.write(text)
    } catch {
      // stderr may be gone with the terminal
    }
  }
}

export interface RunCliResult {
  exitCode: number
  earlyExit: boolean
  config?: LaunchConfig
  backend?: RunningBackend
  app?: DshTuiApp
  settingApp?: DshSettingApp
  /** Resolves once the user exits or cleanup completes. */
  done: Promise<void>
  /** Programmatic teardown for tests / signal handlers. */
  close: () => Promise<void>
}

function hasAnySelection(sel: ModelSelectionOverride): boolean {
  return sel.provider !== undefined || sel.model !== undefined || sel.effort !== undefined
}

function readLastFlagValue(argv: readonly string[], flags: readonly string[]): string | undefined {
  let found: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    if (flags.includes(argv[i]!)) {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('-')) found = next
    }
  }
  return found
}

function resolveEffectiveLegacyPrefsPath(
  config: LaunchConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): string | undefined {
  if (config.legacyPrefsPath) return config.legacyPrefsPath
  if (env.DSH_CLI_CONFIG_DIR?.trim()) return undefined
  return resolveLegacyPrefsPath(home)
}

export interface ProviderResolutionInput {
  providers: readonly ProviderCatalogEntry[]
  cliOverride: ModelSelectionOverride
  projectDefaults: SettingsDefaults
  userDefaults: SettingsDefaults
  providerConfigs: Record<string, SettingsProviderConfig>
  accountStatus: AccountStateResult['status']
  configuredRefs: ReadonlySet<string>
}

export type ProviderResolution =
  | { kind: 'selection'; selection: ModelSelectionOverride }
  | { kind: 'onboarding' }

/**
 * Decisions 2 deterministic order:
 * CLI/Env override > project config > last defaults.provider (usable) >
 * deepseek-account (credential-stored) > first usable custom provider by sorted ID > onboarding.
 */
export function resolveDefaultProviderSelection(input: ProviderResolutionInput): ProviderResolution {
  const byId = new Map(input.providers.map((entry) => [entry.id, entry]))
  const effort = input.cliOverride.effort ?? input.projectDefaults.effort ?? input.userDefaults.effort
  const effortPatch = effort !== undefined ? { effort } : {}

  const customUsable = (providerId: string): boolean => {
    if (providerId === 'deepseek-account' || providerId === 'deepseek-official') return false
    const entry = byId.get(providerId)
    if (!entry || entry.error !== undefined || entry.models.length === 0) return false
    const apiKeyEnv = input.providerConfigs[providerId]?.apiKeyEnv
    if (apiKeyEnv && !input.configuredRefs.has(apiKeyEnv)) return false
    return true
  }

  const generalUsable = (providerId: string): boolean => {
    if (providerId === 'deepseek-account') return input.accountStatus === 'credential-stored'
    if (providerId === 'deepseek-official') return false
    return customUsable(providerId)
  }

  const modelFor = (providerId: string, preferred?: string): string | undefined => {
    if (preferred) return preferred
    const first = byId.get(providerId)?.models[0]?.id
    if (first) return first
    return providerId === 'deepseek-account' ? 'deepseek-flash' : undefined
  }

  if (input.cliOverride.provider !== undefined) {
    const model = modelFor(input.cliOverride.provider, input.cliOverride.model)
    return {
      kind: 'selection',
      selection: {
        provider: input.cliOverride.provider,
        ...(model !== undefined ? { model } : {}),
        ...effortPatch,
      },
    }
  }

  const projectProvider = input.projectDefaults.provider
  if (projectProvider && generalUsable(projectProvider)) {
    const model = modelFor(projectProvider, input.cliOverride.model ?? input.projectDefaults.model)
    if (model !== undefined) {
      return { kind: 'selection', selection: { provider: projectProvider, model, ...effortPatch } }
    }
  }

  const userProvider = input.userDefaults.provider
  if (userProvider && generalUsable(userProvider)) {
    const model = modelFor(userProvider, input.cliOverride.model ?? input.userDefaults.model)
    if (model !== undefined) {
      return { kind: 'selection', selection: { provider: userProvider, model, ...effortPatch } }
    }
  }

  if (input.accountStatus === 'credential-stored') {
    return {
      kind: 'selection',
      selection: { provider: 'deepseek-account', model: modelFor('deepseek-account', input.cliOverride.model) ?? 'deepseek-flash', ...effortPatch },
    }
  }

  const firstCustom = input.providers
    .map((entry) => entry.id)
    .filter((id) => customUsable(id))
    .sort()
    .at(0)
  if (firstCustom) {
    const model = modelFor(firstCustom, input.cliOverride.model)
    if (model !== undefined) {
      return { kind: 'selection', selection: { provider: firstCustom, model, ...effortPatch } }
    }
  }

  return { kind: 'onboarding' }
}

async function initializeSession(
  backend: RunningBackend,
  config: LaunchConfig,
  locale: 'zh' | 'en',
): Promise<SessionCreateResult | SessionResumeResult> {
  const selection = hasAnySelection(config.selection) ? config.selection : undefined
  const permission = config.permission
  const resume = async (sessionId: string): Promise<SessionResumeResult> => {
    const outcome = await resumeSessionWithReclaim(
      backend.engine,
      {
        sessionId,
        overrideSelection: selection,
        overridePermission: permission,
      },
      {
        dshHome: config.dshHome,
        cwd: config.resolvedCwd,
        locale,
      },
    )
    return outcome.result
  }

  let session: SessionCreateResult | SessionResumeResult
  if (config.resumeSessionId !== undefined) {
    session = await resume(config.resumeSessionId)
  } else if (config.continueLatest) {
    const listed = await backend.engine.listSessions()
    // Subagent child sessions are internal workspaces of a parent turn; never continue one.
    const latest = listed.sessions.find((item) => item.origin !== 'subagent')
    if (latest) {
      session = await resume(latest.id)
    } else {
      session = await backend.engine.createSession({
        cwd: config.resolvedCwd,
        initialSelection: selection,
        initialPermission: permission,
        ...(config.mode !== undefined ? { initialMode: config.mode } : {}),
      })
    }
  } else {
    session = await backend.engine.createSession({
      cwd: config.resolvedCwd,
      initialSelection: selection,
      initialPermission: permission,
      ...(config.mode !== undefined ? { initialMode: config.mode } : {}),
    })
  }

  if (config.worktreeName !== undefined) {
    if (typeof config.worktreeName === 'string') {
      const targetName = config.worktreeName
      const listed = await backend.engine.listWorktrees({ sessionId: session.sessionId })
      const exists = listed.items.some(
        (item) => item.name === targetName || item.branch === targetName,
      )
      const actionResult = await backend.engine.runWorktreeAction({
        sessionId: session.sessionId,
        action: exists ? 'enter' : 'create',
        name: targetName,
      })
      session = {
        ...session,
        status: actionResult.status,
        ...(actionResult.skills !== undefined ? { skills: actionResult.skills } : {}),
      }
    } else {
      const created = await backend.engine.runWorktreeAction({
        sessionId: session.sessionId,
        action: 'create',
      })
      session = {
        ...session,
        status: created.status,
        ...(created.skills !== undefined ? { skills: created.skills } : {}),
      }
    }
  }

  return session
}

function formatAuthFailureReason(state: AccountStateResult, locale: 'zh' | 'en'): string {
  const phase = state.attempt?.phase
  if (locale === 'zh') {
    switch (phase) {
      case 'cancelled':
        return '本次授权已取消，可重新执行 dsc login 重试。'
      case 'expired':
        return '授权链接已过期或登录超时，可重新执行 dsc login 重试。'
      case 'failed':
        return `授权失败（错误码：${state.attempt?.errorCode ?? '未知'}），请重新执行 dsc login 重试。`
      default:
        return state.status === 'signed-out'
          ? '未获取到有效登录凭据，请重新执行 dsc login 重试。'
          : `登录未处于成功状态（${phase ?? '无进行中授权'}）。`
    }
  }
  switch (phase) {
    case 'cancelled':
      return 'Authorization was cancelled. Run "dsc login" to try again.'
    case 'expired':
      return 'The authorization link expired or sign-in timed out. Run "dsc login" to try again.'
    case 'failed':
      return `Authorization failed (error code: ${state.attempt?.errorCode ?? 'unknown'}). Run "dsc login" to try again.`
    default:
      return state.status === 'signed-out'
        ? 'No valid sign-in credentials were found. Run "dsc login" to try again.'
        : `Sign-in did not complete (${phase ?? 'no active authorization'}).`
  }
}

async function runAuthMode(
  config: LaunchConfig,
  options: RunCliOptions,
  writeOut: (text: string) => void,
  writeErr: (text: string) => void,
  attachHandlers: boolean,
  locale: 'zh' | 'en',
): Promise<RunCliResult> {
  const command = config.authCommand ?? 'login'
  const zh = locale === 'zh'
  const needsWebServer = command === 'login'
  const supervisor = new DshSupervisor({
    config: { ...config, enableWebServer: needsWebServer },
    mcpServers: {},
    env: options.env,
    keepLogsOnExit: options.keepLogsOnExit,
    enableWebServer: needsWebServer,
  })

  let closed = false
  let backend: RunningBackend | null = null
  let activeFlow: AccountSignInFlowHandle | null = null
  const shutdownOnce = async (): Promise<void> => {
    if (closed) return
    closed = true
    if (backend) {
      await backend.shutdown()
    } else {
      await supervisor.shutdown()
    }
  }
  const removeSignalHandlers = (): void => {
    if (!attachHandlers) return
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    process.off('SIGHUP', onSignal)
  }
  let exitingAfterSignal = false
  const finishSignalExit = (): void => {
    if (exitingAfterSignal) return
    exitingAfterSignal = true
    try {
      supervisor.shutdownSync()
    } catch {
      // Best-effort emergency teardown
    }
    process.exit(1)
  }
  const onSignal = (signal: NodeJS.Signals): void => {
    removeSignalHandlers()
    const flow = activeFlow
    activeFlow = null
    if (!flow || signal === 'SIGHUP') {
      if (flow) void flow.cancel().catch(() => null)
      finishSignalExit()
      return
    }
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      finishSignalExit()
    }, 500)
    void flow
      .cancel()
      .catch(() => null)
      .finally(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        finishSignalExit()
      })
  }
  if (attachHandlers) {
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    process.once('SIGHUP', onSignal)
  }

  try {
    backend = await supervisor.start()
  } catch (err) {
    removeSignalHandlers()
    throw err
  }

  const finishEarly = async (
    exitCode: number,
    shutdownFirst: boolean,
  ): Promise<RunCliResult> => {
    removeSignalHandlers()
    if (shutdownFirst) await shutdownOnce().catch(() => undefined)
    return {
      exitCode,
      earlyExit: true,
      config,
      done: Promise.resolve(),
      close: shutdownOnce,
    }
  }

  try {
    const engine = backend.engine
    if (command === 'logout') {
      await engine.accountSignOut({ locale })
      writeOut(
        zh
          ? '已退出 DeepSeek 账号登录：本机账号凭据已清除，并已尽力通知平台撤销。\n'
          : 'Signed out of DeepSeek: local credentials were removed and the platform revocation request was sent.\n',
      )
      return await finishEarly(0, true)
    }

    const initialState = await engine.accountState({ includeDetails: true, locale })
    if (initialState.status === 'credential-stored') {
      const contact = initialState.profile?.contact || initialState.profile?.name || ''
      writeOut(
        zh
          ? `当前已登录 DeepSeek 账号${contact ? `（${contact}）` : ''}，无需重复登录。使用 dsc logout 可退出登录。\n`
          : `Already signed in to DeepSeek${contact ? ` (${contact})` : ''}. Run "dsc logout" to sign out.\n`,
      )
      return await finishEarly(0, true)
    }

    writeOut(zh ? '正在发起 DeepSeek 账号登录授权…\n' : 'Starting DeepSeek sign-in authorization...\n')
    let lastLine = ''
    const flow = startAccountSignInFlow(engine, {
      ...(options.openUrl ? { openUrl: options.openUrl } : {}),
      locale,
      onUpdate: (state) => {
        const attempt = state.attempt
        if (!attempt) return
        const line = `${attempt.phase}:${attempt.authorizeUrl ?? ''}:${attempt.errorCode ?? ''}`
        if (line === lastLine) return
        lastLine = line
        writeOut(
          zh
            ? `登录进度：${formatAccountPhaseLabel(attempt.phase, locale)} (${attempt.phase})\n`
            : `Sign-in progress: ${formatAccountPhaseLabel(attempt.phase, locale)} (${attempt.phase})\n`,
        )
        if (attempt.authorizeUrl) {
          writeOut(
            zh
              ? `授权链接：${attempt.authorizeUrl}\n若浏览器未自动打开，请复制上方链接在浏览器中完成授权。\n`
              : `Authorization link: ${attempt.authorizeUrl}\nIf the browser did not open, copy the link above and complete sign-in in your browser.\n`,
          )
        }
      },
    })
    activeFlow = flow
    const finalState = await flow.done
    activeFlow = null
    flow.dispose()

    if (finalState.status === 'credential-stored' || finalState.attempt?.phase === 'succeeded') {
      writeOut(
        zh
          ? 'DeepSeek 账号登录成功，凭据已写入本机凭据库。\n'
          : 'Signed in to DeepSeek; credentials were saved to the local credential store.\n',
      )
      return await finishEarly(0, true)
    }

    writeErr(
      zh
        ? `登录未完成：${formatAuthFailureReason(finalState, locale)}\n`
        : `Sign-in did not complete: ${formatAuthFailureReason(finalState, locale)}\n`,
    )
    return await finishEarly(1, true)
  } catch (err) {
    activeFlow?.dispose()
    activeFlow = null
    const msg = err instanceof Error ? err.message : String(err)
    writeErr(zh ? `dsc ${command} 失败：${msg}\n` : `dsc ${command} failed: ${msg}\n`)
    return await finishEarly(1, true)
  }
}

async function runSettingMode(
  config: LaunchConfig,
  options: RunCliOptions,
  writeErr: (text: string) => void,
  attachHandlers: boolean,
  locale: UiLocale,
): Promise<RunCliResult> {
  const section = config.settingCommand?.section ?? 'home'
  const home = options.homedir ?? os.homedir()
  const env = options.env ?? process.env
  const compiledMcp = compileProjectMcp(config.resolvedCwd, { agentsHome: config.agentsHome })
  const loadedProject = loadProjectConfig(config.resolvedCwd)
  const legacyPrefsPath = resolveEffectiveLegacyPrefsPath(config, env, home)
  const loadedUser = loadUserSettings(config.configDir, { legacyPrefsPath })
  const displayLegacyPrefsPath = legacyPrefsPath ?? resolveLegacyPrefsPath(home)

  const pathEntries = buildSettingPathEntries({
    dshHome: config.dshHome,
    agentsHome: config.agentsHome,
    settingsPath: config.settingsPath,
    settingsExists: fs.existsSync(config.settingsPath),
    legacyPrefsPath: displayLegacyPrefsPath,
    legacyPrefsExists: fs.existsSync(displayLegacyPrefsPath),
    profileManifestPath: path.join(config.dshHome, 'profiles', DSH_CLI_PROFILE_NAME, 'package.json'),
    profileManifestExists: fs.existsSync(
      path.join(config.dshHome, 'profiles', DSH_CLI_PROFILE_NAME, 'package.json'),
    ),
    globalPatchPath: path.join(config.dshHome, 'cordis.patch.yml'),
    globalPatchExists: fs.existsSync(path.join(config.dshHome, 'cordis.patch.yml')),
    credentialsPath: path.join(config.dshHome, '.credentials.yaml'),
    credentialsExists: fs.existsSync(path.join(config.dshHome, '.credentials.yaml')),
    projectCandidates: loadedProject.candidates,
    activeProjectPath: loadedProject.sourcePath,
    mcpCandidates: compiledMcp.candidates,
  }, locale)

  // `dsc setting path` inspects local filesystem paths instantly without spawning DSH.
  const needsBackend = section !== 'path'
  let backend: RunningBackend | undefined
  let activeSupervisor: DshSupervisor | null = null

  let resolveDone!: () => void
  const done = new Promise<void>((r) => {
    resolveDone = r
  })

  let closingPromise: Promise<void> | null = null
  let fatalReported = false
  let settingAppRef: DshSettingApp | null = null

  const removeSignalHandlers = (): void => {
    if (!attachHandlers) return
    process.off('SIGINT', onSigTerm)
    process.off('SIGTERM', onSigTerm)
    process.off('SIGHUP', onSigTerm)
    process.off('uncaughtException', onFatal)
    process.off('unhandledRejection', onFatal)
  }

  const closeAll = (): Promise<void> => {
    if (closingPromise) return closingPromise
    closingPromise = (async () => {
      removeSignalHandlers()
      try {
        if (settingAppRef) {
          await settingAppRef.dispose()
        }
      } finally {
        if (backend) {
          await backend.shutdown()
        } else if (activeSupervisor) {
          await activeSupervisor.shutdown()
        }
      }
    })().finally(() => {
      resolveDone()
    })
    return closingPromise
  }

  const emergencyExit = (exitCode: number): void => {
    removeSignalHandlers()
    try {
      activeSupervisor?.shutdownSync()
    } catch {
      // Best-effort emergency teardown
    }
    process.exit(exitCode)
  }

  const onSigTerm = (): void => {
    emergencyExit(0)
  }

  const onFatal = (err: unknown): void => {
    if (fatalReported) return
    fatalReported = true
    const msg = err instanceof Error ? err.stack ?? err.message : String(err)
    writeFatalError(`\ndsc setting fatal error: ${msg}\n`)
    emergencyExit(1)
  }

  if (attachHandlers) {
    process.once('SIGINT', onSigTerm)
    process.once('SIGTERM', onSigTerm)
    process.once('SIGHUP', onSigTerm)
    process.once('uncaughtException', onFatal)
    process.once('unhandledRejection', onFatal)
  }

  if (needsBackend) {
    const supervisor = new DshSupervisor({
      config: { ...config, enableWebServer: true },
      mcpServers: compiledMcp.servers,
      env: options.env,
      keepLogsOnExit: options.keepLogsOnExit,
      enableWebServer: true,
    })
    activeSupervisor = supervisor
    try {
      backend = await supervisor.start()
    } catch (err) {
      removeSignalHandlers()
      throw err
    }
  }

  const saveDefaults = (patch: SettingsDefaults): DshCliSettings => {
    const current = loadUserSettings(config.configDir, { legacyPrefsPath }).settings
    const next: DshCliSettings = {
      ...current,
      defaults: { ...(current.defaults ?? {}), ...patch },
    }
    saveUserSettings(config.configDir, next)
    return next
  }

  const resetDefaultKey = (key: keyof SettingsDefaults): DshCliSettings =>
    resetUserDefaultKey(config.configDir, key, { legacyPrefsPath })

  const saveAuxiliary = (patch: Partial<AuxiliarySettings>): DshCliSettings => {
    const current = loadUserSettings(config.configDir, { legacyPrefsPath }).settings
    const auxiliary: AuxiliarySettings = { ...(current.auxiliary ?? {}), ...patch }
    const next: DshCliSettings = { ...current, version: 1 }
    if (Object.keys(auxiliary).length > 0) next.auxiliary = auxiliary
    else delete next.auxiliary
    saveUserSettings(config.configDir, next)
    return next
  }

  const resetAuxiliaryModel = (): DshCliSettings => {
    const current = loadUserSettings(config.configDir, { legacyPrefsPath }).settings
    const auxiliary: AuxiliarySettings = { ...(current.auxiliary ?? {}) }
    delete auxiliary.model
    const next: DshCliSettings = { ...current, version: 1 }
    if (Object.keys(auxiliary).length > 0) next.auxiliary = auxiliary
    else delete next.auxiliary
    saveUserSettings(config.configDir, next)
    return next
  }

  const settingApp = new DshSettingApp({
    version: readCliVersion(),
    initialSection: section,
    locale,
    settingsPath: config.settingsPath,
    homeDir: home,
    settings: loadedUser.settings,
    projectProviders: loadedProject.settings.providers ?? {},
    ...(options.openUrl ? { openUrl: options.openUrl } : {}),
    mcpServerSources: compiledMcp.serverSources,
    pathEntries,
    ...(backend ? { initResult: backend.initResult, engine: backend.engine } : {}),
    ...(options.terminal ? { terminal: options.terminal } : {}),
    onSaveDefaults: saveDefaults,
    onResetDefaults: resetDefaultKey,
    onSaveAuxiliary: saveAuxiliary,
    onResetAuxiliaryModel: resetAuxiliaryModel,
    onUpsertProvider: (id, spec) => upsertUserProvider(config.configDir, id, spec, { legacyPrefsPath }),
    onRemoveProvider: (id) => removeUserProvider(config.configDir, id, { legacyPrefsPath }),
    onRequestExit: async () => {
      await closeAll()
    },
  })
  settingAppRef = settingApp

  await settingApp.start()

  return {
    exitCode: 0,
    earlyExit: false,
    config,
    ...(backend ? { backend } : {}),
    settingApp,
    done,
    close: closeAll,
  }
}

async function runAboutMode(
  config: LaunchConfig,
  options: RunCliOptions,
  writeOut: (text: string) => void,
  attachHandlers: boolean,
  locale: 'zh' | 'en',
): Promise<RunCliResult> {
  const version = readCliVersion()
  const isTty =
    options.isTty ??
    (options.terminal !== undefined || Boolean(process.stdin.isTTY && process.stdout.isTTY))

  if (!isTty) {
    const coreVersion = await probeCoreVersion(config.dshBin, { env: options.env })
    const appearance = detectAppearanceFromEnv(options.env) ?? 'dark'
    writeOut(`${formatStaticAboutText({ version, coreVersion, appearance })}\n`)
    return {
      exitCode: 0,
      earlyExit: true,
      config,
      done: Promise.resolve(),
      close: async () => {},
    }
  }

  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })

  let closed = false
  let closingPromise: Promise<void> | null = null
  let controllerRef: AboutScreenController | null = null
  let backendRef: RunningBackend | null = null
  let activeSupervisor: DshSupervisor | null = null

  const removeSignalHandlers = (): void => {
    if (!attachHandlers) return
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    process.off('SIGHUP', onSignal)
  }

  const closeAll = (): Promise<void> => {
    if (closingPromise) return closingPromise
    closed = true
    closingPromise = (async () => {
      removeSignalHandlers()
      controllerRef?.dispose()
      controllerRef = null
      const backend = backendRef
      backendRef = null
      const supervisor = activeSupervisor
      activeSupervisor = null
      if (backend) {
        await backend.shutdown().catch(() => undefined)
      } else if (supervisor) {
        await supervisor.shutdown().catch(() => undefined)
      }
    })().finally(() => {
      resolveDone()
    })
    return closingPromise
  }

  const onSignal = (): void => {
    removeSignalHandlers()
    closed = true
    try {
      controllerRef?.dispose()
    } catch {
      // Best-effort UI teardown
    }
    controllerRef = null
    backendRef = null
    try {
      activeSupervisor?.shutdownSync()
    } catch {
      // Best-effort emergency teardown
    }
    process.exit(0)
  }

  if (attachHandlers) {
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    process.once('SIGHUP', onSignal)
  }

  const terminal = options.terminal ?? new ProcessTerminal()
  const controller = new AboutScreenController(terminal, {
    version,
    manageAltScreen: true,
    env: options.env,
    auth: createAboutAuthAdapter({
      getEngine: () => backendRef?.engine ?? null,
      initialState: 'probing',
      closeLabel: 'Close',
      locale,
      ...(options.openUrl ? { openUrl: options.openUrl } : {}),
    }),
    onClose: () => {
      void closeAll()
    },
  })
  controllerRef = controller
  controller.open()

  try {
    void probeCoreVersion(config.dshBin, { env: options.env }).then((coreVersion) => {
      if (!closed && coreVersion) {
        controller.setCoreVersion(coreVersion)
      }
    })

    const supervisor = new DshSupervisor({
      config: { ...config, enableWebServer: true },
      mcpServers: {},
      env: options.env,
      keepLogsOnExit: options.keepLogsOnExit,
      enableWebServer: true,
    })
    activeSupervisor = supervisor

    void supervisor
      .start()
      .then(async (backend) => {
        if (closed) {
          await backend.shutdown().catch(() => undefined)
          return
        }
        backendRef = backend
      if (backend.initResult.dshVersion) {
        controller.setCoreVersion(backend.initResult.dshVersion)
      }
      try {
        const state = await backend.engine.accountState({ includeDetails: false })
        if (!closed && controller.isOpen) {
          controller.setAuthState(mapAccountStatusToAboutPhase(state))
        }
      } catch {
        if (!closed && controller.isOpen) {
          controller.setAuthState('unavailable')
        }
      }
    })
      .catch(() => {
        if (!closed && controller.isOpen) {
          controller.setAuthState('unavailable')
        }
      })
  } catch (err) {
    await closeAll()
    throw err
  }

  return {
    exitCode: 0,
    earlyExit: false,
    config,
    done,
    close: closeAll,
  }
}

export async function probeStartupAvailability(
  engine: Pick<ClientEngine, 'accountState' | 'describeCredentials'>,
  providers: readonly ProviderCatalogEntry[],
  providerConfigs: Record<string, SettingsProviderConfig>,
): Promise<{ accountState: AccountStateResult; configuredRefs: Set<string> }> {
  const accountState = await engine.accountState({ includeDetails: false })
  const refs = new Set<string>()
  for (const entry of providers) {
    if (entry.id === 'deepseek-account' || entry.id === 'deepseek-official') continue
    if (entry.models.length === 0 || entry.error !== undefined) continue
    const apiKeyEnv = providerConfigs[entry.id]?.apiKeyEnv
    if (apiKeyEnv) refs.add(apiKeyEnv)
  }
  const configuredRefs = new Set<string>()
  if (refs.size > 0) {
    const described = await engine.describeCredentials({ refs: [...refs].sort() })
    for (const [ref, info] of Object.entries(described.items)) {
      if (info.configured) configuredRefs.add(ref)
    }
  }
  return { accountState, configuredRefs }
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<RunCliResult> {
  const writeOut = options.stdout ?? ((text: string) => process.stdout.write(text))
  const writeErr = options.stderr ?? ((text: string) => process.stderr.write(text))
  const attachHandlers = options.attachProcessHandlers ?? true

  const config = parseCliArgs(argv, {
    cwd: options.cwd,
    env: options.env,
    homedir: options.homedir,
  })
  const parseEnv = options.env ?? process.env
  if (config.showVersion) {
    writeOut(`${readCliVersion()}\n`)
    return { exitCode: 0, earlyExit: true, config, done: Promise.resolve(), close: async () => {} }
  }

  const home = options.homedir ?? os.homedir()
  const languageLegacyPrefsPath = parseEnv.DSH_CLI_CONFIG_DIR?.trim()
    ? undefined
    : config.legacyPrefsPath ?? resolveLegacyPrefsPath(home)
  const resolveLanguage = (cliLanguage = config.language): ResolvedCliLanguage =>
    resolveCliLanguage({
      env: parseEnv,
      configDir: config.configDir,
      dshHome: config.dshHome,
      ...(languageLegacyPrefsPath ? { legacyPrefsPath: languageLegacyPrefsPath } : {}),
      ...(cliLanguage ? { cliLanguage } : {}),
    })
  let language = resolveLanguage()
  const locale = language.locale

  if (config.showHelp) {
    let helpText: string
    if (config.completionCommand) {
      helpText = formatCompletionHelpText(readCliVersion(), locale)
    } else if (config.updateCommand) {
      helpText = formatUpdateHelpText(locale)
    } else if (config.languageCommand) {
      helpText = formatLanguageHelpText(locale)
    } else if (config.authCommand) {
      helpText = formatAuthHelpText(config.authCommand, locale)
    } else if (config.settingCommand) {
      helpText = formatSettingHelpText(locale)
    } else if (config.aboutCommand) {
      helpText = formatAboutHelpText(locale)
    } else {
      helpText = formatHelpText(locale)
    }
    writeOut(`${helpText}\n`)
    return { exitCode: 0, earlyExit: true, config, done: Promise.resolve(), close: async () => {} }
  }

  if (config.languageCommand) {
    if (config.languageCommand.preference !== undefined) {
      saveUserLanguage(
        config.configDir,
        config.languageCommand.preference,
        languageLegacyPrefsPath ? { legacyPrefsPath: languageLegacyPrefsPath } : {},
      )
      language = resolveLanguage()
    }
    writeOut(
      formatLanguageStatusText(language, {
        savedNow: config.languageCommand.preference !== undefined,
      }),
    )
    return { exitCode: 0, earlyExit: true, config, done: Promise.resolve(), close: async () => {} }
  }

  if (config.aboutCommand) {
    return runAboutMode(config, options, writeOut, attachHandlers, locale)
  }

  if (config.completionCommand) {
    const shell = config.completionCommand.shell ?? detectCompletionShell(parseEnv)
    if (!shell) {
      writeErr(
        locale === 'zh'
          ? '无法从 $SHELL 自动识别终端类型，请显式指定：dsc completion zsh | bash | fish\n'
          : 'Could not detect shell from $SHELL; specify explicitly: dsc completion zsh | bash | fish\n',
      )
      return { exitCode: 1, earlyExit: true, config, done: Promise.resolve(), close: async () => {} }
    }
    writeOut(generateCompletionScript(shell))
    return { exitCode: 0, earlyExit: true, config, done: Promise.resolve(), close: async () => {} }
  }

  if (config.updateCommand) {
    const exitCode = await runUpdateCommand(config.updateCommand, {
      env: options.env,
      homedir: options.homedir,
      locale,
      stdout: writeOut,
      stderr: writeErr,
    })
    return { exitCode, earlyExit: true, config, done: Promise.resolve(), close: async () => {} }
  }

  if (config.authCommand) {
    return runAuthMode(config, options, writeOut, writeErr, attachHandlers, locale)
  }

  if (config.settingCommand) {
    return runSettingMode(config, options, writeErr, attachHandlers, locale)
  }

  const compiledMcp = compileProjectMcp(config.resolvedCwd, { agentsHome: config.agentsHome })
  const legacyPrefsPath = resolveEffectiveLegacyPrefsPath(config, parseEnv, options.homedir ?? os.homedir())
  const loadedProject = loadProjectConfig(config.resolvedCwd)
  const cliProvider =
    readLastFlagValue(argv, ['--provider']) ?? (parseEnv.DSH_CLI_PROVIDER?.trim() || undefined)
  const cliModel =
    readLastFlagValue(argv, ['--model', '-m']) ?? (parseEnv.DSH_CLI_MODEL?.trim() || undefined)
  const cliEffort =
    readLastFlagValue(argv, ['--effort', '-e']) ?? (parseEnv.DSH_CLI_EFFORT?.trim() || undefined)
  const cliOverride: ModelSelectionOverride = {
    ...(cliProvider !== undefined ? { provider: cliProvider } : {}),
    ...(cliModel !== undefined ? { model: cliModel } : {}),
    ...(cliEffort !== undefined ? { effort: cliEffort } : {}),
  }

  const credentialsPath = path.join(config.dshHome, '.credentials.yaml')
  const preemptiveWebServer =
    Object.keys(config.providers ?? {}).length === 0 &&
    !config.customRoute &&
    cliProvider === undefined &&
    !fs.existsSync(credentialsPath)

  let activeConfig: LaunchConfig = config
  let activeBackend: RunningBackend | null = null
  let activeSupervisor: DshSupervisor | null = null

  let resolveDone!: () => void
  const done = new Promise<void>((r) => {
    resolveDone = r
  })

  let closingPromise: Promise<void> | null = null
  let fatalReported = false
  let appRef: DshTuiApp | null = null
  let onboardingAboutRef: AboutScreenController | null = null

  const removeSignalHandlers = (): void => {
    if (!attachHandlers) return
    process.off('SIGINT', onSigTerm)
    process.off('SIGTERM', onSigTerm)
    process.off('SIGHUP', onSigTerm)
    process.off('uncaughtException', onFatal)
    process.off('unhandledRejection', onFatal)
  }

  const closeAll = (): Promise<void> => {
    if (closingPromise) return closingPromise
    closingPromise = (async () => {
      removeSignalHandlers()
      try {
        if (onboardingAboutRef) {
          onboardingAboutRef.dispose()
          onboardingAboutRef = null
        }
        if (appRef) {
          await appRef.dispose()
        }
      } finally {
        if (activeBackend) {
          await activeBackend.shutdown()
        } else if (activeSupervisor) {
          await activeSupervisor.shutdown()
        }
        activeBackend = null
      }
    })().finally(() => {
      resolveDone()
    })
    return closingPromise
  }

  // Signal/exit paths must kill the backend synchronously before returning
  // to the event loop: terminal hangup can wedge libuv TTY teardown.
  const currentSupervisor = (): DshSupervisor | null => activeSupervisor
  const emergencyExit = (exitCode: number): void => {
    removeSignalHandlers()
    try {
      currentSupervisor()?.shutdownSync()
    } catch {
      // Best-effort emergency teardown
    }
    process.exit(exitCode)
  }

  const onSigTerm = (): void => {
    emergencyExit(0)
  }

  const onFatal = (err: unknown): void => {
    if (fatalReported) return
    fatalReported = true
    const msg = err instanceof Error ? err.stack ?? err.message : String(err)
    writeFatalError(`\ndsc fatal error: ${msg}\n`)
    try {
      void appRef?.dispose().catch(() => undefined)
    } catch {
      // Best-effort UI teardown before the synchronous backend reap.
    }
    emergencyExit(1)
  }

  if (attachHandlers) {
    process.once('SIGINT', onSigTerm)
    process.once('SIGTERM', onSigTerm)
    process.once('SIGHUP', onSigTerm)
    process.once('uncaughtException', onFatal)
    process.once('unhandledRejection', onFatal)
  }

  const startBackend = async (enableWebServer: boolean): Promise<RunningBackend> => {
    const supervisor = new DshSupervisor({
      config: { ...config, enableWebServer },
      mcpServers: compiledMcp.servers,
      env: options.env,
      keepLogsOnExit: options.keepLogsOnExit,
      enableWebServer,
    })
    activeSupervisor = supervisor
    const backend = await supervisor.start()
    activeBackend = backend
    return backend
  }

  let sessionConfig: LaunchConfig
  let backend: RunningBackend
  try {
    try {
      backend = await startBackend(preemptiveWebServer)
      activeBackend = backend
    } catch (err) {
      removeSignalHandlers()
      const supervisor = currentSupervisor()
      if (supervisor) await supervisor.shutdown().catch(() => undefined)
      throw err
    }
    const providers = backend.initResult.providers
    const providerConfigs = activeConfig.providers ?? {}
    const { accountState, configuredRefs } = await probeStartupAvailability(
      backend.engine,
      providers,
      providerConfigs,
    )

    const loadedUser = loadUserSettings(activeConfig.configDir, { legacyPrefsPath })
    const projectDefaults = loadedProject.settings.defaults ?? {}
    const userDefaults = loadedUser.settings.defaults ?? {}
    // parseCliArgs already applied saved defaults and custom-route effort constraints
    // (--reasoning-efforts / --no-reasoning). Reuse its validated saved effort so
    // provider resolution cannot reintroduce an effort that args.ts ignored.
    const dropEffort = (defaults: SettingsDefaults): SettingsDefaults => {
      const { effort: _effort, ...rest } = defaults
      return rest
    }
    const validatedSavedEffort = cliOverride.effort === undefined
      ? activeConfig.selection.effort
      : undefined
    const resolutionProjectDefaults = cliOverride.effort !== undefined
      ? projectDefaults
      : (validatedSavedEffort === undefined
          ? dropEffort(projectDefaults)
          : { ...dropEffort(projectDefaults), effort: validatedSavedEffort })
    const resolutionUserDefaults = cliOverride.effort !== undefined
      ? userDefaults
      : dropEffort(userDefaults)
    const resolution = resolveDefaultProviderSelection({
      providers,
      cliOverride,
      projectDefaults: resolutionProjectDefaults,
      userDefaults: resolutionUserDefaults,
      providerConfigs,
      accountStatus: accountState.status,
      configuredRefs,
    })

    if (resolution.kind === 'selection') {
      sessionConfig = { ...activeConfig, selection: resolution.selection }
    } else {
      const isTty =
        options.isTty ??
        (options.terminal !== undefined || Boolean(process.stdin.isTTY && process.stdout.isTTY))
      if (!isTty) {
        writeOut(
          (locale === 'zh'
            ? [
                '当前尚未配置可用的模型服务，请先完成初始化：',
                '  1. 登录 DeepSeek 账号：dsc login',
                '  2. 或添加自定义模型服务商：dsc setting provider',
                '',
              ]
            : [
                'No usable model provider is configured yet. Get started:',
                '  1. Sign in to DeepSeek: dsc login',
                '  2. Or add a custom provider: dsc setting provider',
                '',
              ]
          ).join('\n'),
        )
        removeSignalHandlers()
        await backend.shutdown()
        activeBackend = null
        return { exitCode: 1, earlyExit: true, config: activeConfig, done: Promise.resolve(), close: async () => {} }
      }

      if (!accountState.webServerReady) {
        await backend.shutdown()
        activeBackend = null
        backend = await startBackend(true)
        activeBackend = backend
      }

      const terminal = options.terminal ?? new ProcessTerminal()
      const loggedIn = await new Promise<boolean>((resolve) => {
        let didLogin = false
        const aboutController = new AboutScreenController(terminal, {
          version: readCliVersion(),
          coreVersion: backend.initResult.dshVersion,
          manageAltScreen: true,
          env: options.env,
          auth: createAboutAuthAdapter({
            getEngine: () => backend.engine,
            initialState: 'signed-out',
            closeLabel: 'Esc',
            closeOnLoginSuccess: true,
            locale,
            ...(options.openUrl ? { openUrl: options.openUrl } : {}),
            onLoginSuccess: () => {
              didLogin = true
            },
          }),
          onClose: () => {
            onboardingAboutRef = null
            resolve(didLogin)
          },
        })
        onboardingAboutRef = aboutController
        aboutController.open()
      })

      if (!loggedIn) {
        await closeAll()
        return {
          exitCode: 0,
          earlyExit: true,
          config: activeConfig,
          done: Promise.resolve(),
          close: closeAll,
        }
      }

      const refreshed = await backend.engine.refreshProviders()
      backend = {
        ...backend,
        initResult: { ...backend.initResult, providers: refreshed.providers },
      }
      activeBackend = backend
      const accountModel =
        refreshed.providers.find((p) => p.id === 'deepseek-account')?.models[0]?.id ?? 'deepseek-flash'
      sessionConfig = {
        ...activeConfig,
        selection: { ...activeConfig.selection, provider: 'deepseek-account', model: accountModel },
      }
    }

    const initialSession = await initializeSession(backend, sessionConfig, locale)
    const initialAuxiliaryRows = activeConfig.auxiliaryInitialRows ?? []
    const resolvedAuxiliary = resolveFinalAuxiliaryRows({
      ...(activeConfig.auxiliarySettings !== undefined ? { settings: activeConfig.auxiliarySettings } : {}),
      ...(activeConfig.auxiliaryEnv !== undefined ? { env: activeConfig.auxiliaryEnv } : {}),
      initialRows: initialAuxiliaryRows,
      userPatchRowIds: collectUserConfiguredAuxiliaryRowIds(activeConfig.dshHome),
      catalogProviders: backend.initResult.providers,
      primaryProvider: initialSession.status.provider,
    })
    const startupNotices = [...resolvedAuxiliary.warnings]
    const finalAuxiliaryRows = resolvedAuxiliary.rows
    const diffRows = diffAuxiliaryRows(initialAuxiliaryRows, finalAuxiliaryRows)

    if (diffRows.length > 0) {
      const diffIds = new Set(diffRows.map((row) => row.id))
      const res = await backend.engine
        .applyAuxiliary({ rows: diffRows })
        .catch((): RuntimeApplyAuxiliaryResult => ({ applied: [], missing: diffRows.map((row) => row.id) }))
      const appliedIds = new Set(res.applied.filter((id) => !res.missing.includes(id)))
      if (res.missing.length > 0 || appliedIds.size < diffIds.size) {
        const applyWarning = '部分辅助模型配置未能在当前运行环境生效，已保留原有设置'
        if (!startupNotices.includes(applyWarning)) startupNotices.push(applyWarning)
      }
      const effectiveAppliedRows: Array<{ id: string; config: AuxiliaryRowConfig }> = [
        ...initialAuxiliaryRows.filter((row) => !diffIds.has(row.id)),
        ...finalAuxiliaryRows.filter((row) => appliedIds.has(row.id)),
      ]
      const managedIds = new Set(
        [...initialAuxiliaryRows.map((row) => row.id), ...finalAuxiliaryRows.map((row) => row.id)].filter(
          (id) => AUXILIARY_MANAGED_ROW_IDS.has(id),
        ),
      )
      const patchRows = effectiveAppliedRows.map((row) => ({
        id: row.id,
        config: res.appliedRawConfigs?.[row.id] ?? row.config,
      }))
      try {
        const patchPath = path.join(backend.runDir, 'runtime.patch.json')
        const doc: unknown = JSON.parse(fs.readFileSync(patchPath, 'utf8'))
        if (Array.isArray(doc)) {
          const nextDoc = mergeAuxiliaryRowsIntoPatchDocument(doc, patchRows, managedIds)
          const tmpPatchPath = path.join(backend.runDir, `.runtime.patch.json.${process.pid}.tmp`)
          fs.writeFileSync(tmpPatchPath, `${JSON.stringify(nextDoc, null, 2)}\n`, { mode: 0o600 })
          fs.chmodSync(tmpPatchPath, 0o600)
          fs.renameSync(tmpPatchPath, patchPath)
        }
      } catch {
        const syncWarning = '辅助模型临时补丁文件同步失败，配置热重载时可能恢复初始值'
        if (!startupNotices.includes(syncWarning)) startupNotices.push(syncWarning)
      }
    }

    const app = new DshTuiApp(backend.engine, backend.initResult, initialSession, {
      version: readCliVersion(),
      terminal: options.terminal,
      locale,
      ephemeral: activeConfig.ephemeral,
      homeDir: options.homedir,
      dshHome: activeConfig.dshHome,
      presetFiles: options.presetFiles,
      ...(options.env ? { env: options.env } : {}),
      ...(startupNotices.length > 0 ? { startupNotices } : {}),
      onSavePrefs: (prefs) => {
        saveUserPrefs(activeConfig.configDir, prefs, {
          ephemeral: activeConfig.ephemeral,
          legacyPrefsPath: activeConfig.legacyPrefsPath,
        })
      },
      onRequestExit: async () => {
        await closeAll()
      },
    })
    appRef = app

    // Only take over TTY once every startup check, handshake and session init succeeded
    app.start()

    if (backend.warnings.length > 0) {
      for (const warning of backend.warnings) {
        app.transcript.appendNotice(`[warn] ${warning}`)
      }
      app.tui.requestRender()
    }

    return {
      exitCode: 0,
      earlyExit: false,
      config: activeConfig,
      backend,
      app,
      done,
      close: closeAll,
    }
  } catch (err) {
    await closeAll().catch(() => undefined)
    throw err
  }
}
