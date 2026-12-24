/**
 * First-run Inline onboarding for DeepSeek OAuth account or custom model provider.
 *
 * Uses @earendil-works/pi-tui Normal Buffer (`clear2J=0, clear3J=0`) and returns a typed
 * outcome once the user finishes, or after cleanly cancelling and releasing the TTY.
 */

import {
  ProcessTerminal,
  truncateToWidth,
  TuiMainScreen,
  type SelectItem,
  type Terminal,
} from '@earendil-works/pi-tui'
import { openUrlInBrowser } from '../cli/browser-open.js'
import { upsertUserProvider } from '../cli/settings-store.js'
import type {
  AccountStateResult,
  ClientEngine,
  DshCliSettings,
  SettingsProviderConfig,
} from '../protocol/types.js'
import { semantic } from './theme.js'
import {
  CustomProviderWizard,
  formatAccountPhaseLabel,
  SettingScreenView,
  startAccountSignInFlow,
  type AccountSignInFlowHandle,
} from './setting-app.js'

export type OnboardingResult =
  | { outcome: 'deepseek-account' }
  | { outcome: 'custom-provider'; providerId: string; modelId: string }
  | { outcome: 'cancelled' }

export interface OnboardingOptions {
  engine: ClientEngine
  configDir?: string
  onUpsertProvider?: (
    providerId: string,
    config: SettingsProviderConfig,
  ) => Promise<DshCliSettings | void> | DshCliSettings | void
  openUrl?: (url: string) => Promise<boolean>
  terminal?: Terminal
  locale?: 'zh' | 'en'
  version?: string
}

type OnboardingView =
  | { kind: 'home' }
  | { kind: 'signin' }
  | { kind: 'login-failed'; reason: string }
  | { kind: 'custom-wizard' }

export class DshOnboardingApp {
  readonly tui: TuiMainScreen
  readonly done: Promise<OnboardingResult>

  private readonly view: SettingScreenView
  private readonly options: OnboardingOptions
  private readonly openUrl: (url: string) => Promise<boolean>
  private current: OnboardingView = { kind: 'home' }
  private signInState: AccountStateResult | null = null
  private activeSignInFlow: AccountSignInFlowHandle | null = null
  private activeWizard: CustomProviderWizard | null = null
  private started = false
  private disposed = false
  private finished = false
  private resolveDone!: (result: OnboardingResult) => void

  constructor(options: OnboardingOptions) {
    this.options = options
    this.openUrl = options.openUrl ?? openUrlInBrowser
    this.done = new Promise<OnboardingResult>((resolve) => {
      this.resolveDone = resolve
    })

    const terminal = options.terminal ?? new ProcessTerminal()
    this.tui = new TuiMainScreen(terminal)
    this.view = new SettingScreenView()
    this.view.setHandlers({
      onBack: () => this.handleBack(),
      onQuit: () => {
        void this.finish({ outcome: 'cancelled' })
      },
    })
    this.tui.addChild(this.view)
    this.tui.setFocus(this.view)
  }

  async start(): Promise<void> {
    if (this.started || this.disposed || this.finished) return
    this.started = true
    this.renderHome()
    this.tui.start()
    this.tui.requestRender()
  }

  async run(): Promise<OnboardingResult> {
    await this.start()
    try {
      return await this.done
    } finally {
      await this.dispose()
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.activeSignInFlow?.dispose()
    this.activeSignInFlow = null
    this.activeWizard?.dispose()
    this.activeWizard = null
    if (this.started) {
      this.tui.stop()
    }
  }

  private async finish(result: OnboardingResult): Promise<void> {
    if (this.finished) return
    this.finished = true
    const flow = this.activeSignInFlow
    this.activeSignInFlow = null
    this.activeWizard?.dispose()
    this.activeWizard = null
    if (flow) {
      await flow.cancel()
      flow.dispose()
    }
    await this.dispose()
    this.resolveDone(result)
  }

  private handleBack(): void {
    if (this.finished || this.disposed) return
    this.view.clearNotice()
    if (this.activeWizard) {
      this.activeWizard.back()
      return
    }
    if (this.current.kind === 'signin') {
      void this.finish({ outcome: 'cancelled' })
      return
    }
    if (this.current.kind === 'login-failed') {
      this.goHome()
      return
    }
    void this.finish({ outcome: 'cancelled' })
  }

  private goHome(): void {
    if (this.finished || this.disposed) return
    this.current = { kind: 'home' }
    this.view.clearNotice()
    this.renderHome()
  }

  private renderHome(): void {
    const items: SelectItem[] = [
      {
        value: 'deepseek-login',
        label: '登录 DeepSeek 账号',
        description: '推荐 · 通过 DeepSeek 官方 OAuth 授权登录，自动获取模型目录',
      },
      {
        value: 'custom-provider',
        label: '添加模型服务商',
        description: '配置自定义 API 网关（4 种协议 · 自动派生密钥引用 · 自动发现模型）',
      },
    ]
    this.view.showMenu({
      title: `dst 首次启动引导${this.options.version ? ` (v${this.options.version})` : ''}`,
      subtitle: '当前尚未配置可用模型服务，请选择一种方式完成初始化（也可 Esc 稍后配置）',
      items,
      maxVisible: 6,
      footerHint: '↑↓ 选择 · Enter 确认 · Esc / q / Ctrl+C 退出',
      onSelect: (item) => {
        this.view.clearNotice()
        if (item.value === 'deepseek-login') this.beginDeepSeekSignIn()
        else if (item.value === 'custom-provider') this.startCustomProviderWizard()
      },
    })
    if (!this.disposed) this.tui.requestRender()
  }

  private renderSignInProgress(state: AccountStateResult | null): void {
    if (this.disposed || this.finished) return
    const attempt = state?.attempt
    const phase = attempt?.phase
    const lines = [
      `当前阶段：${semantic.bold(formatAccountPhaseLabel(phase))}${phase ? semantic.muted(` (${phase})`) : ''}`,
      semantic.muted('阶段流转：initializing → waiting-browser → exchanging → committing → succeeded'),
    ]
    if (attempt?.authorizeUrl) {
      lines.push(`授权链接：${attempt.authorizeUrl}`)
      lines.push(semantic.muted('若浏览器未自动打开，请复制上方链接在浏览器中完成授权'))
    }
    if (attempt?.expiresAt) {
      lines.push(semantic.muted(`授权链接有效期至：${new Date(attempt.expiresAt).toLocaleTimeString()}`))
    }
    this.view.showStatic({
      title: 'dst 首次引导 · 登录 DeepSeek 账号',
      subtitle: '正在等待 OAuth 授权结果，进度将实时刷新',
      lines: lines.map((l) => truncateToWidth(l, Math.max(40, this.tui.terminal.columns || 80), '…')),
      footerHint: 'Esc / q / Ctrl+C 取消当前尝试并退出',
    })
    this.tui.requestRender()
  }

  private beginDeepSeekSignIn(): void {
    const engine = this.options.engine
    this.activeSignInFlow?.dispose()
    this.current = { kind: 'signin' }
    this.signInState = null
    this.renderSignInProgress(null)

    const flow = startAccountSignInFlow(engine, {
      openUrl: this.openUrl,
      ...(this.options.locale ? { locale: this.options.locale } : {}),
      onUpdate: (state) => {
        if (this.finished || this.disposed || this.activeSignInFlow !== flow) return
        this.signInState = state
        this.renderSignInProgress(state)
      },
    })
    this.activeSignInFlow = flow

    void flow.done
      .then(async (finalState) => {
        if (this.finished || this.disposed || this.activeSignInFlow !== flow) return
        this.activeSignInFlow = null
        const phase = finalState.attempt?.phase
        if (phase === 'succeeded') {
          await this.finish({ outcome: 'deepseek-account' })
          return
        }
        const reason =
          phase === 'cancelled'
            ? '本次登录已取消，可重试或返回首页'
            : phase === 'expired'
              ? '授权链接已过期，请重试或返回首页'
              : `登录失败：${finalState.attempt?.errorCode ?? '未知错误'}，可重试或返回首页`
        this.showLoginFailure(reason)
      })
      .catch((err: unknown) => {
        if (this.finished || this.disposed || this.activeSignInFlow !== flow) return
        this.activeSignInFlow = null
        this.showLoginFailure(`登录失败：${err instanceof Error ? err.message : String(err)}，可重试或返回首页`)
      })
  }

  private showLoginFailure(reason: string): void {
    if (this.finished || this.disposed) return
    this.current = { kind: 'login-failed', reason }
    const items: SelectItem[] = [
      { value: 'retry', label: '重试登录', description: '重新发起 DeepSeek OAuth 授权登录' },
      { value: 'home', label: '返回首页', description: '返回选择登录或添加自定义服务商' },
    ]
    this.view.setNotice('error', reason)
    this.view.showMenu({
      title: 'dst 首次引导 · DeepSeek 账号登录未完成',
      subtitle: reason,
      items,
      footerHint: '↑↓ 选择 · Enter 确认 · Esc 返回首页 · Ctrl+C 退出',
      onSelect: (item) => {
        this.view.clearNotice()
        if (item.value === 'retry') this.beginDeepSeekSignIn()
        else if (item.value === 'home') this.goHome()
      },
    })
    this.tui.requestRender()
  }

  private startCustomProviderWizard(): void {
    this.current = { kind: 'custom-wizard' }
    const wizard = new CustomProviderWizard({
      engine: this.options.engine,
      titlePrefix: 'dst 首次引导',
      view: this.view,
      render: () => {
        if (!this.disposed && !this.finished) this.tui.requestRender()
      },
      onCancelWizard: () => {
        this.activeWizard = null
        this.goHome()
      },
      onCommitted: async ({ providerId, modelId }) => {
        this.activeWizard = null
        await this.finish({ outcome: 'custom-provider', providerId, modelId })
      },
      persistProvider: async (providerId, config) => {
        if (this.options.onUpsertProvider) {
          return this.options.onUpsertProvider(providerId, config)
        }
        if (this.options.configDir) {
          return upsertUserProvider(this.options.configDir, providerId, config)
        }
        throw new Error('缺少 settings.json 持久化方式（需提供 onUpsertProvider 或 configDir）')
      },
    })
    this.activeWizard = wizard
    wizard.start()
  }
}

export async function runOnboarding(options: OnboardingOptions): Promise<OnboardingResult> {
  const app = new DshOnboardingApp(options)
  return app.run()
}
