import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { loadUserSettings } from '../../dist/cli/settings-store.js'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import type { AccountStateResult } from '../../dist/protocol/types.js'
import type { DshCliSettings } from '../../dist/protocol/config-types.js'
import { DshOnboardingApp, runOnboarding, type OnboardingResult } from '../../dist/tui/onboarding.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function withTimeout<T>(promise: Promise<T>, ms = 4000, label = 'promise'): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout waiting for ${label}`)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function waitFor(cond: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await wait(10)
  }
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function countClearSequences(raw: string): { clear2J: number; clear3J: number } {
  return {
    clear2J: (raw.match(/\x1b\[2J/g) ?? []).length,
    clear3J: (raw.match(/\x1b\[3J/g) ?? []).length,
  }
}

function sendKeys(mt: MemoryTerminal, text: string): void {
  for (const ch of text) mt.emitInput(ch)
}

function trackEventSubscriptions(engine: MockEngine): { active: () => number } {
  let count = 0
  const orig = engine.onEvent.bind(engine)
  engine.onEvent = (listener) => {
    count += 1
    const unsub = orig(listener)
    let closed = false
    return () => {
      if (!closed) {
        closed = true
        count -= 1
      }
      unsub()
    }
  }
  return { active: () => count }
}

function assertZeroClear(mt: MemoryTerminal): void {
  const clears = countClearSequences(mt.peekWrites())
  assert.equal(clears.clear2J, 0)
  assert.equal(clears.clear3J, 0)
}

test('DshOnboardingApp: home has exactly 2 options and q exits cancelled with zero clear and unsubscribed events', async () => {
  const tmp = makeTempDir('dsh-onb-home-')
  const mt = new MemoryTerminal(110, 30)
  const engine = new MockEngine()
  const subs = trackEventSubscriptions(engine)
  const app = new DshOnboardingApp({
    locale: 'zh',
    engine,
    configDir: path.join(tmp, 'cfg'),
    openUrl: async () => true,
    terminal: mt,
  })

  try {
    await app.start()
    await wait(30)
    const plain = stripTerminalSequences(mt.peekWrites())
    assert.ok(plain.includes('登录 DeepSeek 账号'), plain)
    assert.ok(plain.includes('添加模型服务商'), plain)
    assert.equal(plain.includes('Add built-in'), false)

    mt.emitInput('q')
    const result = await withTimeout(app.done, 3000, 'cancel result')
    assert.deepEqual(result, { outcome: 'cancelled' })
    assert.equal(mt.stopped, true, 'TTY released on cancel exit')
    assert.equal(subs.active(), 0, 'engine.onEvent subscription released')
    assertZeroClear(mt)
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshOnboardingApp: normal async DeepSeek login opens injected URL, shows progress, resolves deepseek-account', async () => {
  const mt = new MemoryTerminal(110, 30)
  const engine = new MockEngine({ signInStepDelayMs: 15 })
  const subs = trackEventSubscriptions(engine)
  const openUrls: string[] = []
  const app = new DshOnboardingApp({
    locale: 'zh',
    engine,
    onUpsertProvider: () => ({ version: 1 }),
    openUrl: async (url) => {
      openUrls.push(url)
      return true
    },
    terminal: mt,
  })

  try {
    await app.start()
    await wait(20)
    mt.emitInput('\r') // first item: 登录 DeepSeek 账号
    await withTimeout(app.done, 5000, 'deepseek login outcome').then((result) => {
      assert.deepEqual(result, { outcome: 'deepseek-account' })
    })
    assert.equal(openUrls.length, 1)
    assert.ok(openUrls[0]?.includes('platform.deepseek.com/auth/authorize'))
    const plain = stripTerminalSequences(mt.peekWrites())
    assert.ok(plain.includes(openUrls[0]!), 'authorize URL rendered on screen')
    assert.ok(plain.includes('等待浏览器授权') || plain.includes('登录成功'), plain)
    assert.equal(mt.stopped, true)
    assert.equal(subs.active(), 0)
    assertZeroClear(mt)
  } finally {
    await app.dispose()
  }
})

test('DshOnboardingApp: immediate terminal succeeded converges without hanging; immediate failed shows reason and can retry/home', async () => {
  const mtOk = new MemoryTerminal(110, 30)
  const engineOk = new MockEngine({ signInMode: 'immediate', signInTerminalPhase: 'succeeded' })
  const appOk = new DshOnboardingApp({
    locale: 'zh',
    engine: engineOk,
    openUrl: async () => true,
    terminal: mtOk,
    onUpsertProvider: () => ({ version: 1 }),
  })
  try {
    await appOk.start()
    await wait(20)
    mtOk.emitInput('\r')
    const result = await withTimeout(appOk.done, 3000, 'immediate succeeded outcome')
    assert.deepEqual(result, { outcome: 'deepseek-account' })
    assertZeroClear(mtOk)
  } finally {
    await appOk.dispose()
  }

  const mtFail = new MemoryTerminal(110, 30)
  const engineFail = new MockEngine({
    signInMode: 'immediate',
    signInTerminalPhase: 'failed',
    signInErrorCode: 'OAUTH_ACCESS_DENIED',
  })
  const appFail = new DshOnboardingApp({
    locale: 'zh',
    engine: engineFail,
    openUrl: async () => true,
    terminal: mtFail,
    onUpsertProvider: () => ({ version: 1 }),
  })
  try {
    await appFail.start()
    await wait(20)
    mtFail.emitInput('\r') // start login -> immediate failed (no hanging)
    await waitFor(() => stripTerminalSequences(mtFail.peekWrites()).includes('OAUTH_ACCESS_DENIED'), 2000, 'failure reason')
    assert.equal(mtFail.stopped, false, 'failure stays in TUI for retry/home choice')
    assert.equal(stripTerminalSequences(mtFail.peekWrites()).includes('重试登录'), true)
    assert.equal(stripTerminalSequences(mtFail.peekWrites()).includes('返回首页'), true)

    // Esc on failure screen returns to home; q exits cancelled
    mtFail.emitInput('\x1b')
    await wait(20)
    mtFail.emitInput('q')
    const result = await withTimeout(appFail.done, 3000, 'cancel after failure')
    assert.deepEqual(result, { outcome: 'cancelled' })
    assertZeroClear(mtFail)
  } finally {
    await appFail.dispose()
  }
})

test('DshOnboardingApp: failed attempt can retry to success via 重试登录 menu', async () => {
  const mt = new MemoryTerminal(110, 30)
  const engine = new MockEngine({
    signInMode: 'immediate',
    signInTerminalPhase: 'failed',
    signInErrorCode: 'TEMP_ERROR',
  })
  let attempt = 0
  const origSignIn = engine.accountSignIn.bind(engine)
  engine.accountSignIn = async (params) => {
    attempt += 1
    if (attempt === 2) {
      engine.setAccountSignInDriver(async (ctx) => {
        ctx.emitPhase('succeeded')
      })
    }
    return origSignIn(params)
  }
  const app = new DshOnboardingApp({
    locale: 'zh',
    engine,
    openUrl: async () => true,
    terminal: mt,
    onUpsertProvider: () => ({ version: 1 }),
  })
  try {
    await app.start()
    await wait(20)
    mt.emitInput('\r') // login attempt 1 -> fails
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('重试登录'), 2000, 'failure menu')
    // Move menu selection or re-render: Enter on retry (index 0)
    mt.emitInput('\r')
    const result = await withTimeout(app.done, 3000, 'retry success result')
    assert.deepEqual(result, { outcome: 'deepseek-account' })
    assert.equal(attempt, 2)
    assertZeroClear(mt)
  } finally {
    await app.dispose()
  }
})

test('DshOnboardingApp: MAJOR-R2-1 stale old-attempt terminal buffered/post-return is ignored on retry; buffered new progress processed', async () => {
  const mt = new MemoryTerminal(120, 30)
  const engine = new MockEngine()
  const subs = trackEventSubscriptions(engine)
  const oldId = 'old-attempt-1'
  const newId = 'new-attempt-2'
  let callNum = 0
  engine.accountSignIn = async () => {
    callNum += 1
    if (callNum === 1) {
      const s: AccountStateResult = {
        status: 'signed-out',
        attempt: { id: oldId, phase: 'failed', errorCode: 'FIRST_TRY_FAILED' },
        webServerReady: true,
      }
      engine.emit({ kind: 'account.updated', state: s })
      return s
    }
    // Stale terminal for oldId pushed before accountSignIn resolves (must be buffered then filtered out)
    engine.emit({
      kind: 'account.updated',
      state: { status: 'signed-out', attempt: { id: oldId, phase: 'failed', errorCode: 'STALE_FATAL' }, webServerReady: true },
    })
    // Also push buffered progress for newId before return
    const bufferedProgress: AccountStateResult = {
      status: 'signed-out',
      attempt: { id: newId, phase: 'waiting-browser', authorizeUrl: 'https://auth.example.com/new-2' },
      webServerReady: true,
    }
    engine.emit({ kind: 'account.updated', state: bufferedProgress })
    setTimeout(() => {
      engine.emit({
        kind: 'account.updated',
        state: { status: 'signed-out', attempt: { id: oldId, phase: 'failed', errorCode: 'LATE_STALE_FATAL' }, webServerReady: true },
      })
    }, 20)
    setTimeout(() => {
      engine.emit({
        kind: 'account.updated',
        state: { status: 'credential-stored', attempt: { id: newId, phase: 'succeeded' }, webServerReady: true },
      })
    }, 70)
    // Return snapshot still in non-terminal waiting-browser; must NOT converge early nor hang forever
    return bufferedProgress
  }

  const openUrls: string[] = []
  const app = new DshOnboardingApp({
    locale: 'zh',
    engine,
    openUrl: async (url) => {
      openUrls.push(url)
      return true
    },
    terminal: mt,
    onUpsertProvider: () => ({ version: 1 }),
  })

  try {
    await app.start()
    await wait(20)
    mt.emitInput('\r') // attempt 1 fails
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('FIRST_TRY_FAILED'), 2000, 'attempt 1 failure shown')
    mt.consumeWrites()

    mt.emitInput('\r') // retry (重试登录 index 0)
    const result = await withTimeout(app.done, 4000, 'retry outcome after stale events')
    assert.deepEqual(result, { outcome: 'deepseek-account' })
    assert.deepEqual(openUrls, ['https://auth.example.com/new-2'], 'only new attempt URL opened once from buffer')
    const plain = stripTerminalSequences(mt.peekWrites())
    assert.equal(plain.includes('STALE_FATAL'), false)
    assert.equal(plain.includes('LATE_STALE_FATAL'), false)
    assert.equal(mt.stopped, true)
    assert.equal(subs.active(), 0)
    assertZeroClear(mt)
  } finally {
    await app.dispose()
  }
})

test('DshOnboardingApp: Esc / Ctrl+C during login calls accountCancelSignIn BEFORE releasing TTY and resolves cancelled', async () => {
  for (const [label, key] of [['Esc', '\x1b'], ['Ctrl+C', '\x03']] as const) {
    const mt = new MemoryTerminal(110, 30)
    const engine = new MockEngine({ signInStepDelayMs: 60_000 })
    const subs = trackEventSubscriptions(engine)
    const cancelIds: string[] = []
    const stoppedAtCancel: boolean[] = []
    const origCancel = engine.accountCancelSignIn.bind(engine)
    engine.accountCancelSignIn = async (params) => {
      cancelIds.push(params.attemptId)
      stoppedAtCancel.push(mt.stopped)
      return origCancel(params)
    }
    const app = new DshOnboardingApp({
    locale: 'zh',
      engine,
      openUrl: async () => true,
      terminal: mt,
      onUpsertProvider: () => ({ version: 1 }),
    })

    try {
      await app.start()
      await wait(20)
      mt.emitInput('\r') // login
      await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('等待浏览器授权'), 2000, `${label} waiting screen`)
      assert.equal(mt.stopped, false)
      mt.emitInput(key)
      const result = await withTimeout(app.done, 3000, `${label} cancel outcome`)
      assert.deepEqual(result, { outcome: 'cancelled' })
      assert.deepEqual(cancelIds, ['mock-attempt-1'], `${label} cancelled active attemptId`)
      assert.deepEqual(stoppedAtCancel, [false], `${label} accountCancelSignIn invoked before TTY release`)
      assert.equal(mt.stopped, true, `${label} TTY released after cancellation`)
      assert.equal(subs.active(), 0)
      assertZeroClear(mt)
    } finally {
      await app.dispose()
    }
  }
})

test('DshOnboardingApp: 4-protocol custom wizard writes settings.json + credential only at commit and returns ids', async () => {
  const tmp = makeTempDir('dsh-onb-custom-')
  const configDir = path.join(tmp, 'config')
  const mt = new MemoryTerminal(120, 32)
  const engine = new MockEngine({
    discoverModelsResult: [
      { id: 'glm-4.6', name: 'GLM 4.6', contextWindow: 200_000 },
      { id: 'glm-4.5-air', name: 'GLM 4.5 Air' },
    ],
  })
  const openUrls: string[] = []
  const app = new DshOnboardingApp({
    locale: 'zh',
    engine,
    configDir,
    openUrl: async (url) => {
      openUrls.push(url)
      return true
    },
    terminal: mt,
  })
  const secret = 'sk-onb-custom-key-secret-abcdef-4321'
  const settingsPath = path.join(configDir, 'settings.json')

  try {
    await app.start()
    await wait(20)
    mt.emitInput('\x1b[B') // Down to item 1: 添加模型服务商
    await wait(10)
    mt.emitInput('\r')
    await wait(15)

    sendKeys(mt, 'zai-gw')
    mt.emitInput('\r')
    await wait(20)
    // Protocol step: select Google (Gemini) (index 3) to prove all 4 options usable
    mt.emitInput('\x1b[B')
    await wait(5)
    mt.emitInput('\x1b[B')
    await wait(5)
    mt.emitInput('\x1b[B')
    await wait(5)
    mt.emitInput('\r')
    await wait(15)

    sendKeys(mt, 'https://open.bigmodel.cn/api/paas/v4')
    mt.emitInput('\r')
    await wait(15)
    sendKeys(mt, secret)
    await wait(10)
    assert.equal(stripTerminalSequences(mt.peekWrites()).includes(secret), false, 'API key masked')
    assert.equal(fs.existsSync(settingsPath), false)
    mt.emitInput('\r') // submit API key -> discoverModels

    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('已发现 2 个模型'), 3000, 'onboarding discovered models')
    assert.equal(engine.discoverModelCalls[0]?.api, 'google-generative-ai')
    assert.equal(engine.discoverModelCalls[0]?.apiKey, secret)
    const descMid = await engine.describeCredentials({ refs: ['ZAI_GW_API_KEY'] })
    assert.equal(descMid.items.ZAI_GW_API_KEY?.configured, false, 'credential untouched before commit')

    mt.emitInput('\r') // adopt all discovered
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('步骤 6/6'), 2000, 'onboarding reasoning step')
    mt.emitInput('\r') // choose standard reasoning preset -> commit

    const result: OnboardingResult = await withTimeout(app.done, 3000, 'custom provider outcome')
    assert.deepEqual(result, { outcome: 'custom-provider', providerId: 'zai-gw', modelId: 'glm-4.6' })

    const raw = fs.readFileSync(settingsPath, 'utf8')
    assert.equal(raw.includes(secret), false, 'plaintext secret never written to settings.json')
    const saved = loadUserSettings(configDir).settings as DshCliSettings
    const provider = saved.providers?.['zai-gw']
    assert.equal(provider?.api, 'google-generative-ai')
    assert.equal(provider?.apiKeyEnv, 'ZAI_GW_API_KEY')
    assert.equal(provider?.models?.length, 2)

    const descAfter = await engine.describeCredentials({ refs: ['ZAI_GW_API_KEY'] })
    assert.equal(descAfter.items.ZAI_GW_API_KEY?.configured, true)
    assert.equal(descAfter.items.ZAI_GW_API_KEY?.source, 'file')

    assert.equal(mt.stopped, true, 'TTY released before done resolves')
    assert.equal(openUrls.length, 0, 'no browser opened for custom provider flow')
    assertZeroClear(mt)
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshOnboardingApp: Esc in custom wizard step 1 returns home with zero side effects; runOnboarding helper works', async () => {
  const tmp = makeTempDir('dsh-onb-esc-wizard-')
  const configDir = path.join(tmp, 'config')
  const mt = new MemoryTerminal(110, 30)
  const engine = new MockEngine()
  const app = new DshOnboardingApp({
    locale: 'zh',
    engine,
    configDir,
    openUrl: async () => true,
    terminal: mt,
  })

  try {
    await app.start()
    await wait(20)
    mt.emitInput('\x1b[B')
    await wait(10)
    mt.emitInput('\r') // enter custom wizard
    await wait(15)
    assert.ok(stripTerminalSequences(mt.peekWrites()).includes('步骤 1/6'))
    mt.emitInput('\x1b') // Esc at step 1 -> back to home (not exit)
    await wait(20)
    assert.equal(mt.stopped, false)
    const plain = stripTerminalSequences(mt.peekWrites())
    assert.ok(plain.includes('dsc 首次启动引导'))
    mt.emitInput('\x1b') // Esc on home -> cancelled
    const res = await withTimeout(app.done, 2000, 'cancelled after wizard Esc')
    assert.deepEqual(res, { outcome: 'cancelled' })
    assert.equal(fs.existsSync(path.join(configDir, 'settings.json')), false)
    assertZeroClear(mt)
  } finally {
    await app.dispose()
  }

  const mt2 = new MemoryTerminal(110, 30)
  const engine2 = new MockEngine({ signInMode: 'immediate' })
  const runPromise = runOnboarding({
    locale: 'zh',
    engine: engine2,
    openUrl: async () => true,
    terminal: mt2,
    onUpsertProvider: () => ({ version: 1 }),
  })
  await wait(30)
  mt2.emitInput('\r')
  const res2 = await withTimeout(runPromise, 3000, 'runOnboarding outcome')
  assert.deepEqual(res2, { outcome: 'deepseek-account' })
  assertZeroClear(mt2)
})
