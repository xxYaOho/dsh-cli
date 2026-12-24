import assert from 'node:assert/strict'
import test from 'node:test'
import type { BridgeEvent } from '../../dist/protocol/types.js'
import { ProtocolError } from '../../dist/protocol/types.js'
import { createControlAdapter, buildAccountClientMeta } from '../../dist/bridge/control-adapter.js'
import type { ControlAdapterDeps } from '../../dist/bridge/control-adapter.js'
import type {
  DshAccountAttemptView,
  DshAccountUpdate,
  DshAccountView,
  DshContext,
  DshDeepSeekAccount,
  DshWebServer,
} from '../../dist/bridge/dsh-types.js'

const TERMINAL_DELAY_MS = 30

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function attempt(id: string, phase: DshAccountAttemptView['phase'], extra: Partial<DshAccountAttemptView> = {}): DshAccountAttemptView {
  return { id, phase, ...extra }
}

interface MockAccount extends DshDeepSeekAccount {
  calls: {
    getState: number
    getProfile: number
    getBalance: number
    startSignIn: unknown[][]
    cancelSignIn: string[]
    signOut: unknown[][]
  }
}

function makeAccount(overrides: Partial<DshDeepSeekAccount> = {}): MockAccount {
  const calls: MockAccount['calls'] = {
    getState: 0,
    getProfile: 0,
    getBalance: 0,
    startSignIn: [],
    cancelSignIn: [],
    signOut: [],
  }
  const base: DshDeepSeekAccount = {
    async getState() {
      return { status: 'signed-out', attempt: null }
    },
    async getProfile() {
      return null
    },
    async getBalance() {
      return null
    },
    async startSignIn() {
      return { status: 'signed-out', attempt: attempt('a1', 'waiting-browser', { authorizeUrl: 'https://auth.example' }) }
    },
    async cancelSignIn() {
      return { status: 'signed-out', attempt: null }
    },
    async signOut() {
      return { status: 'signed-out', attempt: null }
    },
    async *watch(signal: AbortSignal): AsyncIterable<DshAccountUpdate> {
      while (!signal.aborted) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve()
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      }
    },
    ...overrides,
  }
  return {
    calls,
    getState: () => {
      calls.getState += 1
      return base.getState()
    },
    getProfile: (meta) => {
      calls.getProfile += 1
      return base.getProfile(meta)
    },
    getBalance: (meta) => {
      calls.getBalance += 1
      return base.getBalance(meta)
    },
    startSignIn: (...args) => {
      calls.startSignIn.push(args)
      return base.startSignIn(...args)
    },
    cancelSignIn: (id) => {
      calls.cancelSignIn.push(id)
      return base.cancelSignIn(id)
    },
    signOut: (...args) => {
      calls.signOut.push(args)
      return base.signOut(...args)
    },
    watch: (signal) => base.watch(signal),
  }
}

function makeContext(options: {
  account?: DshDeepSeekAccount
  webServer?: DshWebServer | null
  llm?: DshContext['llm']
}): DshContext {
  const services = new Map<string, unknown>()
  if (options.account !== undefined) services.set('deepseekAccount', options.account)
  if (options.webServer !== undefined && options.webServer !== null) services.set('webServer', options.webServer)
  const llm = options.llm ?? {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async () => { throw new Error('not implemented') },
  }
  return {
    on: () => () => {},
    get: (name: string) => services.get(name),
    llm,
    skills: { list: async () => [] },
  } as unknown as DshContext
}

function makeDeps(overrides: Partial<ControlAdapterDeps> = {}) {
  const events: BridgeEvent[] = []
  const deps: ControlAdapterDeps = {
    sessions: {} as ControlAdapterDeps['sessions'],
    emit: (event) => events.push(event),
    routeSource: 'test',
    dshVersion: '1.2.3',
    logoutGraceMs: 0,
    ...overrides,
  }
  return { deps, events }
}

const webServer: DshWebServer = { getOrigin: () => 'http://127.0.0.1:3080' }

test('buildAccountClientMeta maps locale and timezone offset', () => {
  const zh = buildAccountClientMeta('0.1.0', 'zh')
  assert.equal(zh.version, '0.1.0')
  assert.equal(zh.locale, 'zh-CN')
  assert.equal(zh.timezoneOffsetSeconds, -new Date().getTimezoneOffset() * 60)
  assert.equal(buildAccountClientMeta('0.1.0', 'en').locale, 'en-US')
})

test('accountState defaults to zero-network local getState and reports webServerReady', async () => {
  const account = makeAccount({
    getState: async () => ({ status: 'credential-stored', attempt: attempt('a1', 'succeeded') }),
  })
  const withServer = makeContext({ account, webServer })
  const { deps } = makeDeps()
  const control = createControlAdapter(withServer, deps)

  const state = await control.accountState()
  assert.deepEqual(state, {
    status: 'credential-stored',
    attempt: { id: 'a1', phase: 'succeeded' },
    webServerReady: true,
  })
  assert.equal(account.calls.getState, 1)
  assert.equal(account.calls.getProfile, 0)
  assert.equal(account.calls.getBalance, 0)

  const withoutServer = createControlAdapter(makeContext({ account, webServer: null }), deps)
  const state2 = await withoutServer.accountState({ includeDetails: false })
  assert.equal(state2.webServerReady, false)
  assert.equal(account.calls.getProfile, 0)
  assert.equal(account.calls.getBalance, 0)
  control.dispose()
  withoutServer.dispose()
})

test('accountState includeDetails unpacks ready profile/balance only and maps metadata', async () => {
  let profileMeta: unknown
  const account = makeAccount({
    getState: async () => ({ status: 'credential-stored', attempt: null }),
    getProfile: async (meta) => {
      profileMeta = meta
      return { status: 'ready', value: { id: 'u-1', name: null, contact: 'a@b.c' } }
    },
    getBalance: async () => ({
      status: 'ready',
      value: [{ currency: 'CNY', balance: '12.50' }],
      bonusWallets: [{ currency: 'USD', balance: '1.25' }],
    }),
  })
  const { deps } = makeDeps()
  const control = createControlAdapter(makeContext({ account, webServer }), deps)
  const state = await control.accountState({ includeDetails: true, locale: 'zh' })
  assert.equal((profileMeta as { locale: string }).locale, 'zh-CN')
  assert.equal(state.status, 'credential-stored')
  assert.deepEqual(state.profile, { id: 'u-1', name: null, contact: 'a@b.c' })
  assert.deepEqual(state.balance, {
    wallets: [{ currency: 'CNY', balance: '12.50' }],
    bonusWallets: [{ currency: 'USD', balance: '1.25' }],
  })
  control.dispose()
})

test('accountState includeDetails silently degrades failed, null, rejected, and timed-out details', async () => {
  const account = makeAccount({
    getState: async () => ({ status: 'credential-stored', attempt: null }),
    getProfile: async () => { throw new Error('401 unauthorized') },
    getBalance: () => new Promise(() => {}),
  })
  const { deps } = makeDeps({ accountDetailsTimeoutMs: 60 })
  const control = createControlAdapter(makeContext({ account, webServer }), deps)
  const start = Date.now()
  const state = await control.accountState({ includeDetails: true })
  assert.ok(Date.now() - start < 1_000)
  assert.equal(state.status, 'credential-stored')
  assert.equal(state.profile, undefined)
  assert.equal(state.balance, undefined)

  const failedAccount = makeAccount({
    getState: async () => ({ status: 'credential-stored', attempt: null }),
    getProfile: async () => ({ status: 'failed' }),
    getBalance: async () => null,
  })
  const failedControl = createControlAdapter(makeContext({ account: failedAccount, webServer }), makeDeps().deps)
  const failedState = await failedControl.accountState({ includeDetails: true })
  assert.equal(failedState.profile, undefined)
  assert.equal(failedState.balance, undefined)
  control.dispose()
  failedControl.dispose()
})

test('accountState includeDetails bounds default timeout at 3000ms', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const account = makeAccount({
    getState: async () => ({ status: 'credential-stored', attempt: null }),
    getProfile: () => new Promise(() => {}),
    getBalance: async () => ({ status: 'ready', value: [], bonusWallets: [] }),
  })
  const { deps } = makeDeps()
  const control = createControlAdapter(makeContext({ account, webServer }), deps)
  let settled = false
  const pending = control.accountState({ includeDetails: true }).then((value) => {
    settled = true
    return value
  })
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
  t.mock.timers.tick(2_999)
  await Promise.resolve()
  assert.equal(settled, false)
  t.mock.timers.tick(1)
  const state = await pending
  assert.equal(state.profile, undefined)
  assert.deepEqual(state.balance, { wallets: [], bonusWallets: [] })
  control.dispose()
})

test('MAJOR-R2-2: accountState re-reads getState after detail 401 expires credential', async () => {
  let status: 'signed-out' | 'credential-stored' = 'credential-stored'
  const account = makeAccount({
    getState: async () => ({ status, attempt: null }),
    getProfile: async () => {
      status = 'signed-out'
      return null
    },
    getBalance: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return null
    },
  })
  const { deps } = makeDeps()
  const control = createControlAdapter(makeContext({ account, webServer }), deps)
  const state = await control.accountState({ includeDetails: true })
  assert.equal(state.status, 'signed-out')
  assert.equal(state.attempt, null)
  assert.equal(state.profile, undefined)
  assert.equal(state.balance, undefined)
  assert.equal(account.calls.getState, 2)
  control.dispose()
})

test('MAJOR-R2-1: accountSignIn ignores replayed old terminal and finishes on target attempt success', async () => {
  const queue: DshAccountUpdate[] = []
  const waiters: Array<() => void> = []
  let watchAborted = false
  let watchFinished = false
  const push = (view: DshAccountView): void => {
    queue.push({ type: 'snapshot', state: view })
    for (const wake of waiters.splice(0)) wake()
  }

  const account = makeAccount({
    watch: (signal) => {
      signal.addEventListener('abort', () => {
        watchAborted = true
        for (const wake of waiters.splice(0)) wake()
      }, { once: true })
      return (async function* () {
        try {
          push({ status: 'signed-out', attempt: attempt('old-1', 'failed', { errorCode: 'network' }) })
          while (!signal.aborted) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => waiters.push(resolve))
              continue
            }
            const item = queue.shift()
            if (item !== undefined) yield item
          }
        } finally {
          watchFinished = true
        }
      })()
    },
    startSignIn: async () => {
      push({ status: 'signed-out', attempt: attempt('new-2', 'initializing') })
      await new Promise((resolve) => setTimeout(resolve, 10))
      return {
        status: 'signed-out',
        attempt: attempt('new-2', 'waiting-browser', { authorizeUrl: 'https://auth.example/new-2' }),
      }
    },
  })

  const { deps, events } = makeDeps()
  const control = createControlAdapter(makeContext({ account, webServer }), deps)
  const result = await control.accountSignIn({ locale: 'en' })
  assert.equal(result.attempt?.id, 'new-2')
  assert.equal(result.attempt?.phase, 'waiting-browser')

  push({ status: 'signed-out', attempt: attempt('new-2', 'waiting-browser', { authorizeUrl: 'https://auth.example/new-2' }) })
  push({ status: 'signed-out', attempt: attempt('old-1', 'failed') })
  push({ status: 'signed-out', attempt: attempt('new-2', 'exchanging') })
  await waitFor(() => events.filter((e) => e.kind === 'account.updated').length >= 3)
  assert.equal(watchAborted, false)

  push({ status: 'credential-stored', attempt: attempt('new-2', 'succeeded') })
  push({ status: 'credential-stored', attempt: attempt('new-2', 'failed') })
  await waitFor(() => watchAborted && watchFinished)

  const updates = events.filter((e) => e.kind === 'account.updated').map((e) => {
    if (e.kind !== 'account.updated') throw new Error('unexpected event')
    return { id: e.state.attempt?.id, phase: e.state.attempt?.phase, status: e.state.status }
  })
  assert.deepEqual(updates, [
    { id: 'new-2', phase: 'initializing', status: 'signed-out' },
    { id: 'new-2', phase: 'waiting-browser', status: 'signed-out' },
    { id: 'new-2', phase: 'exchanging', status: 'signed-out' },
    { id: 'new-2', phase: 'succeeded', status: 'credential-stored' },
  ])
  assert.deepEqual(account.calls.startSignIn[0]?.[2], 'web')
  assert.deepEqual(account.calls.startSignIn[0]?.[1], 'http://127.0.0.1:3080')
  control.dispose()
})

test('accountSignIn keeps single active watch across re-entry and dispose aborts watch', async () => {
  const signals: AbortSignal[] = []
  const account = makeAccount({
    watch: (signal) => {
      signals.push(signal)
      return (async function* () {
        while (!signal.aborted) {
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          yield { type: 'snapshot', state: { status: 'signed-out', attempt: attempt('x', 'waiting-browser') } }
        }
      })()
    },
    startSignIn: async () => ({ status: 'signed-out', attempt: attempt('x', 'waiting-browser') }),
  })
  const { deps } = makeDeps()
  const control = createControlAdapter(makeContext({ account, webServer }), deps)
  await control.accountSignIn()
  assert.equal(signals.length, 1)
  assert.equal(signals[0]?.aborted, false)

  await control.accountSignIn()
  assert.equal(signals.length, 2)
  assert.equal(signals[0]?.aborted, true)
  assert.equal(signals[1]?.aborted, false)

  control.dispose()
  await waitFor(() => signals[1]?.aborted === true)
  assert.equal(signals[1]?.aborted, true)
})

test('accountSignIn validates webServer and deepseekAccount with ProtocolError codes', async () => {
  const account = makeAccount()
  const noServer = createControlAdapter(makeContext({ account, webServer: null }), makeDeps().deps)
  await assert.rejects(noServer.accountSignIn(), (error: unknown) => {
    assert.ok(error instanceof ProtocolError)
    assert.equal(error.code, 'WEBSERVER_UNAVAILABLE')
    return true
  })
  assert.equal(account.calls.startSignIn.length, 0)
  noServer.dispose()

  const noAccount = createControlAdapter(makeContext({ webServer }), makeDeps().deps)
  await assert.rejects(noAccount.accountSignIn(), (error: unknown) => {
    assert.ok(error instanceof ProtocolError)
    assert.equal(error.code, 'ACCOUNT_UNAVAILABLE')
    return true
  })
  await assert.rejects(noAccount.accountState(), (error: unknown) => {
    assert.ok(error instanceof ProtocolError && error.code === 'ACCOUNT_UNAVAILABLE')
    return true
  })
  noAccount.dispose()
})

test('accountCancelSignIn delegates and returns latest snapshot', async () => {
  const account = makeAccount({
    cancelSignIn: async (id) => ({ status: 'signed-out', attempt: attempt(id, 'cancelled') }),
  })
  const control = createControlAdapter(makeContext({ account, webServer }), makeDeps().deps)
  const state = await control.accountCancelSignIn({ attemptId: 'att-9' })
  assert.deepEqual(account.calls.cancelSignIn, ['att-9'])
  assert.equal(state.attempt?.id, 'att-9')
  assert.equal(state.attempt?.phase, 'cancelled')
  await assert.rejects(control.accountCancelSignIn({ attemptId: '' }), (error: unknown) => {
    assert.ok(error instanceof ProtocolError && error.code === 'INVALID_ATTEMPT_ID')
    return true
  })
  control.dispose()
})

test('accountSignOut waits grace before reading latest state and dispose aborts grace', async () => {
  let revoked = false
  const account = makeAccount({
    signOut: async () => {
      setTimeout(() => {
        revoked = true
      }, TERMINAL_DELAY_MS)
      return { status: 'signed-out', attempt: null }
    },
    getState: async () => ({ status: revoked ? 'signed-out' : 'credential-stored', attempt: null }),
  })
  const control = createControlAdapter(
    makeContext({ account, webServer }),
    makeDeps({ logoutGraceMs: 80 }).deps,
  )
  const start = Date.now()
  const state = await control.accountSignOut({ locale: 'zh' })
  assert.ok(Date.now() - start >= 60)
  assert.equal(revoked, true)
  assert.equal(state.status, 'signed-out')
  const signOutMeta = account.calls.signOut[0]?.[0] as { version: string; locale: string }
  assert.equal(signOutMeta.version, '1.2.3')
  assert.equal(signOutMeta.locale, 'zh-CN')
  control.dispose()

  const slowAccount = makeAccount()
  const slowControl = createControlAdapter(
    makeContext({ account: slowAccount, webServer }),
    makeDeps({ logoutGraceMs: 5_000 }).deps,
  )
  const pending = slowControl.accountSignOut()
  const disposeStart = Date.now()
  setTimeout(() => slowControl.dispose(), 20)
  await pending
  assert.ok(Date.now() - disposeStart < 500)
})
