/**
 * DSH session write-lease inspection and safe orphan reclamation.
 *
 * Upstream DSH holds a POSIX flock on `<sessionDir>/session.lock` for the
 * lifetime of the writer process. A dead process automatically releases the
 * kernel lock, but a detached orphan dsh keeps holding it forever. This
 * module identifies the flock holder (Linux /proc/locks) or, on platforms
 * without lock metadata, scans open-file candidates while ignoring unrelated
 * readers, proves orphan status fail-closed, and only then terminates the
 * verified process group. The retried resume RPC is the sole judge of whether
 * the lock is now available.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ProtocolError, type ClientEngine, type SessionResumeParams, type SessionResumeResult } from '../protocol/types.js'
import {
  cleanupBackendRunDir,
  findBackendRecordByPid,
  isProcessIdentityAlive,
  isZombieState,
  killProcessGroup,
  looksLikeDscManagedDsh,
  readProcessInfo,
  recordMatchesProcess,
  removeBackendRecord,
  type ProcessInfo,
  type StoredBackendRecord,
} from './process-lifecycle.js'

export const SESSION_LOCK_FILENAME = 'session.lock'

export type LockInspectionSource = 'flock' | 'open-files'

export type ActiveLockHolderKind = 'dsc' | 'desktop' | 'dsh'

export interface SessionLockReclaimOptions {
  dshHome: string
  sessionId: string
  cwd?: string
  stateDir?: string
  sigtermGraceMs?: number
}

export interface SessionLockReclaimResult {
  status: 'free' | 'reclaimed' | 'active' | 'unknown'
  lockPath?: string
  holderPid?: number
  holderKind?: ActiveLockHolderKind
  killedPids?: number[]
  source?: LockInspectionSource
  inspectionFailed?: boolean
}

export interface SessionLockInspectionResult {
  status: 'free' | 'active' | 'orphan' | 'unknown'
  lockPath?: string
  holderPid?: number
  holderKind?: ActiveLockHolderKind
  source?: LockInspectionSource
  inspectionFailed?: boolean
  orphanPids?: number[]
}

export interface ResumeReclaimOptions {
  dshHome?: string
  cwd?: string
  stateDir?: string
  locale?: 'zh' | 'en'
  sigtermGraceMs?: number
}

export interface ResumeReclaimOutcome {
  result: SessionResumeResult
  reclaimed: boolean
  reclaimedPids: number[]
}

export interface ProcLockTarget {
  major: number
  minor: number
  inode: bigint
}

function encodeSegment(raw: string): string {
  if (raw.length === 0) return '~0000'
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch
    } else {
      out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
    }
  }
  return out
}

function projectKey(cwd: string): string {
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/** Locate the upstream DSH lock file for a session, scanning project dirs when cwd is unknown. */
export function resolveSessionLockPath(dshHome: string, sessionId: string, cwd?: string): string | null {
  const sessionsRoot = path.join(dshHome, 'sessions')
  const encodedId = encodeSegment(sessionId)
  if (cwd !== undefined && cwd.length > 0) {
    const direct = path.join(sessionsRoot, projectKey(cwd), encodedId, SESSION_LOCK_FILENAME)
    if (fs.existsSync(direct)) return direct
  }
  let projectDirs: string[]
  try {
    projectDirs = fs
      .readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return null
  }
  for (const projectDir of projectDirs) {
    const candidate = path.join(sessionsRoot, projectDir, encodedId, SESSION_LOCK_FILENAME)
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function realpathOrSelf(target: string): string {
  try {
    return fs.realpathSync(target)
  } catch {
    return target
  }
}

/** Decode a Linux dev_t with the glibc makedev/major/minor bit layout. */
export function decodeLinuxDevice(dev: bigint): { major: number; minor: number } {
  const major = ((dev & 0x00000000000fff00n) >> 8n) | ((dev & 0xfffff00000000000n) >> 32n)
  const minor = (dev & 0xffn) | ((dev & 0x00000ffffff00000n) >> 12n)
  return { major: Number(major), minor: Number(minor) }
}

/**
 * Parse Linux /proc/locks for the process holding an exclusive FLOCK on the
 * target device/inode. Blocked waiters (prefixed with `->`) are ignored.
 */
export function parseProcLocksFlockHolders(content: string, target: ProcLockTarget): number[] {
  const pids = new Set<number>()
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const tokens = line.split(/\s+/)
    if (tokens.length < 8) continue
    if (tokens[1] === '->') continue
    if (tokens[1] !== 'FLOCK') continue
    let locatorIndex = -1
    for (let i = 2; i < tokens.length; i += 1) {
      if (/^[0-9a-fA-F]+:[0-9a-fA-F]+:\d+$/.test(tokens[i] ?? '')) {
        locatorIndex = i
        break
      }
    }
    if (locatorIndex < 3) continue
    const pid = Number(tokens[locatorIndex - 1])
    if (!Number.isInteger(pid) || pid <= 0) continue
    const [majorHex, minorHex, inodeStr] = (tokens[locatorIndex] ?? '').split(':')
    if (majorHex === undefined || minorHex === undefined || inodeStr === undefined) continue
    if (!/^[0-9a-fA-F]+$/.test(majorHex) || !/^[0-9a-fA-F]+$/.test(minorHex) || !/^\d+$/.test(inodeStr)) {
      continue
    }
    const major = Number.parseInt(majorHex, 16)
    const minor = Number.parseInt(minorHex, 16)
    const inode = BigInt(inodeStr)
    if (major === target.major && minor === target.minor && inode === target.inode) {
      pids.add(pid)
    }
  }
  return [...pids]
}

function linuxLockTarget(lockPath: string): ProcLockTarget | null {
  try {
    const stat = fs.statSync(lockPath, { bigint: true })
    return { ...decodeLinuxDevice(stat.dev), inode: stat.ino }
  } catch {
    return null
  }
}

type ProcessInfoCache = Map<number, ProcessInfo | null>

function readCachedProcessInfo(pid: number, cache: ProcessInfoCache): ProcessInfo | null {
  if (cache.has(pid)) return cache.get(pid) ?? null
  const info = readProcessInfo(pid)
  cache.set(pid, info)
  return info
}

function isProcessAliveWithCache(pid: number, cache: ProcessInfoCache): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') return false
  }
  const info = readCachedProcessInfo(pid, cache)
  if (!info) return true
  return !isZombieState(info.state)
}

/** Exact flock holder PIDs on Linux; null when lock metadata is unavailable. */
function findFlockHolderPidsInternal(lockPath: string, cache: ProcessInfoCache): number[] | null {
  if (process.platform !== 'linux') return null
  const target = linuxLockTarget(lockPath)
  if (!target) return null
  let content: string
  try {
    content = fs.readFileSync('/proc/locks', 'utf8')
  } catch {
    return null
  }
  return parseProcLocksFlockHolders(content, target).filter((pid) => isProcessAliveWithCache(pid, cache))
}

export function findFlockHolderPids(lockPath: string): number[] | null {
  return findFlockHolderPidsInternal(lockPath, new Map())
}

function parsePidLines(output: string, cache: ProcessInfoCache): number[] {
  const pids = new Set<number>()
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!/^\d+$/.test(trimmed)) continue
    const pid = Number.parseInt(trimmed, 10)
    if (Number.isInteger(pid) && pid > 0 && isProcessAliveWithCache(pid, cache)) pids.add(pid)
  }
  return [...pids]
}

/** PIDs with an open descriptor on the lock file (not necessarily holding the flock). */
function findLockFileOpenersInternal(lockPath: string, cache: ProcessInfoCache): number[] | null {
  const resolved = realpathOrSelf(lockPath)
  if (process.platform === 'linux') {
    const pids = new Set<number>()
    let entries: string[]
    try {
      entries = fs.readdirSync('/proc')
    } catch {
      return null
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue
      const fdDir = `/proc/${entry}/fd`
      let fds: string[]
      try {
        fds = fs.readdirSync(fdDir)
      } catch {
        continue
      }
      for (const fd of fds) {
        try {
          const target = fs.readlinkSync(path.join(fdDir, fd))
          if (target === resolved || target === lockPath) {
            pids.add(Number(entry))
            break
          }
        } catch {
          // Descriptor may close while scanning.
        }
      }
    }
    return [...pids].filter((pid) => isProcessAliveWithCache(pid, cache))
  }
  try {
    const out = execFileSync('lsof', ['-t', lockPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    })
    return parsePidLines(out, cache)
  } catch (err) {
    const failure = err as { code?: string; status?: number; stdout?: string }
    if (failure.code === 'ENOENT') return null
    if (typeof failure.stdout === 'string' && failure.stdout.trim() !== '') {
      return parsePidLines(failure.stdout, cache)
    }
    if (failure.status === 1) return []
    return null
  }
}

export function findLockFileOpeners(lockPath: string): number[] | null {
  return findLockFileOpenersInternal(lockPath, new Map())
}

function inspectLockSource(
  lockPath: string,
  cache: ProcessInfoCache,
): { source: LockInspectionSource; pids: number[] } | null {
  const flockPids = findFlockHolderPidsInternal(lockPath, cache)
  if (flockPids !== null) return { source: 'flock', pids: flockPids }
  const openerPids = findLockFileOpenersInternal(lockPath, cache)
  if (openerPids === null) return null
  return { source: 'open-files', pids: openerPids }
}

/** Backwards-compatible alias returning the best-known holder/candidate PIDs. */
export function findLockHolderPids(lockPath: string): number[] | null {
  const inspected = inspectLockSource(lockPath, new Map())
  return inspected ? inspected.pids : null
}

type HolderClass =
  | { kind: 'gone' }
  | { kind: 'unknown' }
  | { kind: 'active-dsh'; pid: number; holderKind: ActiveLockHolderKind }
  | { kind: 'unrelated' }
  | { kind: 'orphan'; pid: number; pgid: number; stored: StoredBackendRecord | null }

export function looksLikeDesktopHarness(args: string): boolean {
  return (
    args.includes('@deepseek-ai/dsh-desktop-host') ||
    args.includes('DeepSeek Harness.app') ||
    /(?:^|[\s/])dsh-desktop-host(?:[\s/]|$)/.test(args)
  )
}

function classifyActiveHolderKind(args: string): ActiveLockHolderKind {
  if (looksLikeDesktopHarness(args)) return 'desktop'
  if (looksLikeDscManagedDsh(args)) return 'dsc'
  return 'dsh'
}

function looksLikeAnyDsh(args: string): boolean {
  if (looksLikeDscManagedDsh(args)) return true
  if (looksLikeDesktopHarness(args)) return true
  if (/(?:^|[\s/])dsh(?:\s|$)/.test(args)) return true
  return args.includes('@deepseek-ai/dsh')
}

function classifyHolder(
  pid: number,
  stateDir?: string,
  cache: ProcessInfoCache = new Map(),
): HolderClass {
  const info = readCachedProcessInfo(pid, cache)
  if (!info) {
    return isProcessAliveWithCache(pid, cache) ? { kind: 'unknown' } : { kind: 'gone' }
  }
  if (isZombieState(info.state)) return { kind: 'gone' }

  const stored = findBackendRecordByPid(pid, stateDir)
  if (stored) {
    if (!recordMatchesProcess(stored.record, info)) {
      return looksLikeAnyDsh(info.args)
        ? { kind: 'active-dsh', pid, holderKind: classifyActiveHolderKind(info.args) }
        : { kind: 'unknown' }
    }
    if (isProcessIdentityAlive(stored.record.dscPid, stored.record.dscStartTime)) {
      return { kind: 'active-dsh', pid, holderKind: 'dsc' }
    }
    return { kind: 'orphan', pid, pgid: stored.record.dshPgid, stored }
  }

  if (info.ppid === 1 && info.pgid === pid && looksLikeDscManagedDsh(info.args)) {
    return { kind: 'orphan', pid, pgid: pid, stored: null }
  }
  if (looksLikeAnyDsh(info.args)) {
    return { kind: 'active-dsh', pid, holderKind: classifyActiveHolderKind(info.args) }
  }
  return { kind: 'unrelated' }
}

interface InternalLockState {
  status: 'free' | 'active' | 'orphan' | 'unknown'
  lockPath?: string
  source?: LockInspectionSource
  inspectionFailed: boolean
  holderPid?: number
  holderKind?: ActiveLockHolderKind
  orphans: Array<{ pid: number; pgid: number; stored: StoredBackendRecord | null }>
}

function inspectInternal(lockPath: string, stateDir?: string): InternalLockState {
  const infoCache: ProcessInfoCache = new Map()
  const sourceInfo = inspectLockSource(lockPath, infoCache)
  if (sourceInfo === null) {
    return { status: 'unknown', lockPath, inspectionFailed: true, orphans: [] }
  }
  const { source, pids } = sourceInfo
  if (pids.length === 0) {
    return { status: 'free', lockPath, source, inspectionFailed: false, orphans: [] }
  }

  const orphans: InternalLockState['orphans'] = []
  const activeHolders: Array<{ pid: number; holderKind: ActiveLockHolderKind }> = []
  let unresolved = false
  for (const pid of pids) {
    const classified = classifyHolder(pid, stateDir, infoCache)
    if (classified.kind === 'gone' || classified.kind === 'unrelated') continue
    if (classified.kind === 'orphan') {
      orphans.push({ pid: classified.pid, pgid: classified.pgid, stored: classified.stored })
    } else if (classified.kind === 'active-dsh') {
      activeHolders.push({ pid: classified.pid, holderKind: classified.holderKind })
    } else {
      unresolved = true
    }
  }

  if (source === 'flock') {
    if (activeHolders.length > 0) {
      const primary = activeHolders[0]!
      return {
        status: 'active',
        lockPath,
        source,
        inspectionFailed: false,
        holderPid: primary.pid,
        holderKind: primary.holderKind,
        orphans: [],
      }
    }
    if (unresolved) {
      return { status: 'unknown', lockPath, source, inspectionFailed: false, orphans: [] }
    }
    if (orphans.length > 0) {
      return {
        status: 'orphan',
        lockPath,
        source,
        inspectionFailed: false,
        holderPid: orphans[0]?.pid,
        orphans,
      }
    }
    return { status: 'free', lockPath, source, inspectionFailed: false, orphans: [] }
  }

  // Open-file fallback: unrelated readers never block orphan reclamation or
  // become the reported blocker; only proven orphans are actionable.
  if (orphans.length > 0) {
    return {
      status: 'orphan',
      lockPath,
      source,
      inspectionFailed: false,
      holderPid: orphans[0]?.pid,
      orphans,
    }
  }
  if (activeHolders.length > 0) {
    const primary = activeHolders[0]!
    return {
      status: 'active',
      lockPath,
      source,
      inspectionFailed: false,
      holderPid: primary.pid,
      holderKind: primary.holderKind,
      orphans: [],
    }
  }
  if (unresolved) {
    return { status: 'unknown', lockPath, source, inspectionFailed: false, orphans: [] }
  }
  return { status: 'free', lockPath, source, inspectionFailed: false, orphans: [] }
}

/** Inspect the lock without signaling any process. */
export function inspectSessionLock(options: Omit<SessionLockReclaimOptions, 'sigtermGraceMs'>): SessionLockInspectionResult {
  const lockPath = resolveSessionLockPath(options.dshHome, options.sessionId, options.cwd)
  if (!lockPath) return { status: 'free', inspectionFailed: false }
  const state = inspectInternal(lockPath, options.stateDir)
  return {
    status: state.status,
    ...(state.lockPath !== undefined ? { lockPath: state.lockPath } : {}),
    ...(state.holderPid !== undefined ? { holderPid: state.holderPid } : {}),
    ...(state.holderKind !== undefined ? { holderKind: state.holderKind } : {}),
    ...(state.source !== undefined ? { source: state.source } : {}),
    inspectionFailed: state.inspectionFailed,
    ...(state.status === 'orphan' ? { orphanPids: state.orphans.map((entry) => entry.pid) } : {}),
  }
}

/**
 * Reclaim a session lock by terminating only proven orphan holders. Active or
 * unverifiable processes are never signaled. Callers treat the retried resume
 * RPC as the sole authority on whether the lock is now available.
 */
export async function reclaimOrphanedSessionLock(
  options: SessionLockReclaimOptions,
): Promise<SessionLockReclaimResult> {
  const lockPath = resolveSessionLockPath(options.dshHome, options.sessionId, options.cwd)
  if (!lockPath) return { status: 'free', inspectionFailed: false }

  const state = inspectInternal(lockPath, options.stateDir)
  if (state.status === 'free') {
    return {
      status: 'free',
      lockPath,
      inspectionFailed: state.inspectionFailed,
      ...(state.source !== undefined ? { source: state.source } : {}),
    }
  }
  if (state.status === 'active') {
    return {
      status: 'active',
      lockPath,
      inspectionFailed: false,
      ...(state.holderPid !== undefined ? { holderPid: state.holderPid } : {}),
      ...(state.holderKind !== undefined ? { holderKind: state.holderKind } : {}),
      ...(state.source !== undefined ? { source: state.source } : {}),
    }
  }
  if (state.status === 'unknown') {
    return {
      status: 'unknown',
      lockPath,
      inspectionFailed: state.inspectionFailed,
      ...(state.source !== undefined ? { source: state.source } : {}),
    }
  }

  const killedPids: number[] = []
  const killedPgids = new Set<number>()
  const graceMs = options.sigtermGraceMs ?? 1200
  for (const target of state.orphans) {
    const verify = (): boolean => {
      const info = readProcessInfo(target.pid)
      if (!info || isZombieState(info.state)) return false
      if (target.stored) {
        if (!recordMatchesProcess(target.stored.record, info)) return false
        if (isProcessIdentityAlive(target.stored.record.dscPid, target.stored.record.dscStartTime)) return false
        return true
      }
      return info.ppid === 1 && info.pgid === target.pid && looksLikeDscManagedDsh(info.args)
    }
    if (!verify()) continue
    let ok = true
    if (!killedPgids.has(target.pgid)) {
      killedPgids.add(target.pgid)
      ok = await killProcessGroup(target.pgid, graceMs, verify)
    }
    if (!ok) continue
    killedPids.push(target.pid)
    if (target.stored) {
      removeBackendRecord(target.stored.filePath)
      cleanupBackendRunDir(target.stored.record.runDir)
    }
  }

  if (killedPids.length > 0) {
    return {
      status: 'reclaimed',
      lockPath,
      holderPid: killedPids[0],
      killedPids,
      inspectionFailed: false,
      ...(state.source !== undefined ? { source: state.source } : {}),
    }
  }

  const after = inspectInternal(lockPath, options.stateDir)
  if (after.status === 'active') {
    return {
      status: 'active',
      lockPath,
      inspectionFailed: false,
      ...(after.holderPid !== undefined ? { holderPid: after.holderPid } : {}),
      ...(after.holderKind !== undefined ? { holderKind: after.holderKind } : {}),
      ...(after.source !== undefined ? { source: after.source } : {}),
    }
  }
  if (after.status === 'free') {
    return {
      status: 'free',
      lockPath,
      inspectionFailed: false,
      ...(after.source !== undefined ? { source: after.source } : {}),
    }
  }
  return {
    status: 'unknown',
    lockPath,
    inspectionFailed: after.inspectionFailed,
    ...(after.holderPid !== undefined ? { holderPid: after.holderPid } : {}),
    ...(after.source !== undefined ? { source: after.source } : {}),
  }
}

export function formatSessionInUseMessage(
  locale: 'zh' | 'en',
  sessionId: string,
  result: Pick<SessionLockReclaimResult, 'status' | 'holderPid' | 'holderKind' | 'lockPath' | 'inspectionFailed'>,
): string {
  const pid = result.holderPid
  const holderKind = result.holderKind
  if (locale === 'zh') {
    if (result.status === 'active') {
      if (holderKind === 'desktop') {
        if (pid !== undefined) {
          return `会话 ${sessionId} 正在被 DeepSeek Harness 桌面端使用（PID ${pid}）。请先在桌面端关闭该会话或退出 DeepSeek Harness，或改用新会话（去掉 -c/-r 启动 dsc）。`
        }
        return `会话 ${sessionId} 正在被 DeepSeek Harness 桌面端使用。请先在桌面端关闭该会话或退出 DeepSeek Harness，或改用新会话（去掉 -c/-r 启动 dsc）。`
      }
      if (holderKind === 'dsh') {
        if (pid !== undefined) {
          return `会话 ${sessionId} 正在被另一个 dsh 进程使用（PID ${pid}）。请先退出使用该会话的 dsh 进程，或改用新会话（去掉 -c/-r 启动 dsc）。`
        }
        return `会话 ${sessionId} 正被另一个 dsh/dsc 进程使用。请先退出使用该会话的其他终端，或改用新会话（去掉 -c/-r 启动 dsc）。`
      }
      if (pid !== undefined) {
        return `会话 ${sessionId} 正在被另一个进程使用（PID ${pid}）。请先在另一个终端退出使用该会话的 dsc，或改用新会话（去掉 -c/-r 启动 dsc）。`
      }
      return `会话 ${sessionId} 正被另一个 dsh/dsc 进程使用。请先退出使用该会话的其他终端，或改用新会话（去掉 -c/-r 启动 dsc）。`
    }
    if (result.status === 'unknown') {
      if (result.inspectionFailed) {
        return `未能检查会话 ${sessionId} 的锁占用状态。请退出使用该会话的其他 dsc 或 DSH 进程后重试。`
      }
      if (pid !== undefined) {
        return `未能自动回收会话 ${sessionId} 的占用锁（PID ${pid} 仍占用）。请结束该进程后重试（kill ${pid}）。`
      }
      return `会话 ${sessionId} 的占用锁仍未能释放，且未能确认占用进程。请退出使用该会话的其他 dsc 或 DSH 进程后重试。`
    }
    return `会话 ${sessionId} 仍被占用，但未检测到明确的锁持有者。请退出使用该会话的其他 dsc 后重试。`
  }
  if (result.status === 'active') {
    if (holderKind === 'desktop') {
      if (pid !== undefined) {
        return `Session ${sessionId} is in use by the DeepSeek Harness desktop app (PID ${pid}). Close the session or quit DeepSeek Harness first, or start a new session without -c/-r.`
      }
      return `Session ${sessionId} is in use by the DeepSeek Harness desktop app. Close the session or quit DeepSeek Harness first, or start a new session without -c/-r.`
    }
    if (holderKind === 'dsh') {
      if (pid !== undefined) {
        return `Session ${sessionId} is in use by another dsh process (PID ${pid}). Exit the other dsh process using it first, or start a new session without -c/-r.`
      }
      return `Session ${sessionId} is in use by another dsh/dsc process. Exit the other terminal using it first, or start a new session without -c/-r.`
    }
    if (pid !== undefined) {
      return `Session ${sessionId} is in use by another process (PID ${pid}). Exit the other dsc using it first, or start a new session without -c/-r.`
    }
    return `Session ${sessionId} is in use by another dsh/dsc process. Exit the other terminal using it first, or start a new session without -c/-r.`
  }
  if (result.status === 'unknown') {
    if (result.inspectionFailed) {
      return `Could not inspect the lock for session ${sessionId}. Exit any other dsc or DSH process using it and retry.`
    }
    if (pid !== undefined) {
      return `Could not reclaim the lock for session ${sessionId}: PID ${pid} still holds it. Stop that process and retry (kill ${pid}).`
    }
    return `The lock for session ${sessionId} could not be released and no holder could be identified. Exit any other dsc or DSH process using it and retry.`
  }
  return `Session ${sessionId} is still busy, but no clear lock holder was detected. Exit any other dsc using it and retry.`
}

/**
 * Resume a session, reclaiming proven orphan holders and retrying once.
 * Active locks are never killed. The retry result is the sole judge of lock
 * availability; on final failure the lock is re-inspected for an accurate hint.
 */
export async function resumeSessionWithReclaim(
  engine: Pick<ClientEngine, 'resumeSession'>,
  params: SessionResumeParams,
  options: ResumeReclaimOptions = {},
): Promise<ResumeReclaimOutcome> {
  const locale = options.locale ?? 'zh'
  let reclaimed = false
  let reclaimedPids: number[] = []
  let lastError: unknown

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await engine.resumeSession(params)
      return { result, reclaimed, reclaimedPids }
    } catch (error) {
      if (!(error instanceof ProtocolError) || error.code !== 'SESSION_ALREADY_OWNED') {
        throw error
      }
      lastError = error
      if (attempt > 0) {
        let detail: Pick<SessionLockReclaimResult, 'status' | 'holderPid' | 'holderKind' | 'lockPath' | 'inspectionFailed'>
        if (options.dshHome) {
          const inspected = inspectSessionLock({
            dshHome: options.dshHome,
            sessionId: params.sessionId,
            ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
            ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
          })
          if (inspected.status === 'active') {
            detail = {
              status: 'active',
              ...(inspected.holderPid !== undefined ? { holderPid: inspected.holderPid } : {}),
              ...(inspected.holderKind !== undefined ? { holderKind: inspected.holderKind } : {}),
              ...(inspected.lockPath !== undefined ? { lockPath: inspected.lockPath } : {}),
              inspectionFailed: false,
            }
          } else if (inspected.status === 'unknown') {
            detail = { status: 'unknown', inspectionFailed: inspected.inspectionFailed === true }
          } else if (inspected.status === 'orphan' && inspected.holderPid !== undefined) {
            detail = { status: 'unknown', holderPid: inspected.holderPid, inspectionFailed: false }
          } else {
            detail = { status: 'unknown', inspectionFailed: false }
          }
        } else {
          detail = { status: 'active' }
        }
        throw new ProtocolError(
          'SESSION_ALREADY_OWNED',
          formatSessionInUseMessage(locale, params.sessionId, detail),
          { cause: error },
        )
      }
      if (!options.dshHome) {
        throw new ProtocolError(
          'SESSION_ALREADY_OWNED',
          formatSessionInUseMessage(locale, params.sessionId, { status: 'active' }),
          { cause: error },
        )
      }
      const reclaim = await reclaimOrphanedSessionLock({
        dshHome: options.dshHome,
        sessionId: params.sessionId,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
        ...(options.sigtermGraceMs !== undefined ? { sigtermGraceMs: options.sigtermGraceMs } : {}),
      })
      if (reclaim.status === 'reclaimed') {
        reclaimed = true
        reclaimedPids = reclaim.killedPids ?? []
        continue
      }
      if (reclaim.status === 'free' || reclaim.status === 'unknown') {
        // Let the retried resume RPC decide whether the lock is available.
        continue
      }
      if (reclaim.status === 'active' && reclaim.source === 'open-files') {
        // On platforms without exact flock metadata, an open-file candidate
        // that looks like DSH may still be an unrelated opener. Never short
        // circuit on it: retry once and let the resume RPC decide.
        continue
      }
      throw new ProtocolError(
        'SESSION_ALREADY_OWNED',
        formatSessionInUseMessage(locale, params.sessionId, reclaim),
        { cause: error },
      )
    }
  }

  throw new ProtocolError(
    'SESSION_ALREADY_OWNED',
    formatSessionInUseMessage(locale, params.sessionId, { status: 'unknown', inspectionFailed: false }),
    { cause: lastError },
  )
}
