/**
 * Standalone Inline TUI settings manager for `dst setting [provider|default|mcp|path]`.
 *
 * Uses @earendil-works/pi-tui Normal Buffer (`clear2J=0, clear3J=0`) without starting a chat session.
 * All file writes go through injected actions (zero @deepseek-ai/* or bridge coupling).
 */

import {
  decodePrintableKey,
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
import {
  PI_AI_PROTOCOLS,
  type ClientEngine,
  type CredentialDescribeItem,
  type DshCliSettings,
  type McpConfigLayer,
  type McpServerStatus,
  type PiAiProtocol,
  type PiAiThinkingLevel,
  type RuntimeInitResult,
  type SettingSection,
  type SettingsDefaults,
  type SettingsProviderConfig,
} from '../protocol/types.js'
import { paint, selectListTheme, semantic } from './theme.js'

export interface SettingPathEntry {
  group: string
  label: string
  path: string
  status: 'active' | 'found' | 'legacy' | 'absent'
  note?: string
}

export interface BuiltinProviderPreset {
  id: string
  displayName: string
  defaultApiKeyEnv: string
}

export interface SettingAppContext {
  version: string
  initialSection: SettingSection
  settingsPath: string
  homeDir?: string
  settings: DshCliSettings
  projectProviders: Record<string, SettingsProviderConfig>
  builtinProviders: readonly BuiltinProviderPreset[]
  mcpServerSources: Record<string, { layer: McpConfigLayer; filePath: string }>
  pathEntries: readonly SettingPathEntry[]
  initResult?: RuntimeInitResult
  engine?: ClientEngine
  terminal?: Terminal
  onSaveDefaults: (patch: SettingsDefaults) => DshCliSettings
  onResetDefaults: (key: keyof SettingsDefaults) => DshCliSettings
  onUpsertProvider: (providerId: string, config: SettingsProviderConfig) => DshCliSettings
  onRemoveProvider: (providerId: string) => DshCliSettings
  onRequestExit?: () => Promise<void> | void
}

type NoticeKind = 'info' | 'success' | 'warning' | 'error'

interface ProviderViewItem {
  id: string
  displayName: string
  source: 'settings' | 'project' | 'dsh'
  apiKeyEnv?: string
  config?: SettingsProviderConfig
  modelCount: number
  error?: string
}

interface TextInputPromptState {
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

interface CustomProviderDraft {
  editing: boolean
  id: string
  displayName: string
  api: PiAiProtocol | string
  baseURL: string
  apiKeyEnv: string
  modelsCsv: string
  reasoningEfforts: PiAiThinkingLevel[] | false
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

function abbreviateHome(fullPath: string, homeDir?: string): string {
  if (!homeDir) return fullPath
  if (fullPath === homeDir) return '~'
  if (fullPath.startsWith(`${homeDir}/`)) return `~/${fullPath.slice(homeDir.length + 1)}`
  return fullPath
}

function defaultEnvForProvider(providerId: string, builtinProviders: readonly BuiltinProviderPreset[]): string {
  const builtin = builtinProviders.find((b) => b.id === providerId)
  if (builtin) return builtin.defaultApiKeyEnv
  const known = DEFAULT_KEY_ENV_BY_PROVIDER[providerId]
  if (known) return known
  const norm = providerId.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return norm ? `${norm}_API_KEY` : 'PROVIDER_API_KEY'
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
  | { kind: 'provider-detail'; providerId: string }
  | { kind: 'provider-add-builtin' }
  | { kind: 'provider-custom-protocol'; draft: CustomProviderDraft }
  | { kind: 'provider-custom-reasoning'; draft: CustomProviderDraft }
  | { kind: 'default-list' }
  | { kind: 'default-model' }
  | { kind: 'default-effort' }
  | { kind: 'default-permission' }
  | { kind: 'default-mode' }
  | { kind: 'mcp-list' }
  | { kind: 'path-list' }
  | { kind: 'text-input'; prompt: TextInputPromptState }

class SettingScreenView implements Component, Focusable {
  focused = false
  private list: SelectList | null = null
  private staticLines: string[] = []
  private headerTitle = 'dst setting'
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
    return out
  }
}

export class DshSettingApp {
  readonly tui: TuiMainScreen
  private readonly view: SettingScreenView
  private readonly ctx: SettingAppContext
  private settings: DshCliSettings
  private mcpServers: McpServerStatus[]
  private credentialInfos = new Map<string, CredentialDescribeItem>()
  private stack: ScreenView[] = []
  private started = false
  private disposed = false

  constructor(ctx: SettingAppContext) {
    this.ctx = ctx
    this.settings = structuredClone(ctx.settings)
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
    this.openInitialSection(this.ctx.initialSection)
    this.tui.start()
    this.tui.requestRender()
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.started) {
      this.tui.stop()
    }
  }

  private async requestExit(): Promise<void> {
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
    this.view.clearNotice()
    if (this.stack.length <= 1) {
      void this.requestExit()
      return
    }
    this.stack.pop()
    this.renderCurrentScreen()
  }

  private collectProviders(): ProviderViewItem[] {
    const map = new Map<string, ProviderViewItem>()
    for (const p of this.ctx.initResult?.providers ?? []) {
      map.set(p.id, {
        id: p.id,
        displayName: p.displayName ?? p.id,
        source: 'dsh',
        apiKeyEnv: DEFAULT_KEY_ENV_BY_PROVIDER[p.id],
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
        apiKeyEnv: spec.apiKeyEnv ?? existing?.apiKeyEnv ?? defaultEnvForProvider(id, this.ctx.builtinProviders),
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
        apiKeyEnv: spec.apiKeyEnv ?? existing?.apiKeyEnv ?? defaultEnvForProvider(id, this.ctx.builtinProviders),
        config: spec,
        modelCount: existing?.modelCount ?? spec.models?.length ?? 0,
        ...(existing?.error ? { error: existing.error } : {}),
      })
    }
    return [...map.values()].sort((a, b) => a.id.localeCompare(b.id))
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
            description: `${providers.length} 个提供商 · 管理内置/自定义模型 API 与密钥`,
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
          title: `dst setting (v${this.ctx.version})`,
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
            value: '__add_builtin__',
            label: '+ Add built-in provider',
            description: '添加 DSH 内置目录厂商（anthropic / openai / google / moonshotai / zai 等）',
          },
          {
            value: '__add_custom__',
            label: '+ Add custom API',
            description: '添加自定义 OpenAI / Anthropic / Gemini 兼容网关',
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
          title: 'dst setting · Providers',
          subtitle: `配置写入 ${settingsDisplay} · 密钥写入 ~/.dsh/.credentials.yaml`,
          items,
          onSelect: (item) => {
            this.view.clearNotice()
            if (item.value === '__add_builtin__') {
              this.pushView({ kind: 'provider-add-builtin' })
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

      case 'provider-add-builtin': {
        const configured = new Set(Object.keys(this.settings.providers ?? {}))
        const items: SelectItem[] = this.ctx.builtinProviders.map((b) => ({
          value: b.id,
          label: `${b.id} (${b.displayName})`,
          description: `${b.defaultApiKeyEnv}${configured.has(b.id) ? ' · 已配置' : ''}`,
        }))
        this.view.showMenu({
          title: 'dst setting · Providers · Add Built-in',
          subtitle: '内置提供商自动复用 DSH pi-ai 模型目录，无需手填 URL 与模型',
          items,
          onSelect: (item) => {
            const preset = this.ctx.builtinProviders.find((b) => b.id === item.value)
            if (!preset) return
            this.promptBuiltinProvider(preset)
          },
        })
        break
      }

      case 'provider-detail': {
        const target = this.collectProviders().find((p) => p.id === top.providerId)
        if (!target) {
          this.goBack()
          return
        }
        const keyRef = target.apiKeyEnv ?? defaultEnvForProvider(target.id, this.ctx.builtinProviders)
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
          title: `dst setting · Providers · ${target.id}`,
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
              this.view.setNotice('success', `已移除 provider "${target.id}"，下次启动 dst 生效`)
              this.stack.pop()
              this.renderCurrentScreen()
            }
          },
        })
        break
      }

      case 'provider-custom-protocol': {
        const draft = top.draft
        const items: SelectItem[] = PI_AI_PROTOCOLS.map((proto) => ({
          value: proto,
          label: proto,
          description:
            proto === 'openai-completions'
              ? 'OpenAI Chat Completions（兼容大多数网关）'
              : proto === 'openai-responses'
                ? 'OpenAI Responses API'
                : proto === 'anthropic-messages'
                  ? 'Anthropic Messages API'
                  : 'Google Gemini API（baseURL 需含 /v1beta 等版本段）',
        }))
        this.view.showMenu({
          title: `dst setting · Custom Provider (${draft.id}) · Protocol`,
          subtitle: '步骤 2/5：选择网关使用的 API 协议',
          items,
          preselectValue: draft.api,
          onSelect: (item) => {
            draft.api = item.value
            this.promptCustomBaseUrl(draft)
          },
        })
        break
      }

      case 'provider-custom-reasoning': {
        const draft = top.draft
        const items: SelectItem[] = REASONING_PRESETS.map((p) => ({
          value: p.value,
          label: p.label,
          description: p.description,
        }))
        this.view.showMenu({
          title: `dst setting · Custom Provider (${draft.id}) · Reasoning`,
          subtitle: '步骤 5/5：选择模型推理强度配置',
          items,
          onSelect: (item) => {
            const preset = REASONING_PRESETS.find((p) => p.value === item.value)
            draft.reasoningEfforts = preset ? preset.efforts : ['low', 'medium', 'high']
            this.finishCustomProviderDraft(draft)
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
        const items: SelectItem[] = [
          { value: 'model', label: 'Model', description: modelDisplay },
          { value: 'effort', label: 'Reasoning Effort', description: defs.effort ?? 'model default' },
          { value: 'permission', label: 'Permission', description: defs.permission ?? 'workspace-write (DSH default)' },
          { value: 'mode', label: 'Agent Mode', description: defs.mode ?? 'standard (DSH default)' },
        ]
        this.view.showMenu({
          title: 'dst setting · Defaults',
          subtitle: `保存至 ${settingsDisplay}`,
          items,
          onSelect: (item) => {
            this.view.clearNotice()
            if (item.value === 'model') this.pushView({ kind: 'default-model' })
            else if (item.value === 'effort') this.pushView({ kind: 'default-effort' })
            else if (item.value === 'permission') this.pushView({ kind: 'default-permission' })
            else if (item.value === 'mode') this.pushView({ kind: 'default-mode' })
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
        for (const p of this.ctx.initResult?.providers ?? []) {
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
          title: 'dst setting · Defaults · Model',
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
        const matchedProvider = this.ctx.initResult?.providers.find((p) => p.id === defs.provider)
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
          title: 'dst setting · Defaults · Reasoning Effort',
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
          title: 'dst setting · Defaults · Permission',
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
          title: 'dst setting · Defaults · Agent Mode',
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
            title: 'dst setting · MCP',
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
          title: 'dst setting · MCP',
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
          title: 'dst setting · Paths',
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

  private promptBuiltinProvider(preset: BuiltinProviderPreset): void {
    const existing = this.settings.providers?.[preset.id]
    this.pushView({
      kind: 'text-input',
      prompt: {
        title: `dst setting · Add ${preset.id} (${preset.displayName})`,
        subtitle: '步骤 1/2：配置 API Key 引用的环境变量名（仅存引用名，不存明文密钥）',
        label: 'apiKeyEnv',
        value: existing?.apiKeyEnv ?? preset.defaultApiKeyEnv,
        placeholder: preset.defaultApiKeyEnv,
        onSubmit: (apiKeyEnv) => {
          if (!ENV_VAR_RE.test(apiKeyEnv)) {
            this.view.setNotice('error', `非法环境变量名 "${apiKeyEnv}"（仅允许字母/数字/下划线）`)
            this.tui.requestRender()
            return
          }
          this.settings = this.ctx.onUpsertProvider(preset.id, {
            ...existing,
            displayName: preset.displayName,
            apiKeyEnv,
          })
          this.view.setNotice('success', `已写入 provider "${preset.id}"（apiKeyEnv=${apiKeyEnv}）`)
          // Step 2: optional secret input into ~/.dsh/.credentials.yaml
          this.replaceTopView({
            kind: 'text-input',
            prompt: {
              title: `dst setting · ${preset.id} API Key`,
              subtitle: `步骤 2/2：可选直接保存密钥到 ~/.dsh/.credentials.yaml (${apiKeyEnv})，留空则使用环境变量`,
              label: `${apiKeyEnv} value`,
              value: '',
              placeholder: '留空跳过，直接 Enter',
              masked: true,
              allowEmpty: true,
              onSubmit: async (secret) => {
                if (secret) {
                  await this.saveCredentialValue(apiKeyEnv, secret)
                } else {
                  await this.refreshCredentials([apiKeyEnv])
                }
                // Return to provider list
                this.stack = this.stack.filter((s) => s.kind === 'home' || s.kind === 'provider-list')
                if (this.stack.length === 0) this.stack = [{ kind: 'provider-list' }]
                this.renderCurrentScreen()
              },
              onCancel: () => {
                this.stack = this.stack.filter((s) => s.kind === 'home' || s.kind === 'provider-list')
                if (this.stack.length === 0) this.stack = [{ kind: 'provider-list' }]
                this.renderCurrentScreen()
              },
            },
          })
        },
        onCancel: () => this.goBack(),
      },
    })
  }

  private startCustomProviderWizard(existingId?: string, existing?: SettingsProviderConfig): void {
    const modelsCsv = (existing?.models ?? [])
      .map((m) => (typeof m === 'string' ? m : m.id))
      .join(', ')
    const draft: CustomProviderDraft = {
      editing: existingId !== undefined,
      id: existingId ?? '',
      displayName: existing?.displayName ?? '',
      api: existing?.api ?? 'openai-completions',
      baseURL: existing?.baseURL ?? '',
      apiKeyEnv: existing?.apiKeyEnv ?? '',
      modelsCsv,
      reasoningEfforts: ['low', 'medium', 'high'],
    }

    if (draft.editing) {
      this.pushView({ kind: 'provider-custom-protocol', draft })
      return
    }

    this.pushView({
      kind: 'text-input',
      prompt: {
        title: 'dst setting · Add Custom API',
        subtitle: '步骤 1/5：输入小写 Provider ID（如 my-gateway）',
        label: 'Provider ID',
        value: draft.id,
        placeholder: 'my-gateway',
        onSubmit: (id) => {
          if (!PROVIDER_ID_RE.test(id)) {
            this.view.setNotice('error', 'Provider ID 须以小写字母开头，仅含小写字母、数字和连字符')
            this.tui.requestRender()
            return
          }
          draft.id = id
          if (!draft.apiKeyEnv) draft.apiKeyEnv = defaultEnvForProvider(id, this.ctx.builtinProviders)
          this.view.clearNotice()
          this.replaceTopView({ kind: 'provider-custom-protocol', draft })
        },
        onCancel: () => this.goBack(),
      },
    })
  }

  private promptCustomBaseUrl(draft: CustomProviderDraft): void {
    this.replaceTopView({
      kind: 'text-input',
      prompt: {
        title: `dst setting · Custom Provider (${draft.id}) · Base URL`,
        subtitle: `步骤 3/5：输入网关地址（协议: ${draft.api}）`,
        label: 'Base URL',
        value: draft.baseURL,
        placeholder: 'https://api.example.com/v1',
        onSubmit: (url) => {
          if (!/^https?:\/\/\S+$/i.test(url)) {
            this.view.setNotice('error', 'Base URL 须以 http:// 或 https:// 开头')
            this.tui.requestRender()
            return
          }
          draft.baseURL = url
          this.view.clearNotice()
          this.promptCustomApiKeyEnv(draft)
        },
        onCancel: () => this.goBack(),
      },
    })
  }

  private promptCustomApiKeyEnv(draft: CustomProviderDraft): void {
    const suggested = draft.apiKeyEnv || defaultEnvForProvider(draft.id, this.ctx.builtinProviders)
    this.replaceTopView({
      kind: 'text-input',
      prompt: {
        title: `dst setting · Custom Provider (${draft.id}) · API Key Ref`,
        subtitle: '步骤 4/5：输入凭据引用环境变量名（不存明文）',
        label: 'apiKeyEnv',
        value: suggested,
        placeholder: suggested,
        onSubmit: (ref) => {
          if (!ENV_VAR_RE.test(ref)) {
            this.view.setNotice('error', `非法环境变量名 "${ref}"`)
            this.tui.requestRender()
            return
          }
          draft.apiKeyEnv = ref
          this.view.clearNotice()
          this.promptCustomModels(draft)
        },
        onCancel: () => this.goBack(),
      },
    })
  }

  private promptCustomModels(draft: CustomProviderDraft): void {
    this.replaceTopView({
      kind: 'text-input',
      prompt: {
        title: `dst setting · Custom Provider (${draft.id}) · Models`,
        subtitle: '步骤 4.5/5：输入模型 ID（多个用逗号分隔）',
        label: 'Models',
        value: draft.modelsCsv,
        placeholder: 'gpt-4o, deepseek-chat',
        onSubmit: (csv) => {
          const models = csv.split(',').map((s) => s.trim()).filter(Boolean)
          if (models.length === 0) {
            this.view.setNotice('error', '至少需要填写 1 个模型 ID')
            this.tui.requestRender()
            return
          }
          draft.modelsCsv = models.join(', ')
          this.view.clearNotice()
          this.replaceTopView({ kind: 'provider-custom-reasoning', draft })
        },
        onCancel: () => this.goBack(),
      },
    })
  }

  private finishCustomProviderDraft(draft: CustomProviderDraft): void {
    const modelIds = draft.modelsCsv.split(',').map((s) => s.trim()).filter(Boolean)
    const providerConfig: SettingsProviderConfig = {
      displayName: draft.displayName || draft.id,
      api: draft.api,
      baseURL: draft.baseURL,
      apiKeyEnv: draft.apiKeyEnv,
      models: modelIds.map((id) => ({
        id,
        reasoningEfforts: draft.reasoningEfforts,
      })),
    }
    this.settings = this.ctx.onUpsertProvider(draft.id, providerConfig)
    this.view.setNotice('success', `已保存自定义 provider "${draft.id}"，下次启动 dst 生效`)

    // Offer immediate API key storage into ~/.dsh/.credentials.yaml
    this.replaceTopView({
      kind: 'text-input',
      prompt: {
        title: `dst setting · ${draft.id} API Key`,
        subtitle: `可选：立即保存密钥到 ~/.dsh/.credentials.yaml (${draft.apiKeyEnv})，留空走环境变量`,
        label: `${draft.apiKeyEnv} value`,
        value: '',
        placeholder: '留空跳过，直接 Enter',
        masked: true,
        allowEmpty: true,
        onSubmit: async (secret) => {
          if (secret) {
            await this.saveCredentialValue(draft.apiKeyEnv, secret)
          } else {
            await this.refreshCredentials([draft.apiKeyEnv])
          }
          this.stack = this.stack.filter((s) => s.kind === 'home' || s.kind === 'provider-list')
          if (this.stack.length === 0) this.stack = [{ kind: 'provider-list' }]
          this.renderCurrentScreen()
        },
        onCancel: () => {
          this.stack = this.stack.filter((s) => s.kind === 'home' || s.kind === 'provider-list')
          if (this.stack.length === 0) this.stack = [{ kind: 'provider-list' }]
          this.renderCurrentScreen()
        },
      },
    })
  }

  private promptCredentialSecret(ref: string, providerId: string): void {
    this.pushView({
      kind: 'text-input',
      prompt: {
        title: `dst setting · ${providerId} · API Key`,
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
      this.view.setNotice('success', `已清除 ${ref} 的存储凭据（已回退环境变量）`)
      this.renderCurrentScreen()
    } catch (err) {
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
      const target = this.mcpServers.find((s) => s.name === name)
      this.view.setNotice(
        target?.status === 'failed' ? 'error' : 'success',
        `MCP "${name}" 当前状态: ${target?.status ?? 'unknown'}${target?.lastError ? ` (${target.lastError})` : ''}`,
      )
      this.renderCurrentScreen()
    } catch (err) {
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
