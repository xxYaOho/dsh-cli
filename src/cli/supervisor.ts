/**
 * Supervisor for the detached DSH backend process group.
 * - Enforces TTY isolation (stdout/stderr redirected to dsh.log)
 * - Enforces startup total timeout (default 25s, shared with runtime.init)
 * - Uses POSIX process group (-pgid) teardown so crashed/killed dsh leaves zero
 *   same-group stdio MCP grandchild processes and zero leftover temp files.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { NdjsonSocketClient, createPrivateSocketPath } from '../protocol/ndjson.js'
import { createSocketClientEngine } from '../protocol/socket-engine.js'
import {
  ProtocolError,
  type ClientEngine,
  type RuntimeInitResult,
} from '../protocol/types.js'
import type { LaunchConfig, McpServerSpec } from '../protocol/config-types.js'
import { buildRuntimePatch } from './patch-builder.js'
import {
  DSH_COMPAT_MAX_EXCLUSIVE,
  DSH_COMPAT_MIN,
  DSH_RECOMMENDED_VERSION,
  classifyDshVersion,
} from './dsh-compat.js'
import { DSH_CLI_PROFILE_NAME, ensureBaseProfile } from './profile-bootstrap.js'
import {
  cleanupBackendRunDir,
  killProcessGroup,
  killProcessGroupSync,
  readProcessInfo,
  reapOrphanedBackends,
  removeBackendRecord,
  writeBackendRecord,
  type BackendRecord,
} from './process-lifecycle.js'

export {
  DSH_COMPAT_MAX_EXCLUSIVE,
  DSH_COMPAT_MIN,
  DSH_RECOMMENDED_VERSION,
  classifyDshVersion,
  compareSemver,
  parseSemver,
} from './dsh-compat.js'
export type { DshVersionCompatStatus } from './dsh-compat.js'

export class SupervisorError extends Error {
  readonly code: string
  readonly logPath?: string
  readonly logTail?: string

  constructor(code: string, message: string, options?: { logPath?: string; logTail?: string; cause?: unknown }) {
    super(message, options?.cause ? { cause: options.cause } : undefined)
    this.name = 'SupervisorError'
    this.code = code
    this.logPath = options?.logPath
    this.logTail = options?.logTail
  }
}

export interface SupervisorOptions {
  config: LaunchConfig
  mcpServers: Record<string, McpServerSpec>
  bridgeModulePath?: string
  /** Optional override for spawning test fixtures instead of real dsh */
  spawnSpec?: {
    command: string
    args: (ctx: { socketPath: string; patchPath: string; runDir: string; logPath: string }) => string[]
    skipVersionCheck?: boolean
    skipProfileBootstrap?: boolean
  }
  env?: NodeJS.ProcessEnv
  keepLogsOnExit?: boolean
  gracefulExitTimeoutMs?: number
  sigtermGraceMs?: number
  enableWebServer?: boolean
  /** Override the per-user backend registry directory (used by tests). */
  stateDir?: string
}

export interface RunningBackend {
  engine: ClientEngine
  initResult: RuntimeInitResult
  warnings: string[]
  runDir: string
  socketPath: string
  logPath: string
  pid: number
  pgid: number
  shutdown: () => Promise<void>
}

function readLogTail(logPath: string, maxBytes = 4096): string {
  try {
    if (!fs.existsSync(logPath)) return ''
    const stat = fs.statSync(logPath)
    const start = Math.max(0, stat.size - maxBytes)
    const fd = fs.openSync(logPath, 'r')
    try {
      const buf = Buffer.alloc(stat.size - start)
      fs.readSync(fd, buf, 0, buf.length, start)
      return buf.toString('utf8').trim()
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

export function probeDshVersion(
  dshBin: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): { version: string; warning?: string } {
  try {
    const out = execFileSync(dshBin, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: options.env ?? process.env,
    }).trim()
    const version = out.split(/\r?\n/)[0]?.trim() || 'unknown'
    const status = classifyDshVersion(version)
    if (status === 'too-old') {
      return {
        version,
        warning:
          `Detected dsh "${version}", older than supported range (>=${DSH_COMPAT_MIN} <${DSH_COMPAT_MAX_EXCLUSIVE}); ` +
          `proceeding best-effort. Run "dsc update --upgrade-dsh" or "npm install -g @deepseek-ai/dsh@${DSH_RECOMMENDED_VERSION}" if issues occur.`,
      }
    }
    if (status === 'too-new') {
      return {
        version,
        warning:
          `Detected dsh "${version}", newer than tested range (>=${DSH_COMPAT_MIN} <${DSH_COMPAT_MAX_EXCLUSIVE}); ` +
          `proceeding best-effort. Run "dsc update" or switch to "@deepseek-ai/dsh@${DSH_RECOMMENDED_VERSION}" if incompatibilities occur.`,
      }
    }
    if (status === 'unknown') {
      return {
        version,
        warning: `Detected unrecognized dsh version "${version}" (tested range: >=${DSH_COMPAT_MIN} <${DSH_COMPAT_MAX_EXCLUSIVE}); proceeding with best-effort compatibility.`,
      }
    }
    return { version }
  } catch (err) {
    throw new SupervisorError(
      'DSH_NOT_FOUND',
      `Failed to execute backend "${dshBin} --version": ${(err as Error).message}\n` +
        `Hint: dsc itself is intact; verify "${dshBin} --version" or install @deepseek-ai/dsh@${DSH_RECOMMENDED_VERSION}.`,
      { cause: err },
    )
  }
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit)
      resolve(false)
    }, timeoutMs)
    timer.unref?.()
    const onExit = (): void => {
      clearTimeout(timer)
      resolve(true)
    }
    child.once('exit', onExit)
  })
}

function verifySupervisorLeader(pgid: number, expectedStartTime: string | null): boolean {
  const info = readProcessInfo(pgid)
  if (!info) return true
  if (info.pgid !== pgid) return false
  if (expectedStartTime !== null) {
    if (info.startTime === null || info.startTime.length === 0) return false
    if (info.startTime !== expectedStartTime) return false
  }
  return true
}

const liveSupervisors = new Set<DshSupervisor>()
let exitGuardInstalled = false

function installExitGuard(): void {
  if (exitGuardInstalled) return
  exitGuardInstalled = true
  process.on('exit', () => {
    for (const supervisor of [...liveSupervisors]) {
      try {
        supervisor.shutdownSync(150)
      } catch {
        // Never throw from the process exit hook.
      }
    }
  })
}

const TRANSIENT_SOCKET_ERRNO = new Set(['ENOENT', 'ECONNREFUSED', 'EAGAIN'])

function formatBackendDiagnosticHint(logPath: string): string {
  return (
    `\nHint: dsc itself is intact; the backend "dsh" process failed to start. ` +
    `Verify "dsh --version", inspect ${logPath}, or reinstall @deepseek-ai/dsh@${DSH_RECOMMENDED_VERSION}.`
  )
}

function formatCredentialDiagnosticHint(logTail: string): string {
  if (!/credentials \(required\)|startup failed/i.test(logTail)) return ''
  return (
    `\nHint: the DSH credential file (typically $DSH_HOME/.credentials.yaml) must be a regular file with mode 0600. ` +
    `Run "chmod 600 ~/.dsh/.credentials.yaml"; if the file is corrupted, restore it from a backup or re-authenticate with "dsc login" before retrying.`
  )
}

function formatFailureDetails(logPath: string, logTail: string): string {
  return `${logTail ? `\n${logTail}` : ''}${formatBackendDiagnosticHint(logPath)}${formatCredentialDiagnosticHint(logTail)}`
}

async function waitForSocketAndConnect(
  socketPath: string,
  child: ChildProcess,
  signal: AbortSignal,
  logPath: string,
  getSpawnError: () => Error | null,
): Promise<NdjsonSocketClient> {
  while (true) {
    const spawnErr = getSpawnError()
    if (spawnErr) {
      const tail = readLogTail(logPath)
      throw new SupervisorError(
        'SPAWN_FAILED',
        `Backend spawn failed: ${spawnErr.message}${formatFailureDetails(logPath, tail)}`,
        { logPath, logTail: tail, cause: spawnErr },
      )
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      const tail = readLogTail(logPath)
      throw new SupervisorError(
        'BACKEND_EXITED_EARLY',
        `Backend exited before ready (code=${String(child.exitCode)}, signal=${String(child.signalCode)})${formatFailureDetails(logPath, tail)}`,
        { logPath, logTail: tail },
      )
    }
    if (signal.aborted) {
      const tail = readLogTail(logPath)
      throw new SupervisorError(
        'STARTUP_TIMEOUT',
        `Timed out waiting for backend socket at ${socketPath}${formatFailureDetails(logPath, tail)}`,
        { logPath, logTail: tail },
      )
    }
    if (fs.existsSync(socketPath)) {
      let stat: fs.Stats | null = null
      try {
        stat = fs.lstatSync(socketPath)
      } catch (err) {
        const errno = (err as NodeJS.ErrnoException).code
        if (errno !== 'ENOENT') {
          const tail = readLogTail(logPath)
          throw new SupervisorError(
            'SOCKET_CONNECT_FAILED',
            `Failed to inspect backend socket at ${socketPath} (${errno ?? 'UNKNOWN'}): ${(err as Error).message}${formatFailureDetails(logPath, tail)}`,
            { logPath, logTail: tail, cause: err },
          )
        }
      }
      if (stat && !stat.isSocket()) {
        const tail = readLogTail(logPath)
        throw new SupervisorError(
          'SOCKET_CONNECT_FAILED',
          `Failed to connect to backend socket at ${socketPath} (ENOTSOCK): path exists but is not a Unix socket${formatFailureDetails(logPath, tail)}`,
          { logPath, logTail: tail },
        )
      }
      if (stat) {
        const client = new NdjsonSocketClient(socketPath, { logPath })
        try {
          await client.connect(signal)
          return client
        } catch (err) {
          client.close()
          if (signal.aborted) {
            const tail = readLogTail(logPath)
            throw new SupervisorError(
              'STARTUP_TIMEOUT',
              `Timed out connecting to backend socket at ${socketPath}${formatFailureDetails(logPath, tail)}`,
              { logPath, logTail: tail, cause: err },
            )
          }
          const rawErr = err instanceof ProtocolError && err.cause instanceof Error ? err.cause : err
          const errno = (rawErr as NodeJS.ErrnoException | undefined)?.code
          if (errno && !TRANSIENT_SOCKET_ERRNO.has(errno)) {
            const tail = readLogTail(logPath)
            throw new SupervisorError(
              'SOCKET_CONNECT_FAILED',
              `Failed to connect to backend socket at ${socketPath} (${errno}): ${(err as Error).message}${formatFailureDetails(logPath, tail)}`,
              { logPath, logTail: tail, cause: err },
            )
          }
        }
      }
    }
    await new Promise((r) => setTimeout(r, 35))
  }
}

export class DshSupervisor {
  private readonly options: SupervisorOptions
  private running: RunningBackend | null = null
  private pendingShutdown: (() => Promise<void>) | null = null
  private activePgid = 0
  private activeDshStartTime: string | null = null
  private activeRunDir: string | null = null
  private activeRecordPath: string | null = null

  constructor(options: SupervisorOptions) {
    this.options = options
  }

  async start(): Promise<RunningBackend> {
    const { config, mcpServers, spawnSpec } = this.options
    const warnings: string[] = []

    await reapOrphanedBackends({
      stateDir: this.options.stateDir,
      sigtermGraceMs: this.options.sigtermGraceMs ?? 1200,
    })

    if (!spawnSpec?.skipVersionCheck) {
      const probed = probeDshVersion(config.dshBin, { env: this.options.env })
      if (probed.warning) warnings.push(probed.warning)
    }

    if (!spawnSpec?.skipProfileBootstrap) {
      ensureBaseProfile(config.dshHome, DSH_CLI_PROFILE_NAME)
    }

    const { dir: runDir, socketPath } = createPrivateSocketPath('dsh-cli-')
    const logPath = path.join(runDir, 'dsh.log')
    const defaultBridgePath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../bridge/index.js',
    )
    const bridgeModulePath = this.options.bridgeModulePath ?? defaultBridgePath

    const built = buildRuntimePatch({
      runDir,
      socketPath,
      bridgeModulePath,
      config,
      mcpServers,
      enableWebServer: this.options.enableWebServer ?? config.enableWebServer,
    })

    const logFd = fs.openSync(logPath, 'a', 0o600)
    const childEnv: NodeJS.ProcessEnv = {
      ...(this.options.env ?? process.env),
      DSH_HOME: config.dshHome,
      DSH_AGENTS_HOME: config.agentsHome,
    }
    // OSC 7577 security: never pass the terminal's resume token to child processes.
    delete childEnv.OSC7577_TOKEN

    const command = spawnSpec ? spawnSpec.command : config.dshBin
    const args = spawnSpec
      ? spawnSpec.args({ socketPath, patchPath: built.patchPath, runDir, logPath })
      : ['--profile', DSH_CLI_PROFILE_NAME, '--patch', built.patchPath]

    let child: ChildProcess
    try {
      child = spawn(command, args, {
        cwd: config.resolvedCwd,
        env: childEnv,
        detached: true,
        stdio: ['ignore', logFd, logFd],
      })
    } catch (err) {
      fs.rmSync(runDir, { recursive: true, force: true })
      throw new SupervisorError('SPAWN_FAILED', `Failed to spawn ${command}: ${(err as Error).message}`, {
        cause: err,
      })
    } finally {
      try {
        fs.closeSync(logFd)
      } catch {
        // Parent descriptor already closed or invalid; child owns its duplicate.
      }
    }

    let spawnError: Error | null = null
    child.once('error', (err) => {
      spawnError = err
    })

    const pid = child.pid
    if (!pid) {
      fs.rmSync(runDir, { recursive: true, force: true })
      throw new SupervisorError('SPAWN_FAILED', `Spawned ${command} without a PID`)
    }
    const pgid = pid

    const startedAt = Date.now()
    const totalTimeoutMs = config.startupTimeoutMs
    const startupSignal = AbortSignal.timeout(totalTimeoutMs)
    const gracefulTimeoutMs = this.options.gracefulExitTimeoutMs ?? 3000
    const sigtermGraceMs = this.options.sigtermGraceMs ?? 1200

    const dscStartTime = readProcessInfo(process.pid)?.startTime ?? null
    const dshStartTime = readProcessInfo(pid)?.startTime ?? null
    let recordPath: string | null = null
    if (dscStartTime !== null && dscStartTime.length > 0 && dshStartTime !== null && dshStartTime.length > 0) {
      const record: BackendRecord = {
        version: 1,
        dscPid: process.pid,
        dscStartTime,
        dshPid: pid,
        dshPgid: pgid,
        dshStartTime,
        runDir,
        socketPath,
        logPath,
        createdAt: Date.now(),
      }
      try {
        recordPath = writeBackendRecord(record, this.options.stateDir)
      } catch {
        // Registry is best-effort; process-group teardown still owns cleanup.
      }
    }
    this.activePgid = pgid
    this.activeDshStartTime = dshStartTime
    this.activeRunDir = runDir
    this.activeRecordPath = recordPath
    liveSupervisors.add(this)
    installExitGuard()

    let client: NdjsonSocketClient | null = null
    let engine: ClientEngine | null = null
    let cleanupPromise: Promise<void> | null = null
    let stopPending: (() => Promise<void>) | null = null

    const cleanup = (graceful: boolean): Promise<void> => {
      if (cleanupPromise) return cleanupPromise
      cleanupPromise = (async () => {
        let killed = false
        try {
          if (graceful && engine && child.exitCode === null && child.signalCode === null) {
            try {
              await engine.shutdown()
              await waitForExit(child, gracefulTimeoutMs)
            } catch {
              // Fall through to process-group kill
            }
          }

          if (client) {
            client.close()
          }

          killed = await killProcessGroup(pgid, sigtermGraceMs, () =>
            verifySupervisorLeader(pgid, dshStartTime),
          )
        } finally {
          removeBackendRecord(recordPath)
          if (this.activeRecordPath === recordPath) this.activeRecordPath = null
          if (this.activePgid === pgid) this.activePgid = 0
          if (this.activeDshStartTime === dshStartTime) this.activeDshStartTime = null
          if (this.activeRunDir === runDir) this.activeRunDir = null
          if (!this.options.keepLogsOnExit && killed) {
            cleanupBackendRunDir(runDir)
          }
          this.running = null
          if (this.pendingShutdown === stopPending) this.pendingShutdown = null
          liveSupervisors.delete(this)
        }
      })()
      return cleanupPromise
    }
    stopPending = (): Promise<void> => cleanup(false)
    this.pendingShutdown = stopPending

    try {
      client = await waitForSocketAndConnect(socketPath, child, startupSignal, logPath, () => spawnError)
      engine = createSocketClientEngine(client)

      child.once('exit', (code, signal) => {
        client?.notifyExternalDisconnect({
          reason: `Backend process exited (code=${String(code)}, signal=${String(signal)})`,
          code,
          signal,
          logPath,
        })
      })

      const remainingMs = Math.max(1000, totalTimeoutMs - (Date.now() - startedAt))
      let onInitAbort: (() => void) | undefined
      const initResult = await Promise.race([
        engine.init({ timeoutMs: remainingMs, routeSource: config.routeSource }),
        new Promise<never>((_resolve, reject) => {
          onInitAbort = (): void => {
            const tail = readLogTail(logPath)
            reject(
              new SupervisorError(
                'STARTUP_TIMEOUT',
                `runtime.init timed out after ${totalTimeoutMs}ms${formatFailureDetails(logPath, tail)}`,
                { logPath, logTail: tail },
              ),
            )
          }
          if (startupSignal.aborted) onInitAbort()
          else startupSignal.addEventListener('abort', onInitAbort, { once: true })
        }),
      ]).finally(() => {
        if (onInitAbort) startupSignal.removeEventListener('abort', onInitAbort)
      })

      const backend: RunningBackend = {
        engine,
        initResult,
        warnings,
        runDir,
        socketPath,
        logPath,
        pid,
        pgid,
        shutdown: () => cleanup(true),
      }
      this.running = backend
      this.pendingShutdown = null
      return backend
    } catch (err) {
      await cleanup(false)
      if (err instanceof SupervisorError || err instanceof ProtocolError) {
        throw err
      }
      const tail = readLogTail(logPath)
      throw new SupervisorError('STARTUP_FAILED', `${(err as Error).message}${formatFailureDetails(logPath, tail)}`, {
        logPath,
        logTail: tail,
        cause: err,
      })
    }
  }

  async shutdown(): Promise<void> {
    if (this.running) {
      await this.running.shutdown()
      return
    }
    if (this.pendingShutdown) {
      await this.pendingShutdown()
    }
  }

  /**
   * Bounded synchronous teardown for signal/exit paths: kills the backend
   * process group before returning to a possibly hung TTY event loop.
   */
  shutdownSync(graceMs = this.options.sigtermGraceMs ?? 1200): void {
    const pgid = this.activePgid
    const startTime = this.activeDshStartTime
    const recordPath = this.activeRecordPath
    const runDir = this.activeRunDir
    this.activePgid = 0
    this.activeDshStartTime = null
    this.activeRecordPath = null
    this.activeRunDir = null
    let killed = false
    if (pgid > 0) {
      killed = killProcessGroupSync(pgid, graceMs, () => verifySupervisorLeader(pgid, startTime))
    }
    removeBackendRecord(recordPath)
    if (killed && runDir !== null && !this.options.keepLogsOnExit) {
      cleanupBackendRunDir(runDir)
    }
    if (this.running) {
      this.running = null
    }
    liveSupervisors.delete(this)
  }
}
