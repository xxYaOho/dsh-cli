/**
 * POSIX process inspection, process-group teardown, and the per-user backend
 * registry used to reap dsh processes whose owning dsc died abruptly.
 *
 * Security posture is fail-closed: identity fields must be complete and match
 * strictly, process groups are only signaled when the target is the verified
 * group leader, registry state lives in a UID-owned 0700 directory, and run
 * directories are only deleted after identity confirmation and path checks.
 */

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Internal/test-only override for the isolated backend registry directory. */
export const BACKEND_STATE_DIR_ENV = 'DSC_BACKEND_STATE_DIR'

const RUN_DIR_NAME = /^dsh-cli-[0-9a-f]{12}$/
const PRIVATE_STATE_PREFIX = 'dsc-backends-'

export interface ProcessInfo {
  pid: number
  ppid: number
  pgid: number
  /** POSIX process state token from /proc stat or ps stat (for example S, R, Z, X). */
  state: string
  startTime: string | null
  args: string
}

export interface BackendRecord {
  version: 1
  dscPid: number
  dscStartTime: string
  dshPid: number
  dshPgid: number
  dshStartTime: string
  runDir: string
  socketPath: string
  logPath: string
  createdAt: number
}

export interface StoredBackendRecord {
  record: BackendRecord
  filePath: string
}

export interface ReapedBackend {
  dshPid: number
  dscPid: number
  runDir: string
  killed: boolean
}

export interface ReapOptions {
  stateDir?: string
  sigtermGraceMs?: number
  currentPid?: number
}

export type ProcessVerifier = () => boolean

let privateFallbackStateDir: string | null = null

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function isZombieState(state: string): boolean {
  if (state.length === 0) return false
  const first = state[0]
  return first === 'Z' || first === 'X'
}

function sleepSync(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Validate a registry directory: real directory, not a symlink, owned by us, mode 0700. */
export function isTrustedBackendStateDir(dir: string, expectedUid?: number | null): boolean {
  const uid = expectedUid === undefined ? currentUid() : expectedUid
  if (uid === null) return false
  try {
    const stat = fs.lstatSync(dir)
    return (
      stat.isDirectory() &&
      !stat.isSymbolicLink() &&
      stat.uid === uid &&
      (stat.mode & 0o777) === 0o700
    )
  } catch {
    return false
  }
}

function ensureTrustedCandidateDir(dir: string): boolean {
  if (isTrustedBackendStateDir(dir)) return true
  try {
    fs.lstatSync(dir)
    // Existing path that is not a trusted directory: never chmod, read, or write it.
    return false
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false
  }
  try {
    fs.mkdirSync(dir, { mode: 0o700 })
  } catch {
    return false
  }
  return isTrustedBackendStateDir(dir)
}

function ensurePrivateFallbackStateDir(): string {
  if (privateFallbackStateDir !== null && isTrustedBackendStateDir(privateFallbackStateDir)) {
    return privateFallbackStateDir
  }
  let baseTmp: string
  try {
    baseTmp = fs.realpathSync(os.tmpdir())
  } catch {
    baseTmp = os.tmpdir()
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const dir = fs.mkdtempSync(path.join(baseTmp, PRIVATE_STATE_PREFIX))
    try {
      fs.chmodSync(dir, 0o700)
    } catch {
      // Newly created private directory; validation below still enforces 0700.
    }
    if (isTrustedBackendStateDir(dir)) {
      privateFallbackStateDir = dir
      return dir
    }
  }
  throw new Error('Failed to create a private backend state directory')
}

export function resolveBackendStateDir(override?: string): string {
  const configured = override?.trim() || process.env[BACKEND_STATE_DIR_ENV]?.trim()
  const uid = currentUid()
  const primary =
    configured && configured.length > 0
      ? configured
      : uid !== null
        ? path.join(os.tmpdir(), `dsc-backends-${uid}`)
        : null
  if (primary !== null && ensureTrustedCandidateDir(primary)) return primary
  return ensurePrivateFallbackStateDir()
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') return false
  }
  const info = readProcessInfo(pid)
  if (!info) return true
  return !isZombieState(info.state)
}

function listLiveGroupMembers(pgid: number): boolean | null {
  if (process.platform === 'linux') {
    let entries: string[]
    try {
      entries = fs.readdirSync('/proc')
    } catch {
      return null
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue
      try {
        const raw = fs.readFileSync(`/proc/${entry}/stat`, 'utf8')
        const closeIndex = raw.lastIndexOf(')')
        if (closeIndex === -1) continue
        const fields = raw.slice(closeIndex + 2).trim().split(/\s+/)
        if (Number(fields[2]) === pgid && !isZombieState(fields[0] ?? '')) return true
      } catch {
        // Process may exit or be unreadable while scanning.
      }
    }
    return false
  }
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pgid=', '-o', 'stat='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    })
    for (const line of out.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\S+)/.exec(line)
      if (!match) continue
      if (Number(match[1]) === pgid && !isZombieState(match[2] ?? '')) return true
    }
    return false
  } catch {
    return null
  }
}

export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false
  try {
    process.kill(-pgid, 0)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') return false
  }
  const live = listLiveGroupMembers(pgid)
  if (live === null) return true
  return live
}

/**
 * Read process identity and command line without relying on native addons.
 * Linux uses /proc; macOS/other POSIX uses ps with LC_ALL=C.
 */
export function readProcessInfo(pid: number): ProcessInfo | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
      const closeIndex = raw.lastIndexOf(')')
      if (closeIndex === -1) return null
      const fields = raw.slice(closeIndex + 2).trim().split(/\s+/)
      const state = fields[0] ?? ''
      const ppid = Number(fields[1])
      const pgid = Number(fields[2])
      const startTime = fields[19] ?? null
      if (!Number.isFinite(ppid) || !Number.isFinite(pgid)) return null
      let args = ''
      try {
        args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim()
      } catch {
        // Process may exit between reads; identity fields are still usable.
      }
      return { pid, ppid, pgid, state, startTime, args }
    } catch {
      return null
    }
  }
  try {
    const out = execFileSync(
      'ps',
      ['-ww', '-p', String(pid), '-o', 'ppid=', '-o', 'pgid=', '-o', 'stat=', '-o', 'lstart=', '-o', 'args='],
      {
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C' },
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      },
    )
    const line = out.trimEnd()
    if (line.trim() === '') return null
    const match =
      /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(
        line,
      )
    if (!match) return null
    return {
      pid,
      ppid: Number(match[1]),
      pgid: Number(match[2]),
      state: match[3] ?? '',
      startTime: match[4] ?? null,
      args: match[5] ?? '',
    }
  } catch {
    return null
  }
}

/**
 * Fail-safe owner liveness: only ESRCH proves the process is gone. If kill(0)
 * says it exists but ps/proc cannot be inspected, treat it as still alive.
 */
export function isProcessIdentityAlive(pid: number, startTime: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false
    return true
  }
  const info = readProcessInfo(pid)
  if (!info) return true
  if (isZombieState(info.state)) return false
  if (typeof startTime !== 'string' || startTime.length === 0) return true
  if (info.startTime === null || info.startTime.length === 0) return true
  return info.startTime === startTime
}

/** Match the detached `dsh --profile dsh-cli --patch .../dsh-cli-<12 hex>/runtime.patch.json` invocation. */
export function looksLikeDscManagedDsh(args: string): boolean {
  return /(?:^|\s)--profile\s+dsh-cli\s+--patch\s+\S*dsh-cli-[0-9a-f]{12}[\\/]runtime\.patch\.json(?:\s|$)/.test(
    args,
  )
}

function processGroupVerifyFailed(verify: ProcessVerifier | undefined): boolean {
  if (!verify) return false
  try {
    return !verify()
  } catch {
    return true
  }
}

async function settleGroupExit(): Promise<void> {
  // Yield once so a direct child's exit/SIGCHLD is reaped by the event loop
  // before callers observe the PID directly.
  await new Promise((r) => setTimeout(r, 5))
}

/**
 * A verified target that just received SIGTERM can transiently fail identity
 * checks while exiting (Linux clears /proc/<pid>/cmdline before the process
 * becomes a zombie). Re-check briefly so a dying process is not reported as a
 * live identity mismatch.
 */
async function recheckVerifyAfterSignal(
  pgid: number,
  verify: ProcessVerifier | undefined,
): Promise<'recovered' | 'gone' | 'mismatch'> {
  await new Promise((r) => setTimeout(r, 20))
  if (!processGroupVerifyFailed(verify)) return 'recovered'
  if (isProcessGroupAlive(pgid)) return 'mismatch'
  await settleGroupExit()
  return 'gone'
}

export async function killProcessGroup(
  pgid: number,
  sigtermGraceMs: number,
  verify?: ProcessVerifier,
): Promise<boolean> {
  if (pgid <= 0) return false
  if (processGroupVerifyFailed(verify)) return false
  if (!isProcessGroupAlive(pgid)) return true
  try {
    process.kill(-pgid, 'SIGTERM')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
      await settleGroupExit()
      return true
    }
    return false
  }

  const deadline = Date.now() + sigtermGraceMs
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pgid)) {
      await settleGroupExit()
      return true
    }
    if (processGroupVerifyFailed(verify)) {
      const outcome = await recheckVerifyAfterSignal(pgid, verify)
      if (outcome === 'recovered') continue
      return outcome === 'gone'
    }
    await new Promise((r) => setTimeout(r, 40))
  }

  if (processGroupVerifyFailed(verify)) {
    const outcome = await recheckVerifyAfterSignal(pgid, verify)
    if (outcome !== 'recovered') return outcome === 'gone'
  }
  try {
    process.kill(-pgid, 'SIGKILL')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
      await settleGroupExit()
      return true
    }
    return false
  }

  const killDeadline = Date.now() + 1000
  while (Date.now() < killDeadline) {
    if (!isProcessGroupAlive(pgid)) {
      await settleGroupExit()
      return true
    }
    await new Promise((r) => setTimeout(r, 25))
  }
  return !isProcessGroupAlive(pgid)
}

/**
 * Synchronous bounded teardown for signal/exit paths that must kill the
 * backend before returning to a potentially wedged TTY event loop.
 */
export function killProcessGroupSync(
  pgid: number,
  sigtermGraceMs = 1200,
  verify?: ProcessVerifier,
): boolean {
  if (pgid <= 0) return false
  if (processGroupVerifyFailed(verify)) return false
  if (!isProcessGroupAlive(pgid)) return true
  try {
    process.kill(-pgid, 'SIGTERM')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true
    return false
  }
  const deadline = Date.now() + Math.max(0, sigtermGraceMs)
  while (isProcessGroupAlive(pgid) && Date.now() < deadline) {
    if (processGroupVerifyFailed(verify)) {
      sleepSync(20)
      if (!processGroupVerifyFailed(verify)) continue
      return !isProcessGroupAlive(pgid)
    }
    sleepSync(25)
  }
  if (isProcessGroupAlive(pgid)) {
    if (processGroupVerifyFailed(verify)) {
      sleepSync(20)
      if (processGroupVerifyFailed(verify)) return !isProcessGroupAlive(pgid)
    }
    try {
      process.kill(-pgid, 'SIGKILL')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true
      return false
    }
    const killDeadline = Date.now() + 400
    while (isProcessGroupAlive(pgid) && Date.now() < killDeadline) {
      sleepSync(20)
    }
  }
  return !isProcessGroupAlive(pgid)
}

/**
 * Delete a backend run directory only when the path is structurally safe:
 * absolute, direct child of the real system temp dir, basename exactly
 * `dsh-cli-` plus 12 lowercase hex chars, owned by the current user, and a
 * real directory (not a symlink). Callers must additionally have confirmed
 * process identity before invoking this.
 */
export function cleanupBackendRunDir(runDir: string): boolean {
  if (typeof runDir !== 'string' || runDir.length === 0) return false
  if (!path.isAbsolute(runDir)) return false
  const base = path.basename(runDir)
  if (!RUN_DIR_NAME.test(base)) return false
  let lstat: fs.Stats
  try {
    lstat = fs.lstatSync(runDir)
  } catch {
    return false
  }
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) return false
  const uid = currentUid()
  if (uid !== null && lstat.uid !== uid) return false

  const allowedParents = new Set<string>()
  try {
    allowedParents.add(fs.realpathSync(os.tmpdir()))
  } catch {
    // Ignore missing temp dir; /tmp still checked below.
  }
  try {
    allowedParents.add(fs.realpathSync('/tmp'))
  } catch {
    // Ignore platforms without /tmp.
  }
  let realParent: string
  let realRunDir: string
  try {
    realParent = fs.realpathSync(path.dirname(runDir))
    realRunDir = fs.realpathSync(runDir)
  } catch {
    return false
  }
  if (!allowedParents.has(realParent)) return false
  if (path.dirname(realRunDir) !== realParent || path.basename(realRunDir) !== base) return false
  try {
    fs.rmSync(realRunDir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

export function writeBackendRecord(record: BackendRecord, stateDir?: string): string {
  if (!isCompleteBackendRecord(record)) {
    throw new Error('Refusing to write incomplete backend registry record')
  }
  const dir = resolveBackendStateDir(stateDir)
  const token = crypto.randomBytes(6).toString('hex')
  const filePath = path.join(dir, `backend-${record.dshPid}-${process.pid}-${token}.json`)
  const tmpPath = `${filePath}.tmp`
  fs.writeFileSync(tmpPath, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' })
  fs.renameSync(tmpPath, filePath)
  return filePath
}

export function removeBackendRecord(filePath: string | null | undefined): void {
  if (!filePath) return
  try {
    fs.rmSync(filePath, { force: true })
  } catch {
    // Best-effort cleanup
  }
}

function isCompleteBackendRecord(value: unknown): value is BackendRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    record.version === 1 &&
    isPositiveInt(record.dscPid) &&
    typeof record.dscStartTime === 'string' &&
    record.dscStartTime.length > 0 &&
    isPositiveInt(record.dshPid) &&
    isPositiveInt(record.dshPgid) &&
    typeof record.dshStartTime === 'string' &&
    record.dshStartTime.length > 0 &&
    typeof record.runDir === 'string' &&
    record.runDir.length > 0 &&
    typeof record.socketPath === 'string' &&
    typeof record.logPath === 'string' &&
    typeof record.createdAt === 'number' &&
    Number.isFinite(record.createdAt)
  )
}

function readTrustedRecordFile(filePath: string): BackendRecord | null {
  const uid = currentUid()
  try {
    const stat = fs.lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    if (uid !== null && stat.uid !== uid) return null
    if ((stat.mode & 0o077) !== 0) return null
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return isCompleteBackendRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function readBackendRecords(stateDir?: string): StoredBackendRecord[] {
  const dir = resolveBackendStateDir(stateDir)
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return []
  }
  const records: StoredBackendRecord[] = []
  for (const name of entries) {
    if (!name.startsWith('backend-') || !name.endsWith('.json')) continue
    const filePath = path.join(dir, name)
    const record = readTrustedRecordFile(filePath)
    if (record) records.push({ record, filePath })
  }
  return records
}

export function findBackendRecordByPid(pid: number, stateDir?: string): StoredBackendRecord | null {
  for (const stored of readBackendRecords(stateDir)) {
    if (stored.record.dshPid === pid) return stored
  }
  return null
}

export function recordMatchesProcess(record: BackendRecord, info: ProcessInfo): boolean {
  if (!isCompleteBackendRecord(record)) return false
  if (record.dshPgid !== record.dshPid) return false
  if (record.dshStartTime.length === 0 || record.runDir.length === 0) return false
  if (info.pid !== record.dshPid) return false
  if (isZombieState(info.state)) return false
  if (info.pgid !== record.dshPgid) return false
  if (info.startTime === null || info.startTime.length === 0) return false
  if (info.startTime !== record.dshStartTime) return false
  if (!info.args.includes(record.runDir)) return false
  return true
}

/**
 * Reap backend records whose owning dsc is proven dead. Live or unverifiable
 * owners are left untouched. Records are only signaled when the complete
 * identity matches strictly, and run directories are only deleted after a
 * verified kill.
 */
export async function reapOrphanedBackends(options: ReapOptions = {}): Promise<ReapedBackend[]> {
  const currentPid = options.currentPid ?? process.pid
  const graceMs = options.sigtermGraceMs ?? 1200
  const records = readBackendRecords(options.stateDir)

  const tasks = records.map(async (stored): Promise<ReapedBackend | null> => {
    const { record, filePath } = stored
    if (record.dscPid === currentPid) return null
    if (isProcessIdentityAlive(record.dscPid, record.dscStartTime)) return null

    const info = readProcessInfo(record.dshPid)
    if (!info || !recordMatchesProcess(record, info)) {
      removeBackendRecord(filePath)
      return { dshPid: record.dshPid, dscPid: record.dscPid, runDir: record.runDir, killed: false }
    }

    const verify = (): boolean => {
      if (isProcessIdentityAlive(record.dscPid, record.dscStartTime)) return false
      const current = readProcessInfo(record.dshPid)
      return current !== null && recordMatchesProcess(record, current)
    }
    const killed = await killProcessGroup(record.dshPgid, graceMs, verify)
    if (killed) {
      cleanupBackendRunDir(record.runDir)
    }
    removeBackendRecord(filePath)
    return { dshPid: record.dshPid, dscPid: record.dscPid, runDir: record.runDir, killed }
  })

  const settled = await Promise.all(tasks)
  return settled.filter((entry): entry is ReapedBackend => entry !== null)
}
