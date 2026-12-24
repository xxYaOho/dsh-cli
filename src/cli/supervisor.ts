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
  type LaunchConfig,
  type McpServerSpec,
  type RuntimeInitResult,
} from '../protocol/types.js'
import { buildRuntimePatch } from './patch-builder.js'
import { DSH_CLI_PROFILE_NAME, ensureBaseProfile } from './profile-bootstrap.js'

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

export const DSH_COMPAT_MIN = '0.3.0-rc.0'
export const DSH_COMPAT_MAX_EXCLUSIVE = '0.4.0'
export const DSH_RECOMMENDED_VERSION = '0.3.0-rc.4'

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly pre: readonly (number | string)[]
}

function parseSemver(input: string): ParsedSemver | null {
  const match = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(input)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [],
  }
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const len = Math.max(a.pre.length, b.pre.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= a.pre.length) return -1
    if (i >= b.pre.length) return 1
    const x = a.pre[i]!
    const y = b.pre[i]!
    if (x === y) continue
    const xNum = typeof x === 'number'
    const yNum = typeof y === 'number'
    if (xNum && yNum) return x - y
    if (xNum) return -1
    if (yNum) return 1
    return x < y ? -1 : 1
  }
  return 0
}

export type DshVersionCompatStatus = 'compatible' | 'too-old' | 'too-new' | 'unknown'

export function classifyDshVersion(rawVersion: string): DshVersionCompatStatus {
  const cur = parseSemver(rawVersion)
  const min = parseSemver(DSH_COMPAT_MIN)
  const max = parseSemver(DSH_COMPAT_MAX_EXCLUSIVE)
  if (!cur || !min || !max) return 'unknown'
  if (compareSemver(cur, min) < 0) return 'too-old'
  const effectiveMax: ParsedSemver = max.pre.length === 0 ? { ...max, pre: [0] } : max
  if (compareSemver(cur, effectiveMax) >= 0) return 'too-new'
  return 'compatible'
}

export function probeDshVersion(dshBin: string): { version: string; warning?: string } {
  try {
    const out = execFileSync(dshBin, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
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

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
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

async function killProcessGroup(pgid: number, sigtermGraceMs: number): Promise<void> {
  if (pgid <= 0) return
  try {
    process.kill(-pgid, 'SIGTERM')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return
  }

  const deadline = Date.now() + sigtermGraceMs
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pgid)) return
    await new Promise((r) => setTimeout(r, 40))
  }

  try {
    process.kill(-pgid, 'SIGKILL')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return
  }

  // Brief settle loop so caller assertions immediately see ESRCH
  const killDeadline = Date.now() + 1000
  while (Date.now() < killDeadline) {
    if (!isProcessGroupAlive(pgid)) return
    await new Promise((r) => setTimeout(r, 25))
  }
}

const TRANSIENT_SOCKET_ERRNO = new Set(['ENOENT', 'ECONNREFUSED', 'EAGAIN'])

function formatBackendDiagnosticHint(logPath: string): string {
  return (
    `\nHint: dsc itself is intact; the backend "dsh" process failed to start. ` +
    `Verify "dsh --version", inspect ${logPath}, or reinstall @deepseek-ai/dsh@${DSH_RECOMMENDED_VERSION}.`
  )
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
        `Backend spawn failed: ${spawnErr.message}${tail ? `\n${tail}` : ''}${formatBackendDiagnosticHint(logPath)}`,
        { logPath, logTail: tail, cause: spawnErr },
      )
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      const tail = readLogTail(logPath)
      throw new SupervisorError(
        'BACKEND_EXITED_EARLY',
        `Backend exited before ready (code=${String(child.exitCode)}, signal=${String(child.signalCode)})${tail ? `\n${tail}` : ''}${formatBackendDiagnosticHint(logPath)}`,
        { logPath, logTail: tail },
      )
    }
    if (signal.aborted) {
      const tail = readLogTail(logPath)
      throw new SupervisorError(
        'STARTUP_TIMEOUT',
        `Timed out waiting for backend socket at ${socketPath}${tail ? `\n${tail}` : ''}${formatBackendDiagnosticHint(logPath)}`,
        { logPath, logTail: tail },
      )
    }
    if (fs.existsSync(socketPath)) {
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
            `Timed out connecting to backend socket at ${socketPath}${tail ? `\n${tail}` : ''}`,
            { logPath, logTail: tail, cause: err },
          )
        }
        const rawErr = err instanceof ProtocolError && err.cause instanceof Error ? err.cause : err
        const errno = (rawErr as NodeJS.ErrnoException | undefined)?.code
        if (errno && !TRANSIENT_SOCKET_ERRNO.has(errno)) {
          const tail = readLogTail(logPath)
          throw new SupervisorError(
            'SOCKET_CONNECT_FAILED',
            `Failed to connect to backend socket at ${socketPath} (${errno}): ${(err as Error).message}${tail ? `\n${tail}` : ''}`,
            { logPath, logTail: tail, cause: err },
          )
        }
      }
    }
    await new Promise((r) => setTimeout(r, 35))
  }
}

export class DshSupervisor {
  private readonly options: SupervisorOptions
  private running: RunningBackend | null = null

  constructor(options: SupervisorOptions) {
    this.options = options
  }

  async start(): Promise<RunningBackend> {
    const { config, mcpServers, spawnSpec } = this.options
    const warnings: string[] = []

    if (!spawnSpec?.skipVersionCheck) {
      const probed = probeDshVersion(config.dshBin)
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
      fs.closeSync(logFd)
      fs.rmSync(runDir, { recursive: true, force: true })
      throw new SupervisorError('SPAWN_FAILED', `Failed to spawn ${command}: ${(err as Error).message}`, {
        cause: err,
      })
    } finally {
      try {
        fs.closeSync(logFd)
      } catch {
        // already closed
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

    let client: NdjsonSocketClient | null = null
    let engine: ClientEngine | null = null
    let cleanupPromise: Promise<void> | null = null

    const cleanup = (graceful: boolean): Promise<void> => {
      if (cleanupPromise) return cleanupPromise
      cleanupPromise = (async () => {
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

        await killProcessGroup(pgid, sigtermGraceMs)

        if (!this.options.keepLogsOnExit) {
          try {
            fs.rmSync(runDir, { recursive: true, force: true })
          } catch {
            // Best-effort cleanup
          }
        }
        this.running = null
      })()
      return cleanupPromise
    }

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
                `runtime.init timed out after ${totalTimeoutMs}ms${tail ? `\n${tail}` : ''}`,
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
      return backend
    } catch (err) {
      await cleanup(false)
      if (err instanceof SupervisorError || err instanceof ProtocolError) {
        throw err
      }
      const tail = readLogTail(logPath)
      throw new SupervisorError('STARTUP_FAILED', (err as Error).message, {
        logPath,
        logTail: tail,
        cause: err,
      })
    }
  }

  async shutdown(): Promise<void> {
    if (this.running) {
      await this.running.shutdown()
    }
  }
}
