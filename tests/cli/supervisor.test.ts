import '../setup-state-dir.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseCliArgs } from '../../dist/cli/args.js'
import {
  DSH_COMPAT_MAX_EXCLUSIVE,
  DSH_COMPAT_MIN,
  DSH_RECOMMENDED_VERSION,
  DshSupervisor,
  SupervisorError,
  classifyDshVersion,
  probeDshVersion,
} from '../../dist/cli/supervisor.js'
import { readDshCompatMetadata } from '../../dist/cli/dsh-compat.js'
import { isProcessAlive as isPidAlive } from '../../dist/cli/process-lifecycle.js'

const NDJSON_MODULE = path.resolve(import.meta.dirname, '../../dist/protocol/ndjson.js')

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('DshSupervisor: normal handshake + cwd check + graceful shutdown + zero temp leftover', async () => {
  const tmp = makeTempDir('dsh-sup-ok-')
  const targetCwd = path.join(tmp, 'workspace')
  fs.mkdirSync(targetCwd, { recursive: true })
  const cwdFile = path.join(tmp, 'observed-cwd.txt')
  const fakeBackend = path.join(tmp, 'fake-backend.mjs')

  fs.writeFileSync(
    fakeBackend,
    `
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
const { NdjsonSocketServer } = await import(${JSON.stringify(NDJSON_MODULE)})
const [socketPath, cwdOut] = process.argv.slice(2)
fs.writeFileSync(cwdOut, process.cwd(), 'utf8')
console.log('STDOUT_NOISE_SHOULD_GO_TO_LOG')
const server = new NdjsonSocketServer(socketPath)
server.onRequest(async (method) => {
  if (method === 'runtime.init') {
    return {
      dshVersion: '0.3.0-rc.2',
      routeSource: 'test',
      providers: [],
      permissions: [],
      skills: [],
      mcpServers: [],
      capabilities: { autoReview: true, worktree: true, mcp: true, planMode: true, compaction: true },
    }
  }
  if (method === 'runtime.shutdown') {
    setImmediate(async () => {
      await server.close()
      process.exit(0)
    })
    return { ok: true }
  }
  return {}
})
await server.listen()
`,
  )

  try {
    const config = parseCliArgs(['--cwd', targetCwd], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    const supervisor = new DshSupervisor({
      config,
      mcpServers: {},
      spawnSpec: {
        command: process.execPath,
        args: ({ socketPath }) => [fakeBackend, socketPath, cwdFile],
        skipVersionCheck: true,
        skipProfileBootstrap: true,
      },
    })

    const running = await supervisor.start()
    assert.equal(running.initResult.dshVersion, '0.3.0-rc.2')
    assert.equal(fs.realpathSync(fs.readFileSync(cwdFile, 'utf8')), fs.realpathSync(targetCwd))
    assert.match(fs.readFileSync(running.logPath, 'utf8'), /STDOUT_NOISE_SHOULD_GO_TO_LOG/)

    const runDir = running.runDir
    await running.shutdown()
    assert.equal(fs.existsSync(runDir), false)
    assert.equal(isPidAlive(running.pid), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSupervisor: early crash reports log tail and startup timeout kills stuck process group', async () => {
  const tmp = makeTempDir('dsh-sup-err-')
  const crashScript = path.join(tmp, 'crash.mjs')
  const hangScript = path.join(tmp, 'hang.mjs')
  const hangPidFile = path.join(tmp, 'hang.pid')

  fs.writeFileSync(crashScript, `console.error('BOOT_KABOOM_MARKER'); process.exit(42)\n`)
  fs.writeFileSync(
    hangScript,
    `import fs from 'node:fs'\nfs.writeFileSync(process.argv[2], String(process.pid))\nconsole.error('STUCK_BEFORE_LISTEN')\nsetInterval(() => {}, 10_000)\n`,
  )

  try {
    const config = parseCliArgs(['--startup-timeout-ms', '400'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: tmp },
      homedir: tmp,
    })

    const crashSup = new DshSupervisor({
      config,
      mcpServers: {},
      spawnSpec: {
        command: process.execPath,
        args: () => [crashScript],
        skipVersionCheck: true,
        skipProfileBootstrap: true,
      },
    })
    await assert.rejects(
      () => crashSup.start(),
      (err: unknown) =>
        err instanceof SupervisorError &&
        err.code === 'BACKEND_EXITED_EARLY' &&
        /BOOT_KABOOM_MARKER/.test(err.message),
    )

    const hangSup = new DshSupervisor({
      config,
      mcpServers: {},
      sigtermGraceMs: 300,
      spawnSpec: {
        command: process.execPath,
        args: () => [hangScript, hangPidFile],
        skipVersionCheck: true,
        skipProfileBootstrap: true,
      },
    })
    await assert.rejects(
      () => hangSup.start(),
      (err: unknown) =>
        err instanceof SupervisorError &&
        err.code === 'STARTUP_TIMEOUT' &&
        /STUCK_BEFORE_LISTEN/.test(err.message),
    )
    const hungPid = Number(fs.readFileSync(hangPidFile, 'utf8').trim())
    assert.equal(isPidAlive(hungPid), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSupervisor: SIGKILL on backend still reaps stubborn same-process-group MCP grandchild via -pgid', async () => {
  const tmp = makeTempDir('dsh-sup-pgid-')
  const grandchildScript = path.join(tmp, 'stubborn-mcp.mjs')
  const parentScript = path.join(tmp, 'fake-dsh-with-mcp.mjs')
  const grandchildPidFile = path.join(tmp, 'grandchild.pid')

  // Stubborn grandchild ignores stdin EOF and holds a live timer
  fs.writeFileSync(
    grandchildScript,
    `import fs from 'node:fs'
fs.writeFileSync(process.argv[2], String(process.pid), 'utf8')
process.stdin.resume()
process.stdin.on('end', () => {})
setInterval(() => {}, 60_000)
`,
  )

  fs.writeFileSync(
    parentScript,
    `import { spawn } from 'node:child_process'
const { NdjsonSocketServer } = await import(${JSON.stringify(NDJSON_MODULE)})
const [socketPath, childScript, pidOut] = process.argv.slice(2)
// Spawn grandchild in same POSIX process group (not detached)
spawn(process.execPath, [childScript, pidOut], { stdio: ['pipe', 'ignore', 'ignore'] })
const server = new NdjsonSocketServer(socketPath)
server.onRequest(async (method) => {
  if (method === 'runtime.init') {
    return {
      dshVersion: '0.3.0-rc.2',
      routeSource: 'test',
      providers: [],
      permissions: [],
      skills: [],
      mcpServers: [],
      capabilities: { autoReview: true, worktree: true, mcp: true, planMode: true, compaction: true },
    }
  }
  return { ok: true }
})
await server.listen()
`,
  )

  try {
    const config = parseCliArgs([], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    const supervisor = new DshSupervisor({
      config,
      mcpServers: {},
      sigtermGraceMs: 400,
      spawnSpec: {
        command: process.execPath,
        args: ({ socketPath }) => [parentScript, socketPath, grandchildScript, grandchildPidFile],
        skipVersionCheck: true,
        skipProfileBootstrap: true,
      },
    })

    const running = await supervisor.start()
    // Wait for grandchild PID file
    const deadline = Date.now() + 3000
    while (!fs.existsSync(grandchildPidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim())
    assert.ok(grandchildPid > 0)
    assert.equal(isPidAlive(grandchildPid), true)

    // Simulate hard backend crash (SIGKILL on parent only)
    process.kill(running.pid, 'SIGKILL')
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(isPidAlive(running.pid), false)
    // Stubborn grandchild is STILL alive right after parent SIGKILL
    assert.equal(isPidAlive(grandchildPid), true)

    // Supervisor shutdown reaps the entire -pgid group and temp dir
    const runDir = running.runDir
    await running.shutdown()
    assert.equal(isPidAlive(grandchildPid), false, 'grandchild survived process group cleanup')
    assert.equal(fs.existsSync(runDir), false, 'temp runDir was not cleaned up')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSupervisor: retries stale and missing sockets and fails fast on non-socket paths', async () => {
  const tmp = makeTempDir('dsh-sup-retry-')
  const transientScript = path.join(tmp, 'transient-sock.mjs')
  const nonTransientScript = path.join(tmp, 'nontransient-sock.mjs')
  const directoryScript = path.join(tmp, 'directory-sock.mjs')

  // In stale mode creates an unbound Unix socket inode first (ECONNREFUSED), then starts a real listener after 120ms.
  // In missing mode never creates the path until the delayed listener starts (ENOENT while waiting).
  fs.writeFileSync(
    transientScript,
    `import fs from 'node:fs'
import net from 'node:net'
const { NdjsonSocketServer } = await import(${JSON.stringify(NDJSON_MODULE)})
const [socketPath, mode = 'stale'] = process.argv.slice(2)
if (mode === 'stale') {
  const stale = net.createServer()
  await new Promise((r) => stale.listen(socketPath, r))
  const backup = socketPath + '.stale'
  fs.linkSync(socketPath, backup)
  await new Promise((r) => stale.close(r))
  fs.renameSync(backup, socketPath)
}

await new Promise((r) => setTimeout(r, 120))
const server = new NdjsonSocketServer(socketPath)
server.onRequest(async (method) => {
  if (method === 'runtime.init') {
    return {
      dshVersion: '0.3.0-rc.2',
      routeSource: 'test',
      providers: [],
      permissions: [],
      skills: [],
      mcpServers: [],
      capabilities: { autoReview: true, worktree: true, mcp: true, planMode: true, compaction: true },
    }
  }
  if (method === 'runtime.shutdown') {
    setTimeout(() => { server.close().finally(() => process.exit(0)) }, 15)
    return { ok: true }
  }
  return { ok: true }
})
await server.listen()
`,
  )

  // Places a regular file at socketPath so lstat detects a non-socket path.
  fs.writeFileSync(
    nonTransientScript,
    `import fs from 'node:fs'
const [socketPath] = process.argv.slice(2)
fs.writeFileSync(socketPath, 'not-a-socket', 'utf8')
setInterval(() => {}, 10_000)
`,
  )

  // Places a directory at socketPath so lstat detects a non-socket path.
  fs.writeFileSync(
    directoryScript,
    `import fs from 'node:fs'
const [socketPath] = process.argv.slice(2)
fs.mkdirSync(socketPath)
setInterval(() => {}, 10_000)
`,
  )

  try {
    const config = parseCliArgs(['--startup-timeout-ms', '5000'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: tmp },
      homedir: tmp,
    })

    // 1. Real stale socket (ECONNREFUSED) retries and succeeds
    const retrySup = new DshSupervisor({
      config,
      mcpServers: {},
      spawnSpec: {
        command: process.execPath,
        args: ({ socketPath }) => [transientScript, socketPath, 'stale'],
        skipVersionCheck: true,
        skipProfileBootstrap: true,
      },
    })
    const running = await retrySup.start()
    assert.equal(running.initResult.dshVersion, '0.3.0-rc.2')
    await running.shutdown()

    // 2. Missing socket path (ENOENT) keeps waiting until the child creates it
    const missingSup = new DshSupervisor({
      config,
      mcpServers: {},
      spawnSpec: {
        command: process.execPath,
        args: ({ socketPath }) => [transientScript, socketPath, 'missing'],
        skipVersionCheck: true,
        skipProfileBootstrap: true,
      },
    })
    const delayed = await missingSup.start()
    assert.equal(delayed.initResult.dshVersion, '0.3.0-rc.2')
    await delayed.shutdown()

    // 3. Regular file and directory paths fail fast well before the 5000ms timeout
    for (const [label, script] of [
      ['regular file', nonTransientScript],
      ['directory', directoryScript],
    ] as const) {
      const failFastSup = new DshSupervisor({
        config,
        mcpServers: {},
        sigtermGraceMs: 200,
        spawnSpec: {
          command: process.execPath,
          args: ({ socketPath }) => [script, socketPath],
          skipVersionCheck: true,
          skipProfileBootstrap: true,
        },
      })
      const startedAt = Date.now()
      await assert.rejects(
        () => failFastSup.start(),
        (err: unknown) =>
          err instanceof SupervisorError &&
          err.code === 'SOCKET_CONNECT_FAILED' &&
          /ENOTSOCK/.test(err.message),
        `${label} should fail with ENOTSOCK`,
      )
      assert.ok(Date.now() - startedAt < 2500, `${label} socket path should fail fast`)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSupervisor forwards enableWebServer from options or config into runtime patch', async () => {
  const tmp = makeTempDir('dsh-sup-web-')
  const okScript = path.join(tmp, 'ok.mjs')
  fs.writeFileSync(
    okScript,
    `
import { NdjsonSocketServer } from ${JSON.stringify(NDJSON_MODULE)}
const server = new NdjsonSocketServer(process.argv[2])
server.onRequest(async (method) => {
  if (method === 'runtime.init') {
    return {
      dshVersion: '0.3.0-rc.2',
      routeSource: 'test',
      providers: [],
      permissions: [],
      skills: [],
      mcpServers: [],
      capabilities: { autoReview: true, worktree: true, mcp: true, planMode: true, compaction: true },
    }
  }
  if (method === 'runtime.shutdown') {
    setImmediate(async () => { await server.close(); process.exit(0) })
    return { ok: true }
  }
  return {}
})
await server.listen()
`,
  )

  const runAndReadPatch = async (cfgExtra: Record<string, unknown>, optExtra: Record<string, unknown>) => {
    const base = parseCliArgs([], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    const supervisor = new DshSupervisor({
      config: { ...base, ...cfgExtra },
      mcpServers: {},
      keepLogsOnExit: true,
      ...optExtra,
      spawnSpec: {
        command: process.execPath,
        args: ({ socketPath }) => [okScript, socketPath],
        skipVersionCheck: true,
        skipProfileBootstrap: true,
      },
    })
    const running = await supervisor.start()
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(running.runDir, 'runtime.patch.json'), 'utf8')) as Array<{
        id?: string
        insert?: Array<{ id: string }>
      }>
      const insert = doc.find((r) => Array.isArray(r.insert))?.insert ?? []
      return {
        hasWebServer: insert.some((r) => r.id === 'web-server'),
        llmDisabled: doc.some((r) => r.id === 'llm-deepseek' && (r as { disabled?: boolean }).disabled === true),
      }
    } finally {
      await running.shutdown()
    }
  }

  try {
    assert.deepEqual(await runAndReadPatch({}, {}), { hasWebServer: false, llmDisabled: true })
    assert.deepEqual(await runAndReadPatch({ enableWebServer: true }, {}), {
      hasWebServer: true,
      llmDisabled: true,
    })
    assert.deepEqual(await runAndReadPatch({ enableWebServer: true }, { enableWebServer: false }), {
      hasWebServer: false,
      llmDisabled: true,
    })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('classifyDshVersion and probeDshVersion enforce >=0.4.0-alpha.1 <0.4.1 and report clear hints', () => {
  assert.equal(DSH_COMPAT_MIN, '0.4.0-alpha.1')
  assert.equal(DSH_COMPAT_MAX_EXCLUSIVE, '0.4.1')
  assert.equal(DSH_RECOMMENDED_VERSION, '0.4.0-rc.1')

  assert.equal(classifyDshVersion('0.4.0-alpha.1'), 'compatible')
  assert.equal(classifyDshVersion('0.4.0-rc.1'), 'compatible')
  assert.equal(classifyDshVersion('0.4.0'), 'compatible')
  assert.equal(classifyDshVersion('0.3.0-rc.5'), 'too-old')
  assert.equal(classifyDshVersion('0.3.0'), 'too-old')
  assert.equal(classifyDshVersion('0.4.1-alpha.1'), 'too-new')
  assert.equal(classifyDshVersion('0.4.1'), 'too-new')
  assert.equal(classifyDshVersion('dev-build'), 'unknown')

  const tmp = makeTempDir('dsh-probe-')
  try {
    const mkBin = (name: string, ver: string) => {
      const p = path.join(tmp, name)
      fs.writeFileSync(p, `#!/usr/bin/env bash\necho "${ver}"\n`, { mode: 0o755 })
      return p
    }
    const okRes = probeDshVersion(mkBin('dsh-ok', '0.4.0-alpha.1'))
    assert.equal(okRes.version, '0.4.0-alpha.1')
    assert.equal(okRes.warning, undefined)

    const oldRes = probeDshVersion(mkBin('dsh-old', '0.3.0-rc.5'))
    assert.match(oldRes.warning ?? '', /older than supported range/)
    assert.match(oldRes.warning ?? '', /dsc update --upgrade-dsh/)
    assert.match(oldRes.warning ?? '', /@deepseek-ai\/dsh@0\.4\.0-rc\.1/)

    const newRes = probeDshVersion(mkBin('dsh-new', '0.4.1'))
    assert.match(newRes.warning ?? '', /newer than tested range/)

    assert.throws(
      () => probeDshVersion(path.join(tmp, 'nonexistent-dsh')),
      (err: unknown) =>
        err instanceof SupervisorError &&
        err.code === 'DSH_NOT_FOUND' &&
        /dsc itself is intact/.test(err.message),
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('readDshCompatMetadata rejects missing or malformed dshCompat metadata', () => {
  const tmp = makeTempDir('dsh-compat-meta-')
  try {
    const writePkg = (name: string, value: unknown) => {
      const p = path.join(tmp, name)
      fs.writeFileSync(p, JSON.stringify(value), 'utf8')
      return p
    }
    assert.throws(
      () => readDshCompatMetadata(path.join(tmp, 'missing.json')),
      /Missing DSH compatibility metadata source/,
    )
    assert.throws(
      () => readDshCompatMetadata(writePkg('no-compat.json', { name: 'dsh-cli', version: '0.1.1' })),
      /Missing "dshCompat" object/,
    )
    assert.throws(
      () =>
        readDshCompatMetadata(
          writePkg('bad-semver.json', {
            dshCompat: { recommended: '0.4.0-alpha.1', min: 'not-a-version', maxExclusive: '0.4.1' },
          }),
        ),
      /Invalid "dshCompat\.min"/,
    )
    assert.throws(
      () =>
        readDshCompatMetadata(
          writePkg('empty.json', { dshCompat: { recommended: '', min: '0.4.0-alpha.1', maxExclusive: '0.4.1' } }),
        ),
      /Invalid "dshCompat\.recommended"/,
    )
    assert.throws(
      () =>
        readDshCompatMetadata(
          writePkg('inverted.json', {
            dshCompat: { recommended: '0.4.0-alpha.1', min: '0.4.1', maxExclusive: '0.4.0' },
          }),
        ),
      /dshCompat\.min must be lower than dshCompat\.maxExclusive/,
    )
    const ok = readDshCompatMetadata(
      writePkg('ok.json', {
        dshCompat: { recommended: '0.4.0-alpha.1', min: '0.4.0-alpha.1', maxExclusive: '0.4.1' },
      }),
    )
    assert.deepEqual(ok, { recommended: '0.4.0-alpha.1', min: '0.4.0-alpha.1', maxExclusive: '0.4.1' })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSupervisor: credential startup failures add 0600 permission and backup recovery hints', async () => {
  const tmp = makeTempDir('dsh-sup-cred-')
  const credScript = path.join(tmp, 'cred-fail.mjs')
  const startupScript = path.join(tmp, 'startup-fail.mjs')
  fs.writeFileSync(credScript, `console.error('fatal: credentials (required): .credentials.yaml unreadable'); process.exit(1)\n`)
  fs.writeFileSync(startupScript, `console.error('startup failed: malformed profile state'); process.exit(1)\n`)

  try {
    const config = parseCliArgs([], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    for (const [script, marker] of [
      [credScript, /credentials \(required\)/],
      [startupScript, /startup failed/],
    ] as const) {
      const supervisor = new DshSupervisor({
        config,
        mcpServers: {},
        keepLogsOnExit: true,
        spawnSpec: {
          command: process.execPath,
          args: () => [script],
          skipVersionCheck: true,
          skipProfileBootstrap: true,
        },
      })
      await assert.rejects(
        () => supervisor.start(),
        (err: unknown) => {
          assert.ok(err instanceof SupervisorError)
          assert.equal(err.code, 'BACKEND_EXITED_EARLY')
          assert.match(err.logTail ?? '', marker)
          assert.ok(err.logPath, 'logPath must be preserved')
          assert.match(err.message, /0600/)
          assert.match(err.message, /chmod 600/)
          assert.match(err.message, /restore it from a backup/i)
          assert.match(err.message, marker)
          return true
        },
      )
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('probeDshVersion and DshSupervisor pass options.env PATH through to version probing', async () => {
  const tmp = makeTempDir('dsh-sup-env-')
  try {
    const binDir = path.join(tmp, 'bin')
    fs.mkdirSync(binDir)
    const fakeDsh = path.join(binDir, 'dsh')
    fs.writeFileSync(fakeDsh, '#!/bin/sh\necho 0.3.0-rc.5\n', { mode: 0o755 })
    const envPath = `${binDir}:/usr/bin:/bin`
    const probed = probeDshVersion('dsh', { env: { PATH: envPath } })
    assert.equal(probed.version, '0.3.0-rc.5')
    assert.match(probed.warning ?? '', /older than supported range/)

    const okScript = path.join(tmp, 'ok.mjs')
    fs.writeFileSync(
      okScript,
      `
import { NdjsonSocketServer } from ${JSON.stringify(NDJSON_MODULE)}
const server = new NdjsonSocketServer(process.argv[2])
server.onRequest(async (method) => {
  if (method === 'runtime.init') {
    return {
      dshVersion: '0.3.0-rc.5',
      routeSource: 'test',
      providers: [],
      permissions: [],
      skills: [],
      mcpServers: [],
      capabilities: { autoReview: true, worktree: true, mcp: true, planMode: true, compaction: true },
    }
  }
  if (method === 'runtime.shutdown') {
    setImmediate(async () => { await server.close(); process.exit(0) })
    return { ok: true }
  }
  return {}
})
await server.listen()
`,
    )
    const config = parseCliArgs([], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: tmp, DSH_CLI_DSH_BIN: 'dsh' },
      homedir: tmp,
    })
    assert.equal(config.dshBin, 'dsh')
    const supervisor = new DshSupervisor({
      config,
      mcpServers: {},
      env: { ...process.env, PATH: envPath },
      spawnSpec: {
        command: process.execPath,
        args: ({ socketPath }) => [okScript, socketPath],
        skipProfileBootstrap: true,
      },
    })
    const running = await supervisor.start()
    try {
      assert.ok(running.warnings.some((warning) => /older than supported range/.test(warning)))
    } finally {
      await running.shutdown()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSupervisor spawn failure closes logFd once and removes the run directory', async () => {
  const tmp = makeTempDir('dsh-sup-spawn-fail-')
  const originalOpenSync = fs.openSync
  const originalCloseSync = fs.closeSync
  let logPath = ''
  let logFd: number | null = null
  let logCloseCount = 0
  try {
    ;(fs as unknown as { openSync: typeof fs.openSync }).openSync = ((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      const fd = originalOpenSync(file, flags, mode)
      if (String(file).endsWith('dsh.log')) {
        logPath = String(file)
        logFd = fd
      }
      return fd
    }) as typeof fs.openSync
    ;(fs as unknown as { closeSync: typeof fs.closeSync }).closeSync = ((fd: number) => {
      if (logFd !== null && fd === logFd) logCloseCount += 1
      return originalCloseSync(fd)
    }) as typeof fs.closeSync

    const config = parseCliArgs([], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    const supervisor = new DshSupervisor({
      config,
      mcpServers: {},
      stateDir: tmp,
      spawnSpec: {
        command: 'bad\u0000command',
        args: () => [],
        skipVersionCheck: true,
        skipProfileBootstrap: true,
      },
    })
    await assert.rejects(
      () => supervisor.start(),
      (err: unknown) => err instanceof SupervisorError && err.code === 'SPAWN_FAILED',
    )
    assert.ok(logPath.length > 0 && logFd !== null, 'expected log file to be opened before spawn')
    assert.equal(logCloseCount, 1, 'logFd must be closed exactly once')
    assert.equal(fs.existsSync(logPath), false, 'failed spawn must remove its run directory')
  } finally {
    ;(fs as unknown as { openSync: typeof fs.openSync }).openSync = originalOpenSync
    ;(fs as unknown as { closeSync: typeof fs.closeSync }).closeSync = originalCloseSync
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
