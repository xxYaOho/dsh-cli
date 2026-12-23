/**
 * Top-level entrypoint wiring CLI args, multi-layer MCP compilation,
 * standalone `dst setting` inline TUI, DSH POSIX process-group supervisor,
 * and @earendil-works/pi-tui inline chat app.
 *
 * Never enters TTY raw mode until argument validation, MCP compilation,
 * backend handshake, and initial session creation/resume all succeed.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Terminal } from '@earendil-works/pi-tui'
import {
  formatHelpText,
  parseCliArgs,
  readCliVersion,
  saveUserPrefs,
} from './cli/args.js'
import { compileProjectMcp } from './cli/mcp-compiler.js'
import { DSH_CLI_PROFILE_NAME } from './cli/profile-bootstrap.js'
import {
  BUILTIN_PI_AI_PROVIDERS,
  loadProjectConfig,
  loadUserSettings,
  removeUserProvider,
  resolveLegacyPrefsPath,
  saveUserSettings,
  upsertUserProvider,
} from './cli/settings-store.js'
import { DshSupervisor, type RunningBackend } from './cli/supervisor.js'
import { detectTerminalLocale } from './protocol/locale.js'
import {
  type DshCliSettings,
  type LaunchConfig,
  type ModelSelectionOverride,
  type SessionCreateResult,
  type SessionResumeResult,
  type SettingsDefaults,
} from './protocol/types.js'
import { DshTuiApp } from './tui/app.js'
import { DshSettingApp, buildSettingPathEntries } from './tui/setting-app.js'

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

async function initializeSession(
  backend: RunningBackend,
  config: LaunchConfig,
): Promise<SessionCreateResult | SessionResumeResult> {
  const selection = hasAnySelection(config.selection) ? config.selection : undefined
  const permission = config.permission

  let session: SessionCreateResult | SessionResumeResult
  if (config.resumeSessionId !== undefined) {
    session = await backend.engine.resumeSession({
      sessionId: config.resumeSessionId,
      overrideSelection: selection,
      overridePermission: permission,
    })
  } else if (config.continueLatest) {
    const listed = await backend.engine.listSessions()
    const latest = listed.sessions[0]
    if (latest) {
      session = await backend.engine.resumeSession({
        sessionId: latest.id,
        overrideSelection: selection,
        overridePermission: permission,
      })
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

async function runSettingMode(
  config: LaunchConfig,
  options: RunCliOptions,
  writeErr: (text: string) => void,
  attachHandlers: boolean,
): Promise<RunCliResult> {
  const section = config.settingCommand?.section ?? 'home'
  const home = options.homedir ?? os.homedir()
  const compiledMcp = compileProjectMcp(config.resolvedCwd, { agentsHome: config.agentsHome })
  const loadedProject = loadProjectConfig(config.resolvedCwd)
  const legacyPrefsPath = config.legacyPrefsPath ?? resolveLegacyPrefsPath(home)
  const loadedUser = loadUserSettings(config.configDir, { legacyPrefsPath })

  const pathEntries = buildSettingPathEntries({
    dshHome: config.dshHome,
    agentsHome: config.agentsHome,
    settingsPath: config.settingsPath,
    settingsExists: fs.existsSync(config.settingsPath),
    legacyPrefsPath,
    legacyPrefsExists: fs.existsSync(legacyPrefsPath),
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
  })

  // `dst setting path` inspects local filesystem paths instantly without spawning DSH.
  const needsBackend = section !== 'path'
  let backend: RunningBackend | undefined
  if (needsBackend) {
    const supervisor = new DshSupervisor({
      config,
      mcpServers: compiledMcp.servers,
      env: options.env,
      keepLogsOnExit: options.keepLogsOnExit,
    })
    backend = await supervisor.start()
  }

  let resolveDone!: () => void
  const done = new Promise<void>((r) => {
    resolveDone = r
  })

  let closingPromise: Promise<void> | null = null
  let fatalReported = false
  let fatalMessage: string | null = null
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
        }
      }
    })().finally(() => {
      if (fatalMessage !== null) {
        writeErr(fatalMessage)
        process.exitCode = 1
      }
      resolveDone()
    })
    return closingPromise
  }

  const onSigTerm = (): void => {
    void closeAll().finally(() => {
      process.exitCode = 0
    })
  }

  const onFatal = (err: unknown): void => {
    if (fatalReported) return
    fatalReported = true
    process.exitCode = 1
    const msg = err instanceof Error ? err.stack ?? err.message : String(err)
    fatalMessage = `\ndst setting fatal error: ${msg}\n`
    void closeAll().catch(() => undefined)
  }

  if (attachHandlers) {
    process.once('SIGINT', onSigTerm)
    process.once('SIGTERM', onSigTerm)
    process.once('SIGHUP', onSigTerm)
    process.once('uncaughtException', onFatal)
    process.once('unhandledRejection', onFatal)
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

  const resetDefaultKey = (key: keyof SettingsDefaults): DshCliSettings => {
    const current = loadUserSettings(config.configDir, { legacyPrefsPath }).settings
    const nextDefaults: SettingsDefaults = { ...(current.defaults ?? {}) }
    delete nextDefaults[key]
    const next: DshCliSettings = {
      version: 1,
      ...(Object.keys(nextDefaults).length > 0 ? { defaults: nextDefaults } : {}),
      ...(current.providers && Object.keys(current.providers).length > 0 ? { providers: current.providers } : {}),
    }
    saveUserSettings(config.configDir, next)
    return next
  }

  const settingApp = new DshSettingApp({
    version: readCliVersion(),
    initialSection: section,
    settingsPath: config.settingsPath,
    homeDir: home,
    settings: loadedUser.settings,
    projectProviders: loadedProject.settings.providers ?? {},
    builtinProviders: BUILTIN_PI_AI_PROVIDERS,
    mcpServerSources: compiledMcp.serverSources,
    pathEntries,
    ...(backend ? { initResult: backend.initResult, engine: backend.engine } : {}),
    ...(options.terminal ? { terminal: options.terminal } : {}),
    onSaveDefaults: saveDefaults,
    onResetDefaults: resetDefaultKey,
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

  const locale = detectTerminalLocale(options.env)

  if (config.showHelp) {
    writeOut(`${formatHelpText(locale)}\n`)
    return { exitCode: 0, earlyExit: true, config, done: Promise.resolve(), close: async () => {} }
  }

  if (config.showVersion) {
    writeOut(`${readCliVersion()}\n`)
    return { exitCode: 0, earlyExit: true, config, done: Promise.resolve(), close: async () => {} }
  }

  if (config.settingCommand) {
    return runSettingMode(config, options, writeErr, attachHandlers)
  }

  const compiledMcp = compileProjectMcp(config.resolvedCwd, { agentsHome: config.agentsHome })

  const supervisor = new DshSupervisor({
    config,
    mcpServers: compiledMcp.servers,
    env: options.env,
    keepLogsOnExit: options.keepLogsOnExit,
  })

  const backend = await supervisor.start()

  let resolveDone!: () => void
  const done = new Promise<void>((r) => {
    resolveDone = r
  })

  let closingPromise: Promise<void> | null = null
  let fatalReported = false
  let fatalMessage: string | null = null
  let appRef: DshTuiApp | null = null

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
        if (appRef) {
          await appRef.dispose()
        }
      } finally {
        await backend.shutdown()
      }
    })().finally(() => {
      if (fatalMessage !== null) {
        writeErr(fatalMessage)
        process.exitCode = 1
      }
      resolveDone()
    })
    return closingPromise
  }

  const onSigTerm = (): void => {
    void closeAll().finally(() => {
      process.exitCode = 0
    })
  }

  const onFatal = (err: unknown): void => {
    if (fatalReported) return
    fatalReported = true
    process.exitCode = 1
    const msg = err instanceof Error ? err.stack ?? err.message : String(err)
    fatalMessage = `\ndst fatal error: ${msg}\n`
    void closeAll().catch(() => undefined)
  }

  if (attachHandlers) {
    process.once('SIGINT', onSigTerm)
    process.once('SIGTERM', onSigTerm)
    process.once('SIGHUP', onSigTerm)
    process.once('uncaughtException', onFatal)
    process.once('unhandledRejection', onFatal)
  }

  let initialSession: SessionCreateResult | SessionResumeResult
  try {
    initialSession = await initializeSession(backend, config)
  } catch (err) {
    removeSignalHandlers()
    await backend.shutdown()
    throw err
  }

  const app = new DshTuiApp(backend.engine, backend.initResult, initialSession, {
    version: readCliVersion(),
    terminal: options.terminal,
    locale,
    ephemeral: config.ephemeral,
    homeDir: options.homedir,
    presetFiles: options.presetFiles,
    onSavePrefs: (prefs) => {
      saveUserPrefs(config.configDir, prefs, {
        ephemeral: config.ephemeral,
        legacyPrefsPath: config.legacyPrefsPath,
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
    config,
    backend,
    app,
    done,
    close: closeAll,
  }
}
