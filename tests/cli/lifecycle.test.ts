import '../setup-state-dir.mjs'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createCliCopy } from '../../dist/cli/cli-copy.js'
import { ManagedLifecycle } from '../../dist/cli/lifecycle.js'
import { runCli } from '../../dist/index.js'

const HERE = import.meta.dirname
const INDEX_MODULE = path.resolve(HERE, '../../dist/index.js')
const NDJSON_MODULE = path.resolve(HERE, '../../dist/protocol/ndjson.js')

const CJK_RE = /[\u3000-\u303F\u3400-\u9FFF\uFF00-\uFFEF]/
const TEST_LOCALE: 'zh' | 'en' = /^zh/i.test(
  process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '',
)
  ? 'zh'
  : 'en'

const SIGNAL_EVENTS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
const FATAL_EVENTS = ['uncaughtException', 'unhandledRejection'] as const
const ALL_LIFECYCLE_EVENTS = [...SIGNAL_EVENTS, ...FATAL_EVENTS] as const

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(dir, 0o700)
  return dir
}

function listenerCounts(): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const event of ALL_LIFECYCLE_EVENTS) counts[event] = process.listenerCount(event)
  return counts
}

function readJson(file: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function waitForFile(file: string, timeoutMs = 15_000): Promise<void> {
  await waitFor(() => fs.existsSync(file) && fs.statSync(file).size > 0, timeoutMs, `file ${path.basename(file)}`)
}

async function waitForMarker(file: string, phases: string[], timeoutMs = 15_000): Promise<Record<string, unknown>> {
  await waitFor(
    () => phases.includes(String(readJson(file).phase ?? '')),
    timeoutMs,
    `marker phase ${phases.join('/')}`,
  )
  return readJson(file)
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function killTracked(pid: number | null | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // Group may already be gone.
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Process may already be gone.
  }
}

function waitExit(
  child: ChildProcess,
  timeoutMs = 15_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; elapsedMs: number }> {
  const startedAt = Date.now()
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode, elapsedMs: 0 })
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for lifecycle child exit')), timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, elapsedMs: Date.now() - startedAt })
    })
  })
}

function writeFakeDsh(root: string): { bin: string; script: string } {
  const script = path.join(root, 'fake-dsh.mjs')
  fs.writeFileSync(
    script,
    `import fs from 'node:fs'
import path from 'node:path'
if (process.argv.includes('--version')) {
  console.log('0.4.0-rc.1')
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
if (!socketPath) {
  console.error('fake dsh could not resolve socketPath from patch')
  process.exit(2)
}
const runDir = patchPath ? path.dirname(patchPath) : ''
const writeJson = (file, value) => {
  if (!file) return
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value))
  fs.renameSync(tmp, file)
}
writeJson(process.env.FAKE_DSH_STATE_FILE, { pid: process.pid, runDir, patchPath })
const initDelayMs = Number(process.env.FAKE_DSH_RUNTIME_INIT_DELAY_MS || '0')
const cancelDelayMs = Number(process.env.FAKE_DSH_CANCEL_DELAY_MS || '0')
const cancelHang = process.env.FAKE_DSH_CANCEL_HANG === '1'
const signInSucceed = process.env.FAKE_DSH_SIGNIN_SUCCEED === '1'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const status = { provider: 'fake', model: 'm', routeSource: 'test', permission: 'ask', planMode: false, cwd: process.cwd() }
let accountState = { status: 'signed-out', attempt: null, webServerReady: true }
const server = new NdjsonSocketServer(socketPath)
server.onRequest(async (method, params) => {
  if (method === 'runtime.init') {
    if (initDelayMs > 0) await wait(initDelayMs)
    return {
      dshVersion: '0.4.0-rc.1',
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
  if (method === 'account.state') {
    writeJson(process.env.FAKE_DSH_ABOUT_READY_FILE, { pid: process.pid })
    return { status: accountState.status, attempt: accountState.attempt, webServerReady: true }
  }
  if (method === 'account.signIn') {
    writeJson(process.env.FAKE_DSH_SIGNIN_FILE, { pid: process.pid })
    accountState = {
      status: 'signed-out',
      webServerReady: true,
      attempt: { id: 'attempt-1', phase: 'waiting-browser', authorizeUrl: 'http://127.0.0.1:9/authorize' },
    }
    if (signInSucceed) {
      setTimeout(() => {
        server.emitEvent({
          kind: 'account.updated',
          state: {
            status: 'credential-stored',
            attempt: { id: 'attempt-1', phase: 'succeeded' },
            webServerReady: true,
          },
        })
      }, 50)
    }
    return accountState
  }
  if (method === 'account.cancelSignIn') {
    writeJson(process.env.FAKE_DSH_CANCEL_FILE, params ?? {})
    if (cancelHang) await new Promise(() => {})
    if (cancelDelayMs > 0) await wait(cancelDelayMs)
    accountState = {
      status: 'signed-out',
      webServerReady: true,
      attempt: { id: 'attempt-1', phase: 'cancelled' },
    }
    return accountState
  }
  if (method === 'account.signOut') {
    accountState = { status: 'signed-out', attempt: null, webServerReady: true }
    return accountState
  }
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
  if (method === 'runtime.refreshProviders') {
    return {
      providers: [
        { id: 'fake', displayName: 'Fake', models: [{ id: 'm', name: 'M' }] },
        { id: 'deepseek-account', displayName: 'DeepSeek Account', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] },
      ],
    }
  }
  return {}
})
await server.listen()
`,
  )
  const bin = path.join(root, 'fake-dsh')
  fs.writeFileSync(
    bin,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
    { mode: 0o755 },
  )
  return { bin, script }
}

function writeDriver(root: string): string {
  const driver = path.join(root, 'driver.mjs')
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
    this.started = false
    this.stopped = false
    this.onInput = undefined
    this.output = ''
    this.closeOnOpen = false
  }
  start(onInput) {
    this.onInput = onInput
    this.started = true
    this.stopped = false
    this.emitOnOpen()
  }
  emitOnOpen() {
    if (this.closeOnOpen) {
      this.closeOnOpen = false
      this.onInput('\\x1b')
    }
  }
  stop() {
    this.stopped = true
    this.onInput = undefined
    if (stopFile) {
      try { fs.writeFileSync(stopFile, 'stopped') } catch {}
    }
  }
  async drainInput() {}
  write(data) {
    this.output += String(data)
  }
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
const mode = process.env.DRIVER_MODE
const phase = process.env.DRIVER_PHASE
const trigger = process.env.DRIVER_TRIGGER
const markerFile = process.env.MARKER_FILE
const stopFile = process.env.DRIVER_STOP_FILE
const locale = process.env.DRIVER_LOCALE || 'en'
const isFatal = trigger !== 'signal'
const writeMarker = (value) => {
  try {
    const tmp = markerFile + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ dscPid: process.pid, ...value }))
    fs.renameSync(tmp, markerFile)
  } catch {}
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFile = async (file, timeoutMs = 10000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(file) && fs.statSync(file).size > 0) return
    await sleep(25)
  }
  throw new Error('timeout waiting for ' + file)
}
const triggerFatal = () => {
  const err = new Error('driver-boom-' + trigger)
  if (trigger === 'unhandledRejection') {
    void Promise.reject(err)
  } else {
    setTimeout(() => { throw err }, 0)
  }
}
const terminal = new MemTerminal()
const env = process.env
const bin = env.FAKE_DSH_BIN
const eventView = () => ({
  terminalStopped: terminal.stopped,
  terminalOutput: terminal.output,
})
writeMarker({ phase: 'starting' })
try {
  if (mode === 'about') {
    if (env.DRIVER_CLOSE_ON_OPEN === '1') terminal.closeOnOpen = true
    if (phase === 'startup' && isFatal) {
      void waitFile(env.FAKE_DSH_STATE_FILE, 8000).then(() => setTimeout(triggerFatal, 30))
    }
    const args = ['about', '--dsh-bin', bin, '--language', locale]
    const result = await runCli(args, {
      env,
      terminal,
      isTty: true,
      attachProcessHandlers: true,
      stdout: () => {},
      stderr: () => {},
    })
    if (env.DRIVER_CLOSE === 'early-startup') {
      await waitFile(env.FAKE_DSH_STATE_FILE)
      const startedClose = Date.now()
      await result.close()
      const closeElapsedMs = Date.now() - startedClose
      await result.done
      writeMarker({ phase: 'closed', closeElapsedMs, ...eventView() })
      process.exit(0)
    }
    if (env.DRIVER_CLOSE === 'late-backend') {
      await result.done
      await waitFile(env.FAKE_DSH_STATE_FILE, 10000)
      const state = JSON.parse(fs.readFileSync(env.FAKE_DSH_STATE_FILE, 'utf8'))
      const deadline = Date.now() + 10000
      while (Date.now() < deadline) {
        let alive = true
        try { process.kill(state.pid, 0) } catch { alive = false }
        if (!alive && !fs.existsSync(state.runDir)) break
        await sleep(25)
      }
      writeMarker({ phase: 'late-cleaned', backendPid: state.pid, state, ...eventView() })
      process.exit(0)
    }
    if (phase === 'runtime' && isFatal) {
      await waitFile(env.FAKE_DSH_ABOUT_READY_FILE)
      triggerFatal()
    }
    writeMarker({ phase: 'running', ...eventView() })
    await result.done
    writeMarker({ phase: 'done', ...eventView() })
    process.exit(0)
  }
  if (mode === 'auth') {
    if (phase === 'startup' && isFatal) {
      void waitFile(env.FAKE_DSH_STATE_FILE, 8000).then(() => setTimeout(triggerFatal, 30))
    }
    const runPromise = runCli(
      ['login', '--dsh-bin', bin, '--cwd', env.REPO_DIR, '--language', locale],
      {
        env,
        terminal,
        isTty: true,
        attachProcessHandlers: true,
        openUrl: async () => true,
        stdout: (text) => { process.stdout.write(text) },
        stderr: (text) => { process.stderr.write(text) },
      },
    )
    if (phase === 'runtime' && isFatal) {
      void waitFile(env.FAKE_DSH_SIGNIN_FILE).then(triggerFatal)
    }
    const result = await runPromise
    writeMarker({ phase: 'done', exitCode: result.exitCode, ...eventView() })
    process.exit(result.exitCode)
  }
  if (phase === 'startup' && isFatal) {
    void waitFile(env.FAKE_DSH_STATE_FILE, 8000).then(() => setTimeout(triggerFatal, 30))
  }
  const args = mode === 'setting'
    ? ['setting', '--dsh-bin', bin, '--cwd', env.REPO_DIR, '--language', locale]
    : [
        '--dsh-bin', bin,
        '--cwd', env.REPO_DIR,
        '--provider', 'fake',
        '--model', 'm',
        '--base-url', 'http://127.0.0.1:9/v1',
        '--api-key-env', 'FAKE_KEY',
        '--language', locale,
      ]
  const result = await runCli(args, {
    env,
    terminal,
    isTty: true,
    attachProcessHandlers: true,
    stdout: () => {},
    stderr: () => {},
  })
  const backend = result.backend
  let fakeState = {}
  try { fakeState = JSON.parse(fs.readFileSync(env.FAKE_DSH_STATE_FILE, 'utf8')) } catch {}
  if (env.DRIVER_TRANSCRIPT_FILE && result.app) {
    try {
      fs.writeFileSync(
        env.DRIVER_TRANSCRIPT_FILE,
        result.app.transcript.render(400).join('\\n'),
      )
    } catch {}
  }
  writeMarker({
    phase: 'running',
    backendPid: backend?.pid,
    backendPgid: backend?.pgid,
    runDir: backend?.runDir,
    fakeState,
    ...eventView(),
  })
  if (phase === 'runtime' && isFatal) triggerFatal()
  await result.done
  writeMarker({ phase: 'done', ...eventView() })
  process.exit(0)
} catch (err) {
  writeMarker({ phase: 'error', message: String(err?.stack ?? err) })
  process.stderr.write(String(err?.stack ?? err) + '\\n')
  process.exit(1)
}
`,
  )
  return driver
}

interface Harness {
  root: string
  dshHome: string
  configDir: string
  agentsHome: string
  stateDir: string
  repoDir: string
  markerFile: string
  stateFile: string
  signInFile: string
  cancelFile: string
  aboutReadyFile: string
  stopFile: string
  transcriptFile: string
  driver: string
  bin: string
  env: (extra?: Record<string, string>) => NodeJS.ProcessEnv
  spawn: (extra?: Record<string, string>) => ChildProcess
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
      key === 'DSH_AGENTS_HOME' ||
      key === 'DSC_BACKEND_STATE_DIR'
    ) {
      delete env[key]
    }
  }
  return { ...env, ...extra }
}

function createHarness(): Harness {
  const root = makeTempDir('dsc-m2-lifecycle-')
  const dshHome = path.join(root, 'dsh-home')
  const configDir = path.join(root, 'config')
  const agentsHome = path.join(root, 'agents-home')
  const stateDir = path.join(root, 'state')
  const repoDir = path.join(root, 'repo')
  for (const dir of [dshHome, configDir, agentsHome, stateDir, repoDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
  }
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'lifecycle\n')
  const { bin } = writeFakeDsh(root)
  const driver = writeDriver(root)
  const markerFile = path.join(root, 'marker.json')
  const stateFile = path.join(root, 'fake-dsh-state.json')
  const signInFile = path.join(root, 'signin.json')
  const cancelFile = path.join(root, 'cancel.json')
  const aboutReadyFile = path.join(root, 'about-ready.json')
  const stopFile = path.join(root, 'terminal-stop.txt')
  const transcriptFile = path.join(root, 'transcript.txt')
  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
    cleanEnv({
      DSH_HOME: dshHome,
      DSH_CLI_CONFIG_DIR: configDir,
      DSH_AGENTS_HOME: agentsHome,
      DSC_BACKEND_STATE_DIR: stateDir,
      DSC_DISABLE_BROWSER_OPEN: '1',
      FAKE_DSH_BIN: bin,
      FAKE_DSH_STATE_FILE: stateFile,
      FAKE_DSH_SIGNIN_FILE: signInFile,
      FAKE_DSH_CANCEL_FILE: cancelFile,
      FAKE_DSH_ABOUT_READY_FILE: aboutReadyFile,
      REPO_DIR: repoDir,
      MARKER_FILE: markerFile,
      DRIVER_STOP_FILE: stopFile,
      DRIVER_TRANSCRIPT_FILE: transcriptFile,
      DRIVER_LOCALE: TEST_LOCALE,
      ...extra,
    })
  const spawnDriver = (extra: Record<string, string> = {}): ChildProcess =>
    spawn(process.execPath, [driver], {
      env: env(extra),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  return {
    root,
    dshHome,
    configDir,
    agentsHome,
    stateDir,
    repoDir,
    markerFile,
    stateFile,
    signInFile,
    cancelFile,
    aboutReadyFile,
    stopFile,
    transcriptFile,
    driver,
    bin,
    env,
    spawn: spawnDriver,
  }
}

interface SpawnedDriver {
  child: ChildProcess
  stdout: () => string
  stderr: () => string
  exit: (timeoutMs?: number) => Promise<{ code: number | null; signal: NodeJS.Signals | null; elapsedMs: number }>
}

function spawnDriver(h: Harness, extra: Record<string, string> = {}): SpawnedDriver {
  const child = h.spawn(extra)
  let out = ''
  let err = ''
  child.stdout?.on('data', (chunk) => {
    out += String(chunk)
  })
  child.stderr?.on('data', (chunk) => {
    err += String(chunk)
  })
  return {
    child,
    stdout: () => out,
    stderr: () => err,
    exit: (timeoutMs = 15_000) => waitExit(child, timeoutMs),
  }
}

async function cleanupHarness(h: Harness, spawned?: SpawnedDriver): Promise<void> {
  if (spawned && isAlive(spawned.child.pid ?? -1)) {
    killTracked(spawned.child.pid)
  }
  try {
    const state = readJson(h.stateFile)
    killTracked(Number(state.pid))
  } catch {
    // Best-effort cleanup only.
  }
  fs.rmSync(h.root, { recursive: true, force: true })
}

function assertBackendCleaned(h: Harness, pid: number, runDir?: string): void {
  assert.equal(isAlive(pid), false, `backend PID ${pid} must be dead`)
  if (runDir) assert.equal(fs.existsSync(runDir), false, `runDir ${runDir} must be removed`)
  const records = fs.readdirSync(h.stateDir).filter((name) => name.startsWith('backend-'))
  assert.deepEqual(records, [], 'backend registry records must be cleaned')
}

function expectedFatalPrefix(mode: 'chat' | 'setting' | 'auth' | 'about'): string {
  return {
    chat: TEST_LOCALE === 'zh' ? 'dsc 致命错误' : 'dsc fatal error',
    setting: TEST_LOCALE === 'zh' ? 'dsc setting 致命错误' : 'dsc setting fatal error',
    auth: TEST_LOCALE === 'zh' ? 'dsc auth 致命错误' : 'dsc auth fatal error',
    about: TEST_LOCALE === 'zh' ? 'dsc about 致命错误' : 'dsc about fatal error',
  }[mode]
}

function assertFatalReport(stderr: string, mode: 'chat' | 'setting' | 'auth' | 'about', marker: string): void {
  assert.ok(stderr.includes(expectedFatalPrefix(mode)), `${mode} fatal report missing mode prefix: ${stderr}`)
  assert.ok(stderr.includes(marker), `${mode} fatal report missing error marker: ${stderr}`)
  if (TEST_LOCALE === 'en') {
    assert.equal(CJK_RE.test(stderr), false, `en fatal report contains CJK: ${stderr}`)
  } else {
    assert.equal(CJK_RE.test(stderr), true, `zh fatal report should contain CJK: ${stderr}`)
  }
}

test('ManagedLifecycle attach/detach removes all listeners and closeAll is idempotent', async () => {
  const baseline = listenerCounts()
  const lifecycle = new ManagedLifecycle({ mode: 'chat', locale: 'en' })
  lifecycle.attach({ syncTeardown: () => {} })
  const attached = listenerCounts()
  for (const event of ALL_LIFECYCLE_EVENTS) {
    assert.equal(attached[event], baseline[event]! + 1, `${event} listener must be registered once`)
  }
  assert.equal(lifecycle.attached, true)
  lifecycle.detach()
  assert.deepEqual(listenerCounts(), baseline)
  assert.equal(lifecycle.attached, false)
  lifecycle.detach()
  assert.deepEqual(listenerCounts(), baseline)

  let teardownCalls = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const first = lifecycle.closeAll(async () => {
    teardownCalls += 1
    await gate
  })
  const second = lifecycle.closeAll(async () => {
    teardownCalls += 1
  })
  assert.equal(first, second)
  release()
  await first
  await second
  assert.equal(teardownCalls, 1)
  assert.deepEqual(listenerCounts(), baseline)
})

test('ManagedLifecycle emergencyExit runs synchronous teardown once and detaches listeners', () => {
  const baseline = listenerCounts()
  const order: string[] = []
  class ExitSignal extends Error {
    readonly code: number
    constructor(code: number) {
      super(`exit ${code}`)
      this.code = code
    }
  }
  const lifecycle = new ManagedLifecycle({
    mode: 'about',
    locale: 'en',
    exit: ((code: number) => {
      order.push(`exit:${code}`)
      throw new ExitSignal(code)
    }) as (code: number) => never,
  })
  lifecycle.attach({
    syncTeardown: () => {
      order.push('teardown')
    },
  })
  assert.throws(
    () => lifecycle.emergencyExit(7),
    (err: unknown) => err instanceof ExitSignal && err.code === 7,
  )
  assert.deepEqual(order, ['teardown', 'exit:7'])
  assert.deepEqual(listenerCounts(), baseline)
})

test('fatal report copy is mode-specific, bilingual, and CJK-free in English', () => {
  const en = createCliCopy('en')
  const zh = createCliCopy('zh')
  for (const key of ['fatal.error', 'fatal.settingError', 'fatal.authError', 'fatal.aboutError'] as const) {
    assert.equal(CJK_RE.test(en(key, { message: 'boom' })), false, `en ${key} must not contain CJK`)
    assert.match(zh(key, { message: 'boom' }), CJK_RE)
  }
  assert.match(en('fatal.authError', { message: 'boom' }), /^dsc auth fatal error: boom$/)
  assert.match(en('fatal.aboutError', { message: 'boom' }), /^dsc about fatal error: boom$/)
})

test('repeated runCli startup failures detach every lifecycle listener without leaks', async () => {
  const h = createHarness()
  const baseline = listenerCounts()
  try {
    const missingBin = path.join(h.root, 'missing-dsh-bin')
    const common = {
      cwd: h.repoDir,
      env: h.env(),
      homedir: h.root,
      attachProcessHandlers: true,
      stdout: () => {},
      stderr: () => {},
    }
    for (let round = 0; round < 2; round += 1) {
      await assert.rejects(() => runCli(['--dsh-bin', missingBin], common))
      assert.deepEqual(listenerCounts(), baseline, 'chat failure must detach listeners')
      await assert.rejects(() => runCli(['login', '--dsh-bin', missingBin], common))
      assert.deepEqual(listenerCounts(), baseline, 'auth failure must detach listeners')
      await assert.rejects(() => runCli(['setting', '--dsh-bin', missingBin], common))
      assert.deepEqual(listenerCounts(), baseline, 'setting failure must detach listeners')
    }
  } finally {
    await cleanupHarness(h)
  }
})

test('chat mode lifecycle matrix: startup/runtime signals and fatal errors', { timeout: 120_000 }, async () => {
  // Startup signal (SIGINT while runtime.init is delayed)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'chat',
        DRIVER_PHASE: 'startup',
        DRIVER_TRIGGER: 'signal',
        FAKE_DSH_RUNTIME_INIT_DELAY_MS: '4000',
      })
      await waitForFile(h.stateFile)
      const state = readJson(h.stateFile)
      const backendPid = Number(state.pid)
      process.kill(spawned.child.pid!, 'SIGINT')
      const exit = await spawned.exit()
      assert.equal(exit.code, 0)
      assertBackendCleaned(h, backendPid, String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Runtime signal (SIGTERM after runCli returns)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, { DRIVER_MODE: 'chat', DRIVER_PHASE: 'runtime', DRIVER_TRIGGER: 'signal' })
      const marker = await waitForMarker(h.markerFile, ['running'])
      const backendPid = Number(marker.backendPid)
      const runDir = String(marker.runDir)
      assert.ok(backendPid > 0)
      process.kill(spawned.child.pid!, 'SIGTERM')
      const exit = await spawned.exit()
      assert.equal(exit.code, 0)
      assertBackendCleaned(h, backendPid, runDir)
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Startup fatal (uncaughtException while backend is starting)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'chat',
        DRIVER_PHASE: 'startup',
        DRIVER_TRIGGER: 'uncaughtException',
        FAKE_DSH_RUNTIME_INIT_DELAY_MS: '4000',
      })
      const exit = await spawned.exit()
      assert.equal(exit.code, 1)
      assertFatalReport(spawned.stderr(), 'chat', 'driver-boom-uncaughtException')
      const state = readJson(h.stateFile)
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Runtime fatal (unhandledRejection)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'chat',
        DRIVER_PHASE: 'runtime',
        DRIVER_TRIGGER: 'unhandledRejection',
      })
      const exit = await spawned.exit()
      assert.equal(exit.code, 1)
      assertFatalReport(spawned.stderr(), 'chat', 'driver-boom-unhandledRejection')
      const marker = await waitForMarker(h.markerFile, ['running'], 2000)
      assertBackendCleaned(h, Number(marker.backendPid), String(marker.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }
})

test('entry auxiliary env warnings follow the resolved locale with no CJK in English', { timeout: 60_000 }, async () => {
  const h = createHarness()
  let spawned: SpawnedDriver | undefined
  try {
    spawned = spawnDriver(h, {
      DRIVER_MODE: 'chat',
      DRIVER_PHASE: 'runtime',
      DRIVER_TRIGGER: 'signal',
      DSH_CLI_AUXILIARY_MODEL: 'nonexistent/model-does-not-exist',
    })
    const marker = await waitForMarker(h.markerFile, ['running'])
    const transcript = fs.readFileSync(h.transcriptFile, 'utf8')
    if (TEST_LOCALE === 'en') {
      assert.match(transcript, /fell back to the primary model/i)
      assert.equal(CJK_RE.test(transcript), false, `en transcript contains CJK: ${transcript}`)
    } else {
      assert.ok(transcript.includes('回退'), `zh transcript missing fallback warning: ${transcript}`)
    }
    assert.ok(transcript.includes('nonexistent/model-does-not-exist'))
    process.kill(spawned.child.pid!, 'SIGTERM')
    const exit = await spawned.exit()
    assert.equal(exit.code, 0)
    assertBackendCleaned(h, Number(marker.backendPid), String(marker.runDir))
  } finally {
    await cleanupHarness(h, spawned)
  }
})

test('setting mode lifecycle matrix: startup/runtime signals and fatal errors', { timeout: 120_000 }, async () => {
  // Startup signal (SIGHUP while runtime.init is delayed)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'setting',
        DRIVER_PHASE: 'startup',
        DRIVER_TRIGGER: 'signal',
        FAKE_DSH_RUNTIME_INIT_DELAY_MS: '4000',
      })
      await waitForFile(h.stateFile)
      const state = readJson(h.stateFile)
      process.kill(spawned.child.pid!, 'SIGHUP')
      const exit = await spawned.exit()
      assert.equal(exit.code, 0)
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Runtime signal (SIGINT after setting app starts)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, { DRIVER_MODE: 'setting', DRIVER_PHASE: 'runtime', DRIVER_TRIGGER: 'signal' })
      const marker = await waitForMarker(h.markerFile, ['running'])
      const backendPid = Number(marker.backendPid)
      const runDir = String(marker.runDir)
      process.kill(spawned.child.pid!, 'SIGINT')
      const exit = await spawned.exit()
      assert.equal(exit.code, 0)
      assertBackendCleaned(h, backendPid, runDir)
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Startup fatal (unhandledRejection while backend is starting)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'setting',
        DRIVER_PHASE: 'startup',
        DRIVER_TRIGGER: 'unhandledRejection',
        FAKE_DSH_RUNTIME_INIT_DELAY_MS: '4000',
      })
      const exit = await spawned.exit()
      assert.equal(exit.code, 1)
      assertFatalReport(spawned.stderr(), 'setting', 'driver-boom-unhandledRejection')
      const state = readJson(h.stateFile)
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Runtime fatal (uncaughtException)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'setting',
        DRIVER_PHASE: 'runtime',
        DRIVER_TRIGGER: 'uncaughtException',
      })
      const exit = await spawned.exit()
      assert.equal(exit.code, 1)
      assertFatalReport(spawned.stderr(), 'setting', 'driver-boom-uncaughtException')
      const marker = await waitForMarker(h.markerFile, ['running'], 2000)
      assertBackendCleaned(h, Number(marker.backendPid), String(marker.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }
})

test('auth mode lifecycle matrix: signals, 500ms OAuth cancellation, SIGHUP bypass, fatal errors', { timeout: 150_000 }, async () => {
  // Startup signal (SIGHUP while runtime.init is delayed; no active flow -> immediate exit)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'auth',
        DRIVER_PHASE: 'startup',
        DRIVER_TRIGGER: 'signal',
        FAKE_DSH_RUNTIME_INIT_DELAY_MS: '4000',
      })
      await waitForFile(h.stateFile)
      const state = readJson(h.stateFile)
      process.kill(spawned.child.pid!, 'SIGHUP')
      const exit = await spawned.exit()
      assert.equal(exit.code, 1)
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Startup fatal
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'auth',
        DRIVER_PHASE: 'startup',
        DRIVER_TRIGGER: 'uncaughtException',
        FAKE_DSH_RUNTIME_INIT_DELAY_MS: '4000',
      })
      const exit = await spawned.exit()
      assert.equal(exit.code, 1)
      assertFatalReport(spawned.stderr(), 'auth', 'driver-boom-uncaughtException')
      const state = readJson(h.stateFile)
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Runtime SIGINT/SIGTERM with hanging cancel: wait the full 500ms grace window.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'auth',
        DRIVER_PHASE: 'runtime',
        DRIVER_TRIGGER: 'signal',
        FAKE_DSH_CANCEL_HANG: '1',
      })
      await waitForFile(h.signInFile)
      const state = readJson(h.stateFile)
      const backendPid = Number(state.pid)
      const runDir = String(state.runDir)
      const sentAt = Date.now()
      process.kill(spawned.child.pid!, signal)
      const exit = await spawned.exit()
      const elapsed = Date.now() - sentAt
      assert.equal(exit.code, 1)
      assert.ok(elapsed >= 430, `${signal} should honor the 500ms cancel grace window (got ${elapsed}ms)`)
      assert.ok(elapsed < 2500, `${signal} should exit shortly after the 500ms timer (got ${elapsed}ms)`)
      await waitForFile(h.cancelFile, 2000).catch(() => undefined)
      assert.equal(fs.existsSync(h.cancelFile), true, `${signal} should attempt account.cancelSignIn`)
      assertBackendCleaned(h, backendPid, runDir)
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Runtime SIGHUP bypasses the 500ms cancel grace window.
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'auth',
        DRIVER_PHASE: 'runtime',
        DRIVER_TRIGGER: 'signal',
        FAKE_DSH_CANCEL_HANG: '1',
      })
      await waitForFile(h.signInFile)
      const state = readJson(h.stateFile)
      const backendPid = Number(state.pid)
      const runDir = String(state.runDir)
      const sentAt = Date.now()
      process.kill(spawned.child.pid!, 'SIGHUP')
      const exit = await spawned.exit()
      const elapsed = Date.now() - sentAt
      assert.equal(exit.code, 1)
      assert.ok(elapsed < 430, `SIGHUP must bypass the 500ms cancel wait (got ${elapsed}ms)`)
      assertBackendCleaned(h, backendPid, runDir)
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Runtime fatal (unhandledRejection while sign-in flow is active)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'auth',
        DRIVER_PHASE: 'runtime',
        DRIVER_TRIGGER: 'unhandledRejection',
      })
      const exit = await spawned.exit()
      assert.equal(exit.code, 1)
      assertFatalReport(spawned.stderr(), 'auth', 'driver-boom-unhandledRejection')
      const state = readJson(h.stateFile)
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Runtime fatal (uncaughtException)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'auth',
        DRIVER_PHASE: 'runtime',
        DRIVER_TRIGGER: 'uncaughtException',
      })
      const exit = await spawned.exit()
      assert.equal(exit.code, 1)
      assertFatalReport(spawned.stderr(), 'auth', 'driver-boom-uncaughtException')
      const state = readJson(h.stateFile)
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }
})

test('auth login success emits localized success output and exits 0', { timeout: 60_000 }, async () => {
  const h = createHarness()
  let spawned: SpawnedDriver | undefined
  try {
    spawned = spawnDriver(h, {
      DRIVER_MODE: 'auth',
      DRIVER_PHASE: 'runtime',
      DRIVER_TRIGGER: 'signal',
      FAKE_DSH_SIGNIN_SUCCEED: '1',
    })
    const exit = await spawned.exit()
    assert.equal(exit.code, 0)
    const out = spawned.stdout() + spawned.stderr()
    if (TEST_LOCALE === 'zh') {
      assert.ok(out.includes('授权链接'), `zh login output missing authorize link: ${out}`)
      assert.ok(out.includes('登录成功'), `zh login output missing success: ${out}`)
    } else {
      assert.ok(out.includes('Authorization link'), `en login output missing authorize link: ${out}`)
      assert.ok(out.includes('Signed in to DeepSeek'), `en login output missing success: ${out}`)
      assert.equal(CJK_RE.test(out), false, `en login output contains CJK: ${out}`)
    }
    const state = readJson(h.stateFile)
    assertBackendCleaned(h, Number(state.pid), String(state.runDir))
  } finally {
    await cleanupHarness(h, spawned)
  }
})

test('about mode lifecycle matrix: startup/runtime signals, fatal errors, early close, late backend', { timeout: 150_000 }, async () => {
  // Startup signal during backend startup
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'about',
        DRIVER_PHASE: 'startup',
        DRIVER_TRIGGER: 'signal',
        FAKE_DSH_RUNTIME_INIT_DELAY_MS: '4000',
      })
      await waitForFile(h.stateFile)
      const state = readJson(h.stateFile)
      process.kill(spawned.child.pid!, 'SIGINT')
      const exit = await spawned.exit()
      assert.equal(exit.code, 0)
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Runtime signal after backend reports account state
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'about',
        DRIVER_PHASE: 'runtime',
        DRIVER_TRIGGER: 'signal',
      })
      await waitForFile(h.aboutReadyFile)
      const state = readJson(h.stateFile)
      process.kill(spawned.child.pid!, 'SIGTERM')
      const exit = await spawned.exit()
      assert.equal(exit.code, 0)
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
      assert.equal(fs.existsSync(h.stopFile), true, 'about terminal must be restored synchronously on signal')
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Startup fatal (uncaughtException while backend is starting)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'about',
        DRIVER_PHASE: 'startup',
        DRIVER_TRIGGER: 'uncaughtException',
        FAKE_DSH_RUNTIME_INIT_DELAY_MS: '4000',
      })
      const exit = await spawned.exit()
      assert.equal(exit.code, 1)
      assertFatalReport(spawned.stderr(), 'about', 'driver-boom-uncaughtException')
      const state = readJson(h.stateFile)
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Runtime fatal (unhandledRejection)
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'about',
        DRIVER_PHASE: 'runtime',
        DRIVER_TRIGGER: 'unhandledRejection',
      })
      const exit = await spawned.exit()
      assert.equal(exit.code, 1)
      assertFatalReport(spawned.stderr(), 'about', 'driver-boom-unhandledRejection')
      const state = readJson(h.stateFile)
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Early close while the supervisor is still starting aborts and reaps the in-flight backend.
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'about',
        DRIVER_PHASE: 'runtime',
        DRIVER_TRIGGER: 'signal',
        DRIVER_CLOSE: 'early-startup',
        FAKE_DSH_RUNTIME_INIT_DELAY_MS: '4000',
      })
      const exit = await spawned.exit()
      assert.equal(exit.code, 0, `early close stderr: ${spawned.stderr()}`)
      const marker = readJson(h.markerFile)
      assert.equal(marker.phase, 'closed')
      assert.ok(Number(marker.closeElapsedMs) < 2500, `early close should not wait for runtime.init delay: ${String(marker.closeElapsedMs)}ms`)
      const state = readJson(h.stateFile)
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }

  // Synchronous close during open resolves closeAll before the supervisor exists, then the
  // late backend must be reclaimed by the start().then() guard.
  {
    const h = createHarness()
    let spawned: SpawnedDriver | undefined
    try {
      spawned = spawnDriver(h, {
        DRIVER_MODE: 'about',
        DRIVER_PHASE: 'runtime',
        DRIVER_TRIGGER: 'signal',
        DRIVER_CLOSE: 'late-backend',
        DRIVER_CLOSE_ON_OPEN: '1',
      })
      const exit = await spawned.exit(20_000)
      assert.equal(exit.code, 0, `late backend stderr: ${spawned.stderr()}`)
      const marker = readJson(h.markerFile)
      assert.equal(marker.phase, 'late-cleaned', `late backend marker: ${JSON.stringify(marker)}`)
      const state = readJson(h.stateFile)
      assert.ok(Number(state.pid) > 0, 'late supervisor should have spawned the fake backend')
      assertBackendCleaned(h, Number(state.pid), String(state.runDir))
    } finally {
      await cleanupHarness(h, spawned)
    }
  }
})
