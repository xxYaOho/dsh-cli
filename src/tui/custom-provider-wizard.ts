import type { SelectItem } from '@earendil-works/pi-tui'
import { deriveProviderApiKeyEnv } from '../cli/settings-store.js'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import {
  PI_AI_PROTOCOL_OPTIONS,
  type PiAiThinkingLevel,
} from '../protocol/shared-types.js'
import type {
  DshCliSettings,
  SettingsModelEntry,
  SettingsProviderConfig,
} from '../protocol/config-types.js'
import {
  type ClientEngine,
  type DiscoveredModelEntry,
} from '../protocol/types.js'
import { formatInlineErrorMessage, type NoticeKind, type TextInputPromptState } from './inline-screen-view.js'
import { createSettingCopy, type SettingCopy } from './setting-copy.js'
import { semantic } from './theme.js'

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

const PROVIDER_ID_RE = /^[a-z][a-z0-9-]*$/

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

function resolveInitialReasoningEfforts(existing: SettingsProviderConfig): PiAiThinkingLevel[] | false {
  const first = existing.models?.[0]
  if (first && typeof first !== 'string' && first.reasoningEfforts !== undefined) {
    return first.reasoningEfforts as PiAiThinkingLevel[] | false
  }
  return ['low', 'medium', 'high']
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
    this.copy = createSettingCopy(hooks.locale ?? detectTerminalLocale())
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
    this.generation += 1
    this.committing = false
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

  private reportCommitFailure(err: unknown): void {
    this.committing = false
    if (this.disposed) return
    this.hooks.view.setNotice(
      'error',
      this.copy('wizard.saveProviderFailed', {
        message: formatInlineErrorMessage(err, this.copy('signIn.unknownError')),
      }),
    )
    this.hooks.render()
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
        void this.discoverModels().catch((err) => this.reportCommitFailure(err))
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
        void this.commit().catch((err) => this.reportCommitFailure(err))
      },
    })
    this.hooks.render()
  }

  private async commit(): Promise<void> {
    if (this.committing || this.disposed) return
    this.committing = true
    const token = this.generation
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

    if (this.disposed || token !== this.generation) return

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

    if (this.disposed || token !== this.generation) return

    const modelId = this.draft.models[0]?.id ?? ''
    this.dispose()
    try {
      await this.hooks.onCommitted({ providerId: this.draft.id, modelId })
    } catch {
      // Host callback errors after successful persistence must not produce unhandled rejections.
    }
  }
}
