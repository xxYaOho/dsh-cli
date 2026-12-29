import '../setup-state-dir.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { ProgramStatus, Terminal } from '@earendil-works/pi-tui'
import { parseCliArgs } from '../../dist/cli/args.js'
import { DshSupervisor } from '../../dist/cli/supervisor.js'
import type { AccountStateResult } from '../../dist/protocol/types.js'
import { runCli } from '../../dist/index.js'
import {
  startAccountSignInFlow,
  type AccountSignInFlowHandle,
} from '../../dist/tui/setting-app.js'

const DSH_BIN =
  process.env.DSH_CLI_DSH_BIN?.trim() ||
  (fs.existsSync('/opt/homebrew/bin/dsh') ? '/opt/homebrew/bin/dsh' : 'dsh')

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

class MiniTerminal implements Terminal {
  columns: number
  rows: number
  kittyProtocolActive = false
  clear2J = 0
  clear3J = 0
  started = false
  stopped = false
  private onInput?: (data: string) => void
  private chunks: string[] = []

  constructor(columns = 110, rows = 32) {
    this.columns = columns
    this.rows = rows
  }

  get output(): string {
    return this.chunks.join('')
  }

  start(onInput: (data: string) => void, _onResize: () => void): void {
    this.onInput = onInput
    this.started = true
    this.stopped = false
  }

  stop(): void {
    this.stopped = true
    this.onInput = undefined
  }

  async drainInput(): Promise<void> {}

  write(data: string): void {
    this.chunks.push(data)
    this.clear2J += (data.match(/\x1b\[2J/g) ?? []).length
    this.clear3J += (data.match(/\x1b\[3J/g) ?? []).length
  }

  moveBy(_lines: number): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}
  setProgramStatus(_status: ProgramStatus): void {}

  emitInput(data: string): void {
    this.onInput?.(data)
  }
}

interface MockPlatform {
  origin: string
  authInits: Array<Record<string, unknown>>
  exchanges: Array<Record<string, unknown>>
  cancels: Array<Record<string, unknown>>
  logouts: Array<{ token?: string }>
  failExchangePrefixes: string[]
  close(): Promise<void>
}

function readRequestBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>)
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

async function startMockPlatform(): Promise<MockPlatform> {
  const authInits: Array<Record<string, unknown>> = []
  const exchanges: Array<Record<string, unknown>> = []
  const cancels: Array<Record<string, unknown>> = []
  const logouts: Array<{ token?: string }> = []
  const failExchangePrefixes: string[] = []

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      const origin = `http://127.0.0.1:${port}`
      const sendJson = (status: number, body: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      const okBiz = (bizData: unknown): void => sendJson(200, { code: 0, data: { biz_code: 0, biz_data: bizData } })

      if (req.method === 'POST' && url.pathname === '/auth-api/v0/dsh/auth_init') {
        const body = await readRequestBody(req)
        authInits.push(body)
        okBiz({
          authorize_url: `${origin}/dsh/authorize?state=${encodeURIComponent(String(body.state))}`,
          authorize_id: `authz_${authInits.length}`,
          expires_in: 300,
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/auth-api/v0/dsh/auth_exchange') {
        const body = await readRequestBody(req)
        exchanges.push(body)
        const code = String(body.code ?? '')
        if (failExchangePrefixes.some((prefix) => code.startsWith(prefix))) {
          sendJson(200, { code: 0, data: { biz_code: 40001, biz_data: null } })
          return
        }
        okBiz({
          token: `dsh_test_token_${exchanges.length}_${Date.now().toString(36)}`,
          authorized_url: `${origin}/dsh/authorized`,
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/auth-api/v0/dsh/auth_cancel') {
        cancels.push(await readRequestBody(req))
        okBiz({})
        return
      }
      if (req.method === 'POST' && url.pathname === '/auth-api/v0/users/logout') {
        const rawToken = req.headers['x-dsh-auth-token']
        logouts.push({ ...(typeof rawToken === 'string' ? { token: rawToken } : {}) })
        okBiz({})
        return
      }
      if (req.method === 'GET' && url.pathname === '/auth-api/v0/users/current') {
        okBiz({
          id: 'mock-user-m5',
          email: 'm5-tester@example.com',
          id_profile: { name: 'M5 Tester', picture: null },
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v0/users/get_user_summary') {
        okBiz({ normal_wallets: [{ currency: 'CNY', balance: '12.34' }], bonus_wallets: [] })
        return
      }
      if (req.method === 'GET' && url.pathname === '/models') {
        sendJson(200, {
          data: [
            {
              id: 'deepseek-flash',
              name: 'DeepSeek Flash',
              api_capabilities: { anthropic_messages: {} },
              context_window: 128_000,
              max_output_tokens: 8192,
            },
          ],
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('data: [DONE]\n\n')
        return
      }
      sendJson(404, {})
    } catch {
      res.writeHead(500)
      res.end()
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  const origin = `http://127.0.0.1:${port}`

  return {
    origin,
    authInits,
    exchanges,
    cancels,
    logouts,
    failExchangePrefixes,
    close: async () => {
      server.closeAllConnections()
      server.closeIdleConnections?.()
      await Promise.race([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000)
          timer.unref?.()
        }),
      ])
    },
  }
}

interface IsolatedEnv {
  root: string
  dshHome: string
  configDir: string
  workDir: string
  env: NodeJS.ProcessEnv
}

function makeIsolatedEnv(platformOrigin: string, label: string): IsolatedEnv {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `dsh-m5-${label}-`)))
  const dshHome = path.join(root, 'dsh-home')
  const configDir = path.join(root, 'config')
  const workDir = path.join(root, 'work')
  fs.mkdirSync(dshHome, { recursive: true })
  fs.mkdirSync(configDir, { recursive: true })
  fs.mkdirSync(workDir, { recursive: true })
  fs.writeFileSync(path.join(dshHome, '.credentials.yaml'), 'version: 1\nrefs:\n  KEEP_ME_KEY: keep-me-secret\n', {
    mode: 0o600,
  })
  fs.writeFileSync(
    path.join(dshHome, 'cordis.patch.yml'),
    `${JSON.stringify(
      [
        {
          id: 'deepseek-account',
          config: {
            platformOrigin,
            harnessOrigin: platformOrigin,
            inferenceOrigin: platformOrigin,
            allowLoopbackHttp: true,
            logoutMaxRetries: 0,
            requestTimeoutMs: 5000,
          },
        },
        {
          id: 'llm-deepseek-account',
          config: { baseURL: platformOrigin, modelsTimeoutMs: 4000 },
        },
      ],
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )

  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('DEEPSEEK_') ||
      key.startsWith('DSH_CLI_') ||
      key === 'DSH_HOME' ||
      key === 'DSH_AGENTS_HOME'
    ) {
      delete env[key]
    }
  }
  env.DSH_HOME = dshHome
  env.DSH_AGENTS_HOME = path.join(root, 'agents-home')
  env.DSH_CLI_CONFIG_DIR = configDir
  env.DSH_CLI_DSH_BIN = DSH_BIN
  delete env.LC_ALL
  delete env.LC_MESSAGES
  env.LANG = 'zh_CN.UTF-8'
  env.NO_PROXY = '127.0.0.1,localhost'
  env.no_proxy = '127.0.0.1,localhost'
  return { root, dshHome, configDir, workDir, env }
}

function makeBrowserCallbackOpener(options: {
  openedUrls: string[]
  callbackStatuses: number[]
  codePrefix?: string
}): (url: string) => Promise<boolean> {
  return async (url: string) => {
    try {
      options.openedUrls.push(url)
      const parsed = new URL(url)
      if (parsed.pathname !== '/dsh/authorize') {
        throw new Error(`unexpected authorize path: ${parsed.pathname}`)
      }
      const state = parsed.searchParams.get('state') ?? ''
      // Reconstruct callback from recorded auth_init in the parent via closure hook if needed;
      // here derive redirect_uri through the lookup attached to state.
      const redirectUri = stateRedirectUris.get(state)
      if (!redirectUri) throw new Error(`no recorded redirect_uri for state ${state}`)
      const code = `${options.codePrefix ?? 'ok_code'}_${options.callbackStatuses.length + 1}_${Date.now().toString(36)}`
      const callbackUrl = `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`
      const resp = await fetch(callbackUrl, { redirect: 'manual' })
      options.callbackStatuses.push(resp.status)
      await resp.text()
      return resp.status === 302 || resp.status === 204
    } catch (err) {
      console.error('[m5-test] opener error:', err)
      return false
    }
  }
}

const stateRedirectUris = new Map<string, string>()

function wrapOpenerTrackingState(
  platform: MockPlatform,
  opener: (url: string) => Promise<boolean>,
): (url: string) => Promise<boolean> {
  return async (url: string) => {
    for (const init of platform.authInits) {
      if (typeof init.state === 'string' && typeof init.redirect_uri === 'string') {
        stateRedirectUris.set(init.state, init.redirect_uri)
      }
    }
    return opener(url)
  }
}

async function closeAllTracked(
  contexts: TestContext,
  disposers: Array<() => Promise<void>>,
): Promise<void> {
  contexts.after(async () => {
    for (const dispose of disposers.splice(0).reverse()) {
      await dispose().catch(() => undefined)
    }
  })
}

test('M5 OAuth E2E: dsc login writes credential via webServer callback, cross-process credential-stored, dsc logout revokes and cleans processes', { timeout: 120_000 }, async (t) => {
  const platform = await startMockPlatform()
  const iso = makeIsolatedEnv(platform.origin, 'oauth-cli')
  const disposers: Array<() => Promise<void>> = [
    async () => {
      await platform.close()
      fs.rmSync(iso.root, { recursive: true, force: true })
    },
  ]
  await closeAllTracked(t, disposers)

  // 1. dsc login with injected openUrl -> real loopback OAuth callback
  const openedUrls: string[] = []
  const callbackStatuses: number[] = []
  const out1: string[] = []
  const err1: string[] = []
  const loginResult = await runCli(['login', '--cwd', iso.workDir], {
    cwd: iso.workDir,
    env: iso.env,
    attachProcessHandlers: false,
    stdout: (s) => out1.push(s),
    stderr: (s) => err1.push(s),
    openUrl: wrapOpenerTrackingState(platform, makeBrowserCallbackOpener({ openedUrls, callbackStatuses })),
  })
  assert.equal(loginResult.exitCode, 0, `login stderr: ${err1.join('')}`)
  assert.equal(loginResult.earlyExit, true)
  assert.equal(loginResult.app, undefined)
  assert.equal(openedUrls.length, 1)
  assert.deepEqual(callbackStatuses, [302])
  assert.ok(out1.join('').includes('授权链接'))
  assert.ok(out1.join('').includes('登录成功'))
  assert.equal(platform.authInits.length, 1)
  assert.equal(platform.exchanges.length, 1)

  const credentialsPath = path.join(iso.dshHome, '.credentials.yaml')
  const credAfterLogin = fs.readFileSync(credentialsPath, 'utf8')
  assert.ok(credAfterLogin.includes('deepseek-account-platform/default'))
  assert.ok(credAfterLogin.includes('dsh_test_token_'))
  assert.ok(credAfterLogin.includes('KEEP_ME_KEY'), 'custom provider key ref preserved across login')
  const tokenMatch = /token:\s*(dsh_test_token_\S+)/.exec(credAfterLogin)
  assert.ok(tokenMatch, 'token present in credentials yaml')
  const storedToken = tokenMatch[1]!

  // redirect_uri port is the ephemeral dsh-host-webserver port (127.0.0.1:0 -> OS assigned), distinct from mock port.
  const redirectUri = String(platform.authInits[0]!.redirect_uri)
  const parsedRedirect = new URL(redirectUri)
  assert.equal(parsedRedirect.protocol, 'http:')
  assert.equal(parsedRedirect.hostname, '127.0.0.1')
  assert.equal(parsedRedirect.pathname, '/oauth/callback')
  assert.notEqual(Number(parsedRedirect.port), Number(new URL(platform.origin).port))

  // 2. New OS process shares credential-stored login state; patch contract & -pgid teardown verified.
  const config2 = parseCliArgs(['--cwd', iso.workDir], { cwd: iso.workDir, env: iso.env, homedir: iso.root })
  const sup2 = new DshSupervisor({
    config: config2,
    mcpServers: {},
    env: iso.env,
    enableWebServer: true,
  })
  const backend2 = await sup2.start()
  disposers.push(async () => backend2.shutdown())
  const pgid2 = backend2.pgid
  assert.equal(isProcessGroupAlive(pgid2), true)

  const state2 = await backend2.engine.accountState({ includeDetails: true })
  assert.equal(state2.status, 'credential-stored')
  assert.equal(state2.webServerReady, true)
  assert.equal(state2.profile?.name, 'M5 Tester')
  assert.equal(state2.profile?.contact, 'm5-tester@example.com')
  assert.ok(!backend2.initResult.providers.some((p) => p.id === 'deepseek-official'), 'deepseek-official disabled')

  const patchDoc = JSON.parse(fs.readFileSync(path.join(backend2.runDir, 'runtime.patch.json'), 'utf8')) as Array<Record<string, unknown>>
  const llmDeepseekPatch = patchDoc.find((entry) => entry.id === 'llm-deepseek')
  assert.equal(llmDeepseekPatch?.disabled, true)
  const defaultModelPatch = patchDoc.find((entry) => entry.id === 'agent-default-model') as
    | { config?: { provider?: string; model?: string } }
    | undefined
  assert.equal(defaultModelPatch?.config?.provider, 'deepseek-account')
  const inserts = (patchDoc.find((entry) => Array.isArray(entry.insert))?.insert ?? []) as Array<Record<string, unknown>>
  const webServerInsert = inserts.find((row) => row.name === '@deepseek-ai/dsh-host-webserver') as
    | { config?: { host?: string; port?: number } }
    | undefined
  assert.equal(webServerInsert?.config?.host, '127.0.0.1')
  assert.equal(webServerInsert?.config?.port, 0)

  await backend2.shutdown()
  assert.equal(isProcessGroupAlive(pgid2), false, 'backend2 process group reaped')

  // 3. dsc login while already signed in exits 0 without opening browser.
  let secondOpenCount = 0
  const outAlready: string[] = []
  const loginAlready = await runCli(['login', '--cwd', iso.workDir], {
    cwd: iso.workDir,
    env: iso.env,
    attachProcessHandlers: false,
    stdout: (s) => outAlready.push(s),
    openUrl: async () => {
      secondOpenCount += 1
      return true
    },
  })
  assert.equal(loginAlready.exitCode, 0)
  assert.equal(secondOpenCount, 0)
  assert.ok(outAlready.join('').includes('已登录'))

  // 4. dsc logout immediately removes local account grant, triggers platform /logout, and exits cleanly.
  const outLogout: string[] = []
  const logoutResult = await runCli(['logout', '--cwd', iso.workDir], {
    cwd: iso.workDir,
    env: iso.env,
    attachProcessHandlers: false,
    stdout: (s) => outLogout.push(s),
    stderr: (s) => outLogout.push(s),
  })
  assert.equal(logoutResult.exitCode, 0, `logout output: ${outLogout.join('')}`)
  assert.ok(outLogout.join('').includes('已退出 DeepSeek 账号登录'))
  const credAfterLogout = fs.readFileSync(credentialsPath, 'utf8')
  assert.ok(!credAfterLogout.includes('deepseek-account-platform/default'), 'account grant removed on logout')
  assert.ok(!credAfterLogout.includes(storedToken), 'account token removed on logout')
  assert.ok(credAfterLogout.includes('KEEP_ME_KEY'), 'non-account key refs untouched by logout')
  assert.ok(
    platform.logouts.some((entry) => entry.token === storedToken),
    'Mock Platform received /auth-api/v0/users/logout with the signed-out token',
  )
  assert.equal(fs.existsSync(backend2.runDir), false, 'shutdown removed backend2 private runDir')
})

test('M5 MAJOR-R2-1 E2E: cancelSignIn stale terminal does not break retry; dsc login exchange failure exits non-zero', { timeout: 120_000 }, async (t) => {
  const platform = await startMockPlatform()
  const iso = makeIsolatedEnv(platform.origin, 'oauth-retry')
  const disposers: Array<() => Promise<void>> = [
    async () => {
      await platform.close()
      fs.rmSync(iso.root, { recursive: true, force: true })
    },
  ]
  await closeAllTracked(t, disposers)

  const cfg = parseCliArgs(['--cwd', iso.workDir], { cwd: iso.workDir, env: iso.env, homedir: iso.root })
  const supervisor = new DshSupervisor({
    config: cfg,
    mcpServers: {},
    env: iso.env,
    enableWebServer: true,
  })
  const backend = await supervisor.start()
  const pgid = backend.pgid
  disposers.push(async () => backend.shutdown())

  const engine = backend.engine
  const initialState = await engine.accountState({ includeDetails: false })
  assert.equal(initialState.status, 'signed-out')
  assert.equal(initialState.webServerReady, true)

  // Attempt 1: cancel after waiting-browser -> stale terminal 'cancelled' left in service state.
  let attempt1Id = ''
  let cancelTriggered = false
  const flow1: AccountSignInFlowHandle = startAccountSignInFlow(engine, {
    openUrl: async () => true,
    onUpdate: (state: AccountStateResult) => {
      if (state.attempt?.phase === 'waiting-browser' && !cancelTriggered) {
        cancelTriggered = true
        attempt1Id = state.attempt.id
        void engine.accountCancelSignIn({ attemptId: state.attempt.id })
      }
    },
  })
  const final1 = await flow1.done
  flow1.dispose()
  assert.equal(cancelTriggered, true)
  assert.ok(attempt1Id.length > 0)
  assert.equal(final1.attempt?.phase, 'cancelled')
  assert.equal((await engine.accountState({ includeDetails: false })).attempt?.phase, 'cancelled')
  const credPath = path.join(iso.dshHome, '.credentials.yaml')
  assert.ok(!fs.readFileSync(credPath, 'utf8').includes('deepseek-account-platform/default'))

  // Attempt 2 on the SAME engine: stale cancelled terminal from attempt 1 must not leak into attempt 2.
  for (const init of platform.authInits) {
    if (typeof init.state === 'string' && typeof init.redirect_uri === 'string') {
      stateRedirectUris.set(init.state, init.redirect_uri)
    }
  }
  const opened2: string[] = []
  const cbStatuses2: number[] = []
  const flow2 = startAccountSignInFlow(engine, {
    openUrl: wrapOpenerTrackingState(
      platform,
      makeBrowserCallbackOpener({ openedUrls: opened2, callbackStatuses: cbStatuses2, codePrefix: 'retry_code' }),
    ),
  })
  const final2 = await flow2.done
  flow2.dispose()
  assert.equal(final2.attempt?.phase, 'succeeded')
  assert.equal(final2.status, 'credential-stored')
  assert.notEqual(final2.attempt?.id, attempt1Id)
  assert.ok(cbStatuses2.includes(302))
  assert.ok(fs.readFileSync(credPath, 'utf8').includes('deepseek-account-platform/default'))

  await backend.shutdown()
  assert.equal(isProcessGroupAlive(pgid), false, 'cancel/retry backend -pgid reaped')

  // dsc login failure path in a fresh signed-out home: auth_exchange returns non-zero biz_code.
  platform.failExchangePrefixes.push('fail_code_')
  const failHome = path.join(iso.root, 'fail-home')
  fs.cpSync(iso.dshHome, failHome, { recursive: true })
  fs.rmSync(path.join(failHome, '.credentials.yaml'), { force: true })
  fs.writeFileSync(path.join(failHome, '.credentials.yaml'), 'version: 1\nrefs:\n  KEEP_ME_KEY: keep-me-secret\n', {
    mode: 0o600,
  })
  const failEnv = { ...iso.env, DSH_HOME: failHome, DSH_CLI_CONFIG_DIR: path.join(iso.root, 'fail-config') }
  for (const init of platform.authInits) {
    if (typeof init.state === 'string' && typeof init.redirect_uri === 'string') {
      stateRedirectUris.set(init.state, init.redirect_uri)
    }
  }
  const failOut: string[] = []
  const failErr: string[] = []
  const failLogin = await runCli(['login', '--cwd', iso.workDir], {
    cwd: iso.workDir,
    env: failEnv,
    attachProcessHandlers: false,
    stdout: (s) => failOut.push(s),
    stderr: (s) => failErr.push(s),
    openUrl: wrapOpenerTrackingState(
      platform,
      makeBrowserCallbackOpener({ openedUrls: [], callbackStatuses: [], codePrefix: 'fail_code' }),
    ),
  })
  assert.equal(failLogin.exitCode, 1, `expected non-zero exit on exchange failure, out=${failOut.join('')}`)
  assert.equal(failLogin.earlyExit, true)
  assert.ok(failErr.join('').includes('登录未完成'), failErr.join(''))
  assert.ok(failErr.join('').includes('授权失败'), failErr.join(''))
  assert.ok(!fs.readFileSync(path.join(failHome, '.credentials.yaml'), 'utf8').includes('deepseek-account-platform/default'))
})

test('M5 first-run & fallback E2E: non-TTY guidance exit 1, TTY onboarding login to deepseek-account, custom provider deterministic fallback', { timeout: 150_000 }, async (t) => {
  const platform = await startMockPlatform()
  const disposers: Array<() => Promise<void>> = []
  await closeAllTracked(t, disposers)

  // 1. Fresh home non-TTY -> clean guidance exit 1, no TTY takeover, no leftover runDir.
  const nonTtyIso = makeIsolatedEnv(platform.origin, 'nontty')
  disposers.push(async () => {
    fs.rmSync(nonTtyIso.root, { recursive: true, force: true })
  })
  const nonTtyOut: string[] = []
  const nonTtyTerm = new MiniTerminal()
  const nonTtyRun = await runCli(['--cwd', nonTtyIso.workDir], {
    cwd: nonTtyIso.workDir,
    env: nonTtyIso.env,
    terminal: nonTtyTerm,
    isTty: false,
    attachProcessHandlers: false,
    stdout: (s) => nonTtyOut.push(s),
  })
  assert.equal(nonTtyRun.exitCode, 1)
  assert.equal(nonTtyRun.earlyExit, true)
  assert.equal(nonTtyTerm.started, false, 'non-TTY guidance must never start terminal raw mode')
  assert.ok(nonTtyOut.join('').includes('dsc login'))
  assert.ok(nonTtyOut.join('').includes('dsc setting provider'))
  assert.equal(nonTtyRun.backend, undefined, 'non-TTY guidance cleans up its backend before returning')
  await platform.close()

  // 2. TTY onboarding -> choose "登录 DeepSeek 账号" -> refreshProviders -> enter DshTuiApp on deepseek-account.
  const onbPlatform = await startMockPlatform()
  disposers.push(async () => onbPlatform.close())
  const onbIso = makeIsolatedEnv(onbPlatform.origin, 'onb-login')
  fs.rmSync(path.join(onbIso.dshHome, '.credentials.yaml'), { force: true })
  disposers.push(async () => {
    fs.rmSync(onbIso.root, { recursive: true, force: true })
  })
  const onbTerm = new MiniTerminal()
  const onbOut: string[] = []
  const onbRunPromise = runCli(['--cwd', onbIso.workDir], {
    cwd: onbIso.workDir,
    env: onbIso.env,
    terminal: onbTerm,
    isTty: true,
    attachProcessHandlers: false,
    stdout: (s) => onbOut.push(s),
    openUrl: wrapOpenerTrackingState(
      onbPlatform,
      makeBrowserCallbackOpener({ openedUrls: [], callbackStatuses: [], codePrefix: 'onb_code' }),
    ),
  })
  await waitFor(() => onbTerm.output.includes('Login DeepSeek Account'), 20_000, 'onboarding menu rendered')
  for (let attempt = 0; attempt < 40 && onbPlatform.authInits.length === 0; attempt += 1) {
    await new Promise((r) => setTimeout(r, 100))
    if (onbTerm.started && !onbTerm.stopped && onbTerm.output.includes('Login DeepSeek Account')) {
      onbTerm.emitInput('\r')
    }
  }
  const onbRun = await onbRunPromise
  disposers.push(async () => onbRun.close())
  assert.equal(onbRun.exitCode, 0)
  assert.equal(onbRun.earlyExit, false)
  assert.ok(onbRun.app, 'onboarding success enters DshTuiApp')
  assert.ok(onbRun.backend, 'onboarding keeps active backend')
  assert.equal(onbRun.app.status.provider, 'deepseek-account')
  assert.equal(onbRun.app.status.model, 'deepseek-flash')
  assert.equal(onbTerm.clear2J, 0)
  assert.equal(onbTerm.clear3J, 0)
  assert.ok(fs.readFileSync(path.join(onbIso.dshHome, '.credentials.yaml'), 'utf8').includes('deepseek-account-platform/default'))
  const onbPgid = onbRun.backend.pgid
  await onbRun.close()
  assert.equal(isProcessGroupAlive(onbPgid), false, 'post-onboarding DshTuiApp -pgid reaped')

  // 3. Deterministic custom provider fallback on real dsh:
  //    - defaults.provider = deepseek-official (disabled) ignored -> sorted first usable custom provider alpha-gw
  //    - then alpha-gw apiKeyEnv missing and defaults.provider deleted -> falls to next usable custom zeta-gw
  const fbPlatform = await startMockPlatform()
  disposers.push(async () => fbPlatform.close())
  const fbIso = makeIsolatedEnv(fbPlatform.origin, 'fallback')
  disposers.push(async () => {
    fs.rmSync(fbIso.root, { recursive: true, force: true })
  })

  const settingsPath = path.join(fbIso.configDir, 'settings.json')
  const writeFallbackSettings = (defaultProvider: string): void => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          version: 1,
          defaults: { provider: defaultProvider },
          providers: {
            'zeta-gw': {
              displayName: 'Zeta GW',
              api: 'openai-completions',
              baseURL: `${fbPlatform.origin}/v1`,
              apiKeyEnv: 'ZETA_GW_KEY',
              models: ['z-model'],
            },
            'alpha-gw': {
              displayName: 'Alpha GW',
              api: 'openai-completions',
              baseURL: `${fbPlatform.origin}/v1`,
              apiKeyEnv: 'ALPHA_GW_KEY',
              models: ['a-model'],
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    )
  }
  writeFallbackSettings('deepseek-official')
  const fbCredPath = path.join(fbIso.dshHome, '.credentials.yaml')
  fs.writeFileSync(fbCredPath, 'version: 1\nrefs:\n  ZETA_GW_KEY: zeta-secret-123\n  ALPHA_GW_KEY: alpha-secret-123\n', {
    mode: 0o600,
  })

  const fbTerm1 = new MiniTerminal()
  const fbRun1 = await runCli(['--cwd', fbIso.workDir], {
    cwd: fbIso.workDir,
    env: fbIso.env,
    terminal: fbTerm1,
    isTty: true,
    attachProcessHandlers: false,
    stdout: () => {},
  })
  disposers.push(async () => fbRun1.close())
  assert.ok(fbRun1.app, 'fallback run 1 should create session directly without onboarding')
  assert.equal(fbRun1.app.status.provider, 'alpha-gw')
  assert.equal(fbRun1.app.status.model, 'a-model')
  const fbPgid1 = fbRun1.backend?.pgid ?? 0
  await fbRun1.close()
  assert.equal(isProcessGroupAlive(fbPgid1), false)

  writeFallbackSettings('deleted-gw-id')
  fs.writeFileSync(fbCredPath, 'version: 1\nrefs:\n  ZETA_GW_KEY: zeta-secret-123\n', { mode: 0o600 })
  const fbTerm2 = new MiniTerminal()
  const fbRun2 = await runCli(['--cwd', fbIso.workDir], {
    cwd: fbIso.workDir,
    env: fbIso.env,
    terminal: fbTerm2,
    isTty: true,
    attachProcessHandlers: false,
    stdout: () => {},
  })
  disposers.push(async () => fbRun2.close())
  assert.ok(fbRun2.app, 'fallback run 2 should create session directly without onboarding')
  assert.equal(fbRun2.app.status.provider, 'zeta-gw')
  assert.equal(fbRun2.app.status.model, 'z-model')
  const fbPgid2 = fbRun2.backend?.pgid ?? 0
  await fbRun2.close()
  assert.equal(isProcessGroupAlive(fbPgid2), false)
})
