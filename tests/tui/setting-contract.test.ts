import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { stripTerminalSequences, type SelectItem } from '@earendil-works/pi-tui'
import {
  formatAccountPhaseLabel as cliPhaseLabel,
  formatAccountStatusLabel as cliStatusLabel,
} from '../../dist/cli/i18n.js'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import type {
  AuxiliarySettings,
  DshCliSettings,
  SettingsDefaults,
  SettingsProviderConfig,
} from '../../dist/protocol/config-types.js'
import type {
  CredentialsSetResult,
} from '../../dist/protocol/types.js'
import * as flowModule from '../../dist/tui/account-signin-flow.js'
import * as wizardModule from '../../dist/tui/custom-provider-wizard.js'
import * as inlineModule from '../../dist/tui/inline-screen-view.js'
import {
  CustomProviderWizard,
  DshSettingApp,
  SettingScreenView,
  formatAccountPhaseLabel,
  formatAccountStatusLabel,
  startAccountSignInFlow,
  type AccountSignInFlowHandle,
  type CustomProviderWizardDraft,
  type CustomProviderWizardHooks,
  type NoticeKind,
  type TextInputPromptState,
  type WizardViewPort,
} from '../../dist/tui/setting-app.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

type SelectMenuOpts = {
  title: string
  subtitle?: string
  items: SelectItem[]
  onSelect: (item: SelectItem) => void
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond: () => boolean, timeoutMs = 2000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await wait(10)
  }
}

function viewPlain(view: { render: (width: number) => string[] }): string {
  return view.render(110).map((line) => stripTerminalSequences(line)).join('\n')
}

function captureMenus(app: DshSettingApp): {
  view: SettingScreenView
  current: () => SelectMenuOpts
  header: () => string
  select: (value: string) => void
} {
  let latest: SelectMenuOpts | null = null
  const view = (app as unknown as { view: SettingScreenView }).view
  const orig = view.showMenu.bind(view)
  view.showMenu = (opts) => {
    latest = opts
    orig(opts)
  }
  return {
    view,
    header: () => stripTerminalSequences(view.render(110)[0] ?? ''),
    current: () => {
      assert.ok(latest, 'expected a menu to have been shown')
      return latest
    },
    select: (value) => {
      assert.ok(latest, 'expected a menu before selecting')
      const item = latest.items.find((i) => i.value === value)
      assert.ok(item, `menu ${latest.title} should contain item ${value} (got ${latest.items.map((i) => i.value).join(',')})`)
      latest.onSelect(item)
    },
  }
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

const CUSTOM_PROVIDER: SettingsProviderConfig = {
  displayName: 'Custom X',
  api: 'openai-completions',
  baseURL: 'https://custom.example.com/v1',
  apiKeyEnv: 'CUSTOM_X_API_KEY',
  models: [{ id: 'cx-model' }],
}

function makeContext(opts: {
  tmp: string
  mt: MemoryTerminal
  engine?: MockEngine
  initialSection?: 'home' | 'provider' | 'default' | 'mcp' | 'path'
  locale?: 'zh' | 'en'
  overrides?: Partial<DshSettingAppContextShape>
}) {
  const settingsPath = path.join(opts.tmp, 'settings.json')
  const base = {
    version: '0.1.0',
    initialSection: opts.initialSection ?? ('provider' as const),
    locale: opts.locale ?? ('en' as const),
    settingsPath,
    homeDir: opts.tmp,
    settings: { version: 1 as const, providers: { 'custom-x': CUSTOM_PROVIDER } } as DshCliSettings,
    projectProviders: {},
    openUrl: async () => true,
    mcpServerSources: {},
    pathEntries: [],
    initResult: undefined as Awaited<ReturnType<MockEngine['init']>> | undefined,
    ...(opts.engine ? { engine: opts.engine } : {}),
    terminal: opts.mt,
    onSaveDefaults: (patch: SettingsDefaults) => ({
      ...({ version: 1 } as DshCliSettings),
      defaults: patch,
    }),
    onResetDefaults: () => ({ version: 1 }) as DshCliSettings,
    onSaveAuxiliary: () => ({ version: 1 }) as DshCliSettings,
    onResetAuxiliaryModel: () => ({ version: 1 }) as DshCliSettings,
    onUpsertProvider: (_id: string, cfg: SettingsProviderConfig) => ({
      version: 1 as const,
      providers: { 'custom-x': cfg },
    }),
    onRemoveProvider: () => ({ version: 1 }) as DshCliSettings,
    onRequestExit: () => {},
  }
  const merged = { ...base, ...opts.overrides }
  return merged
}

type DshSettingAppContextShape = ConstructorParameters<typeof DshSettingApp>[0]

function countClears(mt: MemoryTerminal): { clear2J: number; clear3J: number } {
  const raw = mt.peekWrites()
  return {
    clear2J: (raw.match(/\x1b\[2J/g) ?? []).length,
    clear3J: (raw.match(/\x1b\[3J/g) ?? []).length,
  }
}

test('setting-app compatibility facade re-exports every locked symbol and module source is decoupled', async () => {
  assert.equal(startAccountSignInFlow, flowModule.startAccountSignInFlow)
  assert.equal(formatAccountPhaseLabel, cliPhaseLabel)
  assert.equal(formatAccountStatusLabel, cliStatusLabel)
  assert.equal(SettingScreenView, inlineModule.SettingScreenView)
  assert.equal(CustomProviderWizard, wizardModule.CustomProviderWizard)

  // Type-level facade bindings must remain importable and assignable.
  const phase: string = formatAccountPhaseLabel('initializing', 'en')
  assert.equal(phase, 'Initializing authorization')
  type Handle = AccountSignInFlowHandle
  type Draft = CustomProviderWizardDraft
  type Hooks = CustomProviderWizardHooks
  type Port = WizardViewPort
  type Prompt = TextInputPromptState
  type Kind = NoticeKind
  const kind: Kind = 'info'
  assert.equal(kind, 'info')
  const handleTypeCheck = (_h: Handle | null): Handle | null => _h
  const draftCheck = (_d: Draft | undefined): Draft | undefined => _d
  const hooksCheck = (_h: Hooks | undefined): Hooks | undefined => _h
  const portCheck = (_p: Port | undefined): Port | undefined => _p
  const promptCheck = (_p: Prompt | undefined): Prompt | undefined => _p
  assert.equal(handleTypeCheck(null), null)
  assert.equal(draftCheck(undefined), undefined)
  assert.equal(hooksCheck(undefined), undefined)
  assert.equal(portCheck(undefined), undefined)
  assert.equal(promptCheck(undefined), undefined)

  for (const rel of ['src/tui/about-screen.ts', 'src/tui/onboarding.ts', 'src/tui/app.ts']) {
    const src = fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /from\s+['"]\.\/setting-app\.js['"]/, `${rel} must not import setting-app`)
  }
})

test('SettingScreenView: async and sync onSubmit rejections become visible error notices with zero unhandled rejection', async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (err: unknown) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  const view = new SettingScreenView('en')
  let renderRequests = 0
  view.setHandlers({ onBack: () => {}, onQuit: () => {}, onRequestRender: () => { renderRequests += 1 } })

  try {
    view.showTextPrompt({
      title: 'API Key',
      label: 'KEY_REF',
      value: 'typed-secret',
      onSubmit: async () => {
        throw new Error('async-credential-boom')
      },
      onCancel: () => {},
    })
    view.handleInput('\r')
    await waitFor(() => viewPlain(view).includes('async-credential-boom'), 1000, 'async rejection notice')
    const plain = viewPlain(view)
    assert.ok(plain.includes('[error]'), plain)
    assert.ok(plain.includes('API Key'), 'stays on the prompt view')
    assert.ok(plain.includes('typed-secret'), 'prompt value preserved')
    assert.ok(renderRequests >= 1, 'requested render after async error')

    view.showTextPrompt({
      title: 'Sync Prompt',
      label: 'SYNC_REF',
      value: 'abc',
      onSubmit: () => {
        throw new Error('sync-submit-boom')
      },
      onCancel: () => {},
    })
    view.handleInput('\r')
    await waitFor(() => viewPlain(view).includes('sync-submit-boom'), 1000, 'sync throw notice')
    await wait(20)
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('DshSettingApp: credential setCredential rejection keeps prompt view and shows visible error', async () => {
  const tmp = makeTempDir('dsc-cred-fail-')
  const mt = new MemoryTerminal(110, 32)
  const engine = new MockEngine()
  const initResult = await engine.init()
  engine.setCredential = async () => {
    throw new Error('credential-store-readonly')
  }
  const app = new DshSettingApp({
    ...makeContext({ tmp, mt, engine }),
    initResult,
    locale: 'en',
  })
  const menus = captureMenus(app)
  try {
    await app.start()
    menus.select('custom-x')
    await waitFor(() => menus.header().includes('custom-x'), 1000, 'provider detail menu')
    menus.select('set-key')
    await waitFor(() => menus.header().includes('API Key'), 1000, 'credential prompt header')

    for (const ch of 'sk-attempt-123') mt.emitInput(ch)
    mt.emitInput('\r')

    const view = menus.view
    await waitFor(() => viewPlain(view).includes('credential-store-readonly'), 2000, 'credential failure notice')
    const plain = viewPlain(view)
    assert.ok(plain.includes('[error]'), plain)
    assert.ok(plain.includes('API Key'), 'remains on credential input screen')
    assert.equal(plain.includes('[ok]'), false)

    mt.emitInput('\x1b')
    await waitFor(() => menus.header().includes('custom-x') && !menus.header().includes('API Key'), 1000, 'Esc returns to provider detail after failed save')
    assert.deepEqual(countClears(mt), { clear2J: 0, clear3J: 0 })
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DshSettingApp: all 5 default sub-screens and provider removal stay on current view when persistence throws', async () => {
  const scenarios: Array<{
    label: string
    initialSection: 'default' | 'provider'
    subItemValue: string | null
    selectItemValue: string
    overrideKey: keyof Pick<
      DshSettingAppContextShape,
      | 'onSaveDefaults'
      | 'onResetDefaults'
      | 'onSaveAuxiliary'
      | 'onResetAuxiliaryModel'
      | 'onRemoveProvider'
    >
    zh?: string
  }> = [
    { label: 'aux reset', initialSection: 'default', subItemValue: 'auxiliary', selectItemValue: '__reset__', overrideKey: 'onResetAuxiliaryModel' },
    { label: 'aux save', initialSection: 'default', subItemValue: 'auxiliary', selectItemValue: 'primary', overrideKey: 'onSaveAuxiliary' },
    { label: 'model reset', initialSection: 'default', subItemValue: 'model', selectItemValue: '__reset__', overrideKey: 'onResetDefaults' },
    { label: 'model save', initialSection: 'default', subItemValue: 'model', selectItemValue: '0', overrideKey: 'onSaveDefaults' },
    { label: 'effort reset', initialSection: 'default', subItemValue: 'effort', selectItemValue: '__reset__', overrideKey: 'onResetDefaults' },
    { label: 'effort save', initialSection: 'default', subItemValue: 'effort', selectItemValue: 'low', overrideKey: 'onSaveDefaults' },
    { label: 'permission reset', initialSection: 'default', subItemValue: 'permission', selectItemValue: '__reset__', overrideKey: 'onResetDefaults' },
    { label: 'permission save', initialSection: 'default', subItemValue: 'permission', selectItemValue: 'read-only', overrideKey: 'onSaveDefaults' },
    { label: 'mode reset', initialSection: 'default', subItemValue: 'mode', selectItemValue: '__reset__', overrideKey: 'onResetDefaults' },
    { label: 'mode save', initialSection: 'default', subItemValue: 'mode', selectItemValue: 'chat', overrideKey: 'onSaveDefaults' },
    { label: 'provider remove', initialSection: 'provider', subItemValue: 'custom-x', selectItemValue: 'remove', overrideKey: 'onRemoveProvider' },
  ]

  for (const sc of scenarios) {
    for (const locale of ['en', 'zh'] as const) {
      const tmp = makeTempDir('dsc-mut-fail-')
      const mt = new MemoryTerminal(120, 34)
      const engine = new MockEngine()
      const initResult = await engine.init()
      const boom = `persist-boom-${locale}`
      const throwing = () => {
        throw new Error(boom)
      }
      const ctx = makeContext({
        tmp,
        mt,
        engine,
        initialSection: sc.initialSection,
        locale,
        overrides: { [sc.overrideKey]: throwing },
      })
      const app = new DshSettingApp({ ...ctx, initResult })
      const menus = captureMenus(app)
      try {
        await app.start()
        if (sc.subItemValue !== null) {
          menus.select(sc.subItemValue)
        }
        const beforeSelectTitle = menus.current().title
        menus.select(sc.selectItemValue)
        await waitFor(() => viewPlain(menus.view).includes(boom), 2000, `${sc.label} (${locale}) error notice`)
        const plain = viewPlain(menus.view)
        assert.ok(plain.includes('[error]'), `${sc.label} shows error notice: ${plain}`)
        assert.equal(plain.includes('[ok]'), false, `${sc.label} must not show success notice`)
        assert.ok(plain.includes(beforeSelectTitle), `${sc.label} rendered header stays on current view`)

        // A single Esc goes back one level (proving failure did not pop the view).
        mt.emitInput('\x1b')
        if (sc.initialSection === 'default' && sc.subItemValue !== null) {
          await waitFor(() => menus.current().title === 'dsc setting · Defaults' || menus.current().title === 'dsc setting · 默认设置', 1000, 'Esc lands on default-list')
        } else {
          await waitFor(() => menus.current().title === 'dsc setting · Providers' || menus.current().title === 'dsc setting · 服务商', 1000, 'Esc lands on provider-list')
        }
      } finally {
        await app.dispose()
        fs.rmSync(tmp, { recursive: true, force: true })
      }
    }
  }
})

test('DshSettingApp: late credential resolution after Esc back or dispose never pops wrong view or mutates notice', async () => {
  for (const action of ['back', 'dispose'] as const) {
    for (const outcome of ['resolve', 'reject'] as const) {
      const tmp = makeTempDir('dsc-cred-late-')
      const mt = new MemoryTerminal(110, 32)
      const engine = new MockEngine()
      const initResult = await engine.init()
      let release!: (value: CredentialsSetResult) => void
      let fail!: (err: unknown) => void
      const pending = new Promise<CredentialsSetResult>((resolve, reject) => {
        release = resolve
        fail = reject
      })
      engine.setCredential = () => pending
      const app = new DshSettingApp({ ...makeContext({ tmp, mt, engine }), initResult, locale: 'en' })
      const menus = captureMenus(app)
      const view = menus.view
      const unhandled: unknown[] = []
      const onUnhandled = (err: unknown) => unhandled.push(err)
      process.on('unhandledRejection', onUnhandled)
      try {
        await app.start()
        menus.select('custom-x')
        menus.select('set-key')
        await waitFor(() => menus.header().includes('API Key'), 1000, 'credential prompt visible')
        for (const ch of 'late-secret') mt.emitInput(ch)
        mt.emitInput('\r')
        await wait(10)

        if (action === 'back') {
          mt.emitInput('\x1b')
          await waitFor(() => !menus.header().includes('API Key') && menus.header().includes('custom-x'), 1000, 'back on provider detail before settle')
          if (outcome === 'resolve') {
            release({ info: { ref: 'CUSTOM_X_API_KEY', configured: true, writable: true, source: 'file' } })
          } else {
            fail(new Error('late-reject-after-back'))
          }
          await wait(40)
          assert.ok(menus.current().title.includes('custom-x'), 'stays on provider-detail instead of popping to provider-list')
          assert.equal(viewPlain(view).includes('late-reject-after-back'), false)
          assert.equal(viewPlain(view).includes('Saved credential'), false)
        } else {
          await app.dispose()
          if (outcome === 'resolve') {
            release({ info: { ref: 'CUSTOM_X_API_KEY', configured: true, writable: true, source: 'file' } })
          } else {
            fail(new Error('late-reject-after-dispose'))
          }
          await wait(30)
          assert.equal(viewPlain(view).includes('Saved credential'), false)
        }
        await wait(20)
        assert.deepEqual(unhandled, [])
      } finally {
        await app.dispose()
        process.off('unhandledRejection', onUnhandled)
        fs.rmSync(tmp, { recursive: true, force: true })
      }
    }
  }
})

test('DshSettingApp: sign-in refreshProviders failure warning is preserved and never overwritten by success', async () => {
  for (const [locale, expectedWarn, forbiddenSuccess] of [
    ['en', 'Signed in, but failed to refresh model catalog: catalog-refresh-timeout', 'model catalog refreshed'],
    ['zh', '登录成功，但刷新模型目录失败：catalog-refresh-timeout', '模型目录已刷新'],
  ] as const) {
    const tmp = makeTempDir('dsc-signin-warn-')
    const mt = new MemoryTerminal(120, 34)
    const engine = new MockEngine({ signInMode: 'immediate', signInTerminalPhase: 'succeeded' })
    const initResult = await engine.init()
    engine.refreshProviders = async () => {
      throw new Error('catalog-refresh-timeout')
    }
    const app = new DshSettingApp({ ...makeContext({ tmp, mt, engine, locale }), initResult })
    const menus = captureMenus(app)
    try {
      await app.start()
      menus.select('__deepseek_account__')
      menus.select('account-login')
      await waitFor(() => viewPlain(menus.view).includes(expectedWarn), 2000, `${locale} refresh warning visible`)
      const plain = viewPlain(menus.view)
      assert.ok(plain.includes('[warn]'), plain)
      assert.ok(!plain.includes(`[ok]`), `success badge must not overwrite warning: ${plain}`)
      assert.ok(!plain.includes(forbiddenSuccess), `success text must not be present: ${plain}`)
      assert.equal(plain.includes('[error]'), false)
    } finally {
      await app.dispose()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }
})

test('DshSettingApp: backing out during post-sign-in refreshProviders prevents late notice and navigation clobber', async () => {
  const tmp = makeTempDir('dsc-signin-late-')
  const mt = new MemoryTerminal(120, 34)
  const engine = new MockEngine({ signInMode: 'immediate', signInTerminalPhase: 'succeeded' })
  const initResult = await engine.init()
  let releaseRefresh!: (res: Awaited<ReturnType<MockEngine['refreshProviders']>>) => void
  const gate = new Promise<Awaited<ReturnType<MockEngine['refreshProviders']>>>((resolve) => {
    releaseRefresh = resolve
  })
  engine.refreshProviders = () => gate
  const app = new DshSettingApp({ ...makeContext({ tmp, mt, engine }), initResult, locale: 'en' })
  const menus = captureMenus(app)
  try {
    await app.start()
    menus.select('__deepseek_account__')
    menus.select('account-login')
    await waitFor(() => viewPlain(menus.view).includes('dsc setting · DeepSeek account sign-in'), 2000, 'signin progress view')
    // Give flow.done handler time to set activeSignInFlow=null and enter refreshProviders await.
    await wait(30)
    mt.emitInput('\x1b')
    await wait(20)
    const titleAfterBack = menus.current().title
    const catalog = await MockEngine.prototype.refreshProviders.call(engine)
    releaseRefresh(catalog)
    await wait(40)
    assert.equal(menus.current().title, titleAfterBack)
    assert.equal(viewPlain(menus.view).includes('[ok]'), false)
    assert.equal(viewPlain(menus.view).includes('[warn]'), false)
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
