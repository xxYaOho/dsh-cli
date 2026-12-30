import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import {
  deriveProviderApiKeyEnv,
  loadUserSettings,
  removeUserProvider,
  saveUserSettings,
  upsertUserProvider,
} from '../../dist/cli/settings-store.js'
import { runCli } from '../../dist/index.js'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import { PI_AI_PROTOCOL_OPTIONS } from '../../dist/protocol/shared-types.js'
import type {
  AuxiliarySettings,
  DshCliSettings,
  SettingsDefaults,
  SettingsProviderConfig,
} from '../../dist/protocol/config-types.js'
import {
  type AccountStateResult,
} from '../../dist/protocol/types.js'
import {
  CustomProviderWizard,
  DshSettingApp,
  formatAccountStatusLabel,
  buildSettingPathEntries,
  type SettingScreenView,
  type WizardViewPort,
} from '../../dist/tui/setting-app.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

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

function makeSettingContext(opts: {
  tmp: string
  mt: MemoryTerminal
  engine: MockEngine
  initResult: Awaited<ReturnType<MockEngine['init']>>
  initialSection?: 'home' | 'provider' | 'default' | 'mcp' | 'path'
  openUrls?: string[]
  onExit?: () => void
  initialSettings?: DshCliSettings
  locale?: 'zh' | 'en'
  onUpsert?: (id: string, spec: import('../../dist/protocol/config-types.js').SettingsProviderConfig) => DshCliSettings
}) {
  const { tmp, mt, engine, initResult } = opts
  const configDir = path.join(tmp, 'config', 'dsh-cli')
  const settingsPath = path.join(configDir, 'settings.json')
  const openUrls = opts.openUrls ?? []
  if (opts.initialSettings) saveUserSettings(configDir, opts.initialSettings)
  return {
    settingsPath,
    configDir,
    ctx: {
      version: '0.1.0',
      initialSection: opts.initialSection ?? ('provider' as const),
      locale: opts.locale ?? ('zh' as const),
      settingsPath,
      homeDir: tmp,
      settings: opts.initialSettings ? structuredClone(opts.initialSettings) : { version: 1 as const },
      projectProviders: {},
      openUrl: async (url: string) => {
        openUrls.push(url)
        return true
      },
      mcpServerSources: {
        sketch: { layer: 'project-agents' as const, filePath: path.join(tmp, '.agents', 'mcp_config.json') },
      },
      pathEntries: [],
      initResult,
      engine,
      terminal: mt,
      onSaveDefaults: (patch: SettingsDefaults) => {
        const cur = loadUserSettings(configDir).settings
        const next: DshCliSettings = { ...cur, defaults: { ...(cur.defaults ?? {}), ...patch } }
        saveUserSettings(configDir, next)
        return next
      },
      onResetDefaults: (key: keyof SettingsDefaults) => {
        const cur = loadUserSettings(configDir).settings
        const defs = { ...(cur.defaults ?? {}) }
        delete defs[key]
        const next: DshCliSettings = { ...cur, defaults: defs }
        saveUserSettings(configDir, next)
        return next
      },
      onSaveAuxiliary: (patch: Partial<AuxiliarySettings>) => {
        const cur = loadUserSettings(configDir).settings
        const auxiliary: AuxiliarySettings = { ...(cur.auxiliary ?? {}), ...patch }
        const next: DshCliSettings = { ...cur, version: 1 }
        if (Object.keys(auxiliary).length > 0) next.auxiliary = auxiliary
        else delete next.auxiliary
        saveUserSettings(configDir, next)
        return next
      },
      onResetAuxiliaryModel: () => {
        const cur = loadUserSettings(configDir).settings
        const auxiliary: AuxiliarySettings = { ...(cur.auxiliary ?? {}) }
        delete auxiliary.model
        const next: DshCliSettings = { ...cur, version: 1 }
        if (Object.keys(auxiliary).length > 0) next.auxiliary = auxiliary
        else delete next.auxiliary
        saveUserSettings(configDir, next)
        return next
      },
      onUpsertProvider: (id: string, spec: import('../../dist/protocol/config-types.js').SettingsProviderConfig) => {
        return opts.onUpsert
          ? opts.onUpsert(id, spec)
          : upsertUserProvider(configDir, id, spec)
      },
      onRemoveProvider: (id: string) => removeUserProvider(configDir, id),
      onRequestExit: () => {
        opts.onExit?.()
      },
    },
  }
}

test('DshSettingApp: provider list is binary (DeepSeek account + custom API), no builtin menu, inline zero clear', async () => {
  const tmp = makeTempDir('dsh-setting-binary-')
  const mt = new MemoryTerminal(100, 30)
  const engine = new MockEngine()
  const initResult = await engine.init()
  const subs = trackEventSubscriptions(engine)
  let exited = false
  const { ctx } = makeSettingContext({ tmp, mt, engine, initResult, onExit: () => { exited = true } })
  // Deliberately omit builtinProviders to verify the deprecated field is optional.
  const app = new DshSettingApp(ctx)

  try {
    await app.start()
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('DeepSeek 账号'), 2000, 'provider list render')
    const plain = stripTerminalSequences(mt.peekWrites())
    assert.ok(plain.includes('DeepSeek 账号'), plain)
    assert.ok(plain.includes('未登录'), plain)
    assert.ok(plain.includes('+ 添加自定义服务商'), plain)
    assert.equal(plain.includes('Add built-in provider'), false)
    assert.equal(plain.includes('Add Built-in'), false)

    // Top item is DeepSeek 账号 -> detail shows login option
    mt.emitInput('\r')
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('登录 DeepSeek 账号'), 2000, 'account detail')
    mt.emitInput('\x1b')
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('+ 添加自定义服务商'), 2000, 'back to list')

    mt.emitInput('q')
    await waitFor(() => exited, 2000, 'app exit')
    assert.equal(mt.stopped, true)
    assert.equal(subs.active(), 0, 'all engine.onEvent subscriptions released on dispose')
    const clears = countClearSequences(mt.peekWrites())
    assert.equal(clears.clear2J, 0)
    assert.equal(clears.clear3J, 0)
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSettingApp: English locale localizes menus, prompts, errors, and account status', async () => {
  const tmp = makeTempDir('dsh-setting-en-')
  const mt = new MemoryTerminal(120, 36)
  const engine = new MockEngine()
  const initResult = await engine.init()
  let exited = false
  const { ctx } = makeSettingContext({
    tmp,
    mt,
    engine,
    initResult,
    initialSection: 'home',
    locale: 'en',
    onExit: () => {
      exited = true
    },
  })
  const app = new DshSettingApp(ctx)
  const menus = captureSettingMenus(app)
  const han = /[\p{Script=Han}]/u

  try {
    await app.start()
    await waitFor(
      () => stripTerminalSequences(mt.peekWrites()).includes('DeepSeek account (Signed out) or custom providers'),
      2000,
      'English home render',
    )
    assert.equal(menus.current().title, 'dsc setting (v0.1.0)')
    let plain = stripTerminalSequences(mt.peekWrites())
    assert.ok(plain.includes('↑↓ select · Enter open · Esc / q quit'), plain)
    assert.ok(plain.includes('Exit settings'), plain)
    assert.doesNotMatch(plain, han)

    mt.emitInput('\x1b[B')
    await wait(15)
    mt.emitInput('\r')
    await waitFor(
      () => stripTerminalSequences(mt.peekWrites()).includes('dsc setting · Defaults'),
      2000,
      'English defaults render',
    )
    assert.deepEqual(
      menus.current().items.map((item) => item.label),
      ['Model', 'Reasoning Effort', 'Permission', 'Agent Mode', 'Auxiliary Model'],
    )
    assert.equal(menus.current().items[4]!.description, 'Follow main model (primary)')
    assert.match(menus.current().subtitle ?? '', /^Saved to /)
    plain = stripTerminalSequences(mt.peekWrites())
    assert.doesNotMatch(plain, han)

    mt.emitInput('\x1b')
    await waitFor(() => menus.current().title === 'dsc setting (v0.1.0)', 2000, 'back to English home')

    mt.emitInput('\r')
    await waitFor(
      () => stripTerminalSequences(mt.peekWrites()).includes('Config writes to'),
      2000,
      'English providers render',
    )
    assert.equal(menus.current().title, 'dsc setting · Providers')
    assert.ok(
      menus.current().items.some((item) => item.label === '+ Add custom API'),
      'custom API entry uses English label',
    )
    plain = stripTerminalSequences(mt.peekWrites())
    assert.ok(plain.includes('↑↓ select · Enter confirm · Esc back · q quit'), plain)
    assert.doesNotMatch(plain, han)

    mt.emitInput('\r')
    await waitFor(
      () => stripTerminalSequences(mt.peekWrites()).includes('Current status: Signed out'),
      2000,
      'English account render',
    )
    assert.equal(menus.current().title, 'dsc setting · Providers · DeepSeek account')
    assert.equal(menus.current().subtitle, 'Current status: Signed out')
    assert.deepEqual(
      menus.current().items.map((item) => item.label),
      ['Sign in to DeepSeek account', 'Back'],
    )
    plain = stripTerminalSequences(mt.peekWrites())
    assert.doesNotMatch(plain, han)

    mt.emitInput('\x1b')
    await waitFor(() => menus.current().title === 'dsc setting · Providers', 2000, 'back to providers')
    mt.emitInput('\x1b[B')
    await wait(15)
    mt.emitInput('\r')
    await waitFor(
      () => stripTerminalSequences(mt.peekWrites()).includes('Step 1/6: enter a lowercase Provider ID'),
      2000,
      'English wizard prompt',
    )
    plain = stripTerminalSequences(mt.peekWrites())
    assert.ok(plain.includes('dsc setting · Add Custom API'), plain)
    assert.ok(plain.includes('Enter submit · Backspace delete · Esc cancel'), plain)

    sendKeys(mt, 'Bad')
    mt.emitInput('\r')
    await waitFor(
      () => stripTerminalSequences(mt.peekWrites()).includes('Provider ID must start with a lowercase letter'),
      2000,
      'English wizard validation error',
    )
    assert.doesNotMatch(stripTerminalSequences(mt.peekWrites()), han)

    mt.emitInput('\x1b')
    await waitFor(() => menus.current().title === 'dsc setting · Providers', 2000, 'cancel wizard')
    mt.emitInput('q')
    await waitFor(() => exited && mt.stopped, 2000, 'English app exit')
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSettingApp: 4-protocol custom wizard masks key, defers setCredential until final commit, discovers models', async () => {
  for (let i = 0; i < PI_AI_PROTOCOL_OPTIONS.length; i += 1) {
    const proto = PI_AI_PROTOCOL_OPTIONS[i]!
    const tmp = makeTempDir(`dsh-setting-proto-${i}-`)
    const mt = new MemoryTerminal(120, 32)
    const engine = new MockEngine({
      discoverModelsResult: [
        { id: 'auto-model-a', name: 'Auto Model A', contextWindow: 128_000, maxTokens: 8192, inputModalities: ['text'] },
        { id: 'auto-model-b', name: 'Auto Model B', contextWindow: 64_000 },
      ],
    })
    const initResult = await engine.init()
    const setCredCalls: string[] = []
    const origSetCred = engine.setCredential.bind(engine)
    engine.setCredential = async (params) => {
      setCredCalls.push(params.ref)
      return origSetCred(params)
    }
    const { settingsPath, ctx } = makeSettingContext({ tmp, mt, engine, initResult })
    const app = new DshSettingApp(ctx)
    const id = `gw-${i}`
    const envRef = deriveProviderApiKeyEnv(id)
    const secret = `sk-live-secret-${i}-never-plain-123456`

    try {
      await app.start()
      await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('步骤') || stripTerminalSequences(mt.peekWrites()).includes('+ 添加自定义服务商'), 2000, 'provider list')

      // Down to "+ Add custom API" -> Enter
      mt.emitInput('\x1b[B')
      await wait(15)
      mt.emitInput('\r')
      await wait(15)

      // Step 1: Provider ID
      sendKeys(mt, id)
      mt.emitInput('\r')
      await wait(20)

      // Step 2: Protocol menu must render 4 explicit labels
      let plain = stripTerminalSequences(mt.peekWrites())
      for (const opt of PI_AI_PROTOCOL_OPTIONS) {
        assert.ok(plain.includes(opt.label), `expected protocol label ${opt.label} in wizard`)
      }
      for (let step = 0; step < i; step += 1) {
        mt.emitInput('\x1b[B')
        await wait(5)
      }
      mt.emitInput('\r')
      await wait(20)

      // Step 3: Base URL
      sendKeys(mt, 'https://gateway.example.com/v1')
      mt.emitInput('\r')
      await wait(20)

      // Step 4: API Key (masked)
      sendKeys(mt, secret)
      await wait(15)
      plain = stripTerminalSequences(mt.peekWrites())
      assert.equal(plain.includes(secret), false, 'API key must be masked in terminal output')
      assert.equal(setCredCalls.length, 0, 'setCredential must not run on step 4 input')

      // Submit API Key -> triggers discoverModels
      mt.emitInput('\r')
      await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('已发现 2 个模型'), 3000, 'discovered models menu')
      assert.equal(engine.discoverModelCalls.length, 1)
      assert.equal(engine.discoverModelCalls[0]?.api, proto.id)
      assert.equal(engine.discoverModelCalls[0]?.baseURL, 'https://gateway.example.com/v1')
      assert.equal(engine.discoverModelCalls[0]?.apiKey, secret)
      assert.equal(setCredCalls.length, 0, 'still zero credential writes after discovery success')
      assert.equal(fs.existsSync(settingsPath), false, 'settings.json not written before final commit')

      // Step 5: Enter on first item adopts all discovered models -> Step 6: Enter on preset 1 commits
      mt.emitInput('\r')
      await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('步骤 6/6'), 2000, 'reasoning step')
      assert.equal(setCredCalls.length, 0, 'credential still untouched at reasoning screen before select')
      mt.emitInput('\r')
      await waitFor(() => fs.existsSync(settingsPath) && setCredCalls.length === 1, 2000, 'provider commit')

      const rawSettings = fs.readFileSync(settingsPath, 'utf8')
      assert.equal(rawSettings.includes(secret), false)
      const saved = JSON.parse(rawSettings) as DshCliSettings
      const provider = saved.providers?.[id]
      assert.equal(provider?.api, proto.id)
      assert.equal(provider?.apiKeyEnv, envRef)
      assert.equal(provider?.models?.length, 2)
      assert.equal((provider?.models?.[0] as { id: string }).id, 'auto-model-a')

      const desc = await engine.describeCredentials({ refs: [envRef] })
      assert.equal(desc.items[envRef]?.configured, true)
      assert.equal(desc.items[envRef]?.source, 'file')

      mt.emitInput('q')
      await waitFor(() => mt.stopped, 2000, 'app stopped')
      const clears = countClearSequences(mt.peekWrites())
      assert.equal(clears.clear2J, 0)
      assert.equal(clears.clear3J, 0)
    } finally {
      await app.dispose()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }
})

test('DshSettingApp: wizard cancel at API key step or Ctrl+C at final step has zero file/credential side effects (MINOR-R2-1)', async () => {
  const tmp = makeTempDir('dsh-setting-cancel-zero-')
  const mt = new MemoryTerminal(120, 32)
  const engine = new MockEngine()
  const initResult = await engine.init()
  const setCredCalls: unknown[] = []
  const origSetCred = engine.setCredential.bind(engine)
  engine.setCredential = async (params) => {
    setCredCalls.push(params)
    return origSetCred(params)
  }
  let exited = false
  const { settingsPath, ctx } = makeSettingContext({
    tmp, mt, engine, initResult, onExit: () => { exited = true },
  })
  const app = new DshSettingApp(ctx)

  try {
    await app.start()
    await wait(30)
    // Start custom wizard (index 1)
    mt.emitInput('\x1b[B')
    await wait(10)
    mt.emitInput('\r')
    await wait(15)
    sendKeys(mt, 'cancel-gw')
    mt.emitInput('\r')
    await wait(15)
    mt.emitInput('\r') // protocol 0
    await wait(15)
    sendKeys(mt, 'https://cancel.example.com/v1')
    mt.emitInput('\r')
    await wait(15)

    const secret = 'sk-cancel-secret-never-persisted-77'
    sendKeys(mt, secret)
    await wait(15)
    // Esc at API key prompt -> back to Base URL step
    mt.emitInput('\x1b')
    await wait(20)
    assert.equal(setCredCalls.length, 0)
    assert.equal(fs.existsSync(settingsPath), false)

    // Continue again to reasoning step (step 6) and press Ctrl+C to quit app
    mt.emitInput('\r') // Base URL prefilled submit -> API key step
    await wait(15)
    mt.emitInput('\r') // API key prefilled (retained in memory draft) submit -> discoverModels
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('已发现'), 2000, 'models menu')
    mt.emitInput('\r') // adopt all -> reasoning
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('步骤 6/6'), 2000, 'reasoning menu')
    mt.emitInput('\x03') // Ctrl+C -> requestExit
    await waitFor(() => exited, 2000, 'exit after Ctrl+C')

    assert.equal(setCredCalls.length, 0, 'cancelled wizard must never write credentials')
    assert.equal(fs.existsSync(settingsPath), false, 'cancelled wizard must never write settings.json')
    const desc = await engine.describeCredentials({ refs: ['CANCEL_GW_API_KEY'] })
    assert.equal(desc.items.CANCEL_GW_API_KEY?.configured, false)
    const clears = countClearSequences(mt.peekWrites())
    assert.equal(clears.clear2J, 0)
    assert.equal(clears.clear3J, 0)
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSettingApp: discoverModels failure falls back non-blockingly to manual CSV and empty API key skips credential', async () => {
  const tmp = makeTempDir('dsh-setting-discover-fail-')
  const mt = new MemoryTerminal(120, 32)
  const engine = new MockEngine({ discoverModelsError: 'gateway 401 invalid token' })
  const initResult = await engine.init()
  const { settingsPath, ctx } = makeSettingContext({ tmp, mt, engine, initResult })
  const app = new DshSettingApp(ctx)

  try {
    await app.start()
    await wait(30)
    mt.emitInput('\x1b[B')
    await wait(10)
    mt.emitInput('\r')
    await wait(15)
    sendKeys(mt, 'fallback-gw')
    mt.emitInput('\r')
    await wait(15)
    mt.emitInput('\r') // protocol 0
    await wait(15)
    sendKeys(mt, 'https://fallback.example.com/v1')
    mt.emitInput('\r')
    await wait(15)
    mt.emitInput('\r') // leave API key empty -> skip

    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('模型自动发现失败'), 3000, 'discovery fallback warning')
    await wait(20)
    // Ctrl+U clears any prefilled value, then type custom CSV
    mt.emitInput('\x15')
    sendKeys(mt, 'custom-alpha, custom-beta')
    mt.emitInput('\r')
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('步骤 6/6'), 2000, 'reasoning step after manual models')
    mt.emitInput('\r')
    await waitFor(() => fs.existsSync(settingsPath), 2000, 'settings saved')

    assert.equal(engine.discoverModelCalls.length, 1)
    assert.equal(engine.discoverModelCalls[0]?.apiKey, undefined, 'empty API key omitted from discoverModels')
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as DshCliSettings
    const models = saved.providers?.['fallback-gw']?.models ?? []
    assert.deepEqual(models.map((m) => (typeof m === 'string' ? m : m.id)), ['custom-alpha', 'custom-beta'])
    assert.equal(saved.providers?.['fallback-gw']?.apiKeyEnv, 'FALLBACK_GW_API_KEY')
    const desc = await engine.describeCredentials({ refs: ['FALLBACK_GW_API_KEY'] })
    assert.equal(desc.items.FALLBACK_GW_API_KEY?.configured, false)

    mt.emitInput('q')
    await waitFor(() => mt.stopped, 2000, 'app stopped')
    const clears = countClearSequences(mt.peekWrites())
    assert.equal(clears.clear2J, 0)
    assert.equal(clears.clear3J, 0)
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSettingApp: DeepSeek login opens injected URL, refreshes provider catalog on succeeded and exposes model in Defaults', async () => {
  const tmp = makeTempDir('dsh-setting-login-refresh-')
  const mt = new MemoryTerminal(120, 32)
  const baseProviders = [
    {
      id: 'existing-gw',
      displayName: 'Existing GW',
      models: [{ id: 'old-model', name: 'Old Model' }],
    },
  ]
  const refreshedProviders = [
    ...baseProviders,
    {
      id: 'deepseek-account',
      displayName: 'deepseek-account',
      models: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek Flash',
          reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
        },
      ],
    },
  ]
  const engine = new MockEngine({
    providers: baseProviders,
    signInStepDelayMs: 10,
    onRefreshProviders: () => refreshedProviders,
  })
  const initResult = await engine.init()
  let refreshCount = 0
  const origRefresh = engine.refreshProviders.bind(engine)
  engine.refreshProviders = async () => {
    refreshCount += 1
    return origRefresh()
  }
  const openUrls: string[] = []
  const { settingsPath, ctx } = makeSettingContext({
    tmp, mt, engine, initResult, initialSection: 'home', openUrls,
  })
  const app = new DshSettingApp(ctx)

  try {
    await app.start()
    await wait(30)
    // Home: Providers (index 0) -> provider-list: DeepSeek 账号 (index 0) -> account detail: 登录 (index 0)
    mt.emitInput('\r')
    await wait(20)
    mt.emitInput('\r')
    await wait(20)
    mt.emitInput('\r')
    await wait(20)

    await waitFor(() => openUrls.length === 1, 2000, 'openUrl called once')
    assert.ok(openUrls[0]?.includes('authorize'), openUrls[0])
    await waitFor(() => refreshCount >= 1, 3000, 'refreshProviders after succeeded')
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('模型目录已刷新'), 2000, 'login success notice')
    const loginPlain = stripTerminalSequences(mt.peekWrites())
    assert.ok(loginPlain.includes(openUrls[0]!), 'authorize URL displayed on screen')
    assert.ok(loginPlain.includes('已登录'), 'account detail refreshed to signed-in state')

    // Back to home: account-detail -> provider-list (Esc) -> home (Esc)
    mt.emitInput('\x1b')
    await wait(15)
    mt.emitInput('\x1b')
    await wait(15)
    // Home -> Defaults (index 1) -> Model (index 0)
    mt.emitInput('\x1b[B')
    await wait(10)
    mt.emitInput('\r')
    await wait(20)
    mt.emitInput('\r')
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('dsc setting · 默认设置 · 模型'), 2000, 'default model view')

    const modelViewPlain = stripTerminalSequences(mt.peekWrites())
    assert.ok(modelViewPlain.includes('deepseek-flash'), modelViewPlain)

    // items: __reset__ (0), existing-gw/old-model (1), deepseek-account/deepseek-flash (2)
    mt.emitInput('\x1b[B')
    await wait(5)
    mt.emitInput('\x1b[B')
    await wait(5)
    mt.emitInput('\r')
    await waitFor(() => fs.existsSync(settingsPath) && Boolean(loadUserSettings(path.dirname(settingsPath)).settings.defaults?.model), 2000, 'default model saved')
    const saved = loadUserSettings(path.dirname(settingsPath)).settings
    assert.deepEqual(saved.defaults, { provider: 'deepseek-account', model: 'deepseek-flash' })

    const clears = countClearSequences(mt.peekWrites())
    assert.equal(clears.clear2J, 0)
    assert.equal(clears.clear3J, 0)
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSettingApp: MAJOR-R2-1 ignores stale old-attempt terminal before/after signIn return and succeeds on retry', async () => {
  const tmp = makeTempDir('dsh-setting-stale-attempt-')
  const mt = new MemoryTerminal(120, 32)
  const engine = new MockEngine({
    onRefreshProviders: () => [
      { id: 'deepseek-account', displayName: 'deepseek-account', models: [{ id: 'deepseek-flash', name: 'Flash' }] },
    ],
  })
  const initResult = await engine.init()
  const subs = trackEventSubscriptions(engine)

  const oldFailed: AccountStateResult = {
    status: 'signed-out',
    attempt: { id: 'attempt-old', phase: 'failed', errorCode: 'STALE_OLD_FAILURE' },
    webServerReady: true,
  }
  let signInCalls = 0
  engine.accountSignIn = async () => {
    signInCalls += 1
    if (signInCalls === 1) {
      const first: AccountStateResult = {
        status: 'signed-out',
        attempt: { id: 'attempt-old', phase: 'failed', errorCode: 'FIRST_FAIL' },
        webServerReady: true,
      }
      engine.emit({ kind: 'account.updated', state: first })
      return first
    }
    // Second attempt: stale old-attempt terminal arrives BEFORE accountSignIn returns (buffered)
    engine.emit({ kind: 'account.updated', state: oldFailed })
    const progress: AccountStateResult = {
      status: 'signed-out',
      attempt: { id: 'attempt-new', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/auth/new-attempt' },
      webServerReady: true,
    }
    engine.emit({ kind: 'account.updated', state: progress })
    // Stale terminal arrives AFTER accountSignIn would return too
    setTimeout(() => engine.emit({ kind: 'account.updated', state: oldFailed }), 25)
    setTimeout(() => {
      engine.emit({
        kind: 'account.updated',
        state: {
          status: 'credential-stored',
          attempt: { id: 'attempt-new', phase: 'succeeded' },
          webServerReady: true,
        },
      })
    }, 60)
    return progress
  }

  const openUrls: string[] = []
  const { ctx } = makeSettingContext({ tmp, mt, engine, initResult, openUrls })
  const app = new DshSettingApp(ctx)

  try {
    await app.start()
    await wait(30)
    mt.emitInput('\r') // DeepSeek 账号 detail
    await wait(20)
    mt.emitInput('\r') // attempt 1 -> fails immediately
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('FIRST_FAIL'), 2000, 'first failure reason shown')
    mt.consumeWrites()

    // Retry: select 登录 DeepSeek 账号 again
    mt.emitInput('\r')
    await wait(25)
    // During attempt-new pending, old-attempt stale failure at t=25ms must NOT surface as login failure.
    await wait(35)
    const midPlain = stripTerminalSequences(mt.peekWrites())
    assert.equal(midPlain.includes('STALE_OLD_FAILURE'), false, 'stale old attempt failure ignored')
    assert.equal(midPlain.includes('已取消 DeepSeek 登录'), false)
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('模型目录已刷新'), 2000, 'retry succeeded')
    assert.deepEqual(openUrls, ['https://platform.deepseek.com/auth/new-attempt'], 'openUrl only for current attempt url, once')

  } finally {
    await app.dispose()
    assert.equal(subs.active(), 0)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSettingApp: immediate terminal sign-in converges without hanging and opens url once', async () => {
  const tmp = makeTempDir('dsh-setting-immediate-')
  const mt = new MemoryTerminal(120, 32)
  const engine = new MockEngine({ signInMode: 'immediate', signInTerminalPhase: 'succeeded' })
  const initResult = await engine.init()
  const openUrls: string[] = []
  const { ctx } = makeSettingContext({ tmp, mt, engine, initResult, openUrls })
  const app = new DshSettingApp(ctx)

  try {
    await app.start()
    await wait(30)
    mt.emitInput('\r') // account detail
    await wait(20)
    mt.emitInput('\r') // login -> immediate succeeded
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('模型目录已刷新'), 2000, 'immediate success notice')
    assert.equal((await engine.accountState()).status, 'credential-stored')
    assert.equal(openUrls.length, 1, 'authorizeUrl from immediate attempt also opened once')
    assert.equal(mt.stopped, false)
    const clears = countClearSequences(mt.peekWrites())
    assert.equal(clears.clear2J, 0)
    assert.equal(clears.clear3J, 0)
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSettingApp: Esc during active sign-in calls accountCancelSignIn before returning and Ctrl+C cancels then exits', async () => {
  const tmp = makeTempDir('dsh-setting-esc-cancel-')
  const mt = new MemoryTerminal(120, 32)
  const engine = new MockEngine({ signInStepDelayMs: 60_000 })
  const initResult = await engine.init()
  const subs = trackEventSubscriptions(engine)
  const cancelParams: string[] = []
  const origCancel = engine.accountCancelSignIn.bind(engine)
  engine.accountCancelSignIn = async (params) => {
    cancelParams.push(params.attemptId)
    return origCancel(params)
  }
  let exited = false
  const { ctx } = makeSettingContext({ tmp, mt, engine, initResult, onExit: () => { exited = true } })
  const app = new DshSettingApp(ctx)

  try {
    await app.start()
    await wait(30)
    mt.emitInput('\r') // account detail
    await wait(20)
    mt.emitInput('\r') // login -> waiting-browser emitted synchronously
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('等待浏览器授权'), 2000, 'waiting phase visible')

    mt.emitInput('\x1b') // Esc -> cancelSignIn + back to detail (no TTY release)
    await waitFor(() => cancelParams.length === 1, 2000, 'accountCancelSignIn called on Esc')
    assert.deepEqual(cancelParams, ['mock-attempt-1'])
    assert.equal(mt.stopped, false)

    // Second login -> Ctrl+C exits app after accountCancelSignIn
    mt.emitInput('\r') // login again -> mock-attempt-2
    await waitFor(() => stripTerminalSequences(mt.peekWrites()).includes('mock-attempt-2'), 2000, 'second attempt url')
    mt.emitInput('\x03') // Ctrl+C -> cancel active attempt then release TTY
    await waitFor(() => exited && mt.stopped, 2000, 'exit after Ctrl+C')
    assert.deepEqual(cancelParams, ['mock-attempt-1', 'mock-attempt-2'])
    assert.equal(subs.active(), 0, 'onEvent unsubscribed after exit')
    const clears = countClearSequences(mt.peekWrites())
    assert.equal(clears.clear2J, 0)
    assert.equal(clears.clear3J, 0)
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runCli(["setting", "path"]) opens inline path inspector instantly without spawning dsh backend', async () => {
  const tmp = makeTempDir('dsh-setting-path-')
  const fakeHome = path.join(tmp, 'home')
  const repo = path.join(tmp, 'repo')
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true })
  fs.writeFileSync(path.join(repo, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: {} }))

  const mt = new MemoryTerminal(100, 30)
  try {
    const res = await runCli(['setting', 'path', '--dsh-bin', '/nonexistent/dsh-should-not-run'], {
      cwd: repo,
      env: {},
      homedir: fakeHome,
      terminal: mt,
      attachProcessHandlers: false,
    })
    assert.equal(res.earlyExit, false)
    assert.equal(res.backend, undefined, 'dsc setting path should not spawn dsh backend')
    assert.ok(res.settingApp)

    await wait(25)
    const plain = stripTerminalSequences(mt.peekWrites())
    assert.ok(plain.includes('dsc setting · Paths'), plain)
    assert.ok(plain.includes('settings.json'), plain)
    assert.ok(plain.includes('.agents/mcp_config.json'), plain)

    mt.emitInput('q')
    await res.done
    const clears = countClearSequences(mt.peekWrites())
    assert.equal(clears.clear2J, 0)
    assert.equal(clears.clear3J, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runCli(["setting", "path"]) follows language precedence and keeps temporary overrides ephemeral', async () => {
  const tmp = makeTempDir('dsh-setting-language-')
  const dshHome = path.join(tmp, 'dsh')
  const configDir = path.join(tmp, 'config')
  const repo = path.join(tmp, 'repo')
  fs.mkdirSync(dshHome, { recursive: true })
  fs.mkdirSync(configDir, { recursive: true })
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
  const settingsPath = path.join(configDir, 'settings.json')
  const writeSettings = (settings: Record<string, unknown>): void => {
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 })
  }
  const readSettings = (): Record<string, unknown> =>
    JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
  const writeDshPreference = (preference: string): void => {
    fs.writeFileSync(
      path.join(dshHome, 'cordis.patch.yml'),
      `- id: locale\n  config:\n    preference: ${preference}\n`,
    )
  }
  const baseEnv: NodeJS.ProcessEnv = {
    DSH_HOME: dshHome,
    DSH_CLI_CONFIG_DIR: configDir,
    LANG: 'en_US.UTF-8',
  }
  const renderPathSetting = async (opts: {
    env?: NodeJS.ProcessEnv
    args?: string[]
  }): Promise<string> => {
    const mt = new MemoryTerminal(120, 36)
    const res = await runCli(
      ['setting', 'path', '--dsh-bin', '/nonexistent/dsh-should-not-run', ...(opts.args ?? [])],
      {
        cwd: repo,
        env: opts.env ?? baseEnv,
        homedir: tmp,
        terminal: mt,
        attachProcessHandlers: false,
      },
    )
    await waitFor(
      () => stripTerminalSequences(mt.peekWrites()).includes('dsc setting ·'),
      3000,
      'setting path render',
    )
    const plain = stripTerminalSequences(mt.peekWrites())
    mt.emitInput('q')
    await res.done
    assert.equal(res.backend, undefined)
    return plain
  }

  try {
    writeSettings({ version: 1, language: 'auto' })

    let plain = await renderPathSetting({})
    assert.ok(plain.includes('dsc setting · Paths'), plain)
    assert.ok(plain.includes('1. DSH Core (Highest Priority)'), plain)
    assert.doesNotMatch(plain, /[\p{Script=Han}]/u)
    assert.deepEqual(readSettings(), { version: 1, language: 'auto' })

    writeDshPreference('zh')
    plain = await renderPathSetting({})
    assert.ok(plain.includes('dsc setting · 路径'), plain)
    assert.ok(plain.includes('1. DSH 核心（最高优先级）'), plain)
    assert.deepEqual(readSettings(), { version: 1, language: 'auto' }, 'Auto does not rewrite settings')

    writeSettings({ version: 1, language: 'en' })
    plain = await renderPathSetting({ env: { ...baseEnv, LANG: 'zh_CN.UTF-8' } })
    assert.ok(plain.includes('dsc setting · Paths'), plain)
    assert.ok(plain.includes('Settings File'), plain)

    writeSettings({ version: 1, language: 'auto' })
    plain = await renderPathSetting({ args: ['--language', 'chinese'] })
    assert.ok(plain.includes('dsc setting · 路径'), plain)
    assert.equal(readSettings().language, 'auto', '--language must not persist')

    plain = await renderPathSetting({
      env: { ...baseEnv, LANG: 'en_US.UTF-8', DSH_CLI_LANGUAGE: 'chinese' },
    })
    assert.ok(plain.includes('dsc setting · 路径'), plain)
    assert.equal(readSettings().language, 'auto', 'DSH_CLI_LANGUAGE must not persist')

    fs.rmSync(path.join(dshHome, 'cordis.patch.yml'))
    plain = await renderPathSetting({ env: { ...baseEnv, LANG: 'zh_CN.UTF-8' } })
    assert.ok(plain.includes('dsc setting · 路径'), plain)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('buildSettingPathEntries localizes labels, groups, and notes in both languages', () => {
  const params = {
    dshHome: '/h/.dsh',
    agentsHome: '/h/.agents',
    settingsPath: '/h/.dsh/config/dsh-cli/settings.json',
    settingsExists: false,
    legacyPrefsPath: '/h/.config/dsh-cli/prefs.json',
    legacyPrefsExists: true,
    profileManifestPath: '/h/.dsh/profiles/dsh-cli/package.json',
    profileManifestExists: true,
    globalPatchPath: '/h/.dsh/cordis.patch.yml',
    globalPatchExists: false,
    credentialsPath: '/h/.dsh/.credentials.yaml',
    credentialsExists: true,
    projectCandidates: [{ path: '/p/.dsh/cli.json', label: '.dsh/cli.json', exists: false }],
    activeProjectPath: null,
    mcpCandidates: [{ layer: 'project-agents' as const, filePath: '/p/.agents/mcp_config.json', exists: true }],
  }
  const entries = buildSettingPathEntries(params)
  assert.ok(entries.some((e) => e.label === '旧版偏好' && e.status === 'legacy'))
  assert.ok(entries.some((e) => e.group === '2. dsh-cli 用户设置'))
  assert.ok(entries.some((e) => e.label === 'project-agents' && e.status === 'active'))
  assert.ok(entries.some((e) => e.note === '当前只读回退中，下次保存自动迁移'))

  const en = buildSettingPathEntries(params, 'en')
  assert.ok(en.some((e) => e.label === 'Legacy Prefs' && e.status === 'legacy'))
  assert.ok(en.some((e) => e.group === '2. dsh-cli User Settings'))
  assert.ok(en.some((e) => e.group === '1. DSH Core (Highest Priority)' && e.label === 'Global Patch'))
  assert.ok(en.some((e) => e.note === 'Read-only fallback; migrates on next save'))
  assert.ok(en.some((e) => e.label === 'project-agents' && e.status === 'active'))
})

test('CustomProviderWizard editing preserves provider and model fields not managed by wizard (T1)', async () => {
  type MenuOptions = Parameters<WizardViewPort['showMenu']>[0]
  class StubView implements WizardViewPort {
    prompt: Parameters<WizardViewPort['showTextPrompt']>[0] | null = null
    menu: MenuOptions | null = null
    notices: string[] = []
    showTextPrompt(p: Parameters<WizardViewPort['showTextPrompt']>[0]): void {
      this.prompt = p
      this.menu = null
    }
    showMenu(o: MenuOptions): void {
      this.menu = o
      this.prompt = null
    }
    showStatic(): void {
      this.prompt = null
      this.menu = null
    }
    setNotice(_kind: 'error' | 'warning' | 'success' | 'info', text: string): void {
      this.notices.push(text)
    }
    clearNotice(): void {}
  }

  const existing = {
    displayName: 'My GW',
    api: 'openai-completions',
    baseURL: 'https://old.example.com/v1',
    apiKeyEnv: 'MY_GW_API_KEY',
    defaultContextWindow: 64000,
    defaultMaxTokens: 4096,
    defaultInput: ['text', 'image'],
    reasoning: 'high',
    compat: { supportsDeveloperRole: false },
    'x-extra-provider': { keep: true },
    models: [
      { id: 'm1', contextWindow: 32000, compat: { maxTokensField: 'max_tokens' }, reasoningEfforts: ['low'] },
      { id: 'm2', maxTokens: 2048, reasoningEfforts: ['high'], multimodal: true },
    ],
  } as unknown as SettingsProviderConfig

  const runWizard = async (
    engine: { discoverModels: (args: unknown) => Promise<{ models: Array<Record<string, unknown> & { id: string }> }> },
    manualCsv: string | null,
  ): Promise<SettingsProviderConfig> => {
    const view = new StubView()
    let persisted: SettingsProviderConfig | undefined
    const wizard = new CustomProviderWizard({
      engine: engine as never,
      locale: 'en',
      view,
      render: () => {},
      onCancelWizard: () => {},
      onCommitted: () => {},
      persistProvider: (_id, cfg) => {
        persisted = cfg
      },
    })
    wizard.start('my-gw', existing)
    assert.ok(view.menu, 'starts at protocol menu when editing')
    view.menu.onSelect(view.menu.items.find((i) => i.value === 'openai-completions')!)
    assert.ok(view.prompt, 'prompts baseURL')
    const baseUrlPrompt = view.prompt
    await baseUrlPrompt.onSubmit('https://new.example.com/v1')
    const apiKeyPrompt = view.prompt!
    await apiKeyPrompt.onSubmit('')
    await waitFor(() => view.menu !== null || view.prompt?.label === 'Models', 3000, 'models step')
    if (manualCsv !== null) {
      assert.ok(view.prompt, 'manual models prompt shown')
      await view.prompt.onSubmit(manualCsv)
      await waitFor(() => view.menu !== null, 3000, 'reasoning step after manual')
    } else {
      view.menu.onSelect(view.menu.items.find((i) => i.value === '__confirm__')!)
    }
    await waitFor(() => view.menu?.title.includes('Reasoning') === true, 3000, 'reasoning menu')
    view.menu.onSelect(view.menu.items.find((i) => i.value === 'standard')!)
    await waitFor(() => persisted !== undefined, 3000, 'persistProvider called')
    return persisted!
  }

  const discovered = await runWizard(
    {
      discoverModels: async () => ({
        models: [
          { id: 'm1', name: 'M1 New', contextWindow: 96000 },
          { id: 'm2', maxTokens: 8192, inputModalities: ['text', 'image'] },
        ],
      }),
    },
    null,
  )
  assert.equal(discovered.baseURL, 'https://new.example.com/v1')
  assert.equal(discovered.defaultContextWindow, 64000)
  assert.equal(discovered.defaultMaxTokens, 4096)
  assert.deepEqual(discovered.defaultInput, ['text', 'image'])
  assert.equal(discovered.reasoning, 'high')
  assert.deepEqual(discovered.compat, { supportsDeveloperRole: false })
  assert.deepEqual((discovered as Record<string, unknown>)['x-extra-provider'], { keep: true })
  const m1 = (JSON.parse(JSON.stringify(discovered.models)) as Array<Record<string, unknown>>).find((m) => m.id === 'm1')!
  assert.equal(m1.name, 'M1 New')
  assert.equal(m1.contextWindow, 96000)
  assert.deepEqual(m1.compat, { maxTokensField: 'max_tokens' })
  assert.deepEqual(m1.reasoningEfforts, ['low', 'medium', 'high'])
  const m2 = (JSON.parse(JSON.stringify(discovered.models)) as Array<Record<string, unknown>>).find((m) => m.id === 'm2')!
  assert.equal(m2.maxTokens, 8192)
  assert.equal(m2.multimodal, true)
  assert.equal(m2.input, undefined, 'preserved boolean switch must not be mixed with discovery input array')

  const manual = await runWizard(
    {
      discoverModels: async () => {
        throw new Error('gateway offline')
      },
    },
    'm1, m3',
  )
  assert.equal(manual.defaultMaxTokens, 4096)
  assert.deepEqual(manual.compat, { supportsDeveloperRole: false })
  const mm1 = (JSON.parse(JSON.stringify(manual.models)) as Array<Record<string, unknown>>).find((m) => m.id === 'm1')!
  assert.equal(mm1.contextWindow, 32000, 'manual re-entry of existing model keeps prior contextWindow')
  assert.deepEqual(mm1.compat, { maxTokensField: 'max_tokens' })
})

test('formatAccountStatusLabel distinguishes unknown/unread state from signed-out in both languages', () => {
  assert.equal(formatAccountStatusLabel(null), '状态未知')
  assert.equal(formatAccountStatusLabel(undefined), '状态未知')
  assert.equal(formatAccountStatusLabel({ status: 'signed-out', attempt: null, webServerReady: false }), '未登录')
  assert.equal(
    formatAccountStatusLabel({ status: 'credential-stored', attempt: null, webServerReady: true }),
    '已登录',
  )
  assert.equal(formatAccountStatusLabel(null, 'en'), 'Status unknown')
  assert.equal(formatAccountStatusLabel(undefined, 'en'), 'Status unknown')
  assert.equal(
    formatAccountStatusLabel({ status: 'signed-out', attempt: null, webServerReady: false }, 'en'),
    'Signed out',
  )
  assert.equal(
    formatAccountStatusLabel(
      {
        status: 'credential-stored',
        attempt: null,
        webServerReady: true,
        profile: { id: 'p1', name: 'Ada', contact: 'ada@example.com' },
      },
      'en',
    ),
    'Signed in (Ada · ada@example.com)',
  )
  assert.equal(
    formatAccountStatusLabel(
      {
        status: 'credential-stored',
        attempt: null,
        webServerReady: true,
        profile: { id: 'p1', name: 'Ada', contact: 'ada@example.com' },
      },
      'zh',
    ),
    '已登录（Ada · ada@example.com）',
  )
})

type SettingMenuOptions = Parameters<SettingScreenView['showMenu']>[0]

function captureSettingMenus(app: DshSettingApp): { current: () => SettingMenuOptions } {
  let latest: SettingMenuOptions | null = null
  const view = (app as unknown as { view: SettingScreenView }).view
  const orig = view.showMenu.bind(view)
  view.showMenu = (opts) => {
    latest = opts
    orig(opts)
  }
  return {
    current: () => {
      assert.ok(latest, 'expected a menu to be shown')
      return latest!
    },
  }
}

async function enterAuxiliaryMenu(
  app: DshSettingApp,
  mt: MemoryTerminal,
  menus: { current: () => SettingMenuOptions },
): Promise<void> {
  await app.start()
  await waitFor(() => menus.current().title === 'dsc setting · 默认设置', 2000, 'default-list menu')
  const items = menus.current().items
  const auxIdx = items.findIndex((i) => i.value === 'auxiliary')
  assert.ok(auxIdx >= 0, 'default-list contains auxiliary item')
  for (let i = 0; i < auxIdx; i += 1) {
    mt.emitInput('\x1b[B')
    await wait(15)
  }
  mt.emitInput('\r')
  await waitFor(() => menus.current().title.includes('辅助模型'), 2000, 'auxiliary-model menu')
}

test('DshSettingApp: default-list places Auxiliary Model after Agent Mode and submenu exposes no task items', async () => {
  const tmp = makeTempDir('dsh-setting-aux-menu-')
  const mt = new MemoryTerminal(120, 32)
  const engine = new MockEngine()
  const initResult = await engine.init()
  const { ctx } = makeSettingContext({ tmp, mt, engine, initResult, initialSection: 'default' })
  const app = new DshSettingApp(ctx)
  const menus = captureSettingMenus(app)

  try {
    await enterAuxiliaryMenu(app, mt, menus)
    const labels = menus.current().items.map((i) => i.label)
    assert.deepEqual(labels, [
      '（重置为默认）',
      '跟随主模型（primary）',
      '自动（DSH 辅助默认）',
      'mock-pro',
      'mock-lite',
    ])
    for (const forbidden of ['title', 'timeline', 'translation', 'autoReview', 'Session Title', 'Auto Review']) {
      assert.equal(labels.includes(forbidden), false, `must not expose subtask item ${forbidden}`)
    }

    mt.emitInput('\x1b')
    await waitFor(() => menus.current().title === 'dsc setting · 默认设置', 2000, 'back to default-list')
    assert.deepEqual(menus.current().items.map((i) => i.label), [
      '模型',
      '推理强度',
      '权限',
      '代理模式',
      '辅助模型',
    ])
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSettingApp: Auxiliary Model primary selection persists and preserves other auxiliary subkeys', async () => {
  const tmp = makeTempDir('dsh-setting-aux-primary-')
  const mt = new MemoryTerminal(120, 32)
  const engine = new MockEngine()
  const initResult = await engine.init()
  const initialSettings = {
    version: 1 as const,
    defaults: { model: 'keep-default-model' },
    auxiliary: {
      model: 'unlisted-old-model',
      title: 'keep-title-model',
      reasoningEffort: 'low',
      customAuxKey: { keep: true },
    } as AuxiliarySettings,
  }
  const { ctx, settingsPath } = makeSettingContext({
    tmp,
    mt,
    engine,
    initResult,
    initialSection: 'default',
    initialSettings,
  })
  const patches: Array<Partial<AuxiliarySettings>> = []
  const baseSave = ctx.onSaveAuxiliary
  ctx.onSaveAuxiliary = (patch) => {
    patches.push(patch)
    const next = baseSave(patch)
    return { ...next, defaults: { ...(next.defaults ?? {}), mode: 'sentinel-from-callback' } }
  }
  const app = new DshSettingApp(ctx)
  const menus = captureSettingMenus(app)

  try {
    await enterAuxiliaryMenu(app, mt, menus)
    mt.emitInput('\x1b[B')
    await wait(15)
    mt.emitInput('\r')
    await waitFor(
      () => stripTerminalSequences(mt.peekWrites()).includes('共享辅助模型已设为跟随主模型（primary）'),
      2000,
      'success notice for primary',
    )

    assert.deepEqual(patches, [{ model: 'primary' }])
    const onDisk = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    assert.deepEqual(onDisk.auxiliary, {
      model: 'primary',
      title: 'keep-title-model',
      reasoningEffort: 'low',
      customAuxKey: { keep: true },
    })
    assert.deepEqual(onDisk.defaults, { model: 'keep-default-model' })
    assert.equal(
      (app as unknown as { settings: DshCliSettings }).settings.defaults?.mode,
      'sentinel-from-callback',
      'this.settings updated from callback return value',
    )
    assert.equal(menus.current().title, 'dsc setting · 默认设置')
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSettingApp: Auxiliary Model auto and provider model selections call onSaveAuxiliary and persist', async () => {
  for (const scenario of [
    { itemValue: 'auto', patch: { model: 'auto' } as Partial<AuxiliarySettings>, stored: 'auto' },
    { itemValue: '1', patch: { model: 'mock-provider/mock-lite' } as Partial<AuxiliarySettings>, stored: 'mock-provider/mock-lite' },
  ]) {
    const tmp = makeTempDir('dsh-setting-aux-pick-')
    const mt = new MemoryTerminal(120, 32)
    const engine = new MockEngine()
    const initResult = await engine.init()
    const { ctx, settingsPath } = makeSettingContext({
      tmp,
      mt,
      engine,
      initResult,
      initialSection: 'default',
      initialSettings: { version: 1, auxiliary: { title: 'title-keep' } },
    })
    const patches: Array<Partial<AuxiliarySettings>> = []
    const baseSave = ctx.onSaveAuxiliary
    ctx.onSaveAuxiliary = (patch) => {
      patches.push(patch)
      return baseSave(patch)
    }
    const app = new DshSettingApp(ctx)
    const menus = captureSettingMenus(app)

    try {
      await enterAuxiliaryMenu(app, mt, menus)
      const target = menus.current().items.find((i) => i.value === scenario.itemValue)
      assert.ok(target, `item ${scenario.itemValue} exists`)
      menus.current().onSelect(target!)
      await waitFor(() => fs.existsSync(settingsPath), 2000, 'settings.json written')

      assert.deepEqual(patches, [scenario.patch])
      const onDisk = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { auxiliary?: Record<string, unknown> }
      assert.equal(onDisk.auxiliary?.model, scenario.stored)
      assert.equal(onDisk.auxiliary?.title, 'title-keep', 'title subkey preserved')
    } finally {
      await app.dispose()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }
})

test('DshSettingApp: Auxiliary Model Reset calls onResetAuxiliaryModel and removes model key only', async () => {
  const tmp = makeTempDir('dsh-setting-aux-reset-')
  const mt = new MemoryTerminal(120, 32)
  const engine = new MockEngine()
  const initResult = await engine.init()
  const { ctx, settingsPath } = makeSettingContext({
    tmp,
    mt,
    engine,
    initResult,
    initialSection: 'default',
    initialSettings: {
      version: 1,
      auxiliary: { model: 'mock-provider/mock-pro', title: 'title-still-here', customSub: 'keep' } as AuxiliarySettings,
    },
  })
  let resetCalls = 0
  const baseReset = ctx.onResetAuxiliaryModel
  ctx.onResetAuxiliaryModel = () => {
    resetCalls += 1
    return baseReset()
  }
  const app = new DshSettingApp(ctx)
  const menus = captureSettingMenus(app)

  try {
    await enterAuxiliaryMenu(app, mt, menus)
    menus.current().onSelect(menus.current().items[0]!)
    await waitFor(() => resetCalls === 1, 2000, 'reset callback called once')

    const onDisk = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { auxiliary?: Record<string, unknown> }
    assert.deepEqual(onDisk.auxiliary, { title: 'title-still-here', customSub: 'keep' })
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  const tmp2 = makeTempDir('dsh-setting-aux-reset-empty-')
  const mt2 = new MemoryTerminal(120, 32)
  const engine2 = new MockEngine()
  const initResult2 = await engine2.init()
  const second = makeSettingContext({
    tmp: tmp2,
    mt: mt2,
    engine: engine2,
    initResult: initResult2,
    initialSection: 'default',
    initialSettings: { version: 1, auxiliary: { model: 'only-model' } },
  })
  const app2 = new DshSettingApp(second.ctx)
  const menus2 = captureSettingMenus(app2)
  try {
    await enterAuxiliaryMenu(app2, mt2, menus2)
    menus2.current().onSelect(menus2.current().items[0]!)
    const onDisk = JSON.parse(fs.readFileSync(second.settingsPath, 'utf8')) as Record<string, unknown>
    assert.equal('auxiliary' in onDisk, false, 'empty auxiliary object omitted from settings.json')
  } finally {
    await app2.dispose()
    fs.rmSync(tmp2, { recursive: true, force: true })
  }
})
