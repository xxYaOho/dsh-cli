/**
 * Standalone Inline TUI settings manager for `dsc setting [provider|default|mcp|path]`.
 *
 * Uses @earendil-works/pi-tui Normal Buffer (`clear2J=0, clear3J=0`) without starting a chat session.
 * All file writes go through injected actions (zero @deepseek-ai/* or bridge coupling).
 */

import {
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  ProcessTerminal,
  SelectList,
  truncateToWidth,
  TuiMainScreen,
  type Component,
  type Focusable,
  type SelectItem,
  type Terminal,
} from '@earendil-works/pi-tui'
import { openUrlInBrowser } from '../cli/browser-open.js'
import {
  formatAccountPhaseLabel,
  formatAccountStatusLabel,
} from '../cli/i18n.js'
import { deriveProviderApiKeyEnv } from '../cli/settings-store.js'
import type { UiLocale } from '../protocol/locale.js'
import {
  PI_AI_PROTOCOL_OPTIONS,
  type AccountAttemptSnapshot,
  type AccountStateResult,
  type AuxiliarySettings,
  type ClientEngine,
  type CredentialDescribeItem,
  type DiscoveredModelEntry,
  type DshCliSettings,
  type McpConfigLayer,
  type McpServerStatus,
  type PiAiThinkingLevel,
  type ProviderCatalogEntry,
  type RuntimeInitResult,
  type SettingSection,
  type SettingsDefaults,
  type SettingsModelEntry,
  type SettingsProviderConfig,
} from '../protocol/types.js'
import { createSettingCopy, type SettingCopy } from './setting-copy.js'
import { selectListTheme, semantic } from './theme.js'

export { formatAccountPhaseLabel, formatAccountStatusLabel }

export interface SettingPathEntry {
  group: string
  label: string
  path: string
  status: 'active' | 'found' | 'legacy' | 'absent'
  note?: string
}

export interface SettingAppContext {
  version: string
  initialSection: SettingSection
  locale?: UiLocale
  settingsPath: string
  homeDir?: string
  settings: DshCliSettings
  projectProviders: Record<string, SettingsProviderConfig>
  openUrl?: (url: string) => Promise<boolean>
  mcpServerSources: Record<string, { layer: McpConfigLayer; filePath: string }>
  pathEntries: readonly SettingPathEntry[]
  initResult?: RuntimeInitResult
  engine?: ClientEngine
  terminal?: Terminal
  onSaveDefaults: (patch: SettingsDefaults) => DshCliSettings
  onResetDefaults: (key: keyof SettingsDefaults) => DshCliSettings
  onSaveAuxiliary: (patch: Partial<AuxiliarySettings>) => DshCliSettings
  onResetAuxiliaryModel: () => DshCliSettings
  onUpsertProvider: (providerId: string, config: SettingsProviderConfig) => DshCliSettings
  onRemoveProvider: (providerId: string) => DshCliSettings
  onRequestExit?: () => Promise<void> | void
}

export type NoticeKind = 'info' | 'success' | 'warning' | 'error'

interface ProviderViewItem {
  id: string
  displayName: string
  source: 'settings' | 'project' | 'dsh'
  apiKeyEnv?: string
  config?: SettingsProviderConfig
  modelCount: number
  error?: string
}

export interface TextInputPromptState {
  title: string
  subtitle?: string
  label: string
  value: string
  placeholder?: string
  masked?: boolean
  allowEmpty?: boolean
  onSubmit: (value: string) => Promise<void> | void
  onCancel: () => void
}

const DEFAULT_KEY_ENV_BY_PROVIDER: Record<string, string> = {
  'deepseek-official': 'DEEPSEEK_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GEMINI_API_KEY',
  moonshotai: 'MOONSHOT_API_KEY',
  zai: 'ZAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  xai: 'XAI_API_KEY',
  groq: 'GROQ_API_KEY',
}

function defaultModes(copy: SettingCopy) {
  return [
    { id: 'standard', label: 'standard', description: copy('mode.standardDesc') },
    { id: 'ptc', label: 'ptc', description: copy('mode.ptcDesc') },
    { id: 'chat', label: 'chat', description: copy('mode.chatDesc') },
    { id: 'minimal', label: 'minimal', description: copy('mode.minimalDesc') },
  ]
}

function defaultPermissions(copy: SettingCopy) {
  return [
    { value: 'read-only', label: 'read-only', description: copy('permission.readOnlyDesc') },
    { value: 'workspace-write', label: 'workspace-write', description: copy('permission.workspaceWriteDesc') },
    { value: 'auto', label: 'auto', description: copy('permission.autoDesc') },
    { value: 'danger-full-access', label: 'danger-full-access', description: copy('permission.dangerDesc') },
  ]
}

function reasoningPresets(copy: SettingCopy): Array<{
  value: string
  label: string
  description: string
  efforts: PiAiThinkingLevel[] | false
}> {
  return [
    { value: 'standard', label: 'low, medium, high', description: copy('reasoning.standardDesc'), efforts: ['low', 'medium', 'high'] },
    { value: 'extended', label: 'off, low, medium, high, max', description: copy('reasoning.extendedDesc'), efforts: ['off', 'low', 'medium', 'high', 'max'] },
    { value: 'none', label: copy('reasoning.noneLabel'), description: copy('reasoning.noneDesc'), efforts: false },
  ]
}

const PROVIDER_ID_RE = /^[a-z][a-z0-9-]*$/
const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

function resolveInitialReasoningEfforts(existing: SettingsProviderConfig): PiAiThinkingLevel[] | false {
  const first = existing.models?.[0]
  if (first && typeof first !== 'string' && first.reasoningEfforts !== undefined) {
    return first.reasoningEfforts as PiAiThinkingLevel[] | false
  }
  return ['low', 'medium', 'high']
}

function abbreviateHome(fullPath: string, homeDir?: string): string {
  if (!homeDir) return fullPath
  if (fullPath === homeDir) return '~'
  if (fullPath.startsWith(`${homeDir}/`)) return `~/${fullPath.slice(homeDir.length + 1)}`
  return fullPath
}

function defaultEnvForProvider(providerId: string): string {
  return DEFAULT_KEY_ENV_BY_PROVIDER[providerId] ?? deriveProviderApiKeyEnv(providerId)
}

function isTerminalAccountPhase(phase: AccountAttemptSnapshot['phase']): boolean {
  return phase === 'succeeded' || phase === 'cancelled' || phase === 'expired' || phase === 'failed'
}

export interface AccountSignInFlowHandle {
  readonly done: Promise<AccountStateResult>
  cancel: () => Promise<AccountStateResult | null>
  dispose: () => void
}

/**
 * Subscribe to account.updated BEFORE calling accountSignIn, buffer pre-return events,
 * then reconcile strictly by the returned attempt.id (ignoring stale terminal events
 * from a previous attempt and converging immediately on an already-terminal snapshot).
 */
export function startAccountSignInFlow(
  engine: ClientEngine,
  options: {
    openUrl?: (url: string) => Promise<boolean>
    locale?: 'zh' | 'en'
    onUpdate?: (state: AccountStateResult) => void
  } = {},
): AccountSignInFlowHandle {
  const openUrl = options.openUrl ?? openUrlInBrowser
  let targetAttemptId: string | null = null
  const preReturnBuffer: AccountStateResult[] = []
  let lastRenderKey = ''
  let openedUrl: string | null = null
  let settled = false
  let disposed = false
  let unsubscribed = false
  let cancelRequested = false
  let resolveDone!: (state: AccountStateResult) => void
  let rejectDone!: (err: unknown) => void
  let markReturned!: () => void
  const returnedSignal = new Promise<void>((resolve) => {
    markReturned = resolve
  })

  const done = new Promise<AccountStateResult>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  void done.catch(() => {})

  const unsubscribe = engine.onEvent((event) => {
    if (event.kind !== 'account.updated') return
    const state = event.state
    if (disposed || settled) return
    if (targetAttemptId === null) {
      preReturnBuffer.push(state)
      return
    }
    applyState(state)
  })

  function cleanupSubscription(): void {
    if (unsubscribed) return
    unsubscribed = true
    unsubscribe()
  }

  function applyState(state: AccountStateResult): void {
    const attempt = state.attempt
    if (!attempt || attempt.id !== targetAttemptId || settled || disposed) return
    const renderKey = `${attempt.id}:${attempt.phase}:${attempt.authorizeUrl ?? ''}:${attempt.errorCode ?? ''}:${state.status}`
    if (renderKey !== lastRenderKey) {
      lastRenderKey = renderKey
      if (attempt.authorizeUrl && openedUrl !== attempt.authorizeUrl) {
        openedUrl = attempt.authorizeUrl
        void Promise.resolve(openUrl(attempt.authorizeUrl)).catch(() => false)
      }
      options.onUpdate?.(state)
    }
    if (isTerminalAccountPhase(attempt.phase)) {
      settled = true
      cleanupSubscription()
      resolveDone(state)
    }
  }

  void (async () => {
    let returned: AccountStateResult
    try {
      returned = await engine.accountSignIn(options.locale ? { locale: options.locale } : {})
    } catch (err) {
      settled = true
      disposed = true
      cleanupSubscription()
      markReturned()
      rejectDone(err)
      return
    }
    markReturned()
    if (disposed || settled) return
    targetAttemptId = returned.attempt?.id ?? null
    if (targetAttemptId === null) {
      settled = true
      cleanupSubscription()
      resolveDone(returned)
      return
    }
    for (const buffered of preReturnBuffer.splice(0)) {
      if (settled) break
      if (buffered.attempt?.id === targetAttemptId) applyState(buffered)
    }
    if (!settled) applyState(returned)
  })()

  async function cancelRpc(): Promise<AccountStateResult | null> {
    if (!targetAttemptId || settled) return null
    try {
      return await engine.accountCancelSignIn({ attemptId: targetAttemptId })
    } catch {
      return null
    }
  }

  return {
    done,
    async cancel() {
      cancelRequested = true
      if (!targetAttemptId) {
        void returnedSignal.then(() => {
          if (cancelRequested && !settled && targetAttemptId) void cancelRpc()
        })
        return null
      }
      if (settled) return null
      return cancelRpc()
    },
    dispose() {
      if (disposed) return
      disposed = true
      cleanupSubscription()
    },
  }
}

function formatCredentialBadge(
  info: CredentialDescribeItem | undefined,
  apiKeyEnv: string | undefined,
  copy: SettingCopy,
): string {
  if (!apiKeyEnv) return copy('credential.badgeAmbient')
  if (!info) return copy('credential.badgeRef', { ref: apiKeyEnv })
  if (!info.configured) return copy('credential.badgeMissing', { ref: apiKeyEnv })
  if (info.source === 'file') {
    return info.masked
      ? copy('credential.badgeStoredMasked', { masked: info.masked })
      : copy('credential.badgeStoredRef', { ref: apiKeyEnv })
  }
  return copy('credential.badgeSource', { source: info.source ?? 'env', ref: apiKeyEnv })
}

function formatLayerLabel(layer: McpConfigLayer | undefined): string {
  switch (layer) {
    case 'project-dsh':
      return '.dsh/mcp.json'
    case 'project-agents':
      return '.agents/mcp*'
    case 'project-root':
      return '.mcp.json'
    case 'user-agents':
      return '~/.agents/mcp*'
    default:
      return 'dsh'
  }
}

type ScreenView =
  | { kind: 'home' }
  | { kind: 'provider-list' }
  | { kind: 'provider-account' }
  | { kind: 'provider-account-signin' }
  | { kind: 'provider-detail'; providerId: string }
  | { kind: 'custom-wizard' }
  | { kind: 'default-list' }
  | { kind: 'default-model' }
  | { kind: 'auxiliary-model' }
  | { kind: 'default-effort' }
  | { kind: 'default-permission' }
  | { kind: 'default-mode' }
  | { kind: 'mcp-list' }
  | { kind: 'path-list' }
  | { kind: 'text-input'; prompt: TextInputPromptState }

export class SettingScreenView implements Component, Focusable {
  focused = false
  private readonly copy: SettingCopy
  private list: SelectList | null = null
  private staticLines: string[] = []
  private headerTitle = 'dsc setting'
  private headerSubtitle = ''
  private footerHint: string
  private notice: { kind: NoticeKind; text: string } | null = null
  private textPrompt: TextInputPromptState | null = null
  private onBackAction: (() => void) | null = null
  private onQuitAction: (() => void) | null = null

  constructor(copy: SettingCopy = createSettingCopy('zh')) {
    this.copy = copy
    this.footerHint = copy('hint.menuNav')
  }

  setHandlers(handlers: { onBack: () => void; onQuit: () => void }): void {
    this.onBackAction = handlers.onBack
    this.onQuitAction = handlers.onQuit
  }

  setNotice(kind: NoticeKind, text: string): void {
    this.notice = { kind, text }
  }

  clearNotice(): void {
    this.notice = null
  }

  showMenu(opts: {
    title: string
    subtitle?: string
    items: SelectItem[]
    preselectValue?: string
    maxVisible?: number
    footerHint?: string
    onSelect: (item: SelectItem) => void
  }): void {
    this.textPrompt = null
    this.staticLines = []
    this.headerTitle = opts.title
    this.headerSubtitle = opts.subtitle ?? ''
    this.footerHint = opts.footerHint ?? this.copy('hint.menuNav')
    const list = new SelectList(opts.items, opts.maxVisible ?? 10, selectListTheme)
    if (opts.preselectValue !== undefined) {
      const idx = opts.items.findIndex((item) => item.value === opts.preselectValue)
      if (idx >= 0) list.setSelectedIndex(idx)
    }
    list.onSelect = (item) => opts.onSelect(item)
    list.onCancel = () => this.onBackAction?.()
    this.list = list
  }

  showStatic(opts: {
    title: string
    subtitle?: string
    lines: string[]
    footerHint?: string
  }): void {
    this.textPrompt = null
    this.list = null
    this.headerTitle = opts.title
    this.headerSubtitle = opts.subtitle ?? ''
    this.staticLines = opts.lines
    this.footerHint = opts.footerHint ?? this.copy('hint.staticBack')
  }

  showTextPrompt(prompt: TextInputPromptState): void {
    this.list = null
    this.staticLines = []
    this.headerTitle = prompt.title
    this.headerSubtitle = prompt.subtitle ?? ''
    this.textPrompt = { ...prompt }
    this.footerHint = prompt.allowEmpty
      ? this.copy('hint.textPromptOptional')
      : this.copy('hint.textPrompt')
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return
    if (matchesKey(data, 'ctrl+c')) {
      this.onQuitAction?.()
      return
    }

    if (this.textPrompt) {
      const prompt = this.textPrompt
      if (matchesKey(data, 'escape')) {
        prompt.onCancel()
        return
      }
      if (matchesKey(data, 'enter')) {
        const trimmed = prompt.value.trim()
        if (!trimmed && !prompt.allowEmpty) {
          this.setNotice('error', this.copy('prompt.required', { label: prompt.label }))
          return
        }
        void Promise.resolve(prompt.onSubmit(trimmed))
        return
      }
      if (matchesKey(data, 'backspace')) {
        const chars = Array.from(prompt.value)
        chars.pop()
        prompt.value = chars.join('')
        return
      }
      if (matchesKey(data, 'ctrl+u')) {
        prompt.value = ''
        return
      }
      // Support bracketed paste and regular printable characters
      const pasted = data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~')
        ? data.slice(6, -6).replace(/[\r\n]+/g, '')
        : null
      if (pasted !== null) {
        prompt.value += pasted
        return
      }
      const printable = decodePrintableKey(data)
      if (printable !== undefined && printable.length > 0) {
        prompt.value += printable
        return
      }
      if (!data.startsWith('\x1b') && !/[\x00-\x1f\x7f]/.test(data)) {
        prompt.value += data
      }
      return
    }

    if (data === 'q' || data === 'Q') {
      this.onQuitAction?.()
      return
    }
    if (matchesKey(data, 'escape')) {
      this.onBackAction?.()
      return
    }
    if (this.list) {
      this.list.handleInput(data)
    }
  }

  invalidate(): void {
    this.list?.invalidate()
  }

  render(width: number): string[] {
    const w = Math.max(20, Math.floor(width))
    const rule = semantic.muted('─'.repeat(Math.min(w, 78)))
    const out: string[] = []
    out.push(truncateToWidth(semantic.accentBold(this.headerTitle), w, ''))
    if (this.headerSubtitle) {
      out.push(truncateToWidth(semantic.muted(this.headerSubtitle), w, ''))
    }
    out.push(rule)

    if (this.textPrompt) {
      const p = this.textPrompt
      const displayVal = p.masked
        ? '•'.repeat(Array.from(p.value).length)
        : p.value
      const shown = displayVal.length > 0
        ? `${displayVal}${semantic.accent('▏')}`
        : `${semantic.muted(p.placeholder ?? '')}${semantic.accent('▏')}`
      out.push(truncateToWidth(`${semantic.bold(p.label)}: ${shown}`, w, ''))
      out.push('')
    } else if (this.list) {
      out.push(...this.list.render(w))
    } else {
      for (const line of this.staticLines) {
        out.push(truncateToWidth(line, w, ''))
      }
    }

    if (this.notice) {
      out.push('')
      const styled =
        this.notice.kind === 'error'
          ? semantic.error(`[error] ${this.notice.text}`)
          : this.notice.kind === 'warning'
            ? semantic.warning(`[warn] ${this.notice.text}`)
            : this.notice.kind === 'success'
              ? semantic.success(`[ok] ${this.notice.text}`)
              : semantic.info(this.notice.text)
      out.push(truncateToWidth(styled, w, ''))
    }

    out.push(rule)
    out.push(truncateToWidth(semantic.muted(this.footerHint), w, ''))
    return out.map((line) => truncateToWidth(line, Math.max(1, Math.floor(width) || 1), ''))
  }
}

export interface WizardViewPort {
  showTextPrompt(prompt: TextInputPromptState): void
  showMenu(opts: {
    title: string
    subtitle?: string
    items: SelectItem[]
    preselectValue?: string
    maxVisible?: number
    footerHint?: string
    onSelect: (item: SelectItem) => void
  }): void
  showStatic(opts: { title: string; subtitle?: string; lines: string[]; footerHint?: string }): void
  setNotice(kind: NoticeKind, text: string): void
  clearNotice(): void
}

export interface CustomProviderWizardDraft {
  editing: boolean
  id: string
  displayName: string
  api: string
  baseURL: string
  apiKey: string
  apiKeyEnv: string
  models: SettingsModelEntry[]
  modelsCsv: string
  reasoningEfforts: PiAiThinkingLevel[] | false
}

type WizardStep =
  | 'id'
  | 'protocol'
  | 'baseUrl'
  | 'apiKey'
  | 'discovering'
  | 'models'
  | 'models-manual'
  | 'reasoning'

export interface CustomProviderWizardHooks {
  engine?: ClientEngine
  locale?: UiLocale
  titlePrefix?: string
  view: WizardViewPort
  render: () => void
  onCancelWizard: () => void
  onCommitted: (result: { providerId: string; modelId: string }) => Promise<void> | void
  persistProvider: (
    providerId: string,
    config: SettingsProviderConfig,
  ) => Promise<DshCliSettings | void> | DshCliSettings | void
}

export class CustomProviderWizard {
  private readonly copy: SettingCopy
  private draft: CustomProviderWizardDraft
  private step: WizardStep = 'id'
  private generation = 0
  private disposed = false
  private committing = false
  private baseProvider: SettingsProviderConfig | undefined
  private discovered: DiscoveredModelEntry[] = []
  private selectedIds = new Set<string>()

  constructor(private readonly hooks: CustomProviderWizardHooks, draft?: CustomProviderWizardDraft) {
    this.copy = createSettingCopy(hooks.locale ?? 'zh')
    this.draft = draft ?? {
      editing: false,
      id: '',
      displayName: '',
      api: 'openai-completions',
      baseURL: '',
      apiKey: '',
      apiKeyEnv: '',
      models: [],
      modelsCsv: '',
      reasoningEfforts: ['low', 'medium', 'high'],
    }
  }

  start(existingId?: string, existing?: SettingsProviderConfig): void {
    this.baseProvider = existing ? { ...existing } : undefined
    if (existingId !== undefined && existing) {
      this.draft = {
        editing: true,
        id: existingId,
        displayName: existing.displayName ?? existingId,
        api: existing.api ?? 'openai-completions',
        baseURL: existing.baseURL ?? '',
        apiKey: '',
        apiKeyEnv: deriveProviderApiKeyEnv(existingId),
        models: (existing.models ?? []).map((m) => (typeof m === 'string' ? { id: m } : { ...m })),
        modelsCsv: (existing.models ?? [])
          .map((m) => (typeof m === 'string' ? m : m.id))
          .join(', '),
        reasoningEfforts: resolveInitialReasoningEfforts(existing),
      }
      this.showProtocol()
      return
    }
    this.promptId()
  }

  dispose(): void {
    this.disposed = true
    this.generation += 1
  }

  back(): void {
    if (this.disposed) return
    this.hooks.view.clearNotice()
    switch (this.step) {
      case 'id':
        this.dispose()
        this.hooks.onCancelWizard()
        return
      case 'protocol':
        if (this.draft.editing) {
          this.dispose()
          this.hooks.onCancelWizard()
        } else {
          this.promptId()
        }
        return
      case 'baseUrl':
        this.showProtocol()
        return
      case 'apiKey':
        this.promptBaseUrl()
        return
      case 'discovering':
      case 'models':
      case 'models-manual':
        this.promptApiKey()
        return
      case 'reasoning':
        if (this.discovered.length > 0) this.showDiscoveredModels()
        else this.promptManualModels()
        return
    }
  }

  private title(suffixKey: 'wizard.suffixProtocol' | 'wizard.suffixBaseUrl' | 'wizard.suffixApiKey' | 'wizard.suffixModels' | 'wizard.suffixReasoning'): string {
    const id = this.draft.id || this.copy('wizard.newId')
    const title = this.copy('screen.wizardTitle', { id, suffix: this.copy(suffixKey) })
    return this.hooks.titlePrefix ? `${this.hooks.titlePrefix}${title.replace(/^dsc setting/, '')}` : title
  }

  private promptId(): void {
    this.step = 'id'
    const title = this.copy('screen.wizardAdd')
    this.hooks.view.showTextPrompt({
      title: this.hooks.titlePrefix ? `${this.hooks.titlePrefix}${title.replace(/^dsc setting/, '')}` : title,
      subtitle: this.copy('wizard.stepIdSubtitle'),
      label: 'Provider ID',
      value: this.draft.id,
      placeholder: 'my-gw',
      onSubmit: (id) => {
        if (!PROVIDER_ID_RE.test(id)) {
          this.hooks.view.setNotice('error', this.copy('wizard.idInvalid'))
          this.hooks.render()
          return
        }
        this.draft.id = id
        this.draft.apiKeyEnv = deriveProviderApiKeyEnv(id)
        this.hooks.view.clearNotice()
        this.showProtocol()
      },
      onCancel: () => this.back(),
    })
    this.hooks.render()
  }

  private showProtocol(): void {
    this.step = 'protocol'
    this.hooks.view.showMenu({
      title: this.title('wizard.suffixProtocol'),
      subtitle: this.copy('wizard.stepProtocolSubtitle', { provider: this.draft.id }),
      items: PI_AI_PROTOCOL_OPTIONS.map((o) => ({
        value: o.id,
        label: o.label,
        description: o.id,
      })),
      preselectValue: this.draft.api,
      footerHint: this.copy('hint.wizardMenu'),
      onSelect: (item) => {
        this.draft.api = item.value
        this.hooks.view.clearNotice()
        this.promptBaseUrl()
      },
    })
    this.hooks.render()
  }

  private promptBaseUrl(): void {
    this.step = 'baseUrl'
    this.hooks.view.showTextPrompt({
      title: this.title('wizard.suffixBaseUrl'),
      subtitle: this.copy('wizard.stepBaseUrlSubtitle', { api: this.draft.api }),
      label: 'Base URL',
      value: this.draft.baseURL,
      placeholder: 'https://api.example.com/v1',
      onSubmit: (url) => {
        if (!/^https?:\/\/\S+$/i.test(url)) {
          this.hooks.view.setNotice('error', this.copy('wizard.baseUrlInvalid'))
          this.hooks.render()
          return
        }
        this.draft.baseURL = url
        this.hooks.view.clearNotice()
        this.promptApiKey()
      },
      onCancel: () => this.back(),
    })
    this.hooks.render()
  }

  private promptApiKey(): void {
    this.step = 'apiKey'
    this.draft.apiKeyEnv = deriveProviderApiKeyEnv(this.draft.id)
    this.hooks.view.showTextPrompt({
      title: this.title('wizard.suffixApiKey'),
      subtitle: this.copy('wizard.stepApiKeySubtitle', { ref: this.draft.apiKeyEnv }),
      label: `${this.draft.apiKeyEnv} value`,
      value: this.draft.apiKey,
      placeholder: this.copy('wizard.apiKeyPlaceholder'),
      masked: true,
      allowEmpty: true,
      onSubmit: (secret) => {
        this.draft.apiKey = secret
        this.hooks.view.clearNotice()
        void this.discoverModels()
      },
      onCancel: () => this.back(),
    })
    this.hooks.render()
  }

  private async discoverModels(): Promise<void> {
    this.step = 'discovering'
    const token = ++this.generation
    this.hooks.view.showStatic({
      title: this.title('wizard.suffixModels'),
      subtitle: this.copy('wizard.stepDiscoveringSubtitle', { baseURL: this.draft.baseURL }),
      lines: [
        semantic.muted(this.copy('wizard.discoveringLine')),
        semantic.muted(this.copy('hint.discovering')),
      ],
      footerHint: this.copy('hint.wizardMenu'),
    })
    this.hooks.render()

    let failure: string | null = null
    let models: DiscoveredModelEntry[] = []
    if (!this.hooks.engine) {
      failure = this.copy('wizard.noModelService')
    } else {
      try {
        const res = await this.hooks.engine.discoverModels({
          api: this.draft.api,
          baseURL: this.draft.baseURL,
          ...(this.draft.apiKey ? { apiKey: this.draft.apiKey } : {}),
        })
        models = res.models ?? []
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err)
      }
    }

    if (this.disposed || token !== this.generation) return
    this.discovered = models
    this.selectedIds = new Set(models.map((m) => m.id))
    if (failure !== null || models.length === 0) {
      this.hooks.view.setNotice(
        'warning',
        failure
          ? this.copy('wizard.discoveryFailed', { failure })
          : this.copy('wizard.noModelsReturned'),
      )
      this.promptManualModels(false)
      return
    }
    this.showDiscoveredModels('__confirm__')
  }

  private showDiscoveredModels(preselectValue = '__confirm__'): void {
    this.step = 'models'
    const entriesById = new Map(this.discovered.map((m) => [m.id, m]))
    const items: SelectItem[] = [
      {
        value: '__confirm__',
        label: this.copy('wizard.confirmModelsLabel', {
          selected: this.selectedIds.size,
          total: this.discovered.length,
        }),
        description:
          this.selectedIds.size === this.discovered.length
            ? this.copy('wizard.confirmAllDesc')
            : this.copy('wizard.confirmSelectedDesc'),
      },
      ...this.discovered.map((m) => {
        const descParts = [
          m.name && m.name !== m.id ? m.name : '',
          m.contextWindow ? `ctx=${m.contextWindow}` : '',
        ].filter(Boolean)
        return {
          value: `model:${m.id}`,
          label: `${this.selectedIds.has(m.id) ? '[x]' : '[ ]'} ${m.id}`,
          description: descParts.join(' · ') || this.copy('wizard.modelToggleDesc'),
        }
      }),
      {
        value: '__manual__',
        label: this.copy('wizard.manualModelsLabel'),
        description: this.copy('wizard.manualModelsDesc'),
      },
    ]
    this.hooks.view.showMenu({
      title: this.title('wizard.suffixModels'),
      subtitle: this.copy('wizard.stepDiscoveredSubtitle', { count: this.discovered.length }),
      items,
      preselectValue,
      maxVisible: 12,
      footerHint: this.copy('hint.wizardMenu'),
      onSelect: (item) => {
        if (item.value === '__confirm__') {
          if (this.selectedIds.size === 0) {
            this.hooks.view.setNotice('error', this.copy('wizard.selectAtLeastOne'))
            this.hooks.render()
            return
          }
          this.draft.models = this.discovered
            .filter((m) => this.selectedIds.has(m.id))
            .map((m) => {
              const extra: SettingsModelEntry = { id: m.id }
              if (m.name !== undefined) extra.name = m.name
              if (m.contextWindow !== undefined) extra.contextWindow = m.contextWindow
              if (m.maxTokens !== undefined) extra.maxTokens = m.maxTokens
              if (m.inputModalities !== undefined) extra.input = m.inputModalities
              return extra
            })
          this.draft.modelsCsv = this.draft.models.map((m) => m.id).join(', ')
          this.hooks.view.clearNotice()
          this.showReasoning()
          return
        }
        if (item.value === '__manual__') {
          this.draft.modelsCsv = [...this.selectedIds].join(', ') || this.draft.modelsCsv
          this.promptManualModels(true)
          return
        }
        if (item.value.startsWith('model:')) {
          const id = item.value.slice('model:'.length)
          if (entriesById.has(id)) {
            if (this.selectedIds.has(id)) this.selectedIds.delete(id)
            else this.selectedIds.add(id)
          }
          this.showDiscoveredModels(item.value)
        }
      },
    })
    this.hooks.render()
  }

  private promptManualModels(clearNotice = true): void {
    this.step = 'models-manual'
    const prefill = this.draft.modelsCsv || this.draft.models.map((m) => m.id).join(', ') || [...this.selectedIds].join(', ')
    this.hooks.view.showTextPrompt({
      title: this.title('wizard.suffixModels'),
      subtitle: this.copy('wizard.stepManualSubtitle'),
      label: 'Models',
      value: prefill,
      placeholder: 'gpt-4o, deepseek-chat',
      allowEmpty: false,
      onSubmit: (csv) => {
        const ids = csv.split(',').map((s) => s.trim()).filter(Boolean)
        if (ids.length === 0) {
          this.hooks.view.setNotice('error', this.copy('wizard.atLeastOneModel'))
          this.hooks.render()
          return
        }
        const discoveredMap = new Map(this.discovered.map((m) => [m.id, m]))
        this.draft.models = ids.map((id) => {
          const found = discoveredMap.get(id)
          const entry: SettingsModelEntry = { id }
          if (found?.name !== undefined) entry.name = found.name
          if (found?.contextWindow !== undefined) entry.contextWindow = found.contextWindow
          if (found?.maxTokens !== undefined) entry.maxTokens = found.maxTokens
          if (found?.inputModalities !== undefined) entry.input = found.inputModalities
          return entry
        })
        this.draft.modelsCsv = ids.join(', ')
        this.hooks.view.clearNotice()
        this.showReasoning()
      },
      onCancel: () => this.back(),
    })
    if (clearNotice) this.hooks.view.clearNotice()
    this.hooks.render()
  }

  private showReasoning(): void {
    this.step = 'reasoning'
    const presets = reasoningPresets(this.copy)
    this.hooks.view.showMenu({
      title: this.title('wizard.suffixReasoning'),
      subtitle: this.copy('wizard.stepReasoningSubtitle'),
      items: presets.map((p) => ({
        value: p.value,
        label: p.label,
        description: p.description,
      })),
      footerHint: this.copy('hint.wizardMenu'),
      onSelect: (item) => {
        const preset = presets.find((p) => p.value === item.value)
        this.draft.reasoningEfforts = preset ? preset.efforts : ['low', 'medium', 'high']
        void this.commit()
      },
    })
    this.hooks.render()
  }

  private async commit(): Promise<void> {
    if (this.committing || this.disposed) return
    this.committing = true
    const apiKeyEnv = deriveProviderApiKeyEnv(this.draft.id)
    this.draft.apiKeyEnv = apiKeyEnv

    if (this.draft.apiKey && this.hooks.engine) {
      try {
        await this.hooks.engine.setCredential({ ref: apiKeyEnv, value: this.draft.apiKey })
      } catch (err) {
        this.committing = false
        this.hooks.view.setNotice(
          'error',
          this.copy('wizard.saveCredentialFailed', { message: (err as Error).message }),
        )
        this.hooks.render()
        return
      }
    }

    const prevModels = new Map<string, SettingsModelEntry>()
    for (const m of this.baseProvider?.models ?? []) {
      const entry = typeof m === 'string' ? { id: m } : m
      prevModels.set(entry.id, entry)
    }
    const providerConfig: SettingsProviderConfig = {
      ...this.baseProvider,
      displayName: this.draft.displayName || this.draft.id,
      api: this.draft.api,
      baseURL: this.draft.baseURL,
      apiKeyEnv,
      models: this.draft.models.map((m) => {
        const existing = prevModels.get(m.id)
        const merged: SettingsModelEntry = {
          ...existing,
          ...m,
          reasoningEfforts: this.draft.reasoningEfforts,
        }
        if (merged.multimodal !== undefined && merged.input !== undefined && m.multimodal === undefined) {
          // Preserve the existing boolean switch over discovery-supplied advanced input arrays.
          delete merged.input
        }
        return merged
      }),
    }

    try {
      await this.hooks.persistProvider(this.draft.id, providerConfig)
    } catch (err) {
      this.committing = false
      this.hooks.view.setNotice(
        'error',
        this.copy('wizard.saveProviderFailed', { message: (err as Error).message }),
      )
      this.hooks.render()
      return
    }

    const modelId = this.draft.models[0]?.id ?? ''
    this.dispose()
    await this.hooks.onCommitted({ providerId: this.draft.id, modelId })
  }
}

export class DshSettingApp {
  readonly tui: TuiMainScreen
  private readonly view: SettingScreenView
  private readonly ctx: SettingAppContext
  private readonly locale: UiLocale
  private readonly copy: SettingCopy
  private readonly openUrl: (url: string) => Promise<boolean>
  private settings: DshCliSettings
  private providers: ProviderCatalogEntry[]
  private accountState: AccountStateResult | null = null
  private accountSignInState: AccountStateResult | null = null
  private mcpServers: McpServerStatus[]
  private credentialInfos = new Map<string, CredentialDescribeItem>()
  private stack: ScreenView[] = []
  private activeWizard: CustomProviderWizard | null = null
  private activeSignInFlow: AccountSignInFlowHandle | null = null
  private started = false
  private disposed = false
  private exiting = false

  constructor(ctx: SettingAppContext) {
    this.ctx = ctx
    this.locale = ctx.locale ?? 'zh'
    this.copy = createSettingCopy(this.locale)
    this.openUrl = ctx.openUrl ?? openUrlInBrowser
    this.settings = structuredClone(ctx.settings)
    this.providers = (ctx.initResult?.providers ?? []).map((p) => structuredClone(p))
    this.mcpServers = (ctx.initResult?.mcpServers ?? []).map((s) => ({ ...s }))

    const terminal = ctx.terminal ?? new ProcessTerminal()
    this.tui = new TuiMainScreen(terminal)
    this.view = new SettingScreenView(this.copy)
    this.view.setHandlers({
      onBack: () => this.goBack(),
      onQuit: () => {
        void this.requestExit()
      },
    })

    this.tui.addChild(this.view)
    this.tui.setFocus(this.view)
  }

  async start(): Promise<void> {
    if (this.started || this.disposed) return
    this.started = true
    await this.refreshCredentials()
    await this.refreshAccountState()
    if (this.disposed) return
    this.openInitialSection(this.ctx.initialSection)
    this.tui.start()
    this.tui.requestRender()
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

  private async requestExit(): Promise<void> {
    if (this.exiting || this.disposed) return
    this.exiting = true
    const flow = this.activeSignInFlow
    this.activeSignInFlow = null
    if (flow) await flow.cancel()
    await this.dispose()
    await this.ctx.onRequestExit?.()
  }

  private openInitialSection(section: SettingSection): void {
    switch (section) {
      case 'provider':
        this.stack = [{ kind: 'provider-list' }]
        break
      case 'default':
        this.stack = [{ kind: 'default-list' }]
        break
      case 'mcp':
        this.stack = [{ kind: 'mcp-list' }]
        break
      case 'path':
        this.stack = [{ kind: 'path-list' }]
        break
      default:
        this.stack = [{ kind: 'home' }]
        break
    }
    this.renderCurrentScreen()
  }

  private pushView(next: ScreenView): void {
    this.stack.push(next)
    this.renderCurrentScreen()
  }

  private replaceTopView(next: ScreenView): void {
    if (this.stack.length === 0) this.stack.push(next)
    else this.stack[this.stack.length - 1] = next
    this.renderCurrentScreen()
  }

  private goBack(): void {
    if (this.disposed || this.exiting) return
    this.view.clearNotice()
    if (this.activeWizard) {
      this.activeWizard.back()
      return
    }
    const top = this.stack[this.stack.length - 1]
    if (top?.kind === 'provider-account-signin') {
      const flow = this.activeSignInFlow
      this.activeSignInFlow = null
      if (flow) void flow.cancel()
      this.replaceTopView({ kind: 'provider-account' })
      return
    }
    if (this.stack.length <= 1) {
      void this.requestExit()
      return
    }
    this.stack.pop()
    this.renderCurrentScreen()
  }

  private collectProviders(): ProviderViewItem[] {
    const map = new Map<string, ProviderViewItem>()
    for (const p of this.providers) {
      if (p.id === 'deepseek-account') continue
      map.set(p.id, {
        id: p.id,
        displayName: p.displayName ?? p.id,
        source: 'dsh',
        apiKeyEnv: defaultEnvForProvider(p.id),
        modelCount: p.models.length,
        ...(p.error ? { error: p.error } : {}),
      })
    }
    for (const [id, spec] of Object.entries(this.ctx.projectProviders)) {
      const existing = map.get(id)
      map.set(id, {
        id,
        displayName: spec.displayName ?? existing?.displayName ?? id,
        source: 'project',
        apiKeyEnv: spec.apiKeyEnv ?? existing?.apiKeyEnv ?? defaultEnvForProvider(id),
        config: spec,
        modelCount: existing?.modelCount ?? spec.models?.length ?? 0,
        ...(existing?.error ? { error: existing.error } : {}),
      })
    }
    for (const [id, spec] of Object.entries(this.settings.providers ?? {})) {
      const existing = map.get(id)
      map.set(id, {
        id,
        displayName: spec.displayName ?? existing?.displayName ?? id,
        source: 'settings',
        apiKeyEnv: spec.apiKeyEnv ?? existing?.apiKeyEnv ?? defaultEnvForProvider(id),
        config: spec,
        modelCount: existing?.modelCount ?? spec.models?.length ?? 0,
        ...(existing?.error ? { error: existing.error } : {}),
      })
    }
    return [...map.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  private async refreshAccountState(): Promise<void> {
    if (!this.ctx.engine) return
    try {
      this.accountState = await this.ctx.engine.accountState({ includeDetails: true, locale: this.locale })
    } catch {
      // Non-fatal: keep last known account status
    }
  }

  private async refreshCredentials(extraRefs: string[] = []): Promise<void> {
    if (!this.ctx.engine) return
    const refs = new Set<string>(extraRefs)
    for (const p of this.collectProviders()) {
      if (p.apiKeyEnv && ENV_VAR_RE.test(p.apiKeyEnv)) {
        refs.add(p.apiKeyEnv)
      }
    }
    if (refs.size === 0) return
    try {
      const res = await this.ctx.engine.describeCredentials({ refs: [...refs] })
      for (const [k, v] of Object.entries(res.items)) {
        this.credentialInfos.set(k, v)
      }
    } catch {
      // Non-fatal: UI still shows env var reference names
    }
  }

  private renderCurrentScreen(): void {
    if (this.disposed) return
    const top = this.stack[this.stack.length - 1] ?? { kind: 'home' as const }
    const settingsDisplay = abbreviateHome(this.ctx.settingsPath, this.ctx.homeDir)

    switch (top.kind) {
      case 'home': {
        const defs = this.settings.defaults ?? {}
        const defSummary = [
          defs.provider && defs.model
            ? `${defs.provider}/${defs.model}`
            : defs.model ?? this.copy('default.dshDefault'),
          defs.permission ?? 'workspace-write',
          defs.mode ?? 'standard',
        ].join(' · ')
        const items: SelectItem[] = [
          {
            value: 'provider',
            label: this.copy('home.providersLabel'),
            description: this.copy('home.providersDesc', {
              status: formatAccountStatusLabel(this.accountState, this.locale),
            }),
          },
          {
            value: 'default',
            label: this.copy('home.defaultsLabel'),
            description: defSummary,
          },
          {
            value: 'mcp',
            label: 'MCP',
            description: this.copy('home.mcpDesc', { count: this.mcpServers.length }),
          },
          {
            value: 'path',
            label: this.copy('home.pathsLabel'),
            description: this.copy('home.pathsDesc'),
          },
          {
            value: 'exit',
            label: this.copy('action.exit'),
            description: this.copy('home.exitDesc'),
          },
        ]
        this.view.showMenu({
          title: this.copy('screen.homeTitle', { version: this.ctx.version }),
          subtitle: this.copy('home.configPathSubtitle', { path: settingsDisplay }),
          items,
          footerHint: this.copy('hint.homeMenu'),
          onSelect: (item) => {
            this.view.clearNotice()
            if (item.value === 'exit') {
              void this.requestExit()
              return
            }
            if (item.value === 'provider') this.pushView({ kind: 'provider-list' })
            else if (item.value === 'default') this.pushView({ kind: 'default-list' })
            else if (item.value === 'mcp') this.pushView({ kind: 'mcp-list' })
            else if (item.value === 'path') this.pushView({ kind: 'path-list' })
          },
        })
        break
      }

      case 'provider-list': {
        const providers = this.collectProviders()
        const items: SelectItem[] = [
          {
            value: '__deepseek_account__',
            label: this.copy('account.deepseek'),
            description: formatAccountStatusLabel(this.accountState, this.locale),
          },
          {
            value: '__add_custom__',
            label: this.copy('provider.addCustomLabel'),
            description: this.copy('provider.addCustomDesc'),
          },
          ...providers.map((p): SelectItem => {
            const cred = p.apiKeyEnv ? this.credentialInfos.get(p.apiKeyEnv) : undefined
            const parts = [
              `[${p.source}]`,
              formatCredentialBadge(cred, p.apiKeyEnv, this.copy),
              p.modelCount > 0
                ? this.copy('provider.modelCount', { count: p.modelCount })
                : this.copy('provider.catalog'),
            ]
            if (p.error) parts.push(this.copy('provider.errorSuffix', { error: p.error }))
            return {
              value: p.id,
              label: p.displayName !== p.id ? `${p.id} (${p.displayName})` : p.id,
              description: parts.join(' · '),
            }
          }),
        ]
        this.view.showMenu({
          title: this.copy('screen.providers'),
          subtitle: this.copy('provider.configSubtitle', { path: settingsDisplay }),
          items,
          onSelect: (item) => {
            this.view.clearNotice()
            if (item.value === '__deepseek_account__') {
              this.pushView({ kind: 'provider-account' })
              return
            }
            if (item.value === '__add_custom__') {
              this.startCustomProviderWizard()
              return
            }
            this.pushView({ kind: 'provider-detail', providerId: item.value })
          },
        })
        break
      }

      case 'provider-account': {
        const signedIn = this.accountState?.status === 'credential-stored'
        const statusLabel = formatAccountStatusLabel(this.accountState, this.locale)
        const items: SelectItem[] = signedIn
          ? [
              {
                value: 'account-logout',
                label: this.copy('provider.accountLogoutLabel'),
                description: this.copy('provider.accountLogoutDesc'),
              },
            ]
          : [
              {
                value: 'account-login',
                label: this.copy('provider.accountLoginLabel'),
                description: this.copy('provider.accountLoginDesc'),
              },
            ]
        items.push({
          value: 'back',
          label: this.copy('action.back'),
          description: this.copy('provider.backDesc'),
        })
        this.view.showMenu({
          title: this.copy('screen.providerAccount'),
          subtitle: this.copy('provider.accountStatusSubtitle', { status: statusLabel }),
          items,
          onSelect: (item) => {
            this.view.clearNotice()
            if (item.value === 'back') {
              this.goBack()
              return
            }
            if (item.value === 'account-login') {
              this.beginDeepSeekSignIn()
              return
            }
            if (item.value === 'account-logout') {
              void this.handleAccountSignOut()
            }
          },
        })
        break
      }

      case 'provider-account-signin': {
        this.renderAccountSignInProgress(this.accountSignInState)
        break
      }

      case 'custom-wizard': {
        break
      }

      case 'provider-detail': {
        const target = this.collectProviders().find((p) => p.id === top.providerId)
        if (!target) {
          this.goBack()
          return
        }
        const keyRef = target.apiKeyEnv ?? defaultEnvForProvider(target.id)
        const cred = this.credentialInfos.get(keyRef)
        const items: SelectItem[] = [
          {
            value: 'set-key',
            label: this.copy('provider.detailSetKeyLabel'),
            description: this.copy('provider.detailSetKeyDesc', { ref: keyRef }),
          },
        ]
        if (cred?.configured && cred.source === 'file') {
          items.push({
            value: 'clear-key',
            label: this.copy('provider.detailClearKeyLabel'),
            description: this.copy('provider.detailClearKeyDesc', { ref: keyRef }),
          })
        }
        if (target.source === 'settings') {
          if (target.config?.baseURL || target.config?.api) {
            items.push({
              value: 'edit',
              label: this.copy('provider.detailEditLabel'),
              description: `${target.config.api ?? 'openai-completions'} · ${target.config.baseURL ?? ''}`,
            })
          }
          items.push({
            value: 'remove',
            label: this.copy('provider.detailRemoveLabel'),
            description: this.copy('provider.detailRemoveDesc'),
          })
        }
        items.push({
          value: 'back',
          label: this.copy('action.back'),
          description: this.copy('provider.backDesc'),
        })
        this.view.showMenu({
          title: this.copy('screen.providerDetail', { id: target.id }),
          subtitle: `[${target.source}] · ${formatCredentialBadge(cred, keyRef, this.copy)}`,
          items,
          onSelect: (item) => {
            this.view.clearNotice()
            if (item.value === 'back') {
              this.goBack()
              return
            }
            if (item.value === 'set-key') {
              this.promptCredentialSecret(keyRef, target.id)
              return
            }
            if (item.value === 'clear-key') {
              void this.handleClearCredential(keyRef)
              return
            }
            if (item.value === 'edit' && target.config) {
              this.startCustomProviderWizard(target.id, target.config)
              return
            }
            if (item.value === 'remove') {
              this.settings = this.ctx.onRemoveProvider(target.id)
              this.view.setNotice(
                'success',
                this.copy('provider.removedNotice', { id: target.id }),
              )
              this.stack.pop()
              this.renderCurrentScreen()
            }
          },
        })
        break
      }

      case 'default-list': {
        const defs = this.settings.defaults ?? {}
        const modelDisplay =
          defs.provider && defs.model
            ? `${defs.provider}/${defs.model}`
            : defs.model ?? this.copy('default.dshDefault')
        const auxModel = this.settings.auxiliary?.model
        const auxDescription =
          auxModel === 'auto'
            ? this.copy('default.auxAuto')
            : auxModel && typeof auxModel === 'object'
              ? `${auxModel.provider}/${auxModel.model}`
              : typeof auxModel === 'string' && auxModel.trim() && auxModel !== 'primary'
                ? auxModel
                : this.copy('default.auxPrimary')
        const items: SelectItem[] = [
          { value: 'model', label: this.copy('default.modelLabel'), description: modelDisplay },
          { value: 'effort', label: this.copy('default.effortLabel'), description: defs.effort ?? this.copy('default.modelDefault') },
          {
            value: 'permission',
            label: this.copy('default.permissionLabel'),
            description: defs.permission ?? this.copy('default.permissionDefault'),
          },
          {
            value: 'mode',
            label: this.copy('default.modeLabel'),
            description: defs.mode ?? this.copy('default.modeDefault'),
          },
          { value: 'auxiliary', label: this.copy('default.auxiliaryLabel'), description: auxDescription },
        ]
        this.view.showMenu({
          title: this.copy('screen.defaults'),
          subtitle: this.copy('default.savedSubtitle', { path: settingsDisplay }),
          items,
          onSelect: (item) => {
            this.view.clearNotice()
            if (item.value === 'model') this.pushView({ kind: 'default-model' })
            else if (item.value === 'effort') this.pushView({ kind: 'default-effort' })
            else if (item.value === 'permission') this.pushView({ kind: 'default-permission' })
            else if (item.value === 'mode') this.pushView({ kind: 'default-mode' })
            else if (item.value === 'auxiliary') this.pushView({ kind: 'auxiliary-model' })
          },
        })
        break
      }

      case 'auxiliary-model': {
        const auxModel = this.settings.auxiliary?.model
        const pairs: Array<{ provider: string; model: string }> = []
        const items: SelectItem[] = [
          { value: '__reset__', label: this.copy('aux.resetLabel'), description: this.copy('aux.resetDesc') },
          { value: 'primary', label: this.copy('aux.primaryLabel'), description: this.copy('aux.primaryDesc') },
          { value: 'auto', label: this.copy('aux.autoLabel'), description: this.copy('aux.autoDesc') },
        ]
        for (const p of this.providers) {
          for (const m of p.models) {
            const idx = pairs.length
            pairs.push({ provider: p.id, model: m.id })
            const isCurrent =
              (typeof auxModel === 'string' && auxModel === `${p.id}/${m.id}`) ||
              (auxModel !== undefined &&
                typeof auxModel === 'object' &&
                auxModel.provider === p.id &&
                auxModel.model === m.id)
            items.push({
              value: String(idx),
              label: m.id,
              description: `${p.displayName ?? p.id}${isCurrent ? this.copy('aux.current') : ''}`,
            })
          }
        }
        let preselectValue: string | undefined
        if (auxModel === 'primary' || auxModel === 'auto') {
          preselectValue = auxModel
        } else {
          const curIdx = pairs.findIndex(
            (x) =>
              auxModel === `${x.provider}/${x.model}` ||
              (auxModel !== undefined &&
                typeof auxModel === 'object' &&
                auxModel.provider === x.provider &&
                auxModel.model === x.model),
          )
          if (curIdx >= 0) preselectValue = String(curIdx)
        }
        this.view.showMenu({
          title: this.copy('screen.auxiliary'),
          subtitle: this.copy('default.savedSubtitle', { path: settingsDisplay }),
          items,
          preselectValue,
          onSelect: (item) => {
            if (item.value === '__reset__') {
              this.settings = this.ctx.onResetAuxiliaryModel()
              this.view.setNotice('success', this.copy('aux.resetNotice'))
            } else if (item.value === 'primary') {
              this.settings = this.ctx.onSaveAuxiliary({ model: 'primary' })
              this.view.setNotice('success', this.copy('aux.primaryNotice'))
            } else if (item.value === 'auto') {
              this.settings = this.ctx.onSaveAuxiliary({ model: 'auto' })
              this.view.setNotice('success', this.copy('aux.autoNotice'))
            } else {
              const pair = pairs[Number(item.value)]
              if (pair) {
                const target = `${pair.provider}/${pair.model}`
                this.settings = this.ctx.onSaveAuxiliary({ model: target })
                this.view.setNotice('success', this.copy('aux.setNotice', { target }))
              }
            }
            this.stack.pop()
            this.renderCurrentScreen()
          },
        })
        break
      }

      case 'default-model': {
        const defs = this.settings.defaults ?? {}
        const pairs: Array<{ provider: string; model: string }> = []
        const items: SelectItem[] = [
          { value: '__reset__', label: this.copy('model.resetLabel'), description: this.copy('model.resetDesc') },
        ]
        for (const p of this.providers) {
          for (const m of p.models) {
            const idx = pairs.length
            pairs.push({ provider: p.id, model: m.id })
            const isCurrent = defs.provider === p.id && defs.model === m.id
            items.push({
              value: String(idx),
              label: m.id,
              description: `${p.displayName ?? p.id}${isCurrent ? this.copy('aux.current') : ''}`,
            })
          }
        }
        const curIdx = pairs.findIndex((x) => x.provider === defs.provider && x.model === defs.model)
        this.view.showMenu({
          title: this.copy('screen.defaultModel'),
          subtitle: this.copy('model.subtitle'),
          items,
          preselectValue: curIdx >= 0 ? String(curIdx) : undefined,
          onSelect: (item) => {
            if (item.value === '__reset__') {
              this.settings = this.ctx.onResetDefaults('provider')
              this.settings = this.ctx.onResetDefaults('model')
              this.view.setNotice('success', this.copy('model.resetNotice'))
            } else {
              const pair = pairs[Number(item.value)]
              if (pair) {
                this.settings = this.ctx.onSaveDefaults({ provider: pair.provider, model: pair.model })
                this.view.setNotice(
                  'success',
                  this.copy('model.setNotice', { provider: pair.provider, model: pair.model }),
                )
              }
            }
            this.stack.pop()
            this.renderCurrentScreen()
          },
        })
        break
      }

      case 'default-effort': {
        const defs = this.settings.defaults ?? {}
        const matchedProvider = this.providers.find((p) => p.id === defs.provider)
        const matchedModel = matchedProvider?.models.find((m) => m.id === defs.model)
        const modelEfforts = matchedModel?.reasoning?.efforts ?? []
        const fallbackEfforts = ['off', 'low', 'medium', 'high', 'max']
        const items: SelectItem[] = [
          { value: '__reset__', label: this.copy('effort.resetLabel'), description: this.copy('effort.resetDesc') },
          ...(modelEfforts.length > 0
            ? modelEfforts.map((e) => ({ value: e.id, label: e.name, description: e.description ?? e.id }))
            : fallbackEfforts.map((e) => ({ value: e, label: e, description: e }))),
        ]
        this.view.showMenu({
          title: this.copy('screen.defaultEffort'),
          subtitle: this.copy('effort.subtitle'),
          items,
          preselectValue: defs.effort,
          onSelect: (item) => {
            if (item.value === '__reset__') {
              this.settings = this.ctx.onResetDefaults('effort')
              this.view.setNotice('success', this.copy('effort.resetNotice'))
            } else {
              this.settings = this.ctx.onSaveDefaults({ effort: item.value })
              this.view.setNotice('success', this.copy('effort.setNotice', { value: item.value }))
            }
            this.stack.pop()
            this.renderCurrentScreen()
          },
        })
        break
      }

      case 'default-permission': {
        const defs = this.settings.defaults ?? {}
        const catalog = this.ctx.initResult?.permissions ?? []
        const perms = catalog.length > 0
          ? catalog.map((p) => ({ value: p.name, label: p.label ?? p.name, description: p.description ?? p.name }))
          : defaultPermissions(this.copy)
        const items: SelectItem[] = [
          { value: '__reset__', label: this.copy('permission.resetLabel'), description: this.copy('permission.resetDesc') },
          ...perms,
        ]
        this.view.showMenu({
          title: this.copy('screen.defaultPermission'),
          subtitle: this.copy('permission.subtitle'),
          items,
          preselectValue: defs.permission,
          onSelect: (item) => {
            if (item.value === '__reset__') {
              this.settings = this.ctx.onResetDefaults('permission')
              this.view.setNotice('success', this.copy('permission.resetNotice'))
            } else {
              this.settings = this.ctx.onSaveDefaults({ permission: item.value })
              this.view.setNotice('success', this.copy('permission.setNotice', { value: item.value }))
            }
            this.stack.pop()
            this.renderCurrentScreen()
          },
        })
        break
      }

      case 'default-mode': {
        const defs = this.settings.defaults ?? {}
        const catalog = this.ctx.initResult?.modes ?? []
        const modes = catalog.length > 0
          ? catalog.map((m) => ({ value: m.id, label: m.id, description: `${m.name}${m.description ? ` · ${m.description}` : ''}` }))
          : defaultModes(this.copy).map((m) => ({ value: m.id, label: m.label, description: m.description }))
        const items: SelectItem[] = [
          { value: '__reset__', label: this.copy('mode.resetLabel'), description: this.copy('mode.resetDesc') },
          ...modes,
        ]
        this.view.showMenu({
          title: this.copy('screen.defaultMode'),
          subtitle: this.copy('mode.subtitle'),
          items,
          preselectValue: defs.mode,
          onSelect: (item) => {
            if (item.value === '__reset__') {
              this.settings = this.ctx.onResetDefaults('mode')
              this.view.setNotice('success', this.copy('mode.resetNotice'))
            } else {
              this.settings = this.ctx.onSaveDefaults({ mode: item.value })
              this.view.setNotice('success', this.copy('mode.setNotice', { value: item.value }))
            }
            this.stack.pop()
            this.renderCurrentScreen()
          },
        })
        break
      }

      case 'mcp-list': {
        if (this.mcpServers.length === 0) {
          this.view.showStatic({
            title: this.copy('screen.mcp'),
            subtitle: this.copy('mcp.subtitle'),
            lines: [semantic.muted(this.copy('mcp.emptyLine'))],
            footerHint: this.copy('hint.staticBack'),
          })
          break
        }
        const items: SelectItem[] = this.mcpServers.map((s) => {
          const src = this.ctx.mcpServerSources[s.name]
          const parts = [
            s.status,
            s.toolCount !== undefined ? `tools=${s.toolCount}` : 'tools=0',
            `source=${formatLayerLabel(src?.layer)}`,
          ]
          if (s.lastError) parts.push(`err=${s.lastError}`)
          return {
            value: s.name,
            label: s.name,
            description: parts.join(' · '),
          }
        })
        this.view.showMenu({
          title: this.copy('screen.mcp'),
          subtitle: this.copy('mcp.listSubtitle'),
          items,
          footerHint: this.copy('hint.mcpMenu'),
          onSelect: (item) => {
            void this.handleRestartMcp(item.value)
          },
        })
        break
      }

      case 'path-list': {
        const lines: string[] = []
        let lastGroup = ''
        for (const entry of this.ctx.pathEntries) {
          if (entry.group !== lastGroup) {
            if (lines.length > 0) lines.push('')
            lines.push(semantic.bold(entry.group))
            lastGroup = entry.group
          }
          const badge =
            entry.status === 'active'
              ? semantic.success(this.copy('path.badgeActive'))
              : entry.status === 'found'
                ? semantic.info(this.copy('path.badgeFound'))
                : entry.status === 'legacy'
                  ? semantic.warning(this.copy('path.badgeLegacy'))
                  : semantic.muted(this.copy('path.badgeAbsent'))
          const displayPath = abbreviateHome(entry.path, this.ctx.homeDir)
          const noteSuffix = entry.note ? `  ${semantic.muted(entry.note)}` : ''
          lines.push(`  ${badge} ${entry.label}: ${displayPath}${noteSuffix}`)
        }
        this.view.showStatic({
          title: this.copy('screen.paths'),
          subtitle: this.copy('path.subtitle'),
          lines,
          footerHint: this.stack.length > 1 ? this.copy('hint.staticBack') : this.copy('hint.quitOnly'),
        })
        break
      }

      case 'text-input': {
        this.view.showTextPrompt(top.prompt)
        break
      }
    }

    this.tui.requestRender()
  }

  private renderAccountSignInProgress(state: AccountStateResult | null): void {
    if (this.disposed) return
    const attempt = state?.attempt
    const lines = [
      this.copy('signIn.stage', {
        label: formatAccountPhaseLabel(attempt?.phase, this.locale),
        phase: attempt?.phase ? ` (${attempt.phase})` : '',
      }),
    ]
    if (attempt?.authorizeUrl) {
      lines.push(this.copy('signIn.link', { url: attempt.authorizeUrl }))
      lines.push(semantic.muted(this.copy('signIn.linkHint')))
    }
    if (attempt?.expiresAt) {
      lines.push(
        semantic.muted(
          this.copy('signIn.expires', { time: new Date(attempt.expiresAt).toLocaleTimeString() }),
        ),
      )
    }
    if (attempt?.errorCode) {
      lines.push(semantic.error(this.copy('signIn.errorCode', { code: attempt.errorCode })))
    }
    this.view.showStatic({
      title: this.copy('screen.signIn'),
      subtitle: this.copy('signIn.subtitle'),
      lines,
      footerHint: this.copy('hint.signInProgress'),
    })
    this.tui.requestRender()
  }

  private beginDeepSeekSignIn(): void {
    const engine = this.ctx.engine
    if (!engine) {
      this.view.setNotice('error', this.copy('signIn.offlineLogin'))
      this.tui.requestRender()
      return
    }
    this.activeSignInFlow?.dispose()
    this.accountSignInState = null
    this.replaceTopView({ kind: 'provider-account-signin' })
    const flow = startAccountSignInFlow(engine, {
      locale: this.locale,
      openUrl: this.openUrl,
      onUpdate: (state) => {
        if (this.disposed || this.activeSignInFlow !== flow) return
        this.accountSignInState = state
        this.renderAccountSignInProgress(state)
      },
    })
    this.activeSignInFlow = flow
    this.renderAccountSignInProgress(null)

    void flow.done
      .then(async (finalState) => {
        if (this.disposed || this.activeSignInFlow !== flow) return
        this.activeSignInFlow = null
        const phase = finalState.attempt?.phase
        await this.refreshAccountState()
        if (phase === 'succeeded') {
          try {
            const refreshed = await engine.refreshProviders()
            this.providers = refreshed.providers
          } catch (err) {
            this.view.setNotice(
              'warning',
              this.copy('signIn.refreshFailed', { message: (err as Error).message }),
            )
          }
          if (this.disposed) return
          this.replaceTopView({ kind: 'provider-account' })
          this.view.setNotice('success', this.copy('signIn.success'))
          this.renderCurrentScreen()
          return
        }
        if (this.disposed) return
        this.replaceTopView({ kind: 'provider-account' })
        if (phase === 'cancelled') {
          this.view.setNotice('info', this.copy('signIn.cancelled'))
        } else if (phase === 'expired') {
          this.view.setNotice('warning', this.copy('signIn.expired'))
        } else {
          this.view.setNotice(
            'error',
            this.copy('signIn.failed', {
              reason: finalState.attempt?.errorCode ?? this.copy('signIn.unknownError'),
            }),
          )
        }
        this.renderCurrentScreen()
      })
      .catch((err: unknown) => {
        if (this.disposed || this.activeSignInFlow !== flow) return
        this.activeSignInFlow = null
        this.replaceTopView({ kind: 'provider-account' })
        this.view.setNotice('error', this.copy('signIn.failed', { reason: (err as Error).message }))
        this.renderCurrentScreen()
      })
  }

  private async handleAccountSignOut(): Promise<void> {
    if (!this.ctx.engine) {
      this.view.setNotice('error', this.copy('signIn.offlineLogout'))
      this.tui.requestRender()
      return
    }
    try {
      await this.ctx.engine.accountSignOut({ locale: this.locale })
      await this.refreshAccountState()
      if (this.disposed) return
      this.renderCurrentScreen()
      this.view.setNotice('success', this.copy('signIn.logoutSuccess'))
      this.tui.requestRender()
    } catch (err) {
      if (this.disposed) return
      this.view.setNotice('error', this.copy('signIn.logoutFailed', { message: (err as Error).message }))
      this.tui.requestRender()
    }
  }

  private startCustomProviderWizard(existingId?: string, existing?: SettingsProviderConfig): void {
    this.pushView({ kind: 'custom-wizard' })
    const wizard = new CustomProviderWizard({
      ...(this.ctx.engine ? { engine: this.ctx.engine } : {}),
      locale: this.locale,
      view: this.view,
      render: () => {
        if (!this.disposed) this.tui.requestRender()
      },
      onCancelWizard: () => {
        this.activeWizard = null
        this.stack = this.stack.filter((s) => s.kind !== 'custom-wizard')
        if (this.stack.length === 0) this.stack = [{ kind: 'provider-list' }]
        this.renderCurrentScreen()
      },
      onCommitted: async (result) => {
        this.activeWizard = null
        await this.refreshCredentials([deriveProviderApiKeyEnv(result.providerId)])
        if (this.disposed) return
        this.stack = this.stack.filter((s) => s.kind !== 'custom-wizard')
        if (this.stack.length === 0) this.stack = [{ kind: 'provider-list' }]
        this.renderCurrentScreen()
        this.view.setNotice('success', this.copy('provider.savedNotice', { id: result.providerId }))
        this.tui.requestRender()
      },
      persistProvider: (providerId, config) => {
        this.settings = this.ctx.onUpsertProvider(providerId, config)
        return this.settings
      },
    })
    this.activeWizard = wizard
    wizard.start(existingId, existing)
  }

  private promptCredentialSecret(ref: string, providerId: string): void {
    this.pushView({
      kind: 'text-input',
      prompt: {
        title: this.copy('screen.credential', { provider: providerId }),
        subtitle: this.copy('credential.subtitle', { ref }),
        label: ref,
        value: '',
        placeholder: this.copy('credential.placeholder'),
        masked: true,
        onSubmit: async (secret) => {
          await this.saveCredentialValue(ref, secret)
          this.stack.pop()
          this.renderCurrentScreen()
        },
        onCancel: () => this.goBack(),
      },
    })
  }

  private async saveCredentialValue(ref: string, secret: string): Promise<void> {
    if (!this.ctx.engine) {
      this.view.setNotice('error', this.copy('credential.offlineWrite'))
      return
    }
    try {
      const res = await this.ctx.engine.setCredential({ ref, value: secret })
      this.credentialInfos.set(ref, res.info)
      this.view.setNotice('success', this.copy('credential.savedNotice', { ref }))
    } catch (err) {
      this.view.setNotice(
        'error',
        this.copy('credential.saveFailed', { message: (err as Error).message }),
      )
    }
  }

  private async handleClearCredential(ref: string): Promise<void> {
    if (!this.ctx.engine) {
      this.view.setNotice('error', this.copy('credential.offlineClear'))
      return
    }
    try {
      const res = await this.ctx.engine.setCredential({ ref, value: null })
      this.credentialInfos.set(ref, res.info)
      if (this.disposed) return
      this.view.setNotice('success', this.copy('credential.clearedNotice', { ref }))
      this.renderCurrentScreen()
    } catch (err) {
      if (this.disposed) return
      this.view.setNotice(
        'error',
        this.copy('credential.clearFailed', { message: (err as Error).message }),
      )
      this.tui.requestRender()
    }
  }

  private async handleRestartMcp(name: string): Promise<void> {
    if (!this.ctx.engine) {
      this.view.setNotice('warning', this.copy('mcp.offlineRestart'))
      this.tui.requestRender()
      return
    }
    this.view.setNotice('info', this.copy('mcp.restarting', { name }))
    this.tui.requestRender()
    try {
      const res = await this.ctx.engine.getMcpStatus({ restart: name })
      this.mcpServers = res.servers.map((s) => ({ ...s }))
      if (this.disposed) return
      const target = this.mcpServers.find((s) => s.name === name)
      this.view.setNotice(
        target?.status === 'failed' ? 'error' : 'success',
        this.copy('mcp.status', {
          name,
          status: target?.status ?? this.copy('mcp.unknownStatus'),
          error: target?.lastError ? ` (${target.lastError})` : '',
        }),
      )
      this.renderCurrentScreen()
    } catch (err) {
      if (this.disposed) return
      this.view.setNotice(
        'error',
        this.copy('mcp.restartFailed', { name, message: (err as Error).message }),
      )
      this.tui.requestRender()
    }
  }
}

export function buildSettingPathEntries(
  params: {
    dshHome: string
    agentsHome: string
    settingsPath: string
    settingsExists: boolean
    legacyPrefsPath?: string
    legacyPrefsExists?: boolean
    profileManifestPath: string
    profileManifestExists: boolean
    globalPatchPath: string
    globalPatchExists: boolean
    credentialsPath: string
    credentialsExists: boolean
    projectCandidates: Array<{ path: string; label: string; exists: boolean }>
    activeProjectPath: string | null
    mcpCandidates: Array<{ layer: McpConfigLayer; filePath: string; exists: boolean }>
  },
  locale: UiLocale = 'zh',
): SettingPathEntry[] {
  const copy = createSettingCopy(locale)
  const dshCore = copy('path.groupDshCore')
  const userSettings = copy('path.groupUserSettings')
  const projectConfig = copy('path.groupProject')
  const mcpDiscovery = copy('path.groupMcp')

  const entries: SettingPathEntry[] = [
    {
      group: dshCore,
      label: copy('path.labelDshHome'),
      path: params.dshHome,
      status: 'active',
    },
    {
      group: dshCore,
      label: copy('path.labelProfileManifest'),
      path: params.profileManifestPath,
      status: params.profileManifestExists ? 'active' : 'absent',
    },
    {
      group: dshCore,
      label: copy('path.labelGlobalPatch'),
      path: params.globalPatchPath,
      status: params.globalPatchExists ? 'active' : 'absent',
      note: copy('path.noteGlobalPatch'),
    },
    {
      group: dshCore,
      label: copy('path.labelCredentials'),
      path: params.credentialsPath,
      status: params.credentialsExists ? 'active' : 'absent',
      note: copy('path.noteCredentials'),
    },
    {
      group: userSettings,
      label: copy('path.labelSettingsFile'),
      path: params.settingsPath,
      status: params.settingsExists ? 'active' : 'absent',
      note: params.settingsExists
        ? copy('path.noteSettingsActive')
        : copy('path.noteSettingsAutoCreate'),
    },
  ]

  if (params.legacyPrefsPath && params.legacyPrefsExists) {
    entries.push({
      group: userSettings,
      label: copy('path.labelLegacyPrefs'),
      path: params.legacyPrefsPath,
      status: 'legacy',
      note: params.settingsExists
        ? copy('path.noteLegacyTakenOver')
        : copy('path.noteLegacyFallback'),
    })
  }

  for (const c of params.projectCandidates) {
    entries.push({
      group: projectConfig,
      label: c.label,
      path: c.path,
      status: c.exists ? (c.path === params.activeProjectPath ? 'active' : 'found') : 'absent',
    })
  }

  entries.push({
    group: mcpDiscovery,
    label: copy('path.labelAgentsHome'),
    path: params.agentsHome,
    status: 'found',
    note: copy('path.noteAgentsHome'),
  })

  for (const c of params.mcpCandidates) {
    entries.push({
      group: mcpDiscovery,
      label: c.layer,
      path: c.filePath,
      status: c.exists ? 'active' : 'absent',
    })
  }

  return entries
}
