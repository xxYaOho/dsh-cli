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
import { deriveProviderApiKeyEnv } from '../cli/settings-store.js'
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
import { selectListTheme, semantic } from './theme.js'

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

const DEFAULT_MODES = [
  { id: 'standard', label: 'standard', description: '默认完整编码套件（文件、终端、技能、Plan）' },
  { id: 'ptc', label: 'ptc', description: '标准能力 + 批量工具代码编排' },
  { id: 'chat', label: 'chat', description: '纯对话与联网搜索，不读写本地文件' },
  { id: 'minimal', label: 'minimal', description: '持久终端与读图基础套件' },
]

const DEFAULT_PERMISSIONS = [
  { value: 'read-only', label: 'read-only', description: '只读模式（写操作与命令需审批）' },
  { value: 'workspace-write', label: 'workspace-write', description: '工作区可写（越界与危险命令需审批）' },
  { value: 'auto', label: 'auto', description: '自动审校（由 auto-review 自动判断）' },
  { value: 'danger-full-access', label: 'danger-full-access', description: '完全权限（跳过审批，谨慎使用）' },
]

const REASONING_PRESETS: Array<{ value: string; label: string; description: string; efforts: PiAiThinkingLevel[] | false }> = [
  { value: 'standard', label: 'low, medium, high', description: '常规推理模型默认档位', efforts: ['low', 'medium', 'high'] },
  { value: 'extended', label: 'off, low, medium, high, max', description: '含关闭与最高档位', efforts: ['off', 'low', 'medium', 'high', 'max'] },
  { value: 'none', label: '禁用推理 (false)', description: '非推理模型，不展示 effort 选项', efforts: false },
]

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

export function formatAccountStatusLabel(state: AccountStateResult | null | undefined): string {
  if (!state) return '状态未知'
  if (state.status !== 'credential-stored') return '未登录'
  const name = state.profile?.name ?? ''
  const contact = state.profile?.contact ?? ''
  const detail = [name, contact].filter(Boolean).join(' · ')
  return detail ? `已登录（${detail}）` : '已登录'
}

export function formatAccountPhaseLabel(
  phase: AccountAttemptSnapshot['phase'] | undefined,
  locale: 'zh' | 'en' = 'zh',
): string {
  if (locale === 'en') {
    switch (phase) {
      case 'initializing':
        return 'Initializing authorization'
      case 'waiting-browser':
        return 'Waiting for browser authorization'
      case 'exchanging':
        return 'Exchanging tokens'
      case 'committing':
        return 'Saving credentials'
      case 'succeeded':
        return 'Signed in'
      case 'cancelled':
        return 'Cancelled'
      case 'expired':
        return 'Authorization expired'
      case 'failed':
        return 'Sign-in failed'
      default:
        return 'Preparing'
    }
  }
  switch (phase) {
    case 'initializing':
      return '初始化授权流程'
    case 'waiting-browser':
      return '等待浏览器授权'
    case 'exchanging':
      return '正在交换令牌'
    case 'committing':
      return '正在写入凭据'
    case 'succeeded':
      return '登录成功'
    case 'cancelled':
      return '已取消'
    case 'expired':
      return '登录已过期'
    case 'failed':
      return '登录失败'
    default:
      return '准备中'
  }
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

function formatCredentialBadge(info: CredentialDescribeItem | undefined, apiKeyEnv: string | undefined): string {
  if (!apiKeyEnv) return 'key: ambient'
  if (!info) return `key: ${apiKeyEnv}`
  if (!info.configured) return `key: missing (${apiKeyEnv})`
  if (info.source === 'file') {
    return info.masked ? `key: stored (${info.masked})` : `key: stored (${apiKeyEnv})`
  }
  return `key: ${info.source ?? 'env'} (${apiKeyEnv})`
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
  private list: SelectList | null = null
  private staticLines: string[] = []
  private headerTitle = 'dsc setting'
  private headerSubtitle = ''
  private footerHint = '↑↓ 选择 · Enter 确认 · Esc 返回 · q 退出'
  private notice: { kind: NoticeKind; text: string } | null = null
  private textPrompt: TextInputPromptState | null = null
  private onBackAction: (() => void) | null = null
  private onQuitAction: (() => void) | null = null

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
    this.footerHint = opts.footerHint ?? '↑↓ 选择 · Enter 确认 · Esc 返回 · q 退出'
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
    this.footerHint = opts.footerHint ?? 'Esc 返回 · q 退出'
  }

  showTextPrompt(prompt: TextInputPromptState): void {
    this.list = null
    this.staticLines = []
    this.headerTitle = prompt.title
    this.headerSubtitle = prompt.subtitle ?? ''
    this.textPrompt = { ...prompt }
    this.footerHint = prompt.allowEmpty
      ? 'Enter 提交（留空跳过） · Backspace 删除 · Esc 取消'
      : 'Enter 提交 · Backspace 删除 · Esc 取消'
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
          this.setNotice('error', `${prompt.label} 不能为空`)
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

const WIZARD_FOOTER_MENU = '↑↓ 选择 · Enter 确认 · Esc 返回上一步 · Ctrl+C 退出'

export class CustomProviderWizard {
  private draft: CustomProviderWizardDraft
  private step: WizardStep = 'id'
  private generation = 0
  private disposed = false
  private committing = false
  private baseProvider: SettingsProviderConfig | undefined
  private discovered: DiscoveredModelEntry[] = []
  private selectedIds = new Set<string>()

  constructor(private readonly hooks: CustomProviderWizardHooks, draft?: CustomProviderWizardDraft) {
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

  private title(suffix: string): string {
    return `${this.hooks.titlePrefix ?? 'dsc setting'} · Custom Provider (${this.draft.id || 'new'}) · ${suffix}`
  }

  private promptId(): void {
    this.step = 'id'
    this.hooks.view.showTextPrompt({
      title: `${this.hooks.titlePrefix ?? 'dsc setting'} · Add Custom API`,
      subtitle: '步骤 1/6：输入小写 Provider ID（小写字母/数字/连字符，如 my-gw）',
      label: 'Provider ID',
      value: this.draft.id,
      placeholder: 'my-gw',
      onSubmit: (id) => {
        if (!PROVIDER_ID_RE.test(id)) {
          this.hooks.view.setNotice('error', 'Provider ID 须以小写字母开头，仅含小写字母、数字和连字符')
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
      title: this.title('Protocol'),
      subtitle: `步骤 2/6：选择消息类型（Provider: ${this.draft.id}）`,
      items: PI_AI_PROTOCOL_OPTIONS.map((o) => ({
        value: o.id,
        label: o.label,
        description: o.id,
      })),
      preselectValue: this.draft.api,
      footerHint: WIZARD_FOOTER_MENU,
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
      title: this.title('Base URL'),
      subtitle: `步骤 3/6：输入网关地址（协议: ${this.draft.api}）`,
      label: 'Base URL',
      value: this.draft.baseURL,
      placeholder: 'https://api.example.com/v1',
      onSubmit: (url) => {
        if (!/^https?:\/\/\S+$/i.test(url)) {
          this.hooks.view.setNotice('error', 'Base URL 须以 http:// 或 https:// 开头')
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
      title: this.title('API Key'),
      subtitle: `步骤 4/6：输入 API Key（引用名 ${this.draft.apiKeyEnv}，仅存内存草稿，完成向导才写入凭据文件，可留空跳过）`,
      label: `${this.draft.apiKeyEnv} value`,
      value: this.draft.apiKey,
      placeholder: '留空跳过，直接 Enter',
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
      title: this.title('Models'),
      subtitle: `步骤 5/6：正在自动发现模型（${this.draft.baseURL}）…`,
      lines: [semantic.muted('正在拉取模型列表，请稍候…'), semantic.muted('Esc 返回上一步 · Ctrl+C 退出')],
      footerHint: WIZARD_FOOTER_MENU,
    })
    this.hooks.render()

    let failure: string | null = null
    let models: DiscoveredModelEntry[] = []
    if (!this.hooks.engine) {
      failure = '未连接模型服务'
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
        failure ? `模型自动发现失败：${failure}，请手动输入模型列表` : '网关未返回可用模型，请手动输入模型列表',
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
        label: `使用已选模型（已选 ${this.selectedIds.size}/${this.discovered.length} 个）`,
        description: this.selectedIds.size === this.discovered.length ? '一键采用全部发现的模型' : '采用当前勾选的模型',
      },
      ...this.discovered.map((m) => {
        const descParts = [
          m.name && m.name !== m.id ? m.name : '',
          m.contextWindow ? `ctx=${m.contextWindow}` : '',
        ].filter(Boolean)
        return {
          value: `model:${m.id}`,
          label: `${this.selectedIds.has(m.id) ? '[x]' : '[ ]'} ${m.id}`,
          description: descParts.join(' · ') || '点击切换勾选',
        }
      }),
      {
        value: '__manual__',
        label: '手动输入模型列表',
        description: '使用逗号分隔自定义模型 ID',
      },
    ]
    this.hooks.view.showMenu({
      title: this.title('Models'),
      subtitle: `步骤 5/6：已发现 ${this.discovered.length} 个模型，可全选/勾选或手动输入`,
      items,
      preselectValue,
      maxVisible: 12,
      footerHint: WIZARD_FOOTER_MENU,
      onSelect: (item) => {
        if (item.value === '__confirm__') {
          if (this.selectedIds.size === 0) {
            this.hooks.view.setNotice('error', '请至少勾选 1 个模型，或使用手动输入')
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
      title: this.title('Models'),
      subtitle: '步骤 5/6：输入模型 ID（多个用逗号分隔）',
      label: 'Models',
      value: prefill,
      placeholder: 'gpt-4o, deepseek-chat',
      allowEmpty: false,
      onSubmit: (csv) => {
        const ids = csv.split(',').map((s) => s.trim()).filter(Boolean)
        if (ids.length === 0) {
          this.hooks.view.setNotice('error', '至少需要填写 1 个模型 ID')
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
    this.hooks.view.showMenu({
      title: this.title('Reasoning'),
      subtitle: '步骤 6/6：选择模型推理强度配置（确认后保存服务商与凭据）',
      items: REASONING_PRESETS.map((p) => ({
        value: p.value,
        label: p.label,
        description: p.description,
      })),
      footerHint: WIZARD_FOOTER_MENU,
      onSelect: (item) => {
        const preset = REASONING_PRESETS.find((p) => p.value === item.value)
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
        this.hooks.view.setNotice('error', `保存凭据失败: ${(err as Error).message}`)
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
      this.hooks.view.setNotice('error', `保存服务商失败: ${(err as Error).message}`)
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
    this.openUrl = ctx.openUrl ?? openUrlInBrowser
    this.settings = structuredClone(ctx.settings)
    this.providers = (ctx.initResult?.providers ?? []).map((p) => structuredClone(p))
    this.mcpServers = (ctx.initResult?.mcpServers ?? []).map((s) => ({ ...s }))

    const terminal = ctx.terminal ?? new ProcessTerminal()
    this.tui = new TuiMainScreen(terminal)
    this.view = new SettingScreenView()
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
      this.accountState = await this.ctx.engine.accountState({ includeDetails: true })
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
        const providers = this.collectProviders()
        const defs = this.settings.defaults ?? {}
        const defSummary = [
          defs.provider && defs.model ? `${defs.provider}/${defs.model}` : defs.model ?? 'DSH default',
          defs.permission ?? 'workspace-write',
          defs.mode ?? 'standard',
        ].join(' · ')
        const items: SelectItem[] = [
          {
            value: 'provider',
            label: 'Providers',
            description: `DeepSeek 账号（${formatAccountStatusLabel(this.accountState)}）或自定义服务商`,
          },
          {
            value: 'default',
            label: 'Defaults',
            description: defSummary,
          },
          {
            value: 'mcp',
            label: 'MCP',
            description: `${this.mcpServers.length} 台服务 · 查看来源层状态与重启`,
          },
          {
            value: 'path',
            label: 'Paths',
            description: '查看 DSH / .agents / 项目配置路径与命中状态',
          },
          {
            value: 'exit',
            label: 'Exit',
            description: '退出设置',
          },
        ]
        this.view.showMenu({
          title: `dsc setting (v${this.ctx.version})`,
          subtitle: `配置文件: ${settingsDisplay}`,
          items,
          footerHint: '↑↓ 选择 · Enter 进入 · Esc / q 退出',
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
            label: 'DeepSeek 账号',
            description: formatAccountStatusLabel(this.accountState),
          },
          {
            value: '__add_custom__',
            label: '+ Add custom API',
            description: '添加自定义服务商（4 种显式协议 · 自动发现模型）',
          },
          ...providers.map((p): SelectItem => {
            const cred = p.apiKeyEnv ? this.credentialInfos.get(p.apiKeyEnv) : undefined
            const parts = [
              `[${p.source}]`,
              formatCredentialBadge(cred, p.apiKeyEnv),
              p.modelCount > 0 ? `${p.modelCount} models` : 'catalog',
            ]
            if (p.error) parts.push(`err: ${p.error}`)
            return {
              value: p.id,
              label: p.displayName !== p.id ? `${p.id} (${p.displayName})` : p.id,
              description: parts.join(' · '),
            }
          }),
        ]
        this.view.showMenu({
          title: 'dsc setting · Providers',
          subtitle: `配置写入 ${settingsDisplay} · 密钥写入 ~/.dsh/.credentials.yaml`,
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
        const statusLabel = formatAccountStatusLabel(this.accountState)
        const items: SelectItem[] = signedIn
          ? [
              {
                value: 'account-logout',
                label: '登出 DeepSeek 账号',
                description: '清除本地账号凭据并返回未登录状态',
              },
            ]
          : [
              {
                value: 'account-login',
                label: '登录 DeepSeek 账号',
                description: '通过浏览器 OAuth 授权登录，成功后自动刷新模型目录',
              },
            ]
        items.push({
          value: 'back',
          label: 'Back',
          description: '返回提供商列表',
        })
        this.view.showMenu({
          title: 'dsc setting · Providers · DeepSeek 账号',
          subtitle: `当前状态：${statusLabel}`,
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
            label: 'Set / replace API key',
            description: `写入 ~/.dsh/.credentials.yaml (${keyRef})`,
          },
        ]
        if (cred?.configured && cred.source === 'file') {
          items.push({
            value: 'clear-key',
            label: 'Clear stored API key',
            description: `移除 ~/.dsh/.credentials.yaml 中的 ${keyRef}，回退环境变量`,
          })
        }
        if (target.source === 'settings') {
          if (target.config?.baseURL || target.config?.api) {
            items.push({
              value: 'edit',
              label: 'Edit custom provider',
              description: `${target.config.api ?? 'openai-completions'} · ${target.config.baseURL ?? ''}`,
            })
          }
          items.push({
            value: 'remove',
            label: 'Remove provider',
            description: '从 settings.json 移除（不删除已存凭据）',
          })
        }
        items.push({
          value: 'back',
          label: 'Back',
          description: '返回提供商列表',
        })
        this.view.showMenu({
          title: `dsc setting · Providers · ${target.id}`,
          subtitle: `[${target.source}] · ${formatCredentialBadge(cred, keyRef)}`,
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
              this.view.setNotice('success', `已移除 provider "${target.id}"，下次启动 dsc 生效`)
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
            : defs.model ?? 'DSH default'
        const auxModel = this.settings.auxiliary?.model
        const auxDescription =
          auxModel === 'auto'
            ? 'Auto (DSH default)'
            : auxModel && typeof auxModel === 'object'
              ? `${auxModel.provider}/${auxModel.model}`
              : typeof auxModel === 'string' && auxModel.trim() && auxModel !== 'primary'
                ? auxModel
                : 'Follow main model (primary)'
        const items: SelectItem[] = [
          { value: 'model', label: 'Model', description: modelDisplay },
          { value: 'effort', label: 'Reasoning Effort', description: defs.effort ?? 'model default' },
          { value: 'permission', label: 'Permission', description: defs.permission ?? 'workspace-write (DSH default)' },
          { value: 'mode', label: 'Agent Mode', description: defs.mode ?? 'standard (DSH default)' },
          { value: 'auxiliary', label: 'Auxiliary Model', description: auxDescription },
        ]
        this.view.showMenu({
          title: 'dsc setting · Defaults',
          subtitle: `保存至 ${settingsDisplay}`,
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
          { value: '__reset__', label: '(Reset to default)', description: '仅移除共享辅助模型设置，保留其它辅助子项' },
          { value: 'primary', label: 'Follow main model (primary)', description: '辅助请求跟随当前会话主模型' },
          { value: 'auto', label: 'Auto (DSH auxiliary default)', description: '使用 DSH 默认候选顺序自动选择模型' },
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
              description: `${p.displayName ?? p.id}${isCurrent ? ' · current' : ''}`,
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
          title: 'dsc setting · Defaults · Auxiliary Model',
          subtitle: `保存至 ${settingsDisplay}`,
          items,
          preselectValue,
          onSelect: (item) => {
            if (item.value === '__reset__') {
              this.settings = this.ctx.onResetAuxiliaryModel()
              this.view.setNotice('success', '已重置共享辅助模型（保留其它辅助设置）')
            } else if (item.value === 'primary') {
              this.settings = this.ctx.onSaveAuxiliary({ model: 'primary' })
              this.view.setNotice('success', '共享辅助模型已设为 Follow main model (primary)')
            } else if (item.value === 'auto') {
              this.settings = this.ctx.onSaveAuxiliary({ model: 'auto' })
              this.view.setNotice('success', '共享辅助模型已设为 Auto (DSH auxiliary default)')
            } else {
              const pair = pairs[Number(item.value)]
              if (pair) {
                const target = `${pair.provider}/${pair.model}`
                this.settings = this.ctx.onSaveAuxiliary({ model: target })
                this.view.setNotice('success', `共享辅助模型已设为 ${target}`)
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
          { value: '__reset__', label: '(Reset to DSH default)', description: '移除默认模型覆盖' },
        ]
        for (const p of this.providers) {
          for (const m of p.models) {
            const idx = pairs.length
            pairs.push({ provider: p.id, model: m.id })
            const isCurrent = defs.provider === p.id && defs.model === m.id
            items.push({
              value: String(idx),
              label: m.id,
              description: `${p.displayName ?? p.id}${isCurrent ? ' · current' : ''}`,
            })
          }
        }
        const curIdx = pairs.findIndex((x) => x.provider === defs.provider && x.model === defs.model)
        this.view.showMenu({
          title: 'dsc setting · Defaults · Model',
          subtitle: '选择新会话默认模型',
          items,
          preselectValue: curIdx >= 0 ? String(curIdx) : undefined,
          onSelect: (item) => {
            if (item.value === '__reset__') {
              this.settings = this.ctx.onResetDefaults('provider')
              this.settings = this.ctx.onResetDefaults('model')
              this.view.setNotice('success', '已重置默认模型为 DSH default')
            } else {
              const pair = pairs[Number(item.value)]
              if (pair) {
                this.settings = this.ctx.onSaveDefaults({ provider: pair.provider, model: pair.model })
                this.view.setNotice('success', `默认模型已设为 ${pair.provider}/${pair.model}`)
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
          { value: '__reset__', label: '(Model default)', description: '使用模型自带默认推理强度' },
          ...(modelEfforts.length > 0
            ? modelEfforts.map((e) => ({ value: e.id, label: e.name, description: e.description ?? e.id }))
            : fallbackEfforts.map((e) => ({ value: e, label: e, description: e }))),
        ]
        this.view.showMenu({
          title: 'dsc setting · Defaults · Reasoning Effort',
          subtitle: '选择新会话默认推理强度',
          items,
          preselectValue: defs.effort,
          onSelect: (item) => {
            if (item.value === '__reset__') {
              this.settings = this.ctx.onResetDefaults('effort')
              this.view.setNotice('success', '已重置默认推理强度')
            } else {
              this.settings = this.ctx.onSaveDefaults({ effort: item.value })
              this.view.setNotice('success', `默认推理强度已设为 ${item.value}`)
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
          : DEFAULT_PERMISSIONS
        const items: SelectItem[] = [
          { value: '__reset__', label: '(DSH default)', description: '恢复 DSH 默认权限' },
          ...perms,
        ]
        this.view.showMenu({
          title: 'dsc setting · Defaults · Permission',
          subtitle: '选择新会话默认权限预设',
          items,
          preselectValue: defs.permission,
          onSelect: (item) => {
            if (item.value === '__reset__') {
              this.settings = this.ctx.onResetDefaults('permission')
              this.view.setNotice('success', '已重置默认权限预设')
            } else {
              this.settings = this.ctx.onSaveDefaults({ permission: item.value })
              this.view.setNotice('success', `默认权限已设为 ${item.value}`)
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
          : DEFAULT_MODES.map((m) => ({ value: m.id, label: m.label, description: m.description }))
        const items: SelectItem[] = [
          { value: '__reset__', label: '(standard)', description: '恢复标准模式' },
          ...modes,
        ]
        this.view.showMenu({
          title: 'dsc setting · Defaults · Agent Mode',
          subtitle: '选择新会话默认预设模式',
          items,
          preselectValue: defs.mode,
          onSelect: (item) => {
            if (item.value === '__reset__') {
              this.settings = this.ctx.onResetDefaults('mode')
              this.view.setNotice('success', '已重置默认模式为 standard')
            } else {
              this.settings = this.ctx.onSaveDefaults({ mode: item.value })
              this.view.setNotice('success', `默认模式已设为 ${item.value}`)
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
            title: 'dsc setting · MCP',
            subtitle: '优先级：DSH cordis.patch.yml > .dsh/mcp.json > .agents/mcp*.json > .mcp.json > ~/.agents/mcp*.json',
            lines: [semantic.muted('当前未发现任何 MCP 服务。可在项目 .dsh/mcp.json、.agents/mcp.json 或 ~/.agents/mcp.json 中配置。')],
            footerHint: 'Esc 返回 · q 退出',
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
          title: 'dsc setting · MCP',
          subtitle: '回车重启选中服务 · 同名服务始终以 DSH 原生配置优先',
          items,
          footerHint: '↑↓ 选择 · Enter 重启服务 · Esc 返回 · q 退出',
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
              ? semantic.success('[active]')
              : entry.status === 'found'
                ? semantic.info('[found] ')
                : entry.status === 'legacy'
                  ? semantic.warning('[legacy]')
                  : semantic.muted('[absent]')
          const displayPath = abbreviateHome(entry.path, this.ctx.homeDir)
          const noteSuffix = entry.note ? `  ${semantic.muted(entry.note)}` : ''
          lines.push(`  ${badge} ${entry.label}: ${displayPath}${noteSuffix}`)
        }
        this.view.showStatic({
          title: 'dsc setting · Paths',
          subtitle: '遵循优先级：DSH 规范 > .agents/ 通用目录 > dsh-cli 自建回退',
          lines,
          footerHint: this.stack.length > 1 ? 'Esc 返回 · q 退出' : 'Esc / q 退出',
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
      `当前阶段：${formatAccountPhaseLabel(attempt?.phase)}${attempt?.phase ? ` (${attempt.phase})` : ''}`,
    ]
    if (attempt?.authorizeUrl) {
      lines.push(`授权链接：${attempt.authorizeUrl}`)
      lines.push(semantic.muted('浏览器未自动打开时，请手动复制上方链接完成授权'))
    }
    if (attempt?.expiresAt) {
      lines.push(semantic.muted(`链接有效期至：${new Date(attempt.expiresAt).toLocaleTimeString()}`))
    }
    if (attempt?.errorCode) {
      lines.push(semantic.error(`错误码：${attempt.errorCode}`))
    }
    this.view.showStatic({
      title: 'dsc setting · DeepSeek 账号登录',
      subtitle: '登录成功后将自动刷新 deepseek-account 模型目录',
      lines,
      footerHint: 'Esc 取消登录并返回 · Ctrl+C 取消并退出',
    })
    this.tui.requestRender()
  }

  private beginDeepSeekSignIn(): void {
    const engine = this.ctx.engine
    if (!engine) {
      this.view.setNotice('error', '未连接 DSH 账号服务，无法登录（离线模式）')
      this.tui.requestRender()
      return
    }
    this.activeSignInFlow?.dispose()
    this.accountSignInState = null
    this.replaceTopView({ kind: 'provider-account-signin' })
    const flow = startAccountSignInFlow(engine, {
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
            this.view.setNotice('warning', `登录成功，但刷新模型目录失败：${(err as Error).message}`)
          }
          if (this.disposed) return
          this.replaceTopView({ kind: 'provider-account' })
          this.view.setNotice('success', 'DeepSeek 账号登录成功，模型目录已刷新')
          this.renderCurrentScreen()
          return
        }
        if (this.disposed) return
        this.replaceTopView({ kind: 'provider-account' })
        if (phase === 'cancelled') {
          this.view.setNotice('info', '已取消 DeepSeek 登录，可重新发起或返回')
        } else if (phase === 'expired') {
          this.view.setNotice('warning', 'DeepSeek 登录链接已过期，请重新登录')
        } else {
          this.view.setNotice('error', `DeepSeek 登录失败：${finalState.attempt?.errorCode ?? '未知错误'}`)
        }
        this.renderCurrentScreen()
      })
      .catch((err: unknown) => {
        if (this.disposed || this.activeSignInFlow !== flow) return
        this.activeSignInFlow = null
        this.replaceTopView({ kind: 'provider-account' })
        this.view.setNotice('error', `DeepSeek 登录失败：${(err as Error).message}`)
        this.renderCurrentScreen()
      })
  }

  private async handleAccountSignOut(): Promise<void> {
    if (!this.ctx.engine) {
      this.view.setNotice('error', '未连接 DSH 账号服务，无法登出（离线模式）')
      this.tui.requestRender()
      return
    }
    try {
      await this.ctx.engine.accountSignOut({})
      await this.refreshAccountState()
      if (this.disposed) return
      this.renderCurrentScreen()
      this.view.setNotice('success', '已登出 DeepSeek 账号')
      this.tui.requestRender()
    } catch (err) {
      if (this.disposed) return
      this.view.setNotice('error', `登出失败：${(err as Error).message}`)
      this.tui.requestRender()
    }
  }

  private startCustomProviderWizard(existingId?: string, existing?: SettingsProviderConfig): void {
    this.pushView({ kind: 'custom-wizard' })
    const wizard = new CustomProviderWizard({
      ...(this.ctx.engine ? { engine: this.ctx.engine } : {}),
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
        this.view.setNotice('success', `已保存自定义 provider "${result.providerId}"，下次启动 dsc 生效`)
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
        title: `dsc setting · ${providerId} · API Key`,
        subtitle: `写入 ~/.dsh/.credentials.yaml (${ref})，输入即时掩码且永不写入 settings.json`,
        label: ref,
        value: '',
        placeholder: '粘贴完整 API Key 后按 Enter',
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
      this.view.setNotice('error', '未连接 DSH 凭据服务，无法写入 ~/.dsh/.credentials.yaml')
      return
    }
    try {
      const res = await this.ctx.engine.setCredential({ ref, value: secret })
      this.credentialInfos.set(ref, res.info)
      this.view.setNotice('success', `已保存凭据 ${ref} 至 ~/.dsh/.credentials.yaml（即时生效）`)
    } catch (err) {
      this.view.setNotice('error', `保存凭据失败: ${(err as Error).message}`)
    }
  }

  private async handleClearCredential(ref: string): Promise<void> {
    if (!this.ctx.engine) {
      this.view.setNotice('error', '未连接 DSH 凭据服务，无法清除凭据')
      return
    }
    try {
      const res = await this.ctx.engine.setCredential({ ref, value: null })
      this.credentialInfos.set(ref, res.info)
      if (this.disposed) return
      this.view.setNotice('success', `已清除 ${ref} 的存储凭据（已回退环境变量）`)
      this.renderCurrentScreen()
    } catch (err) {
      if (this.disposed) return
      this.view.setNotice('error', `清除凭据失败: ${(err as Error).message}`)
      this.tui.requestRender()
    }
  }

  private async handleRestartMcp(name: string): Promise<void> {
    if (!this.ctx.engine) {
      this.view.setNotice('warning', '当前处于离线模式，无法重启 MCP 服务')
      this.tui.requestRender()
      return
    }
    this.view.setNotice('info', `正在重启 MCP "${name}"…`)
    this.tui.requestRender()
    try {
      const res = await this.ctx.engine.getMcpStatus({ restart: name })
      this.mcpServers = res.servers.map((s) => ({ ...s }))
      if (this.disposed) return
      const target = this.mcpServers.find((s) => s.name === name)
      this.view.setNotice(
        target?.status === 'failed' ? 'error' : 'success',
        `MCP "${name}" 当前状态: ${target?.status ?? 'unknown'}${target?.lastError ? ` (${target.lastError})` : ''}`,
      )
      this.renderCurrentScreen()
    } catch (err) {
      if (this.disposed) return
      this.view.setNotice('error', `重启 MCP "${name}" 失败: ${(err as Error).message}`)
      this.tui.requestRender()
    }
  }
}

export function buildSettingPathEntries(params: {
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
}): SettingPathEntry[] {
  const entries: SettingPathEntry[] = [
    {
      group: '1. DSH Core (Highest Priority)',
      label: 'DSH Home',
      path: params.dshHome,
      status: 'active',
    },
    {
      group: '1. DSH Core (Highest Priority)',
      label: 'Profile Manifest',
      path: params.profileManifestPath,
      status: params.profileManifestExists ? 'active' : 'absent',
    },
    {
      group: '1. DSH Core (Highest Priority)',
      label: 'Global Patch',
      path: params.globalPatchPath,
      status: params.globalPatchExists ? 'active' : 'absent',
      note: '全局 providers / MCP 始终优先',
    },
    {
      group: '1. DSH Core (Highest Priority)',
      label: 'Credentials',
      path: params.credentialsPath,
      status: params.credentialsExists ? 'active' : 'absent',
      note: '共享加密/0600 密钥存储',
    },
    {
      group: '2. dsh-cli User Settings',
      label: 'Settings File',
      path: params.settingsPath,
      status: params.settingsExists ? 'active' : 'absent',
      note: params.settingsExists ? '当前写入目标' : '首次保存时自动创建',
    },
  ]

  if (params.legacyPrefsPath && params.legacyPrefsExists) {
    entries.push({
      group: '2. dsh-cli User Settings',
      label: 'Legacy Prefs',
      path: params.legacyPrefsPath,
      status: 'legacy',
      note: params.settingsExists ? '已被新 settings.json 接管' : '当前只读回退中，下次保存自动迁移',
    })
  }

  for (const c of params.projectCandidates) {
    entries.push({
      group: '3. Project Config (.dsh > .agents > legacy)',
      label: c.label,
      path: c.path,
      status: c.exists ? (c.path === params.activeProjectPath ? 'active' : 'found') : 'absent',
    })
  }

  entries.push({
    group: '4. MCP Discovery (Merged by server name)',
    label: 'Agents Home',
    path: params.agentsHome,
    status: 'found',
    note: '共享 .agents 根目录 ($DSH_AGENTS_HOME)',
  })

  for (const c of params.mcpCandidates) {
    entries.push({
      group: '4. MCP Discovery (Merged by server name)',
      label: c.layer,
      path: c.filePath,
      status: c.exists ? 'active' : 'absent',
    })
  }

  return entries
}
