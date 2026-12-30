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
import { formatAccountPhaseLabel } from '../cli/i18n.js'
import { upsertUserProvider } from '../cli/settings-store.js'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import type { DshCliSettings, SettingsProviderConfig } from '../protocol/config-types.js'
import type {
  AccountStateResult,
  ClientEngine,
} from '../protocol/types.js'
import {
  startAccountSignInFlow,
  type AccountSignInFlowHandle,
} from './account-signin-flow.js'
import { CustomProviderWizard } from './custom-provider-wizard.js'
import { SettingScreenView } from './inline-screen-view.js'
import { createTuiCopy, type TuiCopy } from './tui-copy.js'
import { semantic } from './theme.js'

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
  locale?: UiLocale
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
  private readonly locale: UiLocale
  private readonly copy: TuiCopy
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
    this.locale = options.locale ?? detectTerminalLocale()
    this.copy = createTuiCopy(this.locale)
    this.openUrl = options.openUrl ?? openUrlInBrowser
    this.done = new Promise<OnboardingResult>((resolve) => {
      this.resolveDone = resolve
    })

    const terminal = options.terminal ?? new ProcessTerminal()
    this.tui = new TuiMainScreen(terminal)
    this.view = new SettingScreenView(this.locale)
    this.view.setHandlers({
      onBack: () => this.handleBack(),
      onQuit: () => {
        void this.finish({ outcome: 'cancelled' })
      },
      onRequestRender: () => {
        if (!this.disposed && !this.finished) this.tui.requestRender()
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
        label: this.copy('onboarding.homeLoginLabel'),
        description: this.copy('onboarding.homeLoginDesc'),
      },
      {
        value: 'custom-provider',
        label: this.copy('onboarding.homeCustomLabel'),
        description: this.copy('onboarding.homeCustomDesc'),
      },
    ]
    this.view.showMenu({
      title: `${this.copy('onboarding.homeTitle')}${this.options.version ? ` (v${this.options.version})` : ''}`,
      subtitle: this.copy('onboarding.homeSubtitle'),
      items,
      maxVisible: 6,
      footerHint: this.copy('onboarding.homeHint'),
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
      this.copy('onboarding.signInStage', {
        label: semantic.bold(formatAccountPhaseLabel(phase, this.locale)),
        phase: phase ? semantic.muted(` (${phase})`) : '',
      }),
      semantic.muted(this.copy('onboarding.signInFlowStages')),
    ]
    if (attempt?.authorizeUrl) {
      lines.push(this.copy('onboarding.signInLink', { url: attempt.authorizeUrl }))
      lines.push(semantic.muted(this.copy('onboarding.signInLinkHint')))
    }
    if (attempt?.expiresAt) {
      lines.push(semantic.muted(this.copy('onboarding.signInExpires', { time: new Date(attempt.expiresAt).toLocaleTimeString() })))
    }
    this.view.showStatic({
      title: this.copy('onboarding.signInTitle'),
      subtitle: this.copy('onboarding.signInSubtitle'),
      lines: lines.map((l) => truncateToWidth(l, Math.max(40, this.tui.terminal.columns || 80), '…')),
      footerHint: this.copy('onboarding.signInHint'),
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
      locale: this.locale,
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
            ? this.copy('onboarding.loginCancelled')
            : phase === 'expired'
              ? this.copy('onboarding.loginExpired')
              : this.copy('onboarding.loginFailedReason', {
                  reason: finalState.attempt?.errorCode ?? this.copy('onboarding.unknownError'),
                })
        this.showLoginFailure(reason)
      })
      .catch((err: unknown) => {
        if (this.finished || this.disposed || this.activeSignInFlow !== flow) return
        this.activeSignInFlow = null
        this.showLoginFailure(
          this.copy('onboarding.loginFailedReason', {
            reason: err instanceof Error ? err.message : String(err),
          }),
        )
      })
  }

  private showLoginFailure(reason: string): void {
    if (this.finished || this.disposed) return
    this.current = { kind: 'login-failed', reason }
    const items: SelectItem[] = [
      { value: 'retry', label: this.copy('onboarding.retryLabel'), description: this.copy('onboarding.retryDesc') },
      { value: 'home', label: this.copy('onboarding.backHomeLabel'), description: this.copy('onboarding.backHomeDesc') },
    ]
    this.view.setNotice('error', reason)
    this.view.showMenu({
      title: this.copy('onboarding.loginFailedTitle'),
      subtitle: reason,
      items,
      footerHint: this.copy('onboarding.loginFailedHint'),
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
      locale: this.locale,
      titlePrefix: this.copy('onboarding.wizardTitlePrefix'),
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
        throw new Error(this.copy('onboarding.missingPersistence'))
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
