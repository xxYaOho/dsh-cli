/**
 * CLI/TUI user configuration contracts.
 * Depends only on shared-types.ts and locale.ts; never import Wire protocol types
 * from types.ts or any cli/tui/bridge implementation module.
 */

import type { LanguagePreference } from './locale.js'
import type {
  AuxiliaryRowConfig,
  ModelInputModality,
  ModelSelectionOverride,
  PiAiProtocol,
  PiAiThinkingLevel,
} from './shared-types.js'

export interface SettingsModelEntry {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  reasoningEfforts?: PiAiThinkingLevel[] | Record<string, string | null> | false
  /** Boolean model-level multimodal switch; true -> text+image, false -> text. Mutually exclusive with input. */
  multimodal?: boolean
  input?: ModelInputModality[]
  compat?: Record<string, unknown>
}

export interface SettingsProviderConfig {
  displayName?: string
  apiKeyEnv?: string
  api?: PiAiProtocol | string
  baseURL?: string
  models?: Array<string | SettingsModelEntry>
  defaultContextWindow?: number
  defaultMaxTokens?: number
  /** Boolean provider-level multimodal default; true -> text+image, false -> text. Mutually exclusive with defaultInput. */
  multimodal?: boolean
  defaultInput?: ModelInputModality[]
  reasoning?: string
  compat?: Record<string, unknown>
}

export interface SettingsDefaults {
  provider?: string
  model?: string
  effort?: string
  permission?: string
  mode?: string
}

export type AuxiliaryModelTarget = string | { provider: string; model: string }

export interface AuxiliarySettings {
  model?: AuxiliaryModelTarget
  reasoningEffort?: string
  title?: AuxiliaryModelTarget
  timeline?: AuxiliaryModelTarget
  translation?: AuxiliaryModelTarget
  autoReview?: AuxiliaryModelTarget
}

export interface DshCliSettings {
  version?: 1
  language?: LanguagePreference
  defaults?: SettingsDefaults
  providers?: Record<string, SettingsProviderConfig>
  auxiliary?: AuxiliarySettings
}

export type SettingSection = 'home' | 'provider' | 'default' | 'mcp' | 'path'

export type McpConfigLayer = 'project-dsh' | 'project-agents' | 'project-root' | 'user-agents'

export interface CompiledMcpSourceInfo {
  layer: McpConfigLayer
  filePath: string
  serverNames: string[]
}

export interface McpReconnectOptions {
  enabled?: boolean
  initialDelayMs?: number
  maxDelayMs?: number
  maxAttempts?: number
}

export type McpServerSpec =
  | {
      transport: 'stdio'
      command: string
      args?: string[]
      env?: Record<string, string>
      cwd?: string
      enabled?: boolean
      startupTimeoutMs?: number
      reconnect?: McpReconnectOptions
      toolLoading?: 'eager' | 'on-demand'
    }
  | {
      transport: 'streamable-http'
      url: string
      headers?: Record<string, string>
      enabled?: boolean
      startupTimeoutMs?: number
      reconnect?: McpReconnectOptions
      toolLoading?: 'eager' | 'on-demand'
    }

export interface CustomRouteConfig {
  provider: string
  displayName?: string
  apiKeyEnv: string
  api: string
  baseURL: string
  models: string[]
  /** Explicit input modalities for every model on this custom route; wins over catalog and defaultInput. */
  input?: ModelInputModality[]
  /** Per-model input modality overrides (e.g. the boolean --multimodal switch on the selected model). */
  modelInputs?: Record<string, ModelInputModality[]>
  /** Route-level fallback input modalities for models neither input nor catalog declares. */
  defaultInput?: ModelInputModality[]
  contextWindow?: number
  maxTokens?: number
  reasoningEfforts: PiAiThinkingLevel[] | false
}

export interface UpdateCommandOptions {
  yes?: boolean
  upgradeDsh?: boolean
  skipDsh?: boolean
  nightly?: boolean
  ref?: string
  proxy?: string
  dir?: string
  binDir?: string
  repo?: string
  scriptUrl?: string
  force?: boolean
}

export type CompletionShell = 'zsh' | 'bash' | 'fish'

export interface CompletionCommandOptions {
  shell?: CompletionShell
}

export interface LaunchConfig {
  resolvedCwd: string
  dshBin: string
  dshHome: string
  agentsHome: string
  configDir: string
  settingsPath: string
  legacyPrefsPath?: string
  projectConfigPath?: string
  startupTimeoutMs: number
  routeSource: string
  ephemeral: boolean
  useEphemeralCredentials: boolean
  selection: ModelSelectionOverride
  providers: Record<string, SettingsProviderConfig>
  providerSources: Record<string, 'user' | 'project'>
  customRoute?: CustomRouteConfig
  permission?: string
  mode?: string
  continueLatest: boolean
  resumeSessionId?: string
  worktreeName?: string | true
  settingCommand?: { section: SettingSection }
  authCommand?: 'login' | 'logout'
  aboutCommand?: true
  enableWebServer?: boolean
  updateCommand?: UpdateCommandOptions
  completionCommand?: CompletionCommandOptions
  auxiliaryEnv?: Record<string, string>
  auxiliarySettings?: AuxiliarySettings
  auxiliaryInitialRows?: Array<{ id: string; config: AuxiliaryRowConfig }>
  language?: LanguagePreference
  languageCommand?: { preference?: LanguagePreference }
  showHelp: boolean
  showVersion: boolean
}
