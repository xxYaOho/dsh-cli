import '../setup-state-dir.mjs'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { isProcessAlive as isPidAlive } from '../../dist/cli/process-lifecycle.js'

const HERE = import.meta.dirname
const NDJSON_MODULE = path.resolve(HERE, '../../dist/protocol/ndjson.js')
const INDEX_MODULE = path.resolve(HERE, '../../dist/index.js')

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(dir, 0o700)
  return dir
}

async function waitFor(pred: () => boolean, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function readJson(file: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

function writeFakeDsh(dir: string): { bin: string; script: string } {
  const script = path.join(dir, 'fake-dsh.mjs')
  fs.writeFileSync(
    script,
    `import fs from 'node:fs'
if (process.argv.includes('--version')) {
  console.log('0.4.0-alpha.1')
  process.exit(0)
}
const { NdjsonSocketServer } = await import(${JSON.stringify(NDJSON_MODULE)})
const patchIndex = process.argv.indexOf('--patch')
const patchPath = patchIndex >= 0 ? process.argv[patchIndex + 1] : undefined
let socketPath = ''
if (patchPath) {
  const doc = JSON.parse(fs.readFileSync(patchPath, 'utf8'))
  const visit = (rows) => {
    for (const row of rows) {
      if (row?.id === 'dsh-cli-bridge' && row?.config?.socketPath) socketPath = row.config.socketPath
      if (Array.isArray(row?.insert)) visit(row.insert)
    }
  }
  visit(doc)
}
if (!socketPath) throw new Error('fake dsh could not resolve socketPath from patch')
const pidFile = process.env.FAKE_DSH_PID_FILE
if (pidFile) fs.writeFileSync(pidFile, String(process.pid))
const delayMs = Number(process.env.FAKE_DSH_DELAY_MS || '0')
const status = {
  provider: 'fake',
  model: 'm',
  routeSource: 'test',
  permission: 'ask',
  planMode: false,
  cwd: process.cwd(),
}
const server = new NdjsonSocketServer(socketPath)
server.onRequest(async (method, params) => {
  if (method === 'runtime.init') {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
    return {
      dshVersion: '0.4.0-alpha.1',
      routeSource: 'test',
      providers: [{ id: 'fake', displayName: 'Fake', models: [{ id: 'm', name: 'M' }] }],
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
  if (method === 'account.state') return { status: 'signed-out', attempt: null, webServerReady: false }
  if (method === 'credentials.describe') return { items: {} }
  if (method === 'session.create') return { sessionId: 'sess-1', status }
  if (method === 'session.resume') {
    return {
      sessionId: params.sessionId,
      status,
      history: { turns: [], totalTurns: 0, omittedTurns: 0 },
    }
  }
  if (method === 'session.list') return { sessions: [] }
  if (method === 'runtime.applyAuxiliary') return { applied: [], missing: [] }
  return {}
})
await server.listen()
`,
  )
  const bin = path.join(dir, 'fake-dsh')
  fs.writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, {
    mode: 0o755,
  })
  return { bin, script }
}

function writeDriver(dir: string): string {
  const driver = path.join(dir, 'driver.mjs')
  fs.writeFileSync(
    driver,
    `import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
const { runCli } = await import(pathToFileURL(${JSON.stringify(INDEX_MODULE)}).href)
class MemTerminal {
  constructor() {
    this.columns = 100
    this.rows = 30
    this.kittyProtocolActive = true
  }
  start(onInput) { this.onInput = onInput }
  stop() { this.onInput = undefined }
  async drainInput() {}
  write() {}
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
}
const markerFile = process.env.MARKER_FILE
const writeMarker = (value) => {
  try { fs.writeFileSync(markerFile, JSON.stringify({ dscPid: process.pid, ...value })) } catch {}
}
writeMarker({ phase: 'starting' })
try {
  const result = await runCli(
    [
      '--dsh-bin', process.env.FAKE_DSH_BIN,
      '--cwd', process.env.REPO_DIR,
      '--provider', 'fake',
      '--model', 'm',
      '--base-url', 'http://127.0.0.1:9/v1',
      '--api-key-env', 'FAKE_KEY',
    ],
    {
      env: process.env,
      terminal: new MemTerminal(),
      isTty: true,
      attachProcessHandlers: true,
    },
  )
  writeMarker({
    phase: 'running',
    backendPid: result.backend?.pid,
    backendPgid: result.backend?.pgid,
    runDir: result.backend?.runDir,
  })
  await result.done
  process.exit(result.exitCode)
} catch (err) {
  writeMarker({ phase: 'error', code: err?.code, message: err?.message })
  process.stderr.write(String(err?.message ?? err) + '\\n')
  process.exit(1)
}
`,
  )
  return driver
}

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('DEEPSEEK_') ||
      key.startsWith('OPENAI_') ||
      key.startsWith('ANTHROPIC_') ||
      key.startsWith('DSH_CLI_') ||
      key === 'DSH_HOME' ||
      key === 'DSH_AGENTS_HOME'
    ) {
      delete env[key]
    }
  }
  return { ...env, ...extra }
}

interface DscHarness {
  root: string
  dshHome: string
  configDir: string
  stateDir: string
  pidFile: string
  markerFile: string
  bin: string
  repoDir: string
  driver: string
  env: (extra?: Record<string, string>) => NodeJS.ProcessEnv
  spawn: (markerFile?: string, extraEnv?: Record<string, string>) => ChildProcess
}

function createDscHarness(): DscHarness {
  const root = makeTempDir('dsc-lifecycle-')
  const dshHome = path.join(root, 'dsh-home')
  const configDir = path.join(root, 'config')
  const agentsHome = path.join(root, 'agents-home')
  const stateDir = path.join(root, 'state')
  const repoDir = path.join(root, 'repo')
  const pidFile = path.join(root, 'dsh.pid')
  for (const dir of [dshHome, configDir, agentsHome, stateDir, repoDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
  }
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'lifecycle\n')
  const { bin } = writeFakeDsh(root)
  const driver = writeDriver(root)
  const markerFile = path.join(root, 'marker.json')
  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
    cleanEnv({
      DSH_HOME: dshHome,
      DSH_CLI_CONFIG_DIR: configDir,
      DSH_AGENTS_HOME: agentsHome,
      DSC_BACKEND_STATE_DIR: stateDir,
      FAKE_DSH_BIN: bin,
      FAKE_DSH_PID_FILE: pidFile,
      REPO_DIR: repoDir,
      MARKER_FILE: markerFile,
      ...extra,
    })
  const spawnDsc = (customMarker = markerFile, extraEnv: Record<string, string> = {}): ChildProcess =>
    spawn(process.execPath, [driver], {
      env: env({ MARKER_FILE: customMarker, ...extraEnv }),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  return { root, dshHome, configDir, stateDir, pidFile, markerFile, bin, repoDir, driver, env, spawn: spawnDsc }
}

function waitExit(child: ChildProcess, timeoutMs = 10_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for dsc child exit')), timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  })
}

async function waitRunning(markerFile: string, child: ChildProcess): Promise<Record<string, unknown>> {
  await waitFor(
    () => readJson(markerFile).phase === 'running' || child.exitCode !== null,
    20_000,
    'dsc running marker',
  )
  const marker = readJson(markerFile)
  assert.equal(marker.phase, 'running', `dsc exited before running: ${JSON.stringify(marker)}`)
  return marker
}

test('runCli signal exits synchronously reap the detached backend (SIGHUP, SIGTERM, startup SIGHUP)', { timeout: 60_000 }, async () => {
  // SIGHUP while running
  {
    const h = createDscHarness()
    try {
      const child = h.spawn()
      let stderr = ''
      child.stderr?.on('data', (d) => { stderr += String(d) })
      const marker = await waitRunning(h.markerFile, child)
      const backendPid = Number(marker.backendPid)
      const runDir = String(marker.runDir)
      assert.equal(isPidAlive(backendPid), true)
      process.kill(child.pid!, 'SIGHUP')
      const exit = await waitExit(child)
      assert.equal(exit.code, 0, `SIGHUP exit code (stderr=${stderr})`)
      assert.equal(isPidAlive(backendPid), false)
      assert.equal(fs.existsSync(runDir), false)
      const records = fs.readdirSync(h.stateDir).filter((name) => name.startsWith('backend-'))
      assert.deepEqual(records, [])
    } finally {
      fs.rmSync(h.root, { recursive: true, force: true })
    }
  }

  // SIGTERM while running
  {
    const h = createDscHarness()
    try {
      const child = h.spawn()
      const marker = await waitRunning(h.markerFile, child)
      const backendPid = Number(marker.backendPid)
      process.kill(child.pid!, 'SIGTERM')
      const exit = await waitExit(child)
      assert.equal(exit.code, 0)
      assert.equal(isPidAlive(backendPid), false)
      assert.deepEqual(fs.readdirSync(h.stateDir), [])
    } finally {
      fs.rmSync(h.root, { recursive: true, force: true })
    }
  }

  // SIGHUP during startup (before runtime.init responds): handlers must already be armed
  {
    const h = createDscHarness()
    try {
      const child = h.spawn(h.markerFile, { FAKE_DSH_DELAY_MS: '5000' })
      await waitFor(() => fs.existsSync(h.pidFile) && fs.readFileSync(h.pidFile, 'utf8').trim() !== '', 10_000, 'fake dsh pid')
      const backendPid = Number(fs.readFileSync(h.pidFile, 'utf8').trim())
      assert.equal(isPidAlive(backendPid), true)
      process.kill(child.pid!, 'SIGHUP')
      const exit = await waitExit(child, 5000)
      assert.equal(exit.code, 0)
      assert.equal(isPidAlive(backendPid), false)
      assert.deepEqual(fs.readdirSync(h.stateDir), [])
    } finally {
      fs.rmSync(h.root, { recursive: true, force: true })
    }
  }
})

test('a SIGKILLed dsc leaves an orphan backend that the next startup reaps without touching live peers', { timeout: 60_000 }, async () => {
  const h = createDscHarness()
  try {
    const first = h.spawn()
    const firstMarker = await waitRunning(h.markerFile, first)
    const orphanPid = Number(firstMarker.backendPid)
    const orphanRunDir = String(firstMarker.runDir)
    process.kill(first.pid!, 'SIGKILL')
    await waitExit(first)
    await waitFor(() => isPidAlive(orphanPid), 3000, 'orphan backend stay alive')
    assert.equal(fs.existsSync(orphanRunDir), true)

    const secondMarker = path.join(h.root, 'marker2.json')
    const second = h.spawn(secondMarker)
    try {
      const marker2 = await waitRunning(secondMarker, second)
      assert.equal(isPidAlive(orphanPid), false, 'startup must reap the dead owner backend')
      assert.equal(fs.existsSync(orphanRunDir), false)
      const livePid = Number(marker2.backendPid)
      assert.equal(isPidAlive(livePid), true)
      process.kill(second.pid!, 'SIGTERM')
      const exit = await waitExit(second)
      assert.equal(exit.code, 0)
      assert.equal(isPidAlive(livePid), false)
    } finally {
      if (isPidAlive(second.pid!)) process.kill(second.pid!, 'SIGKILL')
    }
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
