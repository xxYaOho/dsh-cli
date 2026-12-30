/**
 * Standalone Inline TUI settings manager for `dsc setting [provider|default|mcp|path]`.
 *
 * Uses @earendil-works/pi-tui Normal Buffer (`clear2J=0, clear3J=0`) without starting a chat session.
 * All file writes go through injected actions (zero @deepseek-ai/* or bridge coupling).
 * Sign-in flow, inline view container, and custom provider wizard live in dedicated modules
 * and are re-exported here as a stable compatibility facade.
 */

import {
  ProcessTerminal,
  TuiMainScreen,
  type SelectItem,
  type Terminal,
} from '@earendil-works/pi-tui'
import { openUrlInBrowser } from '../cli/browser-open.js'
import {
  formatAccountPhaseLabel,
  formatAccountStatusLabel,
} from '../cli/i18n.js'
import { deriveProviderApiKeyEnv } from '../cli/settings-store.js'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import type {
  AuxiliarySettings,
  DshCliSettings,
  McpConfigLayer,
  SettingSection,
  SettingsDefaults,
  SettingsProviderConfig,
} from '../protocol/config-types.js'
import {
  type AccountStateResult,
  type ClientEngine,
  type CredentialDescribeItem,
  type McpServerStatus,
  type ProviderCatalogEntry,
  type RuntimeInitResult,
} from '../protocol/types.js'
import {
  startAccountSignInFlow,
  type AccountSignInFlowHandle,
} from './account-signin-flow.js'
import { formatInlineErrorMessage } from './inline-screen-view.js'
import { CustomProviderWizard } from './custom-provider-wizard.js'
import {
  SettingScreenView,
  type TextInputPromptState,
} from './inline-screen-view.js'
import { formatHomePath } from './layout-utils.js'
import { createSettingCopy, type SettingCopy } from './setting-copy.js'
import { semantic } from './theme.js'
import { createTuiCopy, resolveBuiltinModeDisplay, type TuiCopy } from './tui-copy.js'

export { startAccountSignInFlow, type AccountSignInFlowHandle } from './account-signin-flow.js'
export { formatAccountPhaseLabel, formatAccountStatusLabel } from '../cli/i18n.js'
export { SettingScreenView, type TextInputPromptState, type NoticeKind } from './inline-screen-view.js'
export {
  CustomProviderWizard,
  type WizardViewPort,
  type CustomProviderWizardDraft,
  type CustomProviderWizardHooks,
} from './custom-provider-wizard.js'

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

export type MutationOutcome<T> = { ok: true; value: T } | { ok: false }

interface ProviderViewItem {
  id: string
  displayName: string
  source: 'settings' | 'project' | 'dsh'
  apiKeyEnv?: string
  config?: SettingsProviderConfig
  modelCount: number
  error?: string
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

const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

function defaultEnvForProvider(providerId: string): string {
  return DEFAULT_KEY_ENV_BY_PROVIDER[providerId] ?? deriveProviderApiKeyEnv(providerId)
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

type DefaultSubScreenKind =
  | 'auxiliary-model'
  | 'default-model'
  | 'default-effort'
  | 'default-permission'
  | 'default-mode'

interface DefaultSubScreenActions {
  saveDefaults: (patch: SettingsDefaults) => void
  resetDefault: (key: keyof SettingsDefaults) => void
  saveAuxiliary: (patch: Partial<AuxiliarySettings>) => void
  resetAuxiliaryModel: () => void
}

interface DefaultSubScreenSpec {
  title: string
  subtitle: string
  items: SelectItem[]
  preselectValue?: string
  run: (itemValue: string) => string | null
}

interface DefaultSubScreenBuildContext {
  copy: SettingCopy
  locale: UiLocale
  settings: DshCliSettings
  providers: ProviderCatalogEntry[]
  initResult?: RuntimeInitResult
  settingsDisplay: string
  actions: DefaultSubScreenActions
}

interface DefaultSubScreenDescriptor {
  titleKey: Parameters<SettingCopy>[0]
  subtitleKey: Parameters<SettingCopy>[0]
  buildItems: (ctx: DefaultSubScreenBuildContext) => { items: SelectItem[]; preselectValue?: string }
  run: (itemValue: string, ctx: DefaultSubScreenBuildContext) => string | null
}

const DEFAULT_SUBSCREEN_DESCRIPTORS: Record<DefaultSubScreenKind, DefaultSubScreenDescriptor> = {
  'auxiliary-model': {
    titleKey: 'screen.auxiliary',
    subtitleKey: 'default.savedSubtitle',
    buildItems: ({ copy, settings, providers }) => {
      const auxModel = settings.auxiliary?.model
      const pairs: Array<{ provider: string; model: string }> = []
      const items: SelectItem[] = [
        { value: '__reset__', label: copy('aux.resetLabel'), description: copy('aux.resetDesc') },
        { value: 'primary', label: copy('aux.primaryLabel'), description: copy('aux.primaryDesc') },
        { value: 'auto', label: copy('aux.autoLabel'), description: copy('aux.autoDesc') },
      ]
      for (const p of providers) {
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
            description: `${p.displayName ?? p.id}${isCurrent ? copy('aux.current') : ''}`,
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
      return { items, ...(preselectValue !== undefined ? { preselectValue } : {}) }
    },
    run: (itemValue, { copy, providers, actions }) => {
      if (itemValue === '__reset__') {
        actions.resetAuxiliaryModel()
        return copy('aux.resetNotice')
      }
      if (itemValue === 'primary') {
        actions.saveAuxiliary({ model: 'primary' })
        return copy('aux.primaryNotice')
      }
      if (itemValue === 'auto') {
        actions.saveAuxiliary({ model: 'auto' })
        return copy('aux.autoNotice')
      }
      const auxPairs: Array<{ provider: string; model: string }> = []
      for (const p of providers) for (const m of p.models) auxPairs.push({ provider: p.id, model: m.id })
      const pair = auxPairs[Number(itemValue)]
      if (!pair) return null
      const target = `${pair.provider}/${pair.model}`
      actions.saveAuxiliary({ model: target })
      return copy('aux.setNotice', { target })
    },
  },
  'default-model': {
    titleKey: 'screen.defaultModel',
    subtitleKey: 'model.subtitle',
    buildItems: ({ copy, settings, providers }) => {
      const defs = settings.defaults ?? {}
      const pairs: Array<{ provider: string; model: string }> = []
      const items: SelectItem[] = [
        { value: '__reset__', label: copy('model.resetLabel'), description: copy('model.resetDesc') },
      ]
      for (const p of providers) {
        for (const m of p.models) {
          const idx = pairs.length
          pairs.push({ provider: p.id, model: m.id })
          const isCurrent = defs.provider === p.id && defs.model === m.id
          items.push({
            value: String(idx),
            label: m.id,
            description: `${p.displayName ?? p.id}${isCurrent ? copy('aux.current') : ''}`,
          })
        }
      }
      const curIdx = pairs.findIndex((x) => x.provider === defs.provider && x.model === defs.model)
      return { items, ...(curIdx >= 0 ? { preselectValue: String(curIdx) } : {}) }
    },
    run: (itemValue, { copy, providers, actions }) => {
      if (itemValue === '__reset__') {
        actions.resetDefault('provider')
        actions.resetDefault('model')
        return copy('model.resetNotice')
      }
      const pairs: Array<{ provider: string; model: string }> = []
      for (const p of providers) for (const m of p.models) pairs.push({ provider: p.id, model: m.id })
      const pair = pairs[Number(itemValue)]
      if (!pair) return null
      actions.saveDefaults({ provider: pair.provider, model: pair.model })
      return copy('model.setNotice', { provider: pair.provider, model: pair.model })
    },
  },
  'default-effort': {
    titleKey: 'screen.defaultEffort',
    subtitleKey: 'effort.subtitle',
    buildItems: ({ copy, settings, providers }) => {
      const defs = settings.defaults ?? {}
      const matchedProvider = providers.find((p) => p.id === defs.provider)
      const matchedModel = matchedProvider?.models.find((m) => m.id === defs.model)
      const modelEfforts = matchedModel?.reasoning?.efforts ?? []
      const fallbackEfforts = ['off', 'low', 'medium', 'high', 'max']
      const items: SelectItem[] = [
        { value: '__reset__', label: copy('effort.resetLabel'), description: copy('effort.resetDesc') },
        ...(modelEfforts.length > 0
          ? modelEfforts.map((e) => ({ value: e.id, label: e.name, description: e.description ?? e.id }))
          : fallbackEfforts.map((e) => ({ value: e, label: e, description: e }))),
      ]
      return { items, ...(defs.effort !== undefined ? { preselectValue: defs.effort } : {}) }
    },
    run: (itemValue, { copy, actions }) => {
      if (itemValue === '__reset__') {
        actions.resetDefault('effort')
        return copy('effort.resetNotice')
      }
      actions.saveDefaults({ effort: itemValue })
      return copy('effort.setNotice', { value: itemValue })
    },
  },
  'default-permission': {
    titleKey: 'screen.defaultPermission',
    subtitleKey: 'permission.subtitle',
    buildItems: ({ copy, settings, initResult }) => {
      const defs = settings.defaults ?? {}
      const catalog = initResult?.permissions ?? []
      const perms = catalog.length > 0
        ? catalog.map((p) => ({ value: p.name, label: p.label ?? p.name, description: p.description ?? p.name }))
        : defaultPermissions(copy)
      const items: SelectItem[] = [
        { value: '__reset__', label: copy('permission.resetLabel'), description: copy('permission.resetDesc') },
        ...perms,
      ]
      return { items, ...(defs.permission !== undefined ? { preselectValue: defs.permission } : {}) }
    },
    run: (itemValue, { copy, actions }) => {
      if (itemValue === '__reset__') {
        actions.resetDefault('permission')
        return copy('permission.resetNotice')
      }
      actions.saveDefaults({ permission: itemValue })
      return copy('permission.setNotice', { value: itemValue })
    },
  },
  'default-mode': {
    titleKey: 'screen.defaultMode',
    subtitleKey: 'mode.subtitle',
    buildItems: ({ copy, settings, initResult, locale }) => {
      const defs = settings.defaults ?? {}
      const catalog = initResult?.modes ?? []
      const modes = catalog.length > 0
        ? catalog.map((m) => {
            const display = resolveBuiltinModeDisplay(m, locale)
            return {
              value: m.id,
              label: m.id,
              description: `${display.name}${display.description ? ` · ${display.description}` : ''}`,
            }
          })
        : defaultModes(copy).map((m) => ({ value: m.id, label: m.label, description: m.description }))
      const items: SelectItem[] = [
        { value: '__reset__', label: copy('mode.resetLabel'), description: copy('mode.resetDesc') },
        ...modes,
      ]
      return { items, ...(defs.mode !== undefined ? { preselectValue: defs.mode } : {}) }
    },
    run: (itemValue, { copy, actions }) => {
      if (itemValue === '__reset__') {
        actions.resetDefault('mode')
        return copy('mode.resetNotice')
      }
      actions.saveDefaults({ mode: itemValue })
      return copy('mode.setNotice', { value: itemValue })
    },
  },
}

export class DshSettingApp {
  readonly tui: TuiMainScreen
  private readonly view: SettingScreenView
  private readonly ctx: SettingAppContext
  private readonly locale: UiLocale
  private readonly copy: SettingCopy
  private readonly tuiCopy: TuiCopy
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
    this.locale = ctx.locale ?? detectTerminalLocale()
    this.copy = createSettingCopy(this.locale)
    this.tuiCopy = createTuiCopy(this.locale)
    this.openUrl = ctx.openUrl ?? openUrlInBrowser
    this.settings = structuredClone(ctx.settings)
    this.providers = (ctx.initResult?.providers ?? []).map((p) => structuredClone(p))
    this.mcpServers = (ctx.initResult?.mcpServers ?? []).map((s) => ({ ...s }))

    const terminal = ctx.terminal ?? new ProcessTerminal()
    this.tui = new TuiMainScreen(terminal)
    this.view = new SettingScreenView(this.locale)
    this.view.setHandlers({
      onBack: () => this.goBack(),
      onQuit: () => {
        void this.requestExit()
      },
      onRequestRender: () => {
        if (!this.disposed) this.tui.requestRender()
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
      if (this.disposed) return
      for (const [k, v] of Object.entries(res.items)) {
        this.credentialInfos.set(k, v)
      }
    } catch {
      // Non-fatal: UI still shows env var reference names
    }
  }

  private defaultSubScreenActions(): DefaultSubScreenActions {
    return {
      saveDefaults: (patch) => {
        this.settings = this.ctx.onSaveDefaults(patch)
      },
      resetDefault: (key) => {
        this.settings = this.ctx.onResetDefaults(key)
      },
      saveAuxiliary: (patch) => {
        this.settings = this.ctx.onSaveAuxiliary(patch)
      },
      resetAuxiliaryModel: () => {
        this.settings = this.ctx.onResetAuxiliaryModel()
      },
    }
  }

  private buildDefaultSubScreenSpec(kind: DefaultSubScreenKind): DefaultSubScreenSpec {
    const descriptor = DEFAULT_SUBSCREEN_DESCRIPTORS[kind]
    const buildCtx: DefaultSubScreenBuildContext = {
      copy: this.copy,
      locale: this.locale,
      settings: this.settings,
      providers: this.providers,
      ...(this.ctx.initResult ? { initResult: this.ctx.initResult } : {}),
      settingsDisplay: formatHomePath(this.ctx.settingsPath, this.ctx.homeDir),
      actions: this.defaultSubScreenActions(),
    }
    const built = descriptor.buildItems(buildCtx)
    return {
      title: this.copy(descriptor.titleKey),
      subtitle: descriptor.subtitleKey === 'default.savedSubtitle'
        ? this.copy(descriptor.subtitleKey, { path: buildCtx.settingsDisplay })
        : this.copy(descriptor.subtitleKey),
      items: built.items,
      ...(built.preselectValue !== undefined ? { preselectValue: built.preselectValue } : {}),
      run: (itemValue) => descriptor.run(itemValue, buildCtx),
    }
  }

  private renderCurrentScreen(): void {
    if (this.disposed) return
    const top = this.stack[this.stack.length - 1] ?? { kind: 'home' as const }
    const settingsDisplay = formatHomePath(this.ctx.settingsPath, this.ctx.homeDir)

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
              void this.handleAccountSignOut(top)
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
            if (item.value !== 'remove') this.view.clearNotice()
            if (item.value === 'back') {
              this.goBack()
              return
            }
            if (item.value === 'set-key') {
              this.promptCredentialSecret(keyRef, target.id)
              return
            }
            if (item.value === 'clear-key') {
              void this.handleClearCredential(keyRef, top)
              return
            }
            if (item.value === 'edit' && target.config) {
              this.view.clearNotice()
              this.startCustomProviderWizard(target.id, target.config)
              return
            }
            if (item.value === 'remove') {
              void this.handleRemoveProvider(target.id, top)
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

      case 'auxiliary-model':
      case 'default-model':
      case 'default-effort':
      case 'default-permission':
      case 'default-mode': {
        const spec = this.buildDefaultSubScreenSpec(top.kind)
        this.view.showMenu({
          title: spec.title,
          subtitle: spec.subtitle,
          items: spec.items,
          ...(spec.preselectValue !== undefined ? { preselectValue: spec.preselectValue } : {}),
          onSelect: (item) => {
            void this.selectDefaultSubScreen(spec, item.value, top)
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
            void this.handleRestartMcp(item.value, top)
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
          const displayPath = formatHomePath(entry.path, this.ctx.homeDir)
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

  private async runSettingsMutation<T>(
    fn: () => T | Promise<T>,
    options: { formatError?: (message: string) => string; expectedView?: ScreenView } = {},
  ): Promise<MutationOutcome<T>> {
    try {
      const value = await fn()
      return { ok: true, value }
    } catch (err) {
      if (
        !this.disposed &&
        (options.expectedView === undefined || this.stack.at(-1) === options.expectedView)
      ) {
        const message = formatInlineErrorMessage(err, this.copy('signIn.unknownError'))
        this.view.setNotice(
          'error',
          options.formatError ? options.formatError(message) : this.tuiCopy('settings.mutationFailed', { message }),
        )
        this.tui.requestRender()
      }
      return { ok: false }
    }
  }

  private async selectDefaultSubScreen(
    spec: DefaultSubScreenSpec,
    itemValue: string,
    expectedView: ScreenView,
  ): Promise<void> {
    const outcome = await this.runSettingsMutation(() => spec.run(itemValue), { expectedView })
    if (
      outcome.ok &&
      outcome.value !== null &&
      !this.disposed &&
      this.stack.at(-1) === expectedView
    ) {
      this.view.setNotice('success', outcome.value)
      this.stack.pop()
      this.renderCurrentScreen()
    }
  }

  private async handleRemoveProvider(providerId: string, expectedView: ScreenView): Promise<void> {
    const outcome = await this.runSettingsMutation(() => {
      this.settings = this.ctx.onRemoveProvider(providerId)
      return this.copy('provider.removedNotice', { id: providerId })
    }, { expectedView })
    if (outcome.ok && !this.disposed && this.stack.at(-1) === expectedView) {
      this.view.setNotice('success', outcome.value)
      this.stack.pop()
      this.renderCurrentScreen()
    }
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
    const signInView: ScreenView = { kind: 'provider-account-signin' }
    this.replaceTopView(signInView)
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
        if (this.disposed || this.stack.at(-1) !== signInView) return
        if (phase === 'succeeded') {
          let refreshFailure: string | null = null
          try {
            const refreshed = await engine.refreshProviders()
            this.providers = refreshed.providers
          } catch (err) {
            refreshFailure = formatInlineErrorMessage(err, this.copy('signIn.unknownError'))
          }
          if (this.disposed || this.stack.at(-1) !== signInView) return
          this.replaceTopView({ kind: 'provider-account' })
          if (refreshFailure !== null) {
            this.view.setNotice(
              'warning',
              this.copy('signIn.refreshFailed', { message: refreshFailure }),
            )
          } else {
            this.view.setNotice('success', this.copy('signIn.success'))
          }
          this.renderCurrentScreen()
          return
        }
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
        if (this.stack.at(-1) !== signInView) return
        this.replaceTopView({ kind: 'provider-account' })
        this.view.setNotice('error', this.copy('signIn.failed', { reason: (err as Error).message }))
        this.renderCurrentScreen()
      })
  }

  private async handleAccountSignOut(expectedView: ScreenView): Promise<void> {
    if (!this.ctx.engine) {
      this.view.setNotice('error', this.copy('signIn.offlineLogout'))
      this.tui.requestRender()
      return
    }
    try {
      await this.ctx.engine.accountSignOut({ locale: this.locale })
      await this.refreshAccountState()
      if (this.disposed || this.stack.at(-1) !== expectedView) return
      this.renderCurrentScreen()
      this.view.setNotice('success', this.copy('signIn.logoutSuccess'))
      this.tui.requestRender()
    } catch (err) {
      if (this.disposed || this.stack.at(-1) !== expectedView) return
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
    const viewSpec: ScreenView = {
      kind: 'text-input',
      prompt: {
        title: this.copy('screen.credential', { provider: providerId }),
        subtitle: this.copy('credential.subtitle', { ref }),
        label: ref,
        value: '',
        placeholder: this.copy('credential.placeholder'),
        masked: true,
        onSubmit: async (secret) => {
          await this.submitCredentialSecret(ref, secret, viewSpec)
        },
        onCancel: () => this.goBack(),
      },
    }
    this.pushView(viewSpec)
  }

  private async submitCredentialSecret(ref: string, secret: string, expectedView: ScreenView): Promise<void> {
    const outcome = await this.saveCredentialValue(ref, secret, expectedView)
    if (outcome.ok && !this.disposed && this.stack.at(-1) === expectedView) {
      this.view.setNotice('success', this.copy('credential.savedNotice', { ref }))
      this.stack.pop()
      this.renderCurrentScreen()
    }
  }

  private async saveCredentialValue(
    ref: string,
    secret: string,
    expectedView: ScreenView,
  ): Promise<MutationOutcome<{ ref: string }>> {
    if (!this.ctx.engine) {
      if (!this.disposed && this.stack.at(-1) === expectedView) {
        this.view.setNotice('error', this.copy('credential.offlineWrite'))
        this.tui.requestRender()
      }
      return { ok: false }
    }
    return this.runSettingsMutation(
      async () => {
        const res = await this.ctx.engine!.setCredential({ ref, value: secret })
        if (!this.disposed) {
          this.credentialInfos.set(ref, res.info)
        }
        return { ref }
      },
      {
        formatError: (message) => this.copy('credential.saveFailed', { message }),
        expectedView,
      },
    )
  }

  private async handleClearCredential(ref: string, expectedView: ScreenView): Promise<void> {
    if (!this.ctx.engine) {
      this.view.setNotice('error', this.copy('credential.offlineClear'))
      this.tui.requestRender()
      return
    }
    try {
      const res = await this.ctx.engine.setCredential({ ref, value: null })
      this.credentialInfos.set(ref, res.info)
      if (this.disposed || this.stack.at(-1) !== expectedView) return
      this.view.setNotice('success', this.copy('credential.clearedNotice', { ref }))
      this.renderCurrentScreen()
    } catch (err) {
      if (this.disposed || this.stack.at(-1) !== expectedView) return
      this.view.setNotice(
        'error',
        this.copy('credential.clearFailed', { message: (err as Error).message }),
      )
      this.tui.requestRender()
    }
  }

  private async handleRestartMcp(name: string, expectedView: ScreenView): Promise<void> {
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
      if (this.disposed || this.stack.at(-1) !== expectedView) return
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
      if (this.disposed || this.stack.at(-1) !== expectedView) return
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
