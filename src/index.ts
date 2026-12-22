/**
 * Top-level entrypoint wiring CLI args, project MCP compilation,
 * DSH POSIX process-group supervisor, and @earendil-works/pi-tui inline app.
 *
 * Never enters TTY raw mode until argument validation, MCP compilation,
 * backend handshake, and initial session creation/resume all succeed.
 */

import type { Terminal } from '@earendil-works/pi-tui'
import {
  formatHelpText,
  parseCliArgs,
  readCliVersion,
  saveUserPrefs,
} from './cli/args.js'
import { compileProjectMcp } from './cli/mcp-compiler.js'
import { DshSupervisor, type RunningBackend } from './cli/supervisor.js'
import {
  type LaunchConfig,
  type ModelSelectionOverride,
  type SessionCreateResult,
  type SessionResumeResult,
} from './protocol/types.js'
import { DshTuiApp } from './tui/app.js'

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
      })
    }
  } else {
    session = await backend.engine.createSession({
      cwd: config.resolvedCwd,
      initialSelection: selection,
      initialPermission: permission,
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
      session = { ...session, status: actionResult.status }
    } else {
      const created = await backend.engine.runWorktreeAction({
        sessionId: session.sessionId,
        action: 'create',
      })
      session = { ...session, status: created.status }
    }
  }

  return session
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

  if (config.showHelp) {
    writeOut(`${formatHelpText()}\n`)
    return { exitCode: 0, earlyExit: true, config, done: Promise.resolve(), close: async () => {} }
  }

  if (config.showVersion) {
    writeOut(`${readCliVersion()}\n`)
    return { exitCode: 0, earlyExit: true, config, done: Promise.resolve(), close: async () => {} }
  }

  const compiledMcp = compileProjectMcp(config.resolvedCwd)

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
        try {
          if (appRef) {
            await appRef.dispose()
          }
        } finally {
          await backend.shutdown()
        }
      } finally {
        resolveDone()
      }
    })()
    return closingPromise
  }

  const onSigTerm = (): void => {
    void closeAll().finally(() => {
      process.exitCode = 0
    })
  }

  const onFatal = (err: unknown): void => {
    const msg = err instanceof Error ? err.stack ?? err.message : String(err)
    void closeAll().finally(() => {
      writeErr(`\ndst fatal error: ${msg}\n`)
      process.exit(1)
    })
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
    ephemeral: config.ephemeral,
    homeDir: options.homedir,
    presetFiles: options.presetFiles,
    onSavePrefs: (prefs) => {
      saveUserPrefs(config.configDir, prefs, { ephemeral: config.ephemeral })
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
