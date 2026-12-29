import type {
  AccountSignInPhase,
  AskUserQuestionAnswer,
  AskUserQuestionItem,
  ApprovalOutcome,
  FileDiff,
  ImageMediaType,
} from '../protocol/types.js'

export type DshDisposer = () => void

export interface DshImageAttachmentRef {
  readonly attachmentId: string
  readonly mediaType: ImageMediaType
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
  readonly originalDimensions?: { readonly width: number; readonly height: number }
}

export interface DshSaveImageAttachment {
  readonly data: Uint8Array
  readonly mediaType: ImageMediaType
  readonly name?: string
}

export interface DshAttachmentStore {
  saveImages(inputs: readonly DshSaveImageAttachment[]): Promise<readonly DshImageAttachmentRef[]>
}

export interface DshContentBlock {
  readonly type: string
  readonly text?: string
  readonly attachment?: DshImageAttachmentRef
}

export interface DshUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly DshContentBlock[]
  readonly source: { readonly kind: string } & Record<string, unknown>
}

export interface DshMessage {
  readonly id?: string
  readonly role?: string
  readonly content?: readonly DshContentBlock[]
  readonly source?: { readonly kind?: string }
  readonly toolCallId?: string
  readonly isError?: boolean
  readonly interrupted?: boolean
}

export interface DshSessionEvent {
  readonly type: string
  readonly seq?: number
  readonly time?: number
  readonly data?: unknown
  readonly payload?: unknown
}

export interface DshSession {
  readonly id: string
}

export interface DshModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface DshAgentModel {
  current(): DshModelSelection | undefined
  select(selection: DshModelSelection): void
}

export interface DshInbox {
  readonly nextStep: readonly DshUserMessage[]
  readonly nextTurn: readonly DshUserMessage[]
}

export interface DshAgent {
  readonly id: string
  readonly ctx: DshContext
  readonly session: DshSession
  readonly status: string
  readonly inbox?: DshInbox
  readonly model: DshAgentModel
  followup(message: DshUserMessage): void
  steer(message: DshUserMessage): void
  cancel(cause: { readonly kind: 'user' }, options?: { readonly keepInbox?: boolean }): void
  whenIdle(): Promise<void>
}

export interface DshAgentHandle {
  readonly agent: DshAgent
  dispose(): Promise<void>
}

export interface DshAgentOptions {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface DshAgents {
  create(options: {
    readonly sessionId: string
    readonly meta?: { readonly cwd?: string; readonly agentPreset?: string }
    readonly agentOptions?: DshAgentOptions
    readonly setup?: (agentCtx: DshContext, agent: DshAgent) => Promise<void> | void
    readonly signal?: AbortSignal
  }): Promise<DshAgentHandle>
  resume(options: {
    readonly resumeSessionId: string
    readonly agentOptions?: DshAgentOptions
    readonly setup?: (agentCtx: DshContext, agent: DshAgent) => Promise<void> | void
    readonly signal?: AbortSignal
  }): Promise<DshAgentHandle>
  get?(id: string): DshAgent | undefined
}

export interface DshAgentPresetInfo {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly broken?: string
}

export interface DshAgentPresets {
  readonly defaultId?: string
  list(): Promise<readonly DshAgentPresetInfo[]>
  resolve(id?: string): Promise<DshAgentPresetInfo>
  mount(agentCtx: DshContext, id?: string): Promise<DshAgentPresetInfo>
  composedPreset(agentCtx: DshContext): string | undefined
  presetForSession(session: DshSession): string | null
  serviceFor<T = unknown>(agent: { readonly ctx: DshContext }, name: string): T | undefined
}

export interface DshAgentDefaultModel {
  currentSelection(): DshModelSelection | undefined
}

export interface DshSessionListRow {
  readonly header: {
    readonly id: string
    readonly cwd?: string
    readonly createdAt?: string
    readonly updatedAt?: string
    readonly title?: string
    /** DSH product classification when the session was created from another one. */
    readonly origin?: 'subagent' | 'side' | 'rewind'
  }
  readonly live?: boolean
  readonly persisted?: boolean
}

export interface DshSessionQuery {
  listSessions(): Promise<readonly DshSessionListRow[]> | readonly DshSessionListRow[]
  readSession(sessionId: string): Promise<{
    readonly session?: DshSession
    readonly events: readonly DshSessionEvent[]
  }>
}

export interface DshWorkingDirectory {
  get(session: DshSession): string | undefined
  ensure(agent: DshAgent, signal?: AbortSignal): Promise<string>
  set(agent: DshAgent, path: string, signal?: AbortSignal): Promise<void> | void
}

export interface DshLlmProviderInfo {
  readonly id: string
  readonly name?: string
}

export interface DshLlmModelInfo {
  readonly provider: string
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface DshLlmResolvedModelInfo extends DshLlmModelInfo {
  readonly context?: { readonly contextWindow: number }
  readonly inputModalities?: readonly string[]
  readonly reasoning?: {
    readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
    readonly defaultEffort?: string
  }
}

export interface DshLlmDiscoveryRequest {
  readonly api?: string
  readonly baseURL?: string
  readonly apiKey?: string
  readonly provider?: string
}

export interface DshLlmDiscoveredModel {
  readonly id: string
  readonly name?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly inputModalities?: readonly string[]
}

export interface DshLlm {
  listProviders(): readonly DshLlmProviderInfo[]
  listModels(provider: string): Promise<readonly DshLlmModelInfo[]>
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<DshLlmResolvedModelInfo>
  discoverModels?(
    settingsNs: string,
    request: DshLlmDiscoveryRequest,
    signal?: AbortSignal,
  ): Promise<readonly DshLlmDiscoveredModel[]>
}

export interface DshAccountClientMetadata {
  readonly version: string
  readonly locale: string
  readonly timezoneOffsetSeconds: number
}

export interface DshAccountAttemptView {
  readonly id: string
  readonly phase: AccountSignInPhase
  readonly authorizeUrl?: string
  readonly expiresAt?: number
  readonly errorCode?: string
}

export interface DshAccountView {
  readonly status: 'signed-out' | 'credential-stored'
  readonly attempt: DshAccountAttemptView | null
}

export interface DshAccountUpdate {
  readonly type: 'snapshot' | 'credentials-changed' | string
  readonly state: DshAccountView
}

export type DshAccountProfileResult =
  | {
      readonly status: 'ready'
      readonly value: { readonly id?: string | null; readonly name?: string | null; readonly contact?: string | null }
    }
  | { readonly status: 'failed' }

export type DshAccountBalanceResult =
  | {
      readonly status: 'ready'
      readonly value: readonly { readonly currency: 'CNY' | 'USD'; readonly balance: string }[]
      readonly bonusWallets: readonly { readonly currency: 'CNY' | 'USD'; readonly balance: string }[]
    }
  | { readonly status: 'failed' }

export interface DshDeepSeekAccount {
  getState(): Promise<DshAccountView>
  getProfile(client: DshAccountClientMetadata): Promise<DshAccountProfileResult | null>
  getBalance(client: DshAccountClientMetadata): Promise<DshAccountBalanceResult | null>
  startSignIn(
    client: DshAccountClientMetadata,
    callbackOrigin: string,
    loginSource: 'web' | 'desktop',
  ): Promise<DshAccountView>
  cancelSignIn(attemptId: string): Promise<DshAccountView>
  signOut(client: DshAccountClientMetadata): Promise<DshAccountView>
  watch(signal: AbortSignal): AsyncIterable<DshAccountUpdate>
}

export interface DshWebServer {
  getOrigin(): string
}

export interface DshSkillResourceBase {
  readonly kind: 'directory'
  readonly path: string
}

export interface DshSkillSummary {
  readonly path?: string
  readonly name: string
  readonly description?: string
  readonly whenToUse?: string
  readonly source?: string
  readonly provider?: string
  readonly resourceBase?: DshSkillResourceBase
  readonly invocation?: {
    readonly modelInvocable?: boolean
    readonly userInvocable?: boolean
  }
}

export interface DshSkillCandidate extends DshSkillSummary {
  readonly description: string
  readonly invocation: {
    readonly modelInvocable: boolean
    readonly userInvocable: boolean
  }
  readonly source: string
  readonly provider: string
  readonly rank: number
  readonly locator: unknown
}

export interface DshSkillDefinition extends DshSkillSummary {
  readonly description: string
  readonly invocation: {
    readonly modelInvocable: boolean
    readonly userInvocable: boolean
  }
  readonly source: string
  readonly provider: string
  readonly content: string
}

export interface DshSkillProvider {
  readonly name: string
  list(options: { readonly signal?: AbortSignal }): Promise<{
    readonly candidates: readonly DshSkillCandidate[]
    readonly complete: boolean
  }>
  get(
    candidate: DshSkillCandidate,
    options: { readonly signal?: AbortSignal },
  ): Promise<DshSkillDefinition | undefined>
}

export interface DshSkillProviderControl {
  readonly signal: AbortSignal
  invalidate(): void
}

export interface DshSkills {
  list(options?: { readonly cwd?: string; readonly scope?: unknown }): Promise<readonly DshSkillSummary[]>
  registerProvider?(create: (control: DshSkillProviderControl) => DshSkillProvider): DshDisposer
}

export interface DshPermissionOption {
  readonly value: string
  readonly name?: string
  readonly description?: string
}

export interface DshPermissionPresets {
  current(session: DshSession): string
  set(session: DshSession, name: string): void
  catalog(): {
    readonly options: readonly DshPermissionOption[]
    readonly defaultOptions?: readonly DshPermissionOption[]
    readonly defaultPreset?: string
  }
  resolve?(name: string): unknown
}

export interface DshApprovalRequest {
  readonly agent?: DshAgent
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: string | Record<string, string>
  readonly signal?: AbortSignal
}

export interface DshUserQuestionRequest {
  readonly agent?: DshAgent
  readonly questions: readonly AskUserQuestionItem[]
  readonly signal?: AbortSignal
}

export interface DshWorktreeResult {
  readonly path: string
  readonly branch?: string
  readonly baseCommit?: string
  readonly repositoryRoot?: string
}

export interface DshWorktrees {
  create(
    agent: DshAgent,
    request?: { readonly name?: string; readonly from?: string; readonly fetch?: boolean },
    signal?: AbortSignal,
  ): Promise<DshWorktreeResult>
  enter(agent: DshAgent, request: { readonly name: string }, signal?: AbortSignal): Promise<DshWorktreeResult>
  exit(agent: DshAgent, signal?: AbortSignal): Promise<DshWorktreeResult>
}

export interface DshMcpServerStatus {
  readonly state: string
  readonly reason?: string
  readonly lastError?: string
  readonly toolCount?: number
  readonly connectedAt?: number | string
}

export interface DshMcpServerView {
  readonly name: string
  readonly configured?: boolean
  readonly status?: DshMcpServerStatus
}

export interface DshMcpManager {
  list(): readonly DshMcpServerView[]
  whenSettled(signal: AbortSignal): Promise<readonly string[]>
  restart(name: string): Promise<void>
}

export interface DshPlanMode {
  get(agent: DshAgent): { readonly active: boolean; readonly pending?: boolean }
  set(agent: DshAgent, active: boolean): 'committed' | 'queued' | 'cancelled' | 'noop'
}

export interface DshTokenMeter {
  contextPressure(session: DshSession): { readonly pressureTokens?: number; readonly contextWindow?: number }
  measure?(session: DshSession): unknown
}

export interface DshCompactionResult {
  readonly summarySeq?: number
  readonly shadowedTokenCount?: number
}

export interface DshCompaction {
  compactNow(agent: DshAgent, signal: AbortSignal, sourceCommandId?: string): Promise<DshCompactionResult | null>
}

export interface DshLoaderEntry {
  options: { id?: string; name?: string; config?: unknown }
  disabled?: boolean
  fiber?: {
    uid?: number | null
    rawConfig: unknown
    effectiveConfig: unknown
    resolveConfig(raw: unknown): unknown
  }
}

export interface DshLoaderLike {
  entries(): Iterable<DshLoaderEntry>
}

export interface DshLoader {
  await(): Promise<void>
  entries?(): Iterable<DshLoaderEntry>
  root?: unknown
}

export interface DshCredentialInfo {
  readonly configured: boolean
  readonly source?: string
  readonly writable: boolean
  readonly masked?: string
}

export interface DshCredentials {
  readonly ready?: boolean
  describe?(ref: string): Promise<DshCredentialInfo>
  set?(ref: string, value: string): Promise<void>
  unset?(ref: string): Promise<void>
}

export interface DshSessionProjections {
  get?(session: DshSession, key: string): unknown
}

export interface DshAssistantChunk {
  readonly type: 'text-delta' | 'reasoning-delta' | 'tool-call-delta' | string
  readonly text?: string
  readonly index?: number
  readonly id?: string
  readonly name?: string
  readonly argumentsDelta?: string
}

export interface DshAssistantStreamEvent {
  readonly agent: DshAgent
  readonly frame:
    | {
        readonly type: 'start'
        readonly turn: number | string
        readonly attemptId?: string
        readonly revision?: number
      }
    | {
        readonly type: 'chunk'
        readonly turn?: number | string
        readonly chunk: DshAssistantChunk
        readonly attemptId?: string
        readonly revision?: number
      }
    | {
        readonly type: 'end'
        readonly turn?: number | string
        readonly attemptId?: string
        readonly revision?: number
      }
}

/** One text part addressed to a subagent inbox; images are not sent from the CLI control path. */
export interface DshSubagentPromptPart {
  readonly type: 'text'
  readonly text: string
}

/**
 * User-authority control face of the DSH subagent runtime
 * (`SubagentRuntime.prompt` / `interruptByUser`). Present when the runtime's
 * subagent service is composed.
 */
export interface DshSubagents {
  /** Deliver one human message to a continuable child's inbox. */
  prompt(
    request: {
      readonly requestId: string
      readonly childSessionId: string
      readonly delivery: 'queue' | 'steer'
      readonly content: readonly DshSubagentPromptPart[]
    },
    signal: AbortSignal,
  ): Promise<{ readonly messageId: string }>
  /** Ask a child to stop its current execution; idle or absent targets are no-ops. */
  interruptByUser(childSessionId: string): { readonly accepted: true }
}

export interface DshContext {
  on(event: string, listener: (...args: never[]) => unknown): DshDisposer
  get?(name: string): unknown
  effect?(callback: () => DshDisposer | Promise<DshDisposer>): void
  readonly agents: DshAgents
  readonly agentDefaultModel: DshAgentDefaultModel
  readonly sessionQuery: DshSessionQuery
  readonly workingDirectory: DshWorkingDirectory
  readonly llm: DshLlm
  readonly skills: DshSkills
  readonly credentials: DshCredentials
  readonly approval?: unknown
  readonly userQuestions?: unknown
  readonly permissionPresets?: DshPermissionPresets
  readonly worktrees?: DshWorktrees
  readonly mcpManager?: DshMcpManager
  readonly planMode?: DshPlanMode
  readonly tokenMeter?: DshTokenMeter
  readonly compaction?: DshCompaction
  readonly sessionProjections?: DshSessionProjections
  readonly loader?: DshLoader
  readonly deepseekAccount?: DshDeepSeekAccount
  readonly webServer?: DshWebServer
  readonly subagents?: DshSubagents
}

export function getOptionalService<T>(ctx: DshContext, key: string): T | undefined {
  try {
    return ctx.get?.(key) as T | undefined
  } catch {
    return undefined
  }
}

export type DshApprovalAnswer = ApprovalOutcome
export type DshQuestionAnswer = AskUserQuestionAnswer
export type DshFileDiff = FileDiff
