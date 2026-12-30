import '../setup-state-dir.mjs'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ProtocolError } from '../../dist/protocol/types.js'
import {
  cleanupBackendRunDir,
  isProcessAlive,
  isTrustedBackendStateDir,
  killProcessGroup,
  killProcessGroupSync,
  looksLikeDscManagedDsh,
  readBackendRecords,
  readProcessInfo,
  reapOrphanedBackends,
  recordMatchesProcess,
  resolveBackendStateDir,
  writeBackendRecord,
  type BackendRecord,
} from '../../dist/cli/process-lifecycle.js'
import {
  decodeLinuxDevice,
  findFlockHolderPids,
  findLockFileOpeners,
  formatSessionInUseMessage,
  inspectSessionLock,
  looksLikeDesktopHarness,
  parseProcLocksFlockHolders,
  reclaimOrphanedSessionLock,
  resolveSessionLockPath,
  resumeSessionWithReclaim,
} from '../../dist/cli/session-lock.js'

const HERE = import.meta.dirname
const DIST_PROCESS_LIFECYCLE = path.resolve(HERE, '../../dist/cli/process-lifecycle.js')
const DIST_SESSION_LOCK = path.resolve(HERE, '../../dist/cli/session-lock.js')
const SETUP_PRELOAD = path.resolve(HERE, '../setup-state-dir.mjs')
const HAS_PYTHON = spawnSync('python3', ['-c', 'import fcntl'], { stdio: 'ignore' }).status === 0

function realTmp(): string {
  try {
    return fs.realpathSync(os.tmpdir())
  } catch {
    return os.tmpdir()
  }
}

function makeTempDir(prefix: string, mode = 0o700): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(dir, mode)
  return dir
}

function makeRunDir(): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const name = `dsh-cli-${crypto.randomBytes(6).toString('hex')}`
    const dir = path.join(realTmp(), name)
    try {
      fs.mkdirSync(dir, { mode: 0o700 })
      fs.chmodSync(dir, 0o700)
      return dir
    } catch {
      // Retry on the astronomically unlikely collision.
    }
  }
  throw new Error('Could not allocate runDir')
}

function isPidAliveRaw(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function waitFor(pred: () => boolean, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function waitPidFile(pidFile: string): Promise<number> {
  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', 8000, `pid file ${path.basename(pidFile)}`)
  return Number(fs.readFileSync(pidFile, 'utf8').trim())
}

function killTracked(pid: number, group: boolean): void {
  if (group) {
    try { process.kill(-pid, 'SIGKILL') } catch {}
  }
  try { process.kill(pid, 'SIGKILL') } catch {}
}

function makeProcessTracker(): {
  track: (pid: number, group?: boolean) => number
  cleanup: () => void
} {
  const tracked: Array<{ pid: number; group: boolean }> = []
  return {
    track: (pid, group = false) => {
      tracked.push({ pid, group })
      return pid
    },
    cleanup: () => {
      for (const entry of tracked) killTracked(entry.pid, entry.group)
    },
  }
}

function writeSleepScript(root: string): string {
  const script = path.join(root, 'sleep-holder.mjs')
  fs.writeFileSync(
    script,
    `import fs from 'node:fs'
const [pidFile] = process.argv.slice(2)
fs.writeFileSync(pidFile, String(process.pid))
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 10_000)
`,
  )
  return script
}

function writeOpenerScript(root: string): string {
  const script = path.join(root, 'opener.mjs')
  fs.writeFileSync(
    script,
    `import fs from 'node:fs'
const [lockPath, pidFile] = process.argv.slice(2)
const fd = fs.openSync(lockPath, 'r')
fs.writeFileSync(pidFile, String(process.pid))
process.on('SIGTERM', () => {
  try { fs.closeSync(fd) } catch {}
  process.exit(0)
})
setInterval(() => {}, 10_000)
`,
  )
  return script
}

function writeFlockScript(root: string): string {
  const script = path.join(root, 'flock-holder.py')
  fs.writeFileSync(
    script,
    `import fcntl, os, signal, sys, time
lock_path, pid_file = sys.argv[1], sys.argv[2]
os.makedirs(os.path.dirname(lock_path), exist_ok=True)
f = open(lock_path, 'a+')
fcntl.flock(f.fileno(), fcntl.LOCK_EX)
with open(pid_file, 'w') as out:
    out.write(str(os.getpid()))
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
signal.signal(signal.SIGINT, lambda *_: sys.exit(0))
while True:
    time.sleep(1)
`,
  )
  return script
}

function isFlockFree(lockPath: string): boolean {
  const script = `import fcntl, sys
f = open(sys.argv[1], 'a+')
try:
    fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
except Exception:
    sys.exit(1)
sys.exit(0)
`
  const res = spawnSync('python3', ['-c', script, lockPath], { stdio: 'ignore' })
  return res.status === 0
}

function makeDummyRecord(overrides: Partial<BackendRecord> & Pick<BackendRecord, 'dshPid' | 'runDir'>): BackendRecord {
  const info = readProcessInfo(overrides.dshPid)
  const runDir = overrides.runDir
  return {
    version: overrides.version ?? 1,
    dscPid: overrides.dscPid ?? 999_999_999,
    dscStartTime: overrides.dscStartTime ?? 'dead-owner',
    dshPid: overrides.dshPid,
    dshPgid: overrides.dshPgid ?? overrides.dshPid,
    dshStartTime: overrides.dshStartTime ?? info?.startTime ?? 'missing-start',
    runDir,
    socketPath: overrides.socketPath ?? path.join(runDir, 'b.sock'),
    logPath: overrides.logPath ?? path.join(runDir, 'dsh.log'),
    createdAt: overrides.createdAt ?? Date.now(),
  }
}

test('cleanupBackendRunDir rejects unsafe names, parents, and symlinks', () => {
  const root = makeTempDir('dsc-cleanup-')
  try {
    // Valid direct temp child.
    const valid = makeRunDir()
    fs.writeFileSync(path.join(valid, 'marker'), 'ok')
    assert.equal(cleanupBackendRunDir(valid), true)
    assert.equal(fs.existsSync(valid), false)

    // Invalid basename with the old prefix.
    const invalidName = path.join(realTmp(), `dsh-cli-important-project-${process.pid}`)
    fs.mkdirSync(invalidName)
    fs.writeFileSync(path.join(invalidName, 'marker'), 'keep')
    assert.equal(cleanupBackendRunDir(invalidName), false)
    assert.equal(fs.existsSync(path.join(invalidName, 'marker')), true)
    fs.rmSync(invalidName, { recursive: true, force: true })

    // Valid basename but nested outside the temp root.
    const nested = path.join(root, `dsh-cli-${crypto.randomBytes(6).toString('hex')}`)
    fs.mkdirSync(nested)
    fs.writeFileSync(path.join(nested, 'marker'), 'keep')
    assert.equal(cleanupBackendRunDir(nested), false)
    assert.equal(fs.existsSync(path.join(nested, 'marker')), true)

    // Symlink named like a runDir must never be followed/deleted.
    const victim = path.join(root, 'victim')
    fs.mkdirSync(victim)
    fs.writeFileSync(path.join(victim, 'marker'), 'keep')
    const symlink = path.join(realTmp(), `dsh-cli-${crypto.randomBytes(6).toString('hex')}`)
    fs.symlinkSync(victim, symlink)
    assert.equal(cleanupBackendRunDir(symlink), false)
    assert.equal(fs.existsSync(path.join(victim, 'marker')), true)
    fs.rmSync(symlink, { force: true })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('reapOrphanedBackends never kills or deletes on identity mismatches and forged records', { timeout: 60_000 }, async () => {
  const root = makeTempDir('dsc-reap-failclosed-')
  const stateDir = makeTempDir('dsc-state-')
  const tracker = makeProcessTracker()
  try {
    const sleepScript = writeSleepScript(root)
    const runDir = makeRunDir()
    fs.writeFileSync(path.join(runDir, 'marker'), 'keep')

    // 1. Valid record identity fields, but forged group id pointing at another group:
    // neither the dummy backend nor the other group's leader may be signaled and
    // the run directory must remain because no kill was verified.
    {
      const dummyPid = await spawnDetachedSleep(sleepScript, path.join(root, 'dummy1.pid'), [runDir])
      tracker.track(dummyPid, true)
      const victimPid = await spawnDetachedSleep(sleepScript, path.join(root, 'victim1.pid'), [])
      tracker.track(victimPid, true)
      const record = makeDummyRecord({
        dshPid: dummyPid,
        dshPgid: victimPid,
        runDir,
      })
      assert.equal(recordMatchesProcess(record, readProcessInfo(dummyPid)!), false)
      writeBackendRecord(record, stateDir)
      const reaped = await reapOrphanedBackends({ stateDir, sigtermGraceMs: 100 })
      assert.equal(reaped.length, 1)
      assert.equal(reaped[0]?.killed, false)
      assert.equal(isPidAliveRaw(dummyPid), true)
      assert.equal(isPidAliveRaw(victimPid), true)
      assert.equal(fs.existsSync(path.join(runDir, 'marker')), true)
    }

    // 2. Forged record where dshPid is a non-leader member of another process group.
    {
      const groupLeaderScript = path.join(root, 'group-leader.mjs')
      fs.writeFileSync(
        groupLeaderScript,
        `import { spawn } from 'node:child_process'
import fs from 'node:fs'
const [childScript, childPidFile, extra] = process.argv.slice(2)
spawn(process.execPath, [childScript, childPidFile, extra], { stdio: 'ignore' })
fs.writeFileSync(${JSON.stringify(path.join(root, 'leader2.pid'))}, String(process.pid))
setInterval(() => {}, 10_000)
`,
      )
      const leader = spawn(
        process.execPath,
        [groupLeaderScript, sleepScript, path.join(root, 'member2.pid'), runDir],
        { detached: true, stdio: 'ignore' },
      )
      leader.unref()
      const leaderPid = leader.pid!
      tracker.track(leaderPid, true)
      await waitPidFile(path.join(root, 'leader2.pid'))
      const memberPid = await waitPidFile(path.join(root, 'member2.pid'))
      tracker.track(memberPid, false)
      const record = makeDummyRecord({
        dshPid: memberPid,
        dshPgid: leaderPid,
        runDir,
      })
      assert.equal(recordMatchesProcess(record, readProcessInfo(memberPid)!), false)
      writeBackendRecord(record, stateDir)
      const reaped = await reapOrphanedBackends({ stateDir, sigtermGraceMs: 100 })
      assert.equal(reaped[0]?.killed, false)
      assert.equal(isPidAliveRaw(leaderPid), true)
      assert.equal(isPidAliveRaw(memberPid), true)
      assert.equal(fs.existsSync(path.join(runDir, 'marker')), true)
    }

    // 3. Start-time mismatch (PID reuse): args still contain runDir but identity differs.
    {
      const reusedPid = await spawnDetachedSleep(sleepScript, path.join(root, 'dummy2.pid'), [runDir])
      tracker.track(reusedPid, true)
      const record = makeDummyRecord({
        dshPid: reusedPid,
        dshPgid: reusedPid,
        dshStartTime: 'Mon Jan  1 00:00:00 1970',
        runDir,
      })
      writeBackendRecord(record, stateDir)
      const reaped = await reapOrphanedBackends({ stateDir, sigtermGraceMs: 100 })
      assert.equal(reaped[0]?.killed, false)
      assert.equal(isPidAliveRaw(reusedPid), true)
      assert.equal(fs.existsSync(path.join(runDir, 'marker')), true)
    }

    // 4. Malformed records with null/empty identity fields are never used for kill.
    {
      const dummyPid = await spawnDetachedSleep(sleepScript, path.join(root, 'dummy3.pid'), [runDir])
      tracker.track(dummyPid, true)
      for (const [name, overrides] of [
        ['null-start.json', { dshStartTime: null }],
        ['empty-run.json', { runDir: '' }],
        ['null-owner-start.json', { dscStartTime: null }],
      ] as const) {
        const base = makeDummyRecord({ dshPid: dummyPid, dshPgid: dummyPid, runDir })
        const file = path.join(stateDir, `backend-${name}`)
        fs.writeFileSync(file, JSON.stringify({ ...base, ...overrides }), { mode: 0o600 })
      }
      assert.equal(readBackendRecords(stateDir).filter((entry) => entry.record.dshPid === dummyPid).length, 0)
      const reaped = await reapOrphanedBackends({ stateDir, sigtermGraceMs: 100 })
      assert.equal(reaped.length, 0)
      assert.equal(isPidAliveRaw(dummyPid), true)
      assert.equal(fs.existsSync(path.join(runDir, 'marker')), true)
    }

    // 5. Fully matching record still kills and only then deletes the safe runDir.
    {
      const orphanPid = await spawnDetachedSleep(sleepScript, path.join(root, 'dummy4.pid'), [runDir])
      tracker.track(orphanPid, true)
      const record = makeDummyRecord({ dshPid: orphanPid, dshPgid: orphanPid, runDir })
      writeBackendRecord(record, stateDir)
      const reaped = await reapOrphanedBackends({ stateDir, sigtermGraceMs: 200 })
      assert.equal(reaped.length, 1)
      assert.equal(reaped[0]?.killed, true)
      await waitFor(() => !isPidAliveRaw(orphanPid), 3000, 'matched orphan exit')
      assert.equal(fs.existsSync(runDir), false)
    }
  } finally {
    tracker.cleanup()
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

async function spawnDetachedSleep(
  script: string,
  pidFile: string,
  extraArgs: string[] = [],
  expectPidFile = true,
): Promise<number> {
  const child = spawn(process.execPath, [script, pidFile, ...extraArgs], {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  if (!expectPidFile) return child.pid!
  return waitPidFile(pidFile)
}

test('owner liveness treats uninspectable live owner as alive (fail-safe)', { timeout: 30_000 }, async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('ps PATH shim only affects non-/proc platforms')
    return
  }
  const root = makeTempDir('dsc-owner-unknown-')
  const stateDir = makeTempDir('dsc-state-')
  const tracker = makeProcessTracker()
  try {
    const sleepScript = writeSleepScript(root)
    const runDir = makeRunDir()
    const dummyPid = await spawnDetachedSleep(sleepScript, path.join(root, 'dummy.pid'), [runDir])
    tracker.track(dummyPid, true)
    const selfInfo = readProcessInfo(process.pid)
    assert.ok(selfInfo?.startTime)
    const record = makeDummyRecord({
      dshPid: dummyPid,
      dshPgid: dummyPid,
      runDir,
      dscPid: process.pid,
      dscStartTime: selfInfo.startTime,
    })
    writeBackendRecord(record, stateDir)

    const shimDir = path.join(root, 'shim')
    fs.mkdirSync(shimDir)
    fs.writeFileSync(path.join(shimDir, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const driver = path.join(root, 'reap-child.mjs')
    fs.writeFileSync(
      driver,
      `import { reapOrphanedBackends } from ${JSON.stringify(DIST_PROCESS_LIFECYCLE)}
const reaped = await reapOrphanedBackends({ stateDir: ${JSON.stringify(stateDir)}, sigtermGraceMs: 100 })
process.stdout.write(JSON.stringify(reaped))
`,
    )
    const res = spawnSync(process.execPath, [driver], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${shimDir}:${process.env.PATH ?? ''}` },
    })
    assert.equal(res.status, 0, res.stderr)
    assert.deepEqual(JSON.parse(res.stdout), [])
    assert.equal(isPidAliveRaw(dummyPid), true)
    assert.equal(fs.existsSync(runDir), true)
  } finally {
    tracker.cleanup()
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

test('registry directory trust rejects symlinks, loose modes, wrong uid, and falls back privately', { timeout: 30_000 }, async () => {
  const root = makeTempDir('dsc-state-trust-')
  const tracker = makeProcessTracker()
  let fallbackCreated: string | null = null
  try {
    const trusted = path.join(root, 'trusted')
    fs.mkdirSync(trusted, { mode: 0o700 })
    fs.chmodSync(trusted, 0o700)
    assert.equal(isTrustedBackendStateDir(trusted), true)
    assert.equal(isTrustedBackendStateDir(trusted, (process.getuid?.() ?? 0) + 1), false)

    const loose = path.join(root, 'loose')
    fs.mkdirSync(loose, { mode: 0o755 })
    fs.chmodSync(loose, 0o755)
    assert.equal(isTrustedBackendStateDir(loose), false)

    const link = path.join(root, 'symlink-state')
    fs.symlinkSync(trusted, link)
    assert.equal(isTrustedBackendStateDir(link), false)
    assert.equal(isTrustedBackendStateDir(path.join(root, 'missing')), false)

    // Forged record inside an untrusted 0755 directory: must be ignored and
    // must never delete the referenced runDir or touch its process.
    const forgedRunDir = makeRunDir()
    fs.writeFileSync(path.join(forgedRunDir, 'marker'), 'keep')
    const sleepScript = writeSleepScript(root)
    const dummyPid = await spawnDetachedSleep(sleepScript, path.join(root, 'dummy.pid'), [forgedRunDir])
    tracker.track(dummyPid, true)
    const forged = makeDummyRecord({ dshPid: dummyPid, dshPgid: dummyPid, runDir: forgedRunDir })
    fs.writeFileSync(path.join(loose, 'backend-forged.json'), JSON.stringify(forged), { mode: 0o600 })
    assert.deepEqual(readBackendRecords(loose), [])
    assert.deepEqual(await reapOrphanedBackends({ stateDir: loose, sigtermGraceMs: 100 }), [])
    assert.equal(isPidAliveRaw(dummyPid), true)
    assert.equal(fs.existsSync(path.join(forgedRunDir, 'marker')), true)

    const fallback = resolveBackendStateDir(loose)
    fallbackCreated = fallback
    assert.notEqual(fallback, loose)
    assert.equal(isTrustedBackendStateDir(fallback), true)
    const resolvedLink = resolveBackendStateDir(link)
    assert.notEqual(resolvedLink, link)
    assert.equal(isTrustedBackendStateDir(resolvedLink), true)

    const recordPath = writeBackendRecord(
      makeDummyRecord({ dshPid: dummyPid, dshPgid: dummyPid, runDir: forgedRunDir }),
      loose,
    )
    assert.equal(path.dirname(recordPath), fallback)
    assert.deepEqual(fs.readdirSync(loose), ['backend-forged.json'])
    assert.equal(fs.existsSync(recordPath), true)
  } finally {
    tracker.cleanup()
    fs.rmSync(root, { recursive: true, force: true })
    if (fallbackCreated) fs.rmSync(fallbackCreated, { recursive: true, force: true })
  }
})

test('zombie processes are not treated as alive for owners or targets', { timeout: 30_000 }, async (t) => {
  if (!HAS_PYTHON) {
    t.skip('python3 with fcntl is required')
    return
  }
  const root = makeTempDir('dsc-zombie-')
  const stateDir = makeTempDir('dsc-state-')
  const tracker = makeProcessTracker()
  try {
    const makerScript = path.join(root, 'zombie-maker.py')
    fs.writeFileSync(
      makerScript,
      `import os, signal, sys, time
pid_file, run_dir = sys.argv[1], sys.argv[2]
pid = os.fork()
if pid == 0:
    os.setsid()
    os.execvp('python3', ['python3', '-c', 'import time; time.sleep(60)', run_dir])
with open(pid_file, 'w') as out:
    out.write(str(pid))
time.sleep(0.25)
os.kill(pid, signal.SIGKILL)
while True:
    time.sleep(1)
`,
    )
    const maker = spawn('python3', [makerScript, path.join(root, 'zombie.pid'), 'ignored'], {
      detached: true,
      stdio: 'ignore',
    })
    maker.unref()
    tracker.track(maker.pid!, true)
    const zombiePid = await waitPidFile(path.join(root, 'zombie.pid'))
    await waitFor(() => {
      const info = readProcessInfo(zombiePid)
      return info !== null && /^[ZX]/.test(info.state)
    }, 5000, 'zombie state')
    const zombieInfo = readProcessInfo(zombiePid)
    assert.ok(zombieInfo)
    assert.equal(isProcessAlive(zombiePid), false)

    // Zombie owner is proven dead: its matching backend is reaped.
    {
      const sleepScript = writeSleepScript(root)
      const runDir = makeRunDir()
      const backendPid = await spawnDetachedSleep(sleepScript, path.join(root, 'z-backend.pid'), [runDir])
      tracker.track(backendPid, true)
      const record = makeDummyRecord({
        dshPid: backendPid,
        dshPgid: backendPid,
        runDir,
        dscPid: zombiePid,
        dscStartTime: zombieInfo.startTime ?? 'zombie-start',
      })
      writeBackendRecord(record, stateDir)
      const reaped = await reapOrphanedBackends({ stateDir, sigtermGraceMs: 200 })
      assert.equal(reaped.length, 1)
      assert.equal(reaped[0]?.killed, true)
      await waitFor(() => !isPidAliveRaw(backendPid), 3000, 'backend reaped under zombie owner')
      assert.equal(fs.existsSync(runDir), false)
    }

    // Zombie target is not alive and does not match a killable identity; its
    // runDir is not deleted.
    {
      const runDir2 = makeRunDir()
      fs.writeFileSync(path.join(runDir2, 'marker'), 'keep')
      const maker2 = spawn('python3', [makerScript, path.join(root, 'zombie2.pid'), runDir2], {
        detached: true,
        stdio: 'ignore',
      })
      maker2.unref()
      tracker.track(maker2.pid!, true)
      const zombie2 = await waitPidFile(path.join(root, 'zombie2.pid'))
      await waitFor(() => {
        const info = readProcessInfo(zombie2)
        return info !== null && /^[ZX]/.test(info.state)
      }, 5000, 'second zombie state')
      const info2 = readProcessInfo(zombie2)!
      assert.equal(info2.pgid, zombie2)
      const record = makeDummyRecord({
        dshPid: zombie2,
        dshPgid: zombie2,
        dshStartTime: info2.startTime ?? 'zombie-target-start',
        runDir: runDir2,
      })
      assert.equal(recordMatchesProcess(record, info2), false)
      writeBackendRecord(record, stateDir)
      const reaped = await reapOrphanedBackends({ stateDir, sigtermGraceMs: 100 })
      assert.equal(reaped.length, 1)
      assert.equal(reaped[0]?.killed, false)
      assert.equal(fs.existsSync(path.join(runDir2, 'marker')), true)
    }
  } finally {
    tracker.cleanup()
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

test('killProcessGroup refuses to signal when the identity verifier fails', { timeout: 30_000 }, async () => {
  const root = makeTempDir('dsc-kill-verify-')
  const tracker = makeProcessTracker()
  try {
    const sleepScript = writeSleepScript(root)
    const asyncTarget = await spawnDetachedSleep(sleepScript, path.join(root, 'async.pid'), [])
    tracker.track(asyncTarget, true)
    const asyncResult = await killProcessGroup(asyncTarget, 100, () => false)
    assert.equal(asyncResult, false)
    assert.equal(isProcessAlive(asyncTarget), true)

    const syncTarget = await spawnDetachedSleep(sleepScript, path.join(root, 'sync.pid'), [])
    tracker.track(syncTarget, true)
    const syncResult = killProcessGroupSync(syncTarget, 100, () => false)
    assert.equal(syncResult, false)
    assert.equal(isProcessAlive(syncTarget), true)
  } finally {
    tracker.cleanup()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('killProcessGroup recovers from a transient verifier failure while the signaled process exits', { timeout: 30_000 }, async () => {
  const root = makeTempDir('dsc-kill-verify-transient-')
  const tracker = makeProcessTracker()
  try {
    const slowExitScript = path.join(root, 'slow-exit.mjs')
    fs.writeFileSync(
      slowExitScript,
      `import fs from 'node:fs'
const [pidFile] = process.argv.slice(2)
fs.writeFileSync(pidFile, String(process.pid))
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 80))
setInterval(() => {}, 10_000)
`,
    )
    const target = await spawnDetachedSleep(slowExitScript, path.join(root, 'transient.pid'), [])
    tracker.track(target, true)
    let checks = 0
    const result = await killProcessGroup(target, 500, () => {
      checks += 1
      // Initial verification succeeds, then the dying process reports one
      // transient identity read failure before the retry succeeds.
      return checks !== 2
    })
    assert.equal(result, true)
    assert.ok(checks >= 2)
  } finally {
    tracker.cleanup()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('parseProcLocksFlockHolders matches only FLOCK holders on the target inode', () => {
  const content = [
    '1: FLOCK  ADVISORY  WRITE 12345 08:01:7864554 0 EOF',
    '2: -> FLOCK  ADVISORY  WRITE 22222 08:01:7864554 0 EOF',
    '3: FLOCK  ADVISORY  WRITE 33333 08:01:999999 0 EOF',
    '4: POSIX  ADVISORY  WRITE 44444 08:01:7864554 0 EOF',
    '5: FLOCK  ADVISORY  WRITE 55555 00:1e:7864554 0 EOF',
    '6: FLOCK  ADVISORY  WRITE 66666 08:01:badc0de 0 EOF',
  ].join('\n')
  assert.deepEqual(parseProcLocksFlockHolders(content, { major: 8, minor: 1, inode: 7864554n }), [12345])
})

test('parseProcLocksFlockHolders parses inode as decimal, not hexadecimal', () => {
  const content = '1: FLOCK  ADVISORY  WRITE 12345 08:01:123456 0 EOF'
  assert.deepEqual(parseProcLocksFlockHolders(content, { major: 8, minor: 1, inode: 123456n }), [12345])
  assert.deepEqual(parseProcLocksFlockHolders(content, { major: 8, minor: 1, inode: 0x123456n }), [])
})

test('decodeLinuxDevice decodes glibc makedev encodings', () => {
  assert.deepEqual(decodeLinuxDevice(0x801n), { major: 8, minor: 1 })
  assert.deepEqual(decodeLinuxDevice(0x10010300n), { major: 259, minor: 65536 })
  assert.deepEqual(decodeLinuxDevice(0x493103e0n), { major: 259, minor: 300000 })
  assert.deepEqual(decodeLinuxDevice(0x1200000a345bcn), { major: 74565, minor: 2748 })
})

test('test preload isolates DSC_BACKEND_STATE_DIR, DSH dirs, and default locale then cleans up', () => {
  const script = `import fs from 'node:fs'
const dir = process.env.DSC_BACKEND_STATE_DIR
const stat = fs.lstatSync(dir)
process.stdout.write(JSON.stringify({
  dir,
  dshHome: process.env.DSH_HOME,
  configDir: process.env.DSH_CLI_CONFIG_DIR,
  agentsHome: process.env.DSH_AGENTS_HOME,
  lang: process.env.LANG,
  lcAll: process.env.LC_ALL ?? null,
  mode: stat.mode & 0o777,
  uid: stat.uid,
}))
`
  const res = spawnSync(process.execPath, ['--import', SETUP_PRELOAD, '-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DSC_BACKEND_STATE_DIR: '',
      DSH_HOME: '',
      DSH_CLI_CONFIG_DIR: '',
      DSH_AGENTS_HOME: '',
      LANG: 'zh_CN.UTF-8',
      LC_ALL: 'zh_CN.UTF-8',
      DSC_TEST_PRESERVE_LOCALE: '0',
    },
  })
  assert.equal(res.status, 0, res.stderr)
  const parsed = JSON.parse(res.stdout) as {
    dir: string
    dshHome: string
    configDir: string
    agentsHome: string
    lang: string
    lcAll: string | null
    mode: number
    uid: number
  }
  assert.ok(parsed.dir.startsWith(realTmp()))
  assert.ok(parsed.dshHome.startsWith(parsed.dir))
  assert.ok(parsed.configDir.startsWith(parsed.dir))
  assert.ok(parsed.agentsHome.startsWith(parsed.dir))
  assert.equal(parsed.lang, 'C')
  assert.equal(parsed.lcAll, null)
  assert.equal(parsed.mode, 0o700)
  assert.equal(parsed.uid, process.getuid?.())
  assert.equal(fs.existsSync(parsed.dir), false)
})

function makeLockFixture(root: string) {
  const dshHome = path.join(root, 'dsh-home')
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(dshHome, { recursive: true, mode: 0o700 })
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dshHome, 0o700)
  fs.chmodSync(stateDir, 0o700)
  const sessionId = '11111111-2222-3333-4444-555555555555'
  const cwd = '/tmp/dsc-lock-cwd'
  const lockDir = path.join(dshHome, 'sessions', '--tmp-dsc-lock-cwd--', sessionId)
  const lockPath = path.join(lockDir, 'session.lock')
  fs.mkdirSync(lockDir, { recursive: true })
  fs.writeFileSync(lockPath, '')
  return { root, dshHome, stateDir, sessionId, cwd, lockPath, runDir: makeRunDir() }
}

function writeRegistryRecord(fixture: ReturnType<typeof makeLockFixture>, pid: number, ownerAlive: boolean): string {
  const info = readProcessInfo(pid)
  assert.ok(info?.startTime)
  const self = readProcessInfo(process.pid)
  const record: BackendRecord = {
    version: 1,
    dscPid: ownerAlive ? process.pid : 999_999_999,
    dscStartTime: ownerAlive ? (self?.startTime ?? 'self-start') : 'dead-owner',
    dshPid: pid,
    dshPgid: pid,
    dshStartTime: info.startTime,
    runDir: fixture.runDir,
    socketPath: path.join(fixture.runDir, 'b.sock'),
    logPath: path.join(fixture.runDir, 'dsh.log'),
    createdAt: Date.now(),
  }
  return writeBackendRecord(record, fixture.stateDir)
}

test('session lock reclaim uses real flock owners, ignores unrelated openers, and spares active holders', { timeout: 120_000 }, async (t) => {
  if (!HAS_PYTHON) {
    t.skip('python3 with fcntl is required for real flock tests')
    return
  }
  const root = makeTempDir('dsc-flock-')
  const fixture = makeLockFixture(root)
  const tracker = makeProcessTracker()
  let counter = 0

  const spawnFlock = async (options: {
    detached: boolean
    viaLauncher: boolean
    extraArgs: string[]
  }): Promise<number> => {
    counter += 1
    const pidFile = path.join(root, `flock-${counter}.pid`)
    const script = writeFlockScript(root)
    const args = [script, fixture.lockPath, pidFile, ...options.extraArgs]
    if (options.viaLauncher) {
      const launcher = spawn(
        process.execPath,
        [
          '-e',
          `const { spawn } = require('node:child_process'); const c = spawn('python3', ${JSON.stringify(args)}, { detached: true, stdio: 'ignore' }); c.unref();`,
        ],
        { stdio: 'ignore' },
      )
      await new Promise<void>((resolve) => launcher.once('exit', () => resolve()))
    } else {
      const child = spawn('python3', args, { detached: options.detached, stdio: 'ignore' })
      child.unref()
    }
    const pid = await waitPidFile(pidFile)
    tracker.track(pid, true)
    return pid
  }

  const spawnOpener = async (): Promise<number> => {
    counter += 1
    const pidFile = path.join(root, `opener-${counter}.pid`)
    const script = writeOpenerScript(root)
    const child = spawn(process.execPath, [script, fixture.lockPath, pidFile], { detached: true, stdio: 'ignore' })
    child.unref()
    const pid = await waitPidFile(pidFile)
    tracker.track(pid, true)
    return pid
  }

  const dshArgs = ['--profile', 'dsh-cli', '--patch', path.join(fixture.runDir, 'runtime.patch.json')]

  const ensureRunDir = (): void => {
    fs.mkdirSync(fixture.runDir, { recursive: true, mode: 0o700 })
    fs.chmodSync(fixture.runDir, 0o700)
  }

  try {
    // 1. Registered orphan with real flock is reclaimed; lock is actually released.
    {
      ensureRunDir()
      const holder = await spawnFlock({ detached: true, viaLauncher: false, extraArgs: dshArgs })
      assert.equal(isFlockFree(fixture.lockPath), false)
      writeRegistryRecord(fixture, holder, false)
      assert.equal(resolveSessionLockPath(fixture.dshHome, fixture.sessionId, fixture.cwd), fixture.lockPath)
      const openers = findLockFileOpeners(fixture.lockPath)
      assert.ok(openers?.includes(holder))
      if (process.platform === 'linux') {
        assert.ok(findFlockHolderPids(fixture.lockPath)?.includes(holder))
      }
      const result = await reclaimOrphanedSessionLock({
        dshHome: fixture.dshHome,
        sessionId: fixture.sessionId,
        cwd: fixture.cwd,
        stateDir: fixture.stateDir,
        sigtermGraceMs: 400,
      })
      assert.equal(result.status, 'reclaimed')
      await waitFor(() => !isProcessAlive(holder), 3000, 'holder dead after reclaim')
      assert.equal(isFlockFree(fixture.lockPath), true)
      assert.equal(fs.existsSync(fixture.runDir), false)
      assert.deepEqual(readBackendRecords(fixture.stateDir), [])
    }

    // 2. Orphan flock holder plus an unrelated read-only opener: reclaim must
    // still kill the holder and leave the opener untouched.
    {
      ensureRunDir()
      const runDir = fixture.runDir
      const holder = await spawnFlock({ detached: true, viaLauncher: false, extraArgs: dshArgs })
      const opener = await spawnOpener()
      assert.equal(isFlockFree(fixture.lockPath), false)
      writeRegistryRecord(fixture, holder, false)
      const openers = findLockFileOpeners(fixture.lockPath)
      assert.ok(openers?.includes(holder) && openers.includes(opener))
      const result = await reclaimOrphanedSessionLock({
        dshHome: fixture.dshHome,
        sessionId: fixture.sessionId,
        cwd: fixture.cwd,
        stateDir: fixture.stateDir,
        sigtermGraceMs: 400,
      })
      assert.equal(result.status, 'reclaimed')
      assert.equal(result.holderPid, holder)
      await waitFor(() => !isProcessAlive(holder), 3000, 'orphan dead beside opener')
      assert.equal(isProcessAlive(opener), true, 'unrelated opener must not be killed')
      assert.equal(isFlockFree(fixture.lockPath), true)
      assert.equal(fs.existsSync(runDir), false)
    }

    // 3. Only an unrelated opener: no flock holder, not reported as active and
    // never named as the blocking PID in retry failures.
    {
      const opener = await spawnOpener()
      const inspection = inspectSessionLock({
        dshHome: fixture.dshHome,
        sessionId: fixture.sessionId,
        cwd: fixture.cwd,
        stateDir: fixture.stateDir,
      })
      assert.notEqual(inspection.status, 'active')
      const reclaim = await reclaimOrphanedSessionLock({
        dshHome: fixture.dshHome,
        sessionId: fixture.sessionId,
        stateDir: fixture.stateDir,
      })
      assert.equal(reclaim.status, 'free')
      assert.equal(reclaim.holderPid, undefined)
      assert.equal(isProcessAlive(opener), true)

      let calls = 0
      await assert.rejects(
        () =>
          resumeSessionWithReclaim(
            {
              async resumeSession() {
                calls += 1
                throw new ProtocolError('SESSION_ALREADY_OWNED', 'already owned')
              },
            },
            { sessionId: fixture.sessionId },
            { dshHome: fixture.dshHome, stateDir: fixture.stateDir, locale: 'zh' },
          ),
        (err: unknown) => {
          assert.ok(err instanceof ProtocolError)
          assert.equal(err.code, 'SESSION_ALREADY_OWNED')
          assert.equal(err.message.includes(String(opener)), false, 'must not blame unrelated opener')
          assert.doesNotMatch(err.message, /正被另一个 dsh\/dsc 进程使用/)
          assert.match(err.message, /未能确认占用进程|未能检查/)
          return true
        },
      )
      assert.equal(calls, 2)
      killTracked(opener, true)
    }

    // 4. Active dsh holder with a live registered owner: never killed, real
    // flock stays held, message names the holder PID and recovery path.
    {
      const holder = await spawnFlock({ detached: true, viaLauncher: false, extraArgs: dshArgs })
      const recordPath = writeRegistryRecord(fixture, holder, true)
      const result = await reclaimOrphanedSessionLock({
        dshHome: fixture.dshHome,
        sessionId: fixture.sessionId,
        cwd: fixture.cwd,
        stateDir: fixture.stateDir,
        sigtermGraceMs: 200,
      })
      assert.equal(result.status, 'active')
      assert.equal(result.holderPid, holder)
      assert.equal(isProcessAlive(holder), true)
      assert.equal(isFlockFree(fixture.lockPath), false)
      const zh = formatSessionInUseMessage('zh', fixture.sessionId, result)
      assert.match(zh, new RegExp(`PID ${holder}`))
      assert.match(zh, /请先在另一个终端退出/)
      let calls = 0
      await assert.rejects(
        () =>
          resumeSessionWithReclaim(
            {
              async resumeSession() {
                calls += 1
                throw new ProtocolError('SESSION_ALREADY_OWNED', 'already owned')
              },
            },
            { sessionId: fixture.sessionId },
            { dshHome: fixture.dshHome, stateDir: fixture.stateDir, locale: 'zh' },
          ),
        (err: unknown) => {
          assert.ok(err instanceof ProtocolError)
          assert.match(err.message, new RegExp(`PID ${holder}`))
          assert.match(err.message, /请先在另一个终端退出/)
          return true
        },
      )
      assert.ok(calls >= 1 && calls <= 2, 'active holder must not be killed or retried beyond the retry allowance')
      assert.equal(isProcessAlive(holder), true)
      killTracked(holder, true)
      fs.rmSync(recordPath, { force: true })
      await waitFor(() => isFlockFree(fixture.lockPath), 3000, 'lock free after active holder cleanup')
    }

    // 5. Legacy orphan (no record, ppid=1, group leader) is reclaimed.
    {
      const holder = await spawnFlock({ detached: true, viaLauncher: true, extraArgs: dshArgs })
      const info = readProcessInfo(holder)
      assert.ok(info)
      assert.equal(info.ppid, 1)
      assert.equal(info.pgid, holder)
      const result = await reclaimOrphanedSessionLock({
        dshHome: fixture.dshHome,
        sessionId: fixture.sessionId,
        stateDir: fixture.stateDir,
        sigtermGraceMs: 400,
      })
      assert.equal(result.status, 'reclaimed')
      await waitFor(() => !isProcessAlive(holder), 3000, 'legacy orphan dead')
      assert.equal(isFlockFree(fixture.lockPath), true)
    }

    // 6. Legacy dsh-looking orphan that is NOT its own process-group leader
    // (member of another group after its parent exited) must not be killed.
    {
      const leader = path.join(root, 'python-group-leader.py')
      const flockScript = writeFlockScript(root)
      const childPidFile = path.join(root, 'nonleader.pid')
      fs.writeFileSync(
        leader,
        `import subprocess, sys, time
lock_path, child_pid_file, flock_script, patch_path = sys.argv[1:5]
p = subprocess.Popen(['python3', flock_script, lock_path, child_pid_file, '--profile', 'dsh-cli', '--patch', patch_path], close_fds=True)
time.sleep(0.3)
sys.exit(0)
`,
      )
      const leaderChild = spawn(
        'python3',
        [leader, fixture.lockPath, childPidFile, flockScript, path.join(fixture.runDir, 'runtime.patch.json')],
        { detached: true, stdio: 'ignore' },
      )
      leaderChild.unref()
      tracker.track(leaderChild.pid!, true)
      const holder = await waitPidFile(childPidFile)
      tracker.track(holder, false)
      await waitFor(() => {
        const info = readProcessInfo(holder)
        return info !== null && info.ppid === 1
      }, 5000, 'non-leader orphan reparented')
      const info = readProcessInfo(holder)
      assert.ok(info)
      assert.notEqual(info.pgid, holder)
      assert.equal(isFlockFree(fixture.lockPath), false)
      const result = await reclaimOrphanedSessionLock({
        dshHome: fixture.dshHome,
        sessionId: fixture.sessionId,
        stateDir: fixture.stateDir,
        sigtermGraceMs: 200,
      })
      assert.notEqual(result.status, 'reclaimed')
      assert.equal(isProcessAlive(holder), true)
      assert.equal(isFlockFree(fixture.lockPath), false)
      killTracked(holder, false)
      await waitFor(() => isFlockFree(fixture.lockPath), 3000, 'lock free after nonleader cleanup')
    }

    // 7. Retry failure after reclaim re-inspects instead of reporting the
    // already-killed orphan PID.
    {
      const orphan = await spawnFlock({ detached: true, viaLauncher: false, extraArgs: dshArgs })
      writeRegistryRecord(fixture, orphan, false)
      let newHolder = 0
      let calls = 0
      await assert.rejects(
        () =>
          resumeSessionWithReclaim(
            {
              async resumeSession() {
                calls += 1
                if (calls === 1) throw new ProtocolError('SESSION_ALREADY_OWNED', 'already owned')
                newHolder = await spawnFlock({
                  detached: true,
                  viaLauncher: false,
                  extraArgs: dshArgs,
                })
                writeRegistryRecord(fixture, newHolder, true)
                throw new ProtocolError('SESSION_ALREADY_OWNED', 'already owned')
              },
            },
            { sessionId: fixture.sessionId },
            { dshHome: fixture.dshHome, stateDir: fixture.stateDir, locale: 'zh' },
          ),
        (err: unknown) => {
          assert.ok(err instanceof ProtocolError)
          assert.equal(err.message.includes(`PID ${orphan}`), false, 'stale killed PID must not be reported')
          assert.match(err.message, new RegExp(`PID ${newHolder}`))
          return true
        },
      )
      await waitFor(() => !isProcessAlive(orphan), 3000, 'first orphan dead')
      assert.equal(isProcessAlive(newHolder), true)
      killTracked(newHolder, true)
    }
  } finally {
    tracker.cleanup()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('inspection failure is reported distinctly from a confirmed active holder', () => {
  const zhFailed = formatSessionInUseMessage('zh', 'sess-x', { status: 'unknown', inspectionFailed: true })
  assert.match(zhFailed, /未能检查/)
  assert.doesNotMatch(zhFailed, /正在被另一个进程使用/)
  const enFailed = formatSessionInUseMessage('en', 'sess-x', { status: 'unknown', inspectionFailed: true })
  assert.match(enFailed, /Could not inspect/)
  assert.doesNotMatch(enFailed, /in use by another process/)
  const zhBusy = formatSessionInUseMessage('zh', 'sess-x', { status: 'unknown', inspectionFailed: false })
  assert.match(zhBusy, /未能确认占用进程/)
})

test('concurrent reapers handle the same orphan records without errors', { timeout: 30_000 }, async () => {
  const root = makeTempDir('dsc-concurrent-reap-')
  const stateDir = makeTempDir('dsc-state-')
  const tracker = makeProcessTracker()
  try {
    const sleepScript = writeSleepScript(root)
    const runDirs: string[] = []
    const backends: number[] = []
    for (let i = 0; i < 2; i += 1) {
      const runDir = makeRunDir()
      runDirs.push(runDir)
      const backendPid = await spawnDetachedSleep(sleepScript, path.join(root, `orphan-${i}.pid`), [runDir])
      tracker.track(backendPid, true)
      backends.push(backendPid)
      writeBackendRecord(
        makeDummyRecord({ dshPid: backendPid, dshPgid: backendPid, runDir }),
        stateDir,
      )
    }
    const settled = await Promise.all([
      reapOrphanedBackends({ stateDir, sigtermGraceMs: 200 }),
      reapOrphanedBackends({ stateDir, sigtermGraceMs: 200 }),
    ])
    assert.ok(settled.every((entries) => Array.isArray(entries)))
    for (const pid of backends) {
      await waitFor(() => !isProcessAlive(pid), 4000, `orphan ${pid} reaped concurrently`)
    }
    for (const runDir of runDirs) {
      assert.equal(fs.existsSync(runDir), false)
    }
    assert.deepEqual(readBackendRecords(stateDir), [])
  } finally {
    tracker.cleanup()
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

test('lsof exit-status-1 stdout is honored and missing lsof fails closed as unknown', { timeout: 30_000 }, (t) => {
  if (process.platform !== 'darwin') {
    t.skip('lsof fallback behavior is exercised on macOS')
    return
  }
  const root = makeTempDir('dsc-lsof-')
  try {
    const lockPath = path.join(root, 'session.lock')
    fs.writeFileSync(lockPath, '')
    const shimDir = path.join(root, 'shim')
    fs.mkdirSync(shimDir)
    fs.writeFileSync(path.join(shimDir, 'lsof'), '#!/bin/sh\necho "$PPID"\nexit 1\n', { mode: 0o755 })
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { findLockFileOpeners } from ${JSON.stringify(DIST_SESSION_LOCK)}
const pids = findLockFileOpeners(${JSON.stringify(lockPath)})
process.stdout.write(JSON.stringify({ self: process.pid, pids }))
`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${shimDir}:${process.env.PATH ?? ''}` },
      },
    )
    assert.equal(result.status, 0, result.stderr)
    const parsed = JSON.parse(result.stdout) as { self: number; pids: number[] | null }
    assert.ok(parsed.pids?.includes(parsed.self))

    const emptyBin = path.join(root, 'empty-bin')
    fs.mkdirSync(emptyBin)
    const unavailable = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { reclaimOrphanedSessionLock } from ${JSON.stringify(DIST_SESSION_LOCK)}
const result = await reclaimOrphanedSessionLock({ dshHome: ${JSON.stringify(root)}, sessionId: 'missing-session' })
process.stdout.write(JSON.stringify(result))
`,
      ],
      { encoding: 'utf8', env: { ...process.env, PATH: emptyBin } },
    )
    assert.equal(unavailable.status, 0, unavailable.stderr)
    // Missing session lock resolves to free without invoking lsof; existing
    // lock with no lsof resolution reports unknown/inspectionFailed.
    const dshHome = path.join(root, 'dsh-home')
    const lockDir = path.join(dshHome, 'sessions', '--tmp-session--', 'sess-missing-lsof')
    fs.mkdirSync(lockDir, { recursive: true })
    fs.writeFileSync(path.join(lockDir, 'session.lock'), '')
    const missingLsof = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { reclaimOrphanedSessionLock } from ${JSON.stringify(DIST_SESSION_LOCK)}
const result = await reclaimOrphanedSessionLock({ dshHome: ${JSON.stringify(dshHome)}, sessionId: 'sess-missing-lsof' })
process.stdout.write(JSON.stringify(result))
`,
      ],
      { encoding: 'utf8', env: { ...process.env, PATH: emptyBin } },
    )
    assert.equal(missingLsof.status, 0, missingLsof.stderr)
    const missingResult = JSON.parse(missingLsof.stdout) as { status: string; inspectionFailed?: boolean }
    assert.equal(missingResult.status, 'unknown')
    assert.equal(missingResult.inspectionFailed, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('readProcessInfo does not truncate long command lines under narrow COLUMNS', { timeout: 30_000 }, async () => {
  const root = makeTempDir('dsc-wide-args-')
  const tracker = makeProcessTracker()
  const prevColumns = process.env.COLUMNS
  try {
    const sleepScript = writeSleepScript(root)
    const runDir = makeRunDir()
    const patchPath = path.join(runDir, 'runtime.patch.json')
    const padding = 'x'.repeat(120)
    const pid = await spawnDetachedSleep(sleepScript, path.join(root, 'wide.pid'), [
      padding,
      '--profile',
      'dsh-cli',
      '--patch',
      patchPath,
    ])
    tracker.track(pid, true)

    process.env.COLUMNS = '80'
    const info = readProcessInfo(pid)
    assert.ok(info, 'readProcessInfo should succeed under narrow COLUMNS')
    assert.equal(info.args.includes(patchPath), true, `expected full patch path in args, got: ${info.args}`)
    assert.equal(looksLikeDscManagedDsh(info.args), true)
    const record = makeDummyRecord({ dshPid: pid, dshPgid: pid, runDir })
    assert.equal(recordMatchesProcess(record, info), true)
  } finally {
    if (prevColumns === undefined) delete process.env.COLUMNS
    else process.env.COLUMNS = prevColumns
    tracker.cleanup()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('active lock holder messages distinguish desktop app, dsh, and dsc', () => {
  assert.equal(
    looksLikeDesktopHarness(
      '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js',
    ),
    true,
  )
  assert.equal(looksLikeDesktopHarness('node /opt/homebrew/bin/dsh --profile dsh-cli'), false)

  const zhDesktop = formatSessionInUseMessage('zh', 'sess-1', {
    status: 'active',
    holderPid: 78318,
    holderKind: 'desktop',
  })
  assert.match(zhDesktop, /DeepSeek Harness 桌面端/)
  assert.match(zhDesktop, /PID 78318/)
  assert.doesNotMatch(zhDesktop, /另一个终端退出使用该会话的 dsc/)

  const enDesktop = formatSessionInUseMessage('en', 'sess-1', {
    status: 'active',
    holderPid: 78318,
    holderKind: 'desktop',
  })
  assert.match(enDesktop, /DeepSeek Harness desktop app/)
  assert.match(enDesktop, /PID 78318/)

  const zhDsh = formatSessionInUseMessage('zh', 'sess-1', {
    status: 'active',
    holderPid: 1234,
    holderKind: 'dsh',
  })
  assert.match(zhDsh, /另一个 dsh 进程使用（PID 1234）/)

  const zhDsc = formatSessionInUseMessage('zh', 'sess-1', {
    status: 'active',
    holderPid: 4321,
    holderKind: 'dsc',
  })
  assert.match(zhDsc, /另一个进程使用（PID 4321）/)
  assert.match(zhDsc, /另一个终端退出使用该会话的 dsc/)
})

test('desktop harness holder is classified accurately, spared, and reported as desktop app', { timeout: 60_000 }, async (t) => {
  if (!HAS_PYTHON) {
    t.skip('python3 with fcntl is required for real flock tests')
    return
  }
  const root = makeTempDir('dsc-desktop-holder-')
  const fixture = makeLockFixture(root)
  const tracker = makeProcessTracker()
  const prevColumns = process.env.COLUMNS
  try {
    const pidFile = path.join(root, 'desktop.pid')
    const script = writeFlockScript(root)
    const desktopArgs = [
      '--expose-internals',
      '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js',
      '/Users/example/.dsh/profiles/desktop',
    ]
    const child = spawn('python3', [script, fixture.lockPath, pidFile, ...desktopArgs], {
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
    const holderPid = await waitPidFile(pidFile)
    tracker.track(holderPid, true)

    process.env.COLUMNS = '80'
    const inspected = inspectSessionLock({
      dshHome: fixture.dshHome,
      sessionId: fixture.sessionId,
      cwd: fixture.cwd,
      stateDir: fixture.stateDir,
    })
    assert.equal(inspected.status, 'active')
    assert.equal(inspected.holderPid, holderPid)
    assert.equal(inspected.holderKind, 'desktop')

    await assert.rejects(
      () =>
        resumeSessionWithReclaim(
          {
            async resumeSession() {
              throw new ProtocolError('SESSION_ALREADY_OWNED', 'already owned')
            },
          },
          { sessionId: fixture.sessionId },
          { dshHome: fixture.dshHome, cwd: fixture.cwd, stateDir: fixture.stateDir, locale: 'zh' },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ProtocolError)
        assert.match(err.message, /DeepSeek Harness 桌面端/)
        assert.match(err.message, new RegExp(`PID ${holderPid}`))
        return true
      },
    )
    assert.equal(isProcessAlive(holderPid), true, 'desktop holder must never be killed')
    assert.equal(isFlockFree(fixture.lockPath), false)
  } finally {
    if (prevColumns === undefined) delete process.env.COLUMNS
    else process.env.COLUMNS = prevColumns
    tracker.cleanup()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('inspectSessionLock spawns ps at most once per open-file candidate PID on macOS', { timeout: 30_000 }, (t) => {
  if (process.platform !== 'darwin') {
    t.skip('open-files lsof fallback and ps inspection apply on macOS')
    return
  }
  const root = makeTempDir('dsc-lock-ps-once-')
  try {
    const dshHome = path.join(root, 'dsh-home')
    const stateDir = path.join(root, 'state')
    const sessionId = '11111111-2222-3333-4444-555555555555'
    const cwd = '/tmp/dsc-lock-ps-once'
    const lockDir = path.join(dshHome, 'sessions', '--tmp-dsc-lock-ps-once--', sessionId)
    fs.mkdirSync(lockDir, { recursive: true })
    fs.mkdirSync(stateDir, { recursive: true })
    fs.chmodSync(dshHome, 0o700)
    fs.chmodSync(stateDir, 0o700)
    fs.writeFileSync(path.join(lockDir, 'session.lock'), '')

    const shimDir = path.join(root, 'shim')
    fs.mkdirSync(shimDir)
    const psLog = path.join(root, 'ps.log')
    const whichPs = spawnSync('which', ['ps'], { encoding: 'utf8' }).stdout.trim()
    const realPs = whichPs || '/bin/ps'
    fs.writeFileSync(
      path.join(shimDir, 'lsof'),
      '#!/bin/sh\necho "$DSC_FAKE_OPENER_PID"\nexit 0\n',
      { mode: 0o755 },
    )
    fs.writeFileSync(
      path.join(shimDir, 'ps'),
      `#!/bin/sh\necho "$@" >> "$DSC_PS_LOG"\nexec ${JSON.stringify(realPs)} "$@"\n`,
      { mode: 0o755 },
    )
    const driver = path.join(root, 'driver.mjs')
    fs.writeFileSync(
      driver,
      `import { inspectSessionLock } from ${JSON.stringify(DIST_SESSION_LOCK)}
const result = inspectSessionLock({
  dshHome: ${JSON.stringify(dshHome)},
  sessionId: ${JSON.stringify(sessionId)},
  cwd: ${JSON.stringify(cwd)},
  stateDir: ${JSON.stringify(stateDir)},
})
process.stdout.write(JSON.stringify(result))
`,
    )
    const res = spawnSync(process.execPath, [driver], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${shimDir}:${process.env.PATH ?? ''}`,
        DSC_FAKE_OPENER_PID: String(process.pid),
        DSC_PS_LOG: psLog,
      },
    })
    assert.equal(res.status, 0, res.stderr)
    const result = JSON.parse(res.stdout) as { status: string }
    assert.equal(result.status, 'free')
    const psCalls = fs
      .readFileSync(psLog, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .filter((line) => new RegExp(`(?:^|\\s)-p\\s+${process.pid}(?:\\s|$)`).test(line))
    assert.equal(
      psCalls.length,
      1,
      `expected a single ps spawn for candidate PID ${process.pid}, got ${psCalls.length}: ${psCalls.join(' | ')}`,
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
