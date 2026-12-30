/**
 * Shared protocol and domain contracts for dsh-cli.
 * Zero @deepseek-ai/* dependencies — serves as the sole boundary between
 * frontend (cli/tui) and backend (bridge).
 */

import type { LanguagePreference } from './locale.js'

export const PI_AI_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

export type PiAiThinkingLevel = (typeof PI_AI_THINKING_LEVELS)[number]

export const PI_AI_PROTOCOLS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
] as const

export type PiAiProtocol = (typeof PI_AI_PROTOCOLS)[number]

export const PI_AI_PROTOCOL_OPTIONS = [
  { id: 'openai-completions', label: 'OpenAI (Completions)' },
  { id: 'openai-responses', label: 'OpenAI (Responses)' },
  { id: 'anthropic-messages', label: 'Anthropic (Messages)' },
  { id: 'google-generative-ai', label: 'Google (Gemini)' },
] as const

export type ModelInputModality = 'text' | 'image'

/** Provider-scoped per-model effort preview map (provider -> model -> level). */
export type ModelEffortPreviewMap = Record<string, Record<string, string>>

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** Session-scoped image identifier and its original host path. */
export interface ImageReference {
  /** Positive integer N referenced in prompts as `[image-N]`. */
  index: number
  /** Absolute host path of the original image file. */
  path: string
}

/** One image mapping entry sent to the model with the turn. */
export interface ImageMapEntry extends ImageReference {
  /** True when this turn attaches the image bytes; false for earlier-session references. */
  attached: boolean
}

export type QuoteSourceKind = 'session' | 'clipboard' | 'snippet'

/** Session-scoped quote identifier resolved by `[quote-N]` placeholders. */
export interface QuoteReference {
  /** Positive integer N referenced in prompts as `[quote-N]`. */
  index: number
  /** Original quoted text. */
  text: string
  /** How the quote was captured. */
  source: QuoteSourceKind
  /** 1-based rendered transcript line when the quoted text was found in the conversation. */
  sourceLine?: number
}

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

export type AuxiliaryRowConfig = {
  model: 'primary' | 'auxiliary' | 'automatic' | { provider: string; model: string }
  reasoningEffort?: string
}

export interface RuntimeApplyAuxiliaryParams {
  rows: Array<{ id: string; config: AuxiliaryRowConfig }>
}

export interface RuntimeApplyAuxiliaryResult {
  applied: string[]
  missing: string[]
  appliedConfigs?: Record<string, AuxiliaryRowConfig>
  appliedRawConfigs?: Record<string, AuxiliaryRowConfig>
  effectiveModels?: Record<string, unknown>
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

export interface CredentialDescribeItem {
  ref: string
  configured: boolean
  source?: string
  writable: boolean
  masked?: string
}

export interface CredentialsDescribeParams {
  refs: string[]
}

export interface CredentialsDescribeResult {
  items: Record<string, CredentialDescribeItem>
}

export interface CredentialsSetParams {
  ref: string
  /** Non-empty secret string to store, or null to unset from ~/.dsh/.credentials.yaml */
  value: string | null
}

export interface CredentialsSetResult {
  info: CredentialDescribeItem
}

export const APPROVAL_OUTCOMES = [
  'allowed-once',
  'rejected',
  'cancelled',
  'unavailable',
] as const

export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number]

export type PlanModeResult = 'committed' | 'queued' | 'cancelled' | 'noop'

export interface ModelSelectionOverride {
  provider?: string
  model?: string
  /** Adapter-owned opaque ReasoningEffortId */
  effort?: string
}

export interface TurnMetrics {
  /** Provider-reported output tokens over decode-timed steps in the turn. */
  outputTokens: number
  /** Summed first-token -> assistant/message wall time in milliseconds. */
  decodeMs: number
  /** Exact weighted decode throughput for the turn. */
  tokensPerSecond: number
}

export interface StatusSnapshot {
  provider: string
  model: string
  effort?: string
  routeSource: string
  permission: string
  /** Active DSH agent preset id (e.g. standard / chat / ptc / minimal). */
  mode?: string
  planMode: boolean
  planPending?: boolean
  cwd: string
  branch?: string
  worktreePath?: string
  contextTokens?: number
  contextWindow?: number
  contextPercent?: number
  /** Cumulative session cache-hit share of prompt-side billed input, 0..100. */
  cacheHitPercent?: number
}

export interface FileDiff {
  path: string
  oldText: string | null
  newText: string
}

export interface AskUserQuestionOption {
  label: string
  description?: string
}

export interface AskUserQuestionItem {
  id: string
  question: string
  detail?: string
  header?: string
  options?: AskUserQuestionOption[]
  multiSelect?: boolean
}

export interface AskUserQuestionAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

export interface AskUserQuestionAnswer {
  answers: AskUserQuestionAnswerItem[]
}

export interface ReasoningEffortOption {
  /** Opaque stable ReasoningEffortId accepted by DSH */
  id: string
  name: string
  description?: string
}

export interface ProviderModelEntry {
  id: string
  name: string
  description?: string
  contextWindow?: number
  /** Accepted request modalities when the backend resolves them; absent means unknown. */
  inputModalities?: ModelInputModality[]
  reasoning?: {
    efforts: ReasoningEffortOption[]
    defaultEffort?: string
  }
}

export interface ProviderCatalogEntry {
  id: string
  displayName?: string
  models: ProviderModelEntry[]
  error?: string
}

export interface PermissionCatalogEntry {
  name: string
  label?: string
  description?: string
}

export interface AgentModeEntry {
  id: string
  name: string
  description?: string
  supportsPlan: boolean
}

export interface SkillCatalogEntry {
  name: string
  description: string
}

export interface McpServerStatus {
  name: string
  status: string
  toolCount?: number
  lastError?: string
}

export interface RuntimeCapabilities {
  autoReview: boolean
  worktree: boolean
  mcp: boolean
  planMode: boolean
  compaction: boolean
}

export interface RuntimeInitParams {
  /** Remaining startup budget in ms shared from supervisor */
  timeoutMs?: number
  /** Human-readable description of effective CLI/Env route source */
  routeSource?: string
}

export interface RuntimeInitResult {
  dshVersion: string
  routeSource: string
  providers: ProviderCatalogEntry[]
  permissions: PermissionCatalogEntry[]
  modes?: AgentModeEntry[]
  skills: SkillCatalogEntry[]
  mcpServers: McpServerStatus[]
  capabilities: RuntimeCapabilities
}

export interface RuntimeShutdownResult {
  ok: true
}

export interface SessionCreateParams {
  cwd: string
  initialSelection?: ModelSelectionOverride
  initialPermission?: string
  initialMode?: string
}

export interface SessionCreateResult {
  sessionId: string
  status: StatusSnapshot
  skills?: SkillCatalogEntry[]
}

export interface SessionListItem {
  id: string
  title?: string
  cwd?: string
  updatedAt?: string
  live?: boolean
  /** DSH session origin when this session was created from another one. */
  origin?: 'subagent' | 'side' | 'rewind'
}

export interface SessionListResult {
  sessions: SessionListItem[]
}

export interface HistoryToolEntry {
  callId: string
  name: string
  argumentsJson?: string
  finished?: boolean
  ok: boolean
  summary: string
  diffs?: FileDiff[]
  error?: string
}

export type HistoryStep =
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; tool: HistoryToolEntry }
  | { kind: 'assistant'; text: string }

export interface HistoryTurn {
  turnId: string
  userText: string
  thinkingText?: string
  assistantText: string
  tools: HistoryToolEntry[]
  steps?: HistoryStep[]
  /** Image mapping entries referenced by this turn, when present. */
  images?: ImageReference[]
  /** Quote mapping entries referenced by this turn, when present. */
  quotes?: QuoteReference[]
  /** Runtime notification bodies delivered inside this turn (for example subagent settlement notices). */
  notices?: string[]
}

export interface SessionResumeParams {
  sessionId: string
  maxRecentTurns?: number
  overrideSelection?: ModelSelectionOverride
  overridePermission?: string
}

export interface SessionResumeResult {
  sessionId: string
  status: StatusSnapshot
  skills?: SkillCatalogEntry[]
  history: {
    totalTurns: number
    omittedTurns: number
    turns: HistoryTurn[]
    /** Session-wide image catalog, including turns omitted from the recent window. */
    images?: ImageReference[]
    /** Session-wide quote catalog, including turns omitted from the recent window. */
    quotes?: QuoteReference[]
  }
}

export interface SessionCompactParams {
  sessionId: string
}

export interface SessionCompactResult {
  compacted: boolean
  summarySeq?: number
  shadowedTokenCount?: number
}

export interface TurnSendParams {
  sessionId: string
  /** User prompt text, including trailing image/quote mapping blocks when present. */
  text: string
  files: string[]
  /** New images attached by this turn; order matches the mapping block `attached` entries. */
  images?: ImageReference[]
  /** Optional caller-supplied message identity used for lifecycle events; generated by the bridge when omitted. */
  messageId?: string
  mode: 'followup' | 'steer'
}

export interface TurnSendResult {
  accepted: true
  /** Identity of the admitted user message, used by steer lifecycle events. */
  messageId: string
}

export interface AgentSendParams {
  sessionId: string
  /** Target descendant subagent session registered with this bridge session. */
  agentSessionId: string
  text: string
  /**
   * `steer` targets the subagent's nearest step; `queue` delivers at its next turn.
   * Both wake an idle subagent into a new turn.
   */
  delivery: 'queue' | 'steer'
}

export interface AgentSendResult {
  messageId: string
}

export interface AgentInterruptParams {
  sessionId: string
  agentSessionId: string
}

export interface AgentInterruptResult {
  accepted: boolean
}

export interface TurnCancelParams {
  sessionId: string
}

export interface TurnCancelResult {
  cancelled: boolean
}

export interface ApprovalRespondParams {
  requestId: string
  outcome: ApprovalOutcome
}

export interface ApprovalRespondResult {
  ok: true
}

export interface QuestionRespondParams {
  requestId: string
  answer: AskUserQuestionAnswer
}

export interface QuestionRespondResult {
  ok: true
}

export interface ConfigSetModelParams {
  sessionId: string
  provider: string
  model: string
}

export interface ConfigSetModelResult {
  status: StatusSnapshot
  efforts: ReasoningEffortOption[]
  /** Model catalog default effort reported by the provider; not the resolved selection. */
  defaultEffort?: string
}

export interface ModelEffortPreviewTarget {
  provider: string
  model: string
  supported: string[]
}

export interface ConfigPreviewModelEffortsParams {
  sessionId: string
  targets: ModelEffortPreviewTarget[]
}

export interface ConfigPreviewModelEffortsResult {
  /** Provider -> model -> resolved default effort for the current session state. */
  efforts: ModelEffortPreviewMap
}

export interface ConfigSetEffortParams {
  sessionId: string
  effort: string
}

export interface ConfigSetEffortResult {
  status: StatusSnapshot
}

export interface ConfigSetPermissionParams {
  sessionId: string
  preset: string
}

export interface ConfigSetPermissionResult {
  status: StatusSnapshot
}

export interface ConfigSetPlanModeParams {
  sessionId: string
  active: boolean
}

export interface ConfigSetPlanModeResult {
  result: PlanModeResult
  status: StatusSnapshot
}

export interface WorktreeEntry {
  path: string
  branch?: string
  name?: string
  active: boolean
  managed: boolean
}

export interface WorktreeListParams {
  sessionId: string
}

export interface WorktreeListResult {
  isGitRepo: boolean
  repositoryRoot?: string
  currentPath: string
  items: WorktreeEntry[]
}

export type WorktreeActionParams =
  | { sessionId: string; action: 'create'; name?: string; from?: string }
  | { sessionId: string; action: 'enter'; name: string }
  | { sessionId: string; action: 'exit' }

export interface WorktreeActionResult {
  path: string
  branch?: string
  repositoryRoot?: string
  status: StatusSnapshot
  skills?: SkillCatalogEntry[]
}

export interface McpStatusParams {
  restart?: string
}

export interface McpStatusResult {
  servers: McpServerStatus[]
}

export type AccountSignInPhase =
  | 'initializing' | 'waiting-browser' | 'exchanging' | 'committing'
  | 'succeeded' | 'cancelled' | 'expired' | 'failed'

export interface AccountAttemptSnapshot {
  id: string
  phase: AccountSignInPhase
  authorizeUrl?: string
  expiresAt?: number
  errorCode?: string
}

export interface AccountWalletEntry {
  currency: 'CNY' | 'USD'
  balance: string
}

export interface AccountProfileSummary {
  id: string | null
  name: string | null
  contact: string | null
}

export interface AccountBalanceSummary {
  wallets: AccountWalletEntry[]
  bonusWallets: AccountWalletEntry[]
}

export interface AccountStateParams {
  /** 默认 false（零网络 I/O，仅读本地状态）；true 时尝试拉取 profile/balance */
  includeDetails?: boolean
  locale?: 'zh' | 'en'
}

export interface AccountStateResult {
  status: 'signed-out' | 'credential-stored'
  attempt: AccountAttemptSnapshot | null
  profile?: AccountProfileSummary
  balance?: AccountBalanceSummary
  webServerReady: boolean
}

export interface AccountSignInParams { locale?: 'zh' | 'en' }
export interface AccountCancelSignInParams { attemptId: string }
export interface AccountSignOutParams { locale?: 'zh' | 'en' }

export interface ProviderDiscoverModelsParams {
  api: PiAiProtocol | string
  baseURL: string
  apiKey?: string
  provider?: string
}

export interface DiscoveredModelEntry {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  inputModalities?: ModelInputModality[]
}

export interface ProviderDiscoverModelsResult {
  models: DiscoveredModelEntry[]
}

export interface RuntimeRefreshProvidersResult {
  providers: ProviderCatalogEntry[]
}

export interface BridgeMethodMap {
  'runtime.init': { params: RuntimeInitParams; result: RuntimeInitResult }
  'runtime.shutdown': { params: Record<string, never>; result: RuntimeShutdownResult }
  'session.create': { params: SessionCreateParams; result: SessionCreateResult }
  'session.list': { params: Record<string, never>; result: SessionListResult }
  'session.resume': { params: SessionResumeParams; result: SessionResumeResult }
  'session.compact': { params: SessionCompactParams; result: SessionCompactResult }
  'turn.send': { params: TurnSendParams; result: TurnSendResult }
  'turn.cancel': { params: TurnCancelParams; result: TurnCancelResult }
  'agent.send': { params: AgentSendParams; result: AgentSendResult }
  'agent.interrupt': { params: AgentInterruptParams; result: AgentInterruptResult }
  'approval.respond': { params: ApprovalRespondParams; result: ApprovalRespondResult }
  'question.respond': { params: QuestionRespondParams; result: QuestionRespondResult }
  'config.setModel': { params: ConfigSetModelParams; result: ConfigSetModelResult }
  'config.previewModelEfforts': { params: ConfigPreviewModelEffortsParams; result: ConfigPreviewModelEffortsResult }
  'config.setEffort': { params: ConfigSetEffortParams; result: ConfigSetEffortResult }
  'config.setPermission': { params: ConfigSetPermissionParams; result: ConfigSetPermissionResult }
  'config.setPlanMode': { params: ConfigSetPlanModeParams; result: ConfigSetPlanModeResult }
  'worktree.list': { params: WorktreeListParams; result: WorktreeListResult }
  'worktree.action': { params: WorktreeActionParams; result: WorktreeActionResult }
  'mcp.status': { params: McpStatusParams; result: McpStatusResult }
  'credentials.describe': { params: CredentialsDescribeParams; result: CredentialsDescribeResult }
  'credentials.set': { params: CredentialsSetParams; result: CredentialsSetResult }
  'account.state': { params: AccountStateParams; result: AccountStateResult }
  'account.signIn': { params: AccountSignInParams; result: AccountStateResult }
  'account.cancelSignIn': { params: AccountCancelSignInParams; result: AccountStateResult }
  'account.signOut': { params: AccountSignOutParams; result: AccountStateResult }
  'provider.discoverModels': { params: ProviderDiscoverModelsParams; result: ProviderDiscoverModelsResult }
  'runtime.refreshProviders': { params: Record<string, never>; result: RuntimeRefreshProvidersResult }
  'runtime.applyAuxiliary': { params: RuntimeApplyAuxiliaryParams; result: RuntimeApplyAuxiliaryResult }
}

export type BridgeMethod = keyof BridgeMethodMap

export const BRIDGE_METHODS = [
  'runtime.init',
  'runtime.shutdown',
  'session.create',
  'session.list',
  'session.resume',
  'session.compact',
  'turn.send',
  'turn.cancel',
  'agent.send',
  'agent.interrupt',
  'approval.respond',
  'question.respond',
  'config.setModel',
  'config.previewModelEfforts',
  'config.setEffort',
  'config.setPermission',
  'config.setPlanMode',
  'worktree.list',
  'worktree.action',
  'mcp.status',
  'credentials.describe',
  'credentials.set',
  'account.state',
  'account.signIn',
  'account.cancelSignIn',
  'account.signOut',
  'provider.discoverModels',
  'runtime.refreshProviders',
  'runtime.applyAuxiliary',
] as const satisfies readonly BridgeMethod[]

export type BridgeEvent =
  | { kind: 'turn.started'; sessionId: string; turnId: string }
  | { kind: 'text.delta'; turnId: string; channel: 'assistant' | 'thinking'; text: string }
  | { kind: 'turn.step-started'; turnId: string; step: number }
  | { kind: 'turn.stream-reset'; turnId: string }
  | { kind: 'steer.received'; messageId: string }
  | { kind: 'steer.requeued'; messageId: string }
  | { kind: 'steer.claimed'; messageId: string }
  | { kind: 'steer.discarded'; messageId: string }
  | { kind: 'tool.call.delta'; turnId: string; callId: string; name?: string; argumentsDelta: string }
  | { kind: 'tool.started'; turnId: string; callId: string; name: string; argumentsJson: string }
  | {
      kind: 'tool.finished'
      turnId: string
      callId: string
      name: string
      ok: boolean
      summary: string
      diffs?: FileDiff[]
      error?: string
    }
  | {
      kind: 'approval.requested'
      requestId: string
      toolName: string
      callId?: string
      reason?: string
      displayReason?: string
    }
  | { kind: 'question.requested'; requestId: string; questions: AskUserQuestionItem[] }
  | { kind: 'mcp.updated'; servers: McpServerStatus[] }
  | { kind: 'status.updated'; status: StatusSnapshot }
  | { kind: 'turn.finished'; turnId: string; reason: 'completed' | 'cancelled' | 'error'; error?: string; metrics?: TurnMetrics }
  | { kind: 'account.updated'; state: AccountStateResult }
  | {
      /** A descendant subagent session registered with this bridge session. */
      kind: 'subagent.started'
      agentSessionId: string
      parentSessionId: string
      /** Parent-owned delegation tool call that produced this child, when bound. */
      parentCallId?: string
      name: string
      label?: string
      depth: number
      mode: 'one-shot' | 'continuable' | 'external' | 'unknown'
    }
  | {
      /** One complete assistant/thinking message appended by a descendant session. */
      kind: 'subagent.text'
      agentSessionId: string
      turnId?: string
      channel: 'assistant' | 'thinking'
      text: string
    }
  | {
      kind: 'subagent.tool.started'
      agentSessionId: string
      turnId?: string
      callId: string
      name: string
      argumentsJson: string
    }
  | {
      kind: 'subagent.tool.finished'
      agentSessionId: string
      turnId?: string
      callId: string
      name: string
      ok: boolean
      summary: string
      diffs?: FileDiff[]
      error?: string
    }
  | { kind: 'subagent.turn.started'; agentSessionId: string; turnId: string }
  | { kind: 'subagent.turn.finished'; agentSessionId: string; turnId: string; reason: 'completed' | 'cancelled' | 'error'; error?: string }
  | {
      /** A descendant settled; the closing text comes from its settlement notice. */
      kind: 'subagent.finished'
      agentSessionId: string
      parentSessionId: string
      name?: string
      label?: string
      summary?: string
      closingText?: string
      stopReason?: string
    }
  | {
      /** Runtime notification delivered as a user message of a non-user source inside one turn. */
      kind: 'turn.notice'
      turnId: string
      text: string
      summary?: string
      stopReason?: string
      agentSessionId?: string
      name?: string
    }

export interface WireError {
  code: string
  message: string
}

export type WireMessage =
  | { type: 'req'; id: string; method: BridgeMethod; params: unknown }
  | { type: 'res'; id: string; ok: true; result: unknown }
  | { type: 'res'; id: string; ok: false; error: WireError }
  | { type: 'event'; seq: number; event: BridgeEvent }

export class ProtocolError extends Error {
  readonly code: string

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ProtocolError'
    this.code = code
  }
}

export interface DisconnectInfo {
  reason: string
  code?: number | null
  signal?: string | null
  logPath?: string
}

export interface ClientEngine {
  init(params?: RuntimeInitParams): Promise<RuntimeInitResult>
  shutdown(): Promise<RuntimeShutdownResult>
  createSession(params: SessionCreateParams): Promise<SessionCreateResult>
  listSessions(): Promise<SessionListResult>
  resumeSession(params: SessionResumeParams): Promise<SessionResumeResult>
  compactSession(params: SessionCompactParams): Promise<SessionCompactResult>
  sendTurn(params: TurnSendParams): Promise<TurnSendResult>
  cancelTurn(params: TurnCancelParams): Promise<TurnCancelResult>
  agentSend(params: AgentSendParams): Promise<AgentSendResult>
  agentInterrupt(params: AgentInterruptParams): Promise<AgentInterruptResult>
  respondApproval(params: ApprovalRespondParams): Promise<ApprovalRespondResult>
  respondQuestion(params: QuestionRespondParams): Promise<QuestionRespondResult>
  setModel(params: ConfigSetModelParams): Promise<ConfigSetModelResult>
  previewModelEfforts(params: ConfigPreviewModelEffortsParams): Promise<ConfigPreviewModelEffortsResult>
  setEffort(params: ConfigSetEffortParams): Promise<ConfigSetEffortResult>
  setPermission(params: ConfigSetPermissionParams): Promise<ConfigSetPermissionResult>
  setPlanMode(params: ConfigSetPlanModeParams): Promise<ConfigSetPlanModeResult>
  listWorktrees(params: WorktreeListParams): Promise<WorktreeListResult>
  runWorktreeAction(params: WorktreeActionParams): Promise<WorktreeActionResult>
  getMcpStatus(params?: McpStatusParams): Promise<McpStatusResult>
  describeCredentials(params: CredentialsDescribeParams): Promise<CredentialsDescribeResult>
  setCredential(params: CredentialsSetParams): Promise<CredentialsSetResult>
  accountState(params?: AccountStateParams): Promise<AccountStateResult>
  accountSignIn(params?: AccountSignInParams): Promise<AccountStateResult>
  accountCancelSignIn(params: AccountCancelSignInParams): Promise<AccountStateResult>
  accountSignOut(params?: AccountSignOutParams): Promise<AccountStateResult>
  discoverModels(params: ProviderDiscoverModelsParams): Promise<ProviderDiscoverModelsResult>
  refreshProviders(): Promise<RuntimeRefreshProvidersResult>
  applyAuxiliary(params: RuntimeApplyAuxiliaryParams): Promise<RuntimeApplyAuxiliaryResult>
  onEvent(listener: (event: BridgeEvent, seq: number) => void): () => void
  onDisconnect(listener: (info: DisconnectInfo) => void): () => void
  close(): void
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
