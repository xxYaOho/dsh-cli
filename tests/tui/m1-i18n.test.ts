import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, type Terminal } from '@earendil-works/pi-tui'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import type { DshCliSettings } from '../../dist/protocol/config-types.js'
import {
  AboutScreenController,
  createAboutAuthAdapter,
  parseOsc11Appearance,
} from '../../dist/tui/about-screen.js'
import { DshOnboardingApp, runOnboarding } from '../../dist/tui/onboarding.js'
import { inferAppearanceFromBackground } from '../../dist/tui/theme.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const HAN_RE = /[\p{Script=Han}]/u

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await wait(10)
  }
}

function assertZeroClear(mt: MemoryTerminal): void {
  const raw = mt.peekWrites()
  assert.equal((raw.match(/\x1b\[2J/g) ?? []).length, 0)
  assert.equal((raw.match(/\x1b\[3J/g) ?? []).length, 0)
}

class SimpleTerminal implements Terminal {
  columns: number
  rows: number
  kittyProtocolActive = false
  readonly writes: string[] = []
  private onInput?: (data: string) => void
  constructor(columns = 80, rows = 24) {
    this.columns = columns
    this.rows = rows
  }
  start(onInput: (data: string) => void): void {
    this.onInput = onInput
  }
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data)
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}
  emitInput(data: string): void {
    this.onInput?.(data)
  }
  get plain(): string {
    return this.writes.map((w) => stripTerminalSequences(w)).join('')
  }
}

test('onboarding: default LANG=C locale renders English with zero CJK and zero clear on home quit', async () => {
  const mt = new MemoryTerminal(110, 32)
  const engine = new MockEngine()
  const app = new DshOnboardingApp({
    engine,
    terminal: mt,
    locale: 'en',
    openUrl: async () => true,
  })
  try {
    await app.start()
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('Sign in to DeepSeek account'), 2000, 'English home')
    const plain = stripTerminalSequences(mt.peekWrites())
    assert.ok(plain.includes('Add model provider'), plain)
    assert.ok(plain.includes('dsc First-run Setup'), plain)
    assert.doesNotMatch(plain, HAN_RE)
    mt.emitInput('q')
    assert.deepEqual(await app.done, { outcome: 'cancelled' })
    assertZeroClear(mt)
  } finally {
    await app.dispose()
  }
})

test('onboarding: English sign-in progress passes locale to phase labels and cancel stays CJK-free', async () => {
  const mt = new MemoryTerminal(110, 32)
  const engine = new MockEngine({ signInStepDelayMs: 80 })
  const app = new DshOnboardingApp({
    engine,
    locale: 'en',
    terminal: mt,
    openUrl: async () => true,
  })
  try {
    await app.start()
    mt.emitInput('\r')
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('Authorization link:'), 2000, 'English sign-in link')
    const plain = stripTerminalSequences(mt.peekWrites())
    assert.ok(plain.includes('Current stage:'), plain)
    assert.ok(!plain.includes('当前阶段'), plain)
    assert.doesNotMatch(plain, HAN_RE)

    mt.emitInput('\x1b')
    assert.deepEqual(await app.done, { outcome: 'cancelled' })
    assertZeroClear(mt)
  } finally {
    await app.dispose()
  }
})

test('onboarding: English failure menu renders localized labels and reasons without CJK', async () => {
  for (const phase of ['failed', 'expired', 'cancelled'] as const) {
    const mt = new MemoryTerminal(110, 32)
    const engine = new MockEngine({ signInMode: 'immediate', signInTerminalPhase: phase, signInErrorCode: 'OAUTH_TEST_FAIL' })
    const app = new DshOnboardingApp({
      engine,
      locale: 'en',
      terminal: mt,
      openUrl: async () => true,
      onUpsertProvider: () => ({ version: 1 }),
    })
    try {
      await app.start()
      mt.emitInput('\r')
      await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('Retry sign-in'), 2000, 'English retry menu')
      const plain = stripTerminalSequences(mt.peekWrites())
      assert.ok(plain.includes('Back to home'), plain)
      assert.doesNotMatch(plain, HAN_RE)
      assertZeroClear(mt)
      await app.dispose()
    } finally {
      await app.dispose()
    }
  }
})

test('onboarding: English custom wizard completes end-to-end without CJK or 2J/3J', async () => {
  const mt = new MemoryTerminal(120, 34)
  const engine = new MockEngine({
    discoverModelsResult: [{ id: 'm-alpha', name: 'Alpha Model' }, { id: 'm-beta' }],
  })
  const persisted: Array<{ id: string; config: unknown }> = []
  const app = new DshOnboardingApp({
    engine,
    locale: 'en',
    terminal: mt,
    openUrl: async () => true,
    onUpsertProvider: (id, cfg): DshCliSettings => {
      persisted.push({ id, config: cfg })
      return { version: 1, providers: { [id]: cfg } }
    },
  })
  try {
    await app.start()
    await wait(20)
    mt.emitInput('\x1b[B')
    await wait(10)
    mt.emitInput('\r')
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('Step 1/6'), 2000, 'step 1 en')
    assert.doesNotMatch(stripTerminalSequences(mt.peekWrites()), HAN_RE)

    for (const ch of 'gw-en-test') mt.emitInput(ch)
    mt.emitInput('\r')
    await wait(20)
    mt.emitInput('\r') // select first protocol
    await wait(20)

    for (const ch of 'not-a-url') mt.emitInput(ch)
    mt.emitInput('\r')
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('Base URL must start with http:// or https://'), 2000, 'en baseUrl validation')
    assert.doesNotMatch(stripTerminalSequences(mt.peekWrites()), HAN_RE)
    mt.emitInput('\x15') // ctrl+u clear
    for (const ch of 'https://gw.example.com/v1') mt.emitInput(ch)
    mt.emitInput('\r')
    await wait(20)

    // API key step left blank -> skips credential write
    mt.emitInput('\r')
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('Use selected models'), 3000, 'discovered models en')
    assert.doesNotMatch(stripTerminalSequences(mt.peekWrites()), HAN_RE)
    mt.emitInput('\r') // confirm all
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('Step 6/6'), 2000, 'reasoning step en')
    mt.emitInput('\r') // standard reasoning -> commit

    const result = await app.done
    assert.deepEqual(result, { outcome: 'custom-provider', providerId: 'gw-en-test', modelId: 'm-alpha' })
    assert.deepEqual(persisted.map((p) => p.id), ['gw-en-test'])
    assert.doesNotMatch(stripTerminalSequences(mt.peekWrites()), HAN_RE, 'entire en wizard session must be free of CJK')
    assertZeroClear(mt)
  } finally {
    await app.dispose()
  }
})

test('onboarding: explicit zh locale localizes phase label and wizard title prefix; runOnboarding passes locale', async () => {
  const mt = new MemoryTerminal(110, 32)
  const engine = new MockEngine({ signInStepDelayMs: 80 })
  const app = new DshOnboardingApp({
    engine,
    locale: 'zh',
    terminal: mt,
    openUrl: async () => true,
  })
  try {
    await app.start()
    mt.emitInput('\r')
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('授权链接：'), 2000, 'zh sign-in link')
    const plain = stripTerminalSequences(mt.peekWrites())
    assert.ok(plain.includes('当前阶段：'), plain)
    assert.ok(plain.includes('等待浏览器授权') || plain.includes('初始化授权流程'), plain)
    mt.emitInput('q')
    assert.deepEqual(await app.done, { outcome: 'cancelled' })
    assertZeroClear(mt)
  } finally {
    await app.dispose()
  }

  const mt2 = new MemoryTerminal(110, 32)
  const engine2 = new MockEngine({ signInMode: 'immediate', signInTerminalPhase: 'succeeded' })
  const promise = runOnboarding({
    engine: engine2,
    locale: 'zh',
    terminal: mt2,
    openUrl: async () => true,
  })
  await wait(20)
  const beforeExit = stripTerminalSequences(mt2.peekWrites())
  assert.ok(beforeExit.includes('登录 DeepSeek 账号'), beforeExit)
  mt2.emitInput('\r')
  assert.deepEqual(await promise, { outcome: 'deepseek-account' })
})

test('about-screen: menu labels localize via locale option and propagate from createAboutAuthAdapter', () => {
  const termEn = new SimpleTerminal()
  const ctrlEn = new AboutScreenController(termEn, {
    version: '0.1.0',
    manageAltScreen: false,
    animate: false,
    appearance: 'dark',
    locale: 'en',
    auth: { initialState: 'signed-out', closeLabel: 'Close' },
    onClose: () => {},
  })
  ctrlEn.open()
  const enFrame = ctrlEn.lastFrameLines.map((l) => stripTerminalSequences(l)).join('\n')
  assert.ok(enFrame.includes('Login DeepSeek Account'))
  assert.doesNotMatch(enFrame, HAN_RE)
  ctrlEn.dispose()

  const termZh = new SimpleTerminal()
  const ctrlZh = new AboutScreenController(termZh, {
    version: '0.1.0',
    manageAltScreen: false,
    animate: false,
    appearance: 'dark',
    locale: 'zh',
    auth: { initialState: 'signed-out', closeLabel: 'Close' },
    onClose: () => {},
  })
  ctrlZh.open()
  const zhFrame = ctrlZh.lastFrameLines.map((l) => stripTerminalSequences(l)).join('\n')
  assert.ok(zhFrame.includes('登录 DeepSeek 账号'), zhFrame)
  assert.ok(zhFrame.includes('关闭'), zhFrame)
  ctrlZh.dispose()

  // Mirrors `/about` host construction: locale passed only to createAboutAuthAdapter.
  const termViaAdapter = new SimpleTerminal()
  const ctrlViaAdapter = new AboutScreenController(termViaAdapter, {
    version: '0.1.0',
    manageAltScreen: false,
    animate: false,
    appearance: 'dark',
    auth: createAboutAuthAdapter({ getEngine: () => null, locale: 'zh', initialState: 'signed-out' }),
    onClose: () => {},
  })
  ctrlViaAdapter.open()
  const viaAdapterFrame = ctrlViaAdapter.lastFrameLines.map((l) => stripTerminalSequences(l)).join('\n')
  assert.ok(viaAdapterFrame.includes('登录 DeepSeek 账号'), viaAdapterFrame)
  ctrlViaAdapter.dispose()
})

test('about-screen: createAboutAuthAdapter failure reasons localize in en and zh without CJK in en', async () => {
  for (const locale of ['en', 'zh'] as const) {
    const adapterOffline = createAboutAuthAdapter({ getEngine: () => null, locale })
    const handleOffline = adapterOffline.onLogin!({ onUpdate: () => {} })
    const offlineRes = await handleOffline.done
    assert.equal(offlineRes.ok, false)
    assert.equal(
      offlineRes.reason,
      locale === 'en' ? 'Backend unavailable; run dsc login' : '后端未就绪，请运行 dsc login',
    )
    if (locale === 'en') assert.doesNotMatch(offlineRes.reason ?? '', HAN_RE)

    const failEngine = new MockEngine({
      signInMode: 'immediate',
      signInTerminalPhase: 'failed',
      signInErrorCode: 'ERR_OAUTH_X',
    })
    const adapterFail = createAboutAuthAdapter({ getEngine: () => failEngine, locale, openUrl: async () => true })
    const failRes = await adapterFail.onLogin!({ onUpdate: () => {} }).done
    assert.equal(failRes.ok, false)
    assert.ok(failRes.reason?.includes('ERR_OAUTH_X'))
    if (locale === 'en') {
      assert.equal(failRes.reason, 'Sign-in failed (ERR_OAUTH_X)')
      assert.doesNotMatch(failRes.reason ?? '', HAN_RE)
    } else {
      assert.ok(failRes.reason?.includes('授权失败'))
    }

    const expiredEngine = new MockEngine({ signInMode: 'immediate', signInTerminalPhase: 'expired' })
    const adapterExpired = createAboutAuthAdapter({ getEngine: () => expiredEngine, locale, openUrl: async () => true })
    const expiredRes = await adapterExpired.onLogin!({ onUpdate: () => {} }).done
    assert.equal(expiredRes.ok, false)
    assert.equal(expiredRes.reason, locale === 'en' ? 'Sign-in link expired' : '授权链接已过期')

    const offlineLogout = await adapterOffline.onLogout!()
    assert.equal(offlineLogout.ok, false)
    assert.equal(offlineLogout.reason, locale === 'en' ? 'Backend unavailable; run dsc logout' : '后端未就绪，请运行 dsc logout')
  }
})

test('about-screen: OSC 11 appearance uses unified sRGB luminance from theme.ts', () => {
  const cases = [
    { osc: '\x1b]11;rgb:8080/8080/8080\x07', r: 0x80, expected: 'dark' },
    { osc: '\x1b]11;rgb:baba/baba/baba\x07', r: 0xba, expected: 'dark' },
    { osc: '\x1b]11;rgb:c8c8/c8c8/c8c8\x07', r: 0xc8, expected: 'light' },
    { osc: '\x1b]11;rgb:ffff/ffff/ffff\x07', r: 0xff, expected: 'light' },
  ] as const
  for (const c of cases) {
    assert.equal(parseOsc11Appearance(c.osc), c.expected)
    assert.equal(inferAppearanceFromBackground({ r: c.r, g: c.r, b: c.r }), c.expected)
  }
})
