/**
 * Pure in-memory MockEngine implementing ClientEngine for decoupled frontend
 * development and deterministic ANSI/state-machine testing.
 */

import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  ProtocolError,
  type AccountAttemptSnapshot,
  type AccountBalanceSummary,
  type AccountCancelSignInParams,
  type AccountProfileSummary,
  type AccountSignInParams,
  type AccountSignInPhase,
  type AccountSignOutParams,
  type AccountStateParams,
  type AccountStateResult,
  type ApprovalOutcome,
  type ApprovalRespondParams,
  type AskUserQuestionAnswer,
  type AskUserQuestionItem,
  type BridgeEvent,
  type ClientEngine,
  type ConfigPreviewModelEffortsParams,
  type ConfigPreviewModelEffortsResult,
  type ConfigSetEffortParams,
  type ConfigSetModelParams,
  type ConfigSetPermissionParams,
  type ConfigSetPlanModeParams,
  type CredentialDescribeItem,
  type CredentialsDescribeParams,
  type CredentialsSetParams,
  type DiscoveredModelEntry,
  type DisconnectInfo,
  type FileDiff,
  type HistoryStep,
  type HistoryToolEntry,
  type HistoryTurn,
  type ImageReference,
  type McpServerStatus,
  type McpStatusParams,
  type ProviderCatalogEntry,
  type ProviderDiscoverModelsParams,
  type QuoteReference,
  type ProviderDiscoverModelsResult,
  type QuestionRespondParams,
  type ReasoningEffortOption,
  type RuntimeApplyAuxiliaryParams,
  type RuntimeApplyAuxiliaryResult,
  type RuntimeInitParams,
  type RuntimeInitResult,
  type SessionCompactParams,
  type SessionCreateParams,
  type SessionCreateResult,
  type SessionListItem,
  type SessionResumeParams,
  type SessionResumeResult,
  type StatusSnapshot,
  type AgentInterruptParams,
  type AgentSendParams,
  type TurnCancelParams,
  type TurnMetrics,
  type TurnSendParams,
  type WorktreeActionParams,
  type WorktreeEntry,
  type WorktreeListParams,
} from './types.js'
import { parsePromptMapBlocks } from './prompt-maps.js'
import { ModelEffortPolicy } from './model-effort-policy.js'
import { toImageReferences } from './image-refs.js'
import { listBuiltinModes } from './mode-metadata.js'

function readRecommendedDshVersion(): string {
  const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url))
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  } catch (err) {
    throw new Error(`MockEngine failed to read ${pkgPath}: ${(err as Error).message}`, { cause: err })
  }
  const compat =
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { dshCompat?: unknown }).dshCompat
      : undefined
  const recommended =
    compat !== null && typeof compat === 'object' && !Array.isArray(compat)
      ? (compat as { recommended?: unknown }).recommended
      : undefined
  if (typeof recommended !== 'string' || recommended.trim() === '') {
    throw new Error(`MockEngine missing dshCompat.recommended in ${pkgPath}`)
  }
  return recommended.trim()
}

const DEFAULT_MOCK_DSH_VERSION = readRecommendedDshVersion()

export interface MockTurnContext {
  sessionId: string
  turnId: string
  params: TurnSendParams
  signal: AbortSignal
  emit: (event: BridgeEvent) => void
  requestApproval: (req: {
    toolName: string
    callId?: string
    reason?: string
    displayReason?: string
  }) => Promise<ApprovalOutcome>
  requestQuestion: (questions: AskUserQuestionItem[]) => Promise<AskUserQuestionAnswer>
}

export type MockTurnDriver = (ctx: MockTurnContext) => Promise<void>

export type MockAccountSignInTerminalPhase = Extract<
  AccountSignInPhase,
  'succeeded' | 'cancelled' | 'expired' | 'failed'
>

export interface MockAccountSignInContext {
  attemptId: string
  params: AccountSignInParams
  signal: AbortSignal
  emitPhase: (
    phase: AccountSignInPhase,
    extra?: Partial<Omit<AccountAttemptSnapshot, 'id' | 'phase'>>,
  ) => void
}

export type MockAccountSignInDriver = (ctx: MockAccountSignInContext) => Promise<void>

export interface MockEngineOptions {
  dshVersion?: string
  routeSource?: string
  providers?: ProviderCatalogEntry[]
  skills?: Array<{ name: string; description: string }>
  mcpServers?: McpServerStatus[]
  initialStatus?: Partial<StatusSnapshot>
  initialHistory?: Record<string, HistoryTurn[]>
  onTurn?: MockTurnDriver
  /** Exact provider usage/decode timing attached to completed turn.finished events. */
  turnMetrics?: { outputTokens: number; decodeMs: number }
  accountState?: Partial<AccountStateResult>
  /** 'stepped' 在返回 waiting-browser 后按步推送终态；'immediate' 在返回前同步推进到终态。默认 'stepped' */
  signInMode?: 'stepped' | 'immediate'
  /** 步进模式下相邻阶段间隔 ms（<=0 用 0ms 定时器让出事件循环），默认 10 */
  signInStepDelayMs?: number
  signInTerminalPhase?: MockAccountSignInTerminalPhase
  signInErrorCode?: string
  onAccountSignIn?: MockAccountSignInDriver
  discoverModelsResult?: DiscoveredModelEntry[]
  discoverModelsError?: ProtocolError | Error | string
  onDiscoverModels?: (params: ProviderDiscoverModelsParams) => ProviderDiscoverModelsResult | Promise<ProviderDiscoverModelsResult>
  onRefreshProviders?: () => ProviderCatalogEntry[]
}

interface MockSessionRecord {
  status: StatusSnapshot
  history: HistoryTurn[]
  images: Map<number, string>
}

function uniqueQuoteReferences(entries: readonly QuoteReference[]): QuoteReference[] {
  const seen = new Set<number>()
  const result: QuoteReference[] = []
  for (const entry of entries) {
    if (
      !Number.isSafeInteger(entry.index) ||
      entry.index < 1 ||
      entry.text.length === 0 ||
      !['session', 'clipboard', 'snippet'].includes(entry.source) ||
      (entry.sourceLine !== undefined && (!Number.isSafeInteger(entry.sourceLine) || entry.sourceLine < 1)) ||
      seen.has(entry.index)
    ) {
      continue
    }
    seen.add(entry.index)
    result.push({
      index: entry.index,
      text: entry.text,
      source: entry.source,
      ...(entry.sourceLine !== undefined ? { sourceLine: entry.sourceLine } : {}),
    })
  }
  return result
}

function normalizeStoredHistory(turns: readonly HistoryTurn[]): {
  turns: HistoryTurn[]
  images: Map<number, string>
} {
  const imageCatalog = new Map<number, string>()
  const normalized = turns.map((turn) => {
    const parsed = parsePromptMapBlocks(turn.userText)
    const turnImages = toImageReferences(
      turn.images ?? parsed.images.map(({ index, path }) => ({ index, path })),
    )
    for (const image of turnImages) {
      if (!imageCatalog.has(image.index)) imageCatalog.set(image.index, image.path)
    }
    const turnQuotes = uniqueQuoteReferences(turn.quotes ?? parsed.quotes)
    return {
      ...turn,
      userText: parsed.text,
      ...(turnImages.length > 0 ? { images: turnImages } : {}),
      ...(turnQuotes.length > 0 ? { quotes: turnQuotes } : {}),
    }
  })
  return { turns: normalized, images: imageCatalog }
}

interface ActiveTurnHistory {
  record: MockSessionRecord
  turn: HistoryTurn
  steps: HistoryStep[]
  toolSteps: Map<string, HistoryToolEntry>
  finishedCallIds: Set<string>
}

function appendMockTextStep(steps: HistoryStep[], kind: 'thinking' | 'assistant', text: string): void {
  if (text === '') return
  const last = steps[steps.length - 1]
  if (last?.kind === kind) {
    last.text += text
    return
  }
  steps.push({ kind, text })
}

const DEFAULT_EFFORTS: ReasoningEffortOption[] = [
  { id: 'low', name: 'Low' },
  { id: 'medium', name: 'Medium' },
  { id: 'high', name: 'High' },
]

const DEFAULT_PROVIDERS: ProviderCatalogEntry[] = [
  {
    id: 'mock-provider',
    displayName: 'Mock Provider',
    models: [
      {
        id: 'mock-pro',
        name: 'Mock Pro',
        contextWindow: 128_000,
        reasoning: { efforts: DEFAULT_EFFORTS, defaultEffort: 'medium' },
      },
      {
        id: 'mock-lite',
        name: 'Mock Lite',
        contextWindow: 64_000,
      },
    ],
  },
]

export class MockEngine implements ClientEngine {
  private seq = 0
  private nextSessionNum = 0
  private nextTurnNum = 0
  private nextReqNum = 0
  private readonly eventListeners = new Set<(event: BridgeEvent, seq: number) => void>()
  private readonly disconnectListeners = new Set<(info: DisconnectInfo) => void>()
  private readonly sessions = new Map<string, MockSessionRecord>()
  private readonly worktrees = new Map<string, WorktreeEntry[]>()
  private activeSessionId: string | null = null
  private activeTurnAbort: AbortController | null = null
  private activeTurnId: string | null = null
  private activeTurnHistory: ActiveTurnHistory | null = null
  private pendingApproval: {
    requestId: string
    resolve: (outcome: ApprovalOutcome) => void
  } | null = null
  private pendingQuestion: {
    requestId: string
    resolve: (answer: AskUserQuestionAnswer) => void
    reject: (err: Error) => void
  } | null = null
  private turnDriver: MockTurnDriver
  private readonly initSnapshot: RuntimeInitResult
  private readonly baseStatus: StatusSnapshot
  private readonly storedCredentials = new Map<string, string>()
  private closed = false

  private accountStatus: AccountStateResult['status']
  private accountAttempt: AccountAttemptSnapshot | null
  private readonly webServerReady: boolean
  private accountProfile: AccountProfileSummary
  private accountBalance: AccountBalanceSummary
  private readonly signInMode: 'stepped' | 'immediate'
  private readonly signInStepDelayMs: number
  private readonly signInTerminalPhase: MockAccountSignInTerminalPhase
  private readonly signInErrorCode: string
  private accountSignInDriver: MockAccountSignInDriver | null
  private accountAttemptAbort: AbortController | null = null
  private accountStepTimer: NodeJS.Timeout | null = null
  private nextAccountAttemptNum = 0
  private readonly discoverModelsResult: DiscoveredModelEntry[]
  private readonly discoverModelsError?: ProtocolError | Error | string
  private readonly onDiscoverModels?: MockEngineOptions['onDiscoverModels']
  private readonly onRefreshProviders?: () => ProviderCatalogEntry[]
  private readonly turnMetrics?: { outputTokens: number; decodeMs: number }
  private readonly effortPolicy: ModelEffortPolicy

  readonly sentTurns: TurnSendParams[] = []
  readonly sentMessageIds: string[] = []
  readonly discoverModelCalls: ProviderDiscoverModelsParams[] = []

  constructor(options: MockEngineOptions = {}) {
    const providers = options.providers ?? DEFAULT_PROVIDERS
    const firstProvider = providers[0]
    const firstModel = firstProvider?.models[0]

    this.baseStatus = {
      provider: options.initialStatus?.provider ?? firstProvider?.id ?? 'mock-provider',
      model: options.initialStatus?.model ?? firstModel?.id ?? 'mock-pro',
      effort: options.initialStatus?.effort ?? firstModel?.reasoning?.defaultEffort ?? 'medium',
      routeSource: options.routeSource ?? options.initialStatus?.routeSource ?? 'default',
      permission: options.initialStatus?.permission ?? 'workspace-write',
      mode: options.initialStatus?.mode ?? 'standard',
      planMode: options.initialStatus?.planMode ?? false,
      cwd: options.initialStatus?.cwd ?? '/tmp/mock-repo',
      branch: options.initialStatus?.branch ?? 'main',
      contextTokens: options.initialStatus?.contextTokens,
      ...(options.initialStatus?.projectedContextTokens === undefined ? {} : { projectedContextTokens: options.initialStatus.projectedContextTokens }),
      contextWindow: options.initialStatus?.contextWindow ?? firstModel?.contextWindow,
      contextPercent: options.initialStatus?.contextPercent,
      ...(options.initialStatus?.compactThresholdRatio === undefined ? {} : { compactThresholdRatio: options.initialStatus.compactThresholdRatio }),
      ...(options.initialStatus?.compactionCount === undefined ? {} : { compactionCount: options.initialStatus.compactionCount }),
      ...(options.initialStatus?.contextBreakdown === undefined ? {} : { contextBreakdown: { ...options.initialStatus.contextBreakdown } }),
      ...(options.initialStatus?.tokenUsage === undefined ? {} : { tokenUsage: { ...options.initialStatus.tokenUsage } }),
      ...(options.initialStatus?.sessionRhythm === undefined ? {} : { sessionRhythm: { ...options.initialStatus.sessionRhythm } }),
      ...(options.initialStatus?.cacheHitPercent === undefined ? {} : { cacheHitPercent: options.initialStatus.cacheHitPercent }),
    }

    this.initSnapshot = {
      dshVersion: options.dshVersion ?? DEFAULT_MOCK_DSH_VERSION,
      routeSource: this.baseStatus.routeSource,
      providers,
      permissions: [
        { name: 'read-only', label: 'Read Only' },
        { name: 'workspace-write', label: 'Workspace Write' },
        { name: 'auto', label: 'Auto Review' },
        { name: 'danger-full-access', label: 'Full Access' },
      ],
      modes: listBuiltinModes('zh'),
      skills: options.skills ?? [
        { name: 'go-spec', description: 'Layered spec planning' },
        { name: 'grill-me', description: 'Stress-test design decisions' },
      ],
      mcpServers: options.mcpServers ?? [{ name: 'mock-mcp', status: 'connected', toolCount: 1 }],
      capabilities: {
        autoReview: true,
        worktree: true,
        mcp: true,
        planMode: true,
        compaction: true,
      },
    }

    if (options.initialHistory) {
      for (const [id, turns] of Object.entries(options.initialHistory)) {
        const normalized = normalizeStoredHistory(turns)
        this.sessions.set(id, {
          status: { ...this.baseStatus },
          history: normalized.turns,
          images: normalized.images,
        })
      }
    }

    this.turnDriver = options.onTurn ?? (async (ctx) => this.defaultTurnDriver(ctx))

    const initialAccount = options.accountState
    this.accountStatus = initialAccount?.status ?? 'signed-out'
    this.accountAttempt = initialAccount?.attempt ? structuredClone(initialAccount.attempt) : null
    this.webServerReady = initialAccount?.webServerReady ?? true
    this.accountProfile = structuredClone(
      initialAccount?.profile ?? { id: 'mock-account', name: 'Mock User', contact: 'mock@example.com' },
    )
    this.accountBalance = structuredClone(
      initialAccount?.balance ?? {
        wallets: [{ currency: 'CNY', balance: '10.00' }],
        bonusWallets: [],
      },
    )
    this.signInMode = options.signInMode ?? 'stepped'
    this.signInStepDelayMs = options.signInStepDelayMs ?? 10
    this.signInTerminalPhase = options.signInTerminalPhase ?? 'succeeded'
    this.signInErrorCode = options.signInErrorCode ?? 'SIGN_IN_FAILED'
    this.accountSignInDriver = options.onAccountSignIn ?? null
    this.discoverModelsResult = structuredClone(
      options.discoverModelsResult ?? [
        { id: 'mock-discovered-pro', name: 'Mock Discovered Pro', contextWindow: 128_000, maxTokens: 8_192, inputModalities: ['text'] },
        { id: 'mock-discovered-lite', name: 'Mock Discovered Lite', contextWindow: 64_000 },
      ],
    )
    this.discoverModelsError = options.discoverModelsError
    this.onDiscoverModels = options.onDiscoverModels
    this.onRefreshProviders = options.onRefreshProviders
    this.turnMetrics = options.turnMetrics === undefined ? undefined : { ...options.turnMetrics }
    this.effortPolicy = new ModelEffortPolicy()
  }

  private buildTurnMetrics(): TurnMetrics | undefined {
    if (this.turnMetrics === undefined) return undefined
    const { outputTokens, decodeMs } = this.turnMetrics
    if (!(decodeMs > 0) || !(outputTokens > 0)) return undefined
    return {
      outputTokens,
      decodeMs,
      tokensPerSecond: outputTokens / (decodeMs / 1000),
    }
  }

  setTurnDriver(driver: MockTurnDriver): void {
    this.turnDriver = driver
  }

  setAccountSignInDriver(driver: MockAccountSignInDriver | null): void {
    this.accountSignInDriver = driver
  }

  emit(event: BridgeEvent): number {
    this.seq += 1
    const seq = this.seq
    for (const listener of this.eventListeners) {
      listener(event, seq)
    }
    return seq
  }

  simulateDisconnect(info: DisconnectInfo): void {
    this.settlePendingOnCancel()
    this.clearAccountAttemptWork()
    if (this.activeTurnAbort) {
      this.activeTurnAbort.abort()
      this.activeTurnAbort = null
      this.activeTurnId = null
    }
    this.closed = true
    for (const listener of this.disconnectListeners) {
      listener(info)
    }
  }

  async init(params: RuntimeInitParams = {}): Promise<RuntimeInitResult> {
    this.assertOpen()
    if (params.routeSource) {
      this.initSnapshot.routeSource = params.routeSource
      this.baseStatus.routeSource = params.routeSource
    }
    return structuredClone(this.initSnapshot)
  }

  async shutdown() {
    this.settlePendingOnCancel()
    this.clearAccountAttemptWork()
    this.closed = true
    return { ok: true as const }
  }

  async createSession(params: SessionCreateParams): Promise<SessionCreateResult> {
    this.assertOpen()
    this.nextSessionNum += 1
    const sessionId = `mock-session-${this.nextSessionNum}`
    const status: StatusSnapshot = {
      ...this.baseStatus,
      cwd: params.cwd,
      provider: params.initialSelection?.provider ?? this.baseStatus.provider,
      model: params.initialSelection?.model ?? this.baseStatus.model,
      effort: params.initialSelection?.effort ?? this.baseStatus.effort,
      permission: params.initialPermission ?? this.baseStatus.permission,
      mode: params.initialMode ?? this.baseStatus.mode ?? 'standard',
      planMode: false,
      planPending: undefined,
    }
    this.sessions.set(sessionId, { status, history: [], images: new Map() })
    if (status.effort !== undefined) {
      this.effortPolicy.rememberSelection(sessionId, {
        provider: status.provider,
        model: status.model,
        reasoningEffort: status.effort,
      })
    }
    this.worktrees.set(sessionId, [
      { path: params.cwd, branch: status.branch ?? 'main', active: true, managed: false },
    ])
    this.activeSessionId = sessionId
    return { sessionId, status: { ...status } }
  }

  async listSessions() {
    this.assertOpen()
    const items: SessionListItem[] = [...this.sessions.entries()].reverse().map(([id, s]) => ({
      id,
      title: s.history[0]?.userText.slice(0, 40) ?? id,
      cwd: s.status.cwd,
      live: id === this.activeSessionId,
    }))
    return { sessions: items }
  }

  async resumeSession(params: SessionResumeParams): Promise<SessionResumeResult> {
    this.assertOpen()
    const record = this.sessions.get(params.sessionId)
    if (!record) {
      throw new ProtocolError('SESSION_NOT_FOUND', `Session ${params.sessionId} not found`)
    }
    const overrideHasSelection = params.overrideSelection !== undefined && (
      params.overrideSelection.provider !== undefined ||
      params.overrideSelection.model !== undefined ||
      params.overrideSelection.effort !== undefined
    )
    if (params.overrideSelection) {
      if (params.overrideSelection.provider) record.status.provider = params.overrideSelection.provider
      if (params.overrideSelection.model) record.status.model = params.overrideSelection.model
      if (params.overrideSelection.effort !== undefined) record.status.effort = params.overrideSelection.effort
    }
    if (overrideHasSelection) this.effortPolicy.clearSession(params.sessionId)
    if (record.status.effort !== undefined) {
      this.effortPolicy.rememberSelection(params.sessionId, {
        provider: record.status.provider,
        model: record.status.model,
        reasoningEffort: record.status.effort,
      })
    }
    if (params.overridePermission) {
      record.status.permission = params.overridePermission
    }
    this.activeSessionId = params.sessionId
    const maxRecent = params.maxRecentTurns ?? 20
    const totalTurns = record.history.length
    const omittedTurns = Math.max(0, totalTurns - maxRecent)
    const turns = record.history.slice(omittedTurns)
    const images: ImageReference[] = [...record.images.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, imagePath]) => ({ index, path: imagePath }))
    return {
      sessionId: params.sessionId,
      status: { ...record.status },
      history: {
        totalTurns,
        omittedTurns,
        turns: structuredClone(turns),
        ...(images.length > 0 ? { images } : {}),
      },
    }
  }

  async compactSession(params: SessionCompactParams) {
    this.assertOpen()
    this.requireSession(params.sessionId)
    if (this.activeTurnAbort) {
      throw new ProtocolError('AGENT_BUSY', 'Cannot compact while turn is running')
    }
    return { compacted: true, summarySeq: 1, shadowedTokenCount: 256 }
  }

  async sendTurn(params: TurnSendParams) {
    this.assertOpen()
    const record = this.requireSession(params.sessionId)
    this.sentTurns.push(params)
    const messageId = params.messageId ?? `mock-message-${this.sentTurns.length}`
    this.sentMessageIds.push(messageId)
    if (params.mode === 'steer' && this.activeTurnId !== null) {
      return { accepted: true as const, messageId }
    }

    this.nextTurnNum += 1
    const turnId = `mock-turn-${this.nextTurnNum}`
    const controller = new AbortController()
    this.activeTurnAbort = controller
    this.activeTurnId = turnId

    this.emit({ kind: 'turn.started', sessionId: params.sessionId, turnId })
    const parsedTurn = parsePromptMapBlocks(params.text)
    const turnImages = toImageReferences(
      parsedTurn.images.map(({ index, path }) => ({ index, path })),
    )
    for (const image of turnImages) {
      if (!record.images.has(image.index)) record.images.set(image.index, image.path)
    }
    for (const image of toImageReferences(params.images ?? [])) {
      if (!record.images.has(image.index)) record.images.set(image.index, image.path)
    }
    const turnQuotes = uniqueQuoteReferences(parsedTurn.quotes)

    const steps: HistoryStep[] = []
    const history: ActiveTurnHistory = {
      record,
      turn: {
        turnId,
        userText: parsedTurn.text,
        ...(turnImages.length > 0 ? { images: turnImages } : {}),
        ...(turnQuotes.length > 0 ? { quotes: turnQuotes } : {}),
        assistantText: '',
        tools: [],
        steps,
      },
      steps,
      toolSteps: new Map(),
      finishedCallIds: new Set(),
    }
    this.activeTurnHistory = history

    const turnCtx: MockTurnContext = {
      sessionId: params.sessionId,
      turnId,
      params,
      signal: controller.signal,
      emit: (ev) => {
        if (ev.kind === 'text.delta') {
          if (ev.channel === 'assistant') {
            history.turn.assistantText += ev.text
            appendMockTextStep(steps, 'assistant', ev.text)
          } else {
            history.turn.thinkingText = (history.turn.thinkingText ?? '') + ev.text
            appendMockTextStep(steps, 'thinking', ev.text)
          }
        } else if (ev.kind === 'tool.started') {
          const tool: HistoryToolEntry = {
            callId: ev.callId,
            name: ev.name,
            argumentsJson: ev.argumentsJson,
            finished: false,
            ok: false,
            summary: '',
          }
          steps.push({ kind: 'tool', tool })
          history.toolSteps.set(ev.callId, tool)
        } else if (ev.kind === 'tool.finished') {
          let tool = history.toolSteps.get(ev.callId)
          if (tool === undefined) {
            tool = {
              callId: ev.callId,
              name: ev.name,
              finished: true,
              ok: ev.ok,
              summary: ev.summary,
            }
            steps.push({ kind: 'tool', tool })
            history.toolSteps.set(ev.callId, tool)
          }
          tool.finished = true
          tool.ok = ev.ok
          tool.summary = ev.summary
          if (ev.diffs !== undefined) tool.diffs = ev.diffs
          if (ev.error !== undefined) tool.error = ev.error
          if (!history.finishedCallIds.has(ev.callId)) {
            history.finishedCallIds.add(ev.callId)
            history.turn.tools.push(tool)
          }
        }
        this.emit(ev)
      },
      requestApproval: (req) => this.createApprovalPromise(req),
      requestQuestion: (questions) => this.createQuestionPromise(questions),
    }

    void this.turnDriver(turnCtx)
      .then(() => {
        if (this.activeTurnId !== turnId) {
          this.persistActiveTurnHistory(turnId)
          return
        }
        this.activeTurnAbort = null
        this.activeTurnId = null
        if (controller.signal.aborted) {
          this.persistActiveTurnHistory(turnId)
          this.emit({ kind: 'turn.finished', turnId, reason: 'cancelled' })
          return
        }
        this.persistActiveTurnHistory(turnId)
        if (record.status.planPending) {
          record.status.planMode = !record.status.planMode
          record.status.planPending = false
          this.emit({ kind: 'status.updated', status: { ...record.status } })
        }
        const metrics = this.buildTurnMetrics()
        this.emit({ kind: 'turn.finished', turnId, reason: 'completed', ...(metrics === undefined ? {} : { metrics }) })
      })
      .catch((err: unknown) => {
        if (this.activeTurnId !== turnId) {
          this.persistActiveTurnHistory(turnId)
          return
        }
        this.activeTurnAbort = null
        this.activeTurnId = null
        this.persistActiveTurnHistory(turnId)
        if (controller.signal.aborted) {
          this.emit({ kind: 'turn.finished', turnId, reason: 'cancelled' })
        } else {
          const metrics = this.buildTurnMetrics()
          this.emit({
            kind: 'turn.finished',
            turnId,
            reason: 'error',
            error: err instanceof Error ? err.message : String(err),
            ...(metrics === undefined ? {} : { metrics }),
          })
        }
      })

    return { accepted: true as const, messageId }
  }

  async cancelTurn(params: TurnCancelParams) {
    this.assertOpen()
    this.requireSession(params.sessionId)
    if (!this.activeTurnAbort || !this.activeTurnId) {
      return { cancelled: false }
    }
    const turnId = this.activeTurnId
    const abort = this.activeTurnAbort
    this.activeTurnAbort = null
    this.activeTurnId = null
    this.persistActiveTurnHistory(turnId)
    abort.abort()
    this.settlePendingOnCancel()
    this.emit({ kind: 'turn.finished', turnId, reason: 'cancelled' })
    return { cancelled: true }
  }

  async agentSend(params: AgentSendParams) {
    this.assertOpen()
    this.requireSession(params.sessionId)
    return await Promise.reject(new ProtocolError('SUBAGENT_CONTROL_UNAVAILABLE', 'The mock engine does not implement subagent control'))
  }

  async agentInterrupt(params: AgentInterruptParams) {
    this.assertOpen()
    this.requireSession(params.sessionId)
    return await Promise.reject(new ProtocolError('SUBAGENT_CONTROL_UNAVAILABLE', 'The mock engine does not implement subagent control'))
  }

  async respondApproval(params: ApprovalRespondParams) {
    this.assertOpen()
    if (!this.pendingApproval || this.pendingApproval.requestId !== params.requestId) {
      throw new ProtocolError('NO_PENDING_APPROVAL', `Unknown approval request ${params.requestId}`)
    }
    const pending = this.pendingApproval
    this.pendingApproval = null
    pending.resolve(params.outcome)
    return { ok: true as const }
  }

  async respondQuestion(params: QuestionRespondParams) {
    this.assertOpen()
    if (!this.pendingQuestion || this.pendingQuestion.requestId !== params.requestId) {
      throw new ProtocolError('NO_PENDING_QUESTION', `Unknown question request ${params.requestId}`)
    }
    const pending = this.pendingQuestion
    this.pendingQuestion = null
    pending.resolve(params.answer)
    return { ok: true as const }
  }

  async setModel(params: ConfigSetModelParams) {
    this.assertOpen()
    const record = this.requireSession(params.sessionId)
    const modelMeta = this.findModelMeta(params.provider, params.model)
    const efforts = modelMeta?.reasoning?.efforts ?? []
    const defaultEffort = modelMeta?.reasoning?.defaultEffort
    const current = {
      provider: record.status.provider,
      model: record.status.model,
      ...(record.status.effort === undefined ? {} : { effort: record.status.effort }),
    }
    this.effortPolicy.rememberSelection(params.sessionId, {
      provider: record.status.provider,
      model: record.status.model,
      ...(record.status.effort === undefined ? {} : { reasoningEffort: record.status.effort }),
    })
    const resolvedEffort = efforts.length === 0
      ? undefined
      : this.effortPolicy.resolveSelection({
          sessionId: params.sessionId,
          current,
          target: { provider: params.provider, model: params.model },
          supported: efforts.map((effort) => effort.id),
        })
    record.status.provider = params.provider
    record.status.model = params.model
    record.status.effort = resolvedEffort
    this.effortPolicy.rememberSelection(params.sessionId, {
      provider: params.provider,
      model: params.model,
      ...(resolvedEffort === undefined ? {} : { reasoningEffort: resolvedEffort }),
    })
    return { status: { ...record.status }, efforts, ...(defaultEffort === undefined ? {} : { defaultEffort }) }
  }

  async previewModelEfforts(params: ConfigPreviewModelEffortsParams): Promise<ConfigPreviewModelEffortsResult> {
    this.assertOpen()
    const record = this.requireSession(params.sessionId)
    const current = {
      provider: record.status.provider,
      model: record.status.model,
      ...(record.status.effort === undefined ? {} : { effort: record.status.effort }),
    }
    const efforts: ConfigPreviewModelEffortsResult['efforts'] = {}
    for (const target of params.targets) {
      const resolved = this.effortPolicy.resolveSelection({
        sessionId: params.sessionId,
        current,
        target: { provider: target.provider, model: target.model },
        supported: target.supported,
      })
      if (resolved === undefined) continue
      const providerEfforts = efforts[target.provider] ?? (efforts[target.provider] = {})
      providerEfforts[target.model] = resolved
    }
    return { efforts }
  }

  async setEffort(params: ConfigSetEffortParams) {
    this.assertOpen()
    const record = this.requireSession(params.sessionId)
    record.status.effort = params.effort
    this.effortPolicy.rememberExplicit(params.sessionId, record.status.provider, record.status.model, params.effort)
    return { status: { ...record.status } }
  }

  async setPermission(params: ConfigSetPermissionParams) {
    this.assertOpen()
    const record = this.requireSession(params.sessionId)
    record.status.permission = params.preset
    return { status: { ...record.status } }
  }

  async setPlanMode(params: ConfigSetPlanModeParams) {
    this.assertOpen()
    const record = this.requireSession(params.sessionId)
    if (record.status.mode === 'chat' || record.status.mode === 'minimal') {
      throw new ProtocolError('PLAN_MODE_UNAVAILABLE', `planMode is not available in ${record.status.mode} mode`)
    }
    if (record.status.planMode === params.active && !record.status.planPending) {
      return { result: 'noop' as const, status: { ...record.status } }
    }
    if (this.activeTurnAbort) {
      record.status.planPending = true
      this.emit({ kind: 'status.updated', status: { ...record.status } })
      return { result: 'queued' as const, status: { ...record.status } }
    }
    record.status.planMode = params.active
    record.status.planPending = false
    this.emit({ kind: 'status.updated', status: { ...record.status } })
    return { result: 'committed' as const, status: { ...record.status } }
  }

  async listWorktrees(params: WorktreeListParams) {
    this.assertOpen()
    const record = this.requireSession(params.sessionId)
    const items = this.worktrees.get(params.sessionId) ?? []
    return {
      isGitRepo: true,
      repositoryRoot: items[0]?.path ?? record.status.cwd,
      currentPath: record.status.cwd,
      items: structuredClone(items),
    }
  }

  async runWorktreeAction(params: WorktreeActionParams) {
    this.assertOpen()
    const record = this.requireSession(params.sessionId)
    const items = this.worktrees.get(params.sessionId) ?? []
    const rootPath = items[0]?.path ?? record.status.cwd

    if (params.action === 'create') {
      const name = params.name ?? `wt-${items.length}`
      const wtPath = `${rootPath}/.agents/worktrees/${name}`
      for (const item of items) item.active = false
      items.push({ path: wtPath, branch: name, name, active: true, managed: true })
      record.status.cwd = wtPath
      record.status.branch = name
      record.status.worktreePath = wtPath
      this.emit({ kind: 'status.updated', status: { ...record.status } })
      return { path: wtPath, branch: name, repositoryRoot: rootPath, status: { ...record.status } }
    }
    if (params.action === 'enter') {
      const target = items.find((i) => i.name === params.name)
      if (!target) {
        throw new ProtocolError('WORKTREE_NOT_FOUND', `Worktree ${params.name} not found`)
      }
      for (const item of items) item.active = item === target
      record.status.cwd = target.path
      record.status.branch = target.branch
      record.status.worktreePath = target.managed ? target.path : undefined
      this.emit({ kind: 'status.updated', status: { ...record.status } })
      return { path: target.path, branch: target.branch, repositoryRoot: rootPath, status: { ...record.status } }
    }
    // exit
    const rootItem = items[0]
    for (const item of items) item.active = item === rootItem
    record.status.cwd = rootPath
    record.status.branch = rootItem?.branch ?? 'main'
    record.status.worktreePath = undefined
    this.emit({ kind: 'status.updated', status: { ...record.status } })
    return { path: rootPath, branch: record.status.branch, repositoryRoot: rootPath, status: { ...record.status } }
  }

  async getMcpStatus(params: McpStatusParams = {}) {
    this.assertOpen()
    if (params.restart) {
      const target = this.initSnapshot.mcpServers.find((s) => s.name === params.restart)
      if (target) {
        target.status = 'connected'
        target.lastError = undefined
        this.emit({ kind: 'mcp.updated', servers: structuredClone(this.initSnapshot.mcpServers) })
      }
    }
    return { servers: structuredClone(this.initSnapshot.mcpServers) }
  }

  async describeCredentials(params: CredentialsDescribeParams) {
    this.assertOpen()
    const items: Record<string, CredentialDescribeItem> = {}
    for (const ref of params.refs) {
      const val = this.storedCredentials.get(ref)
      if (val !== undefined) {
        const masked = val.length > 9 ? `${val.slice(0, 5)}…${val.slice(-4)}` : '••••••••'
        items[ref] = { ref, configured: true, source: 'file', writable: true, masked }
      } else {
        items[ref] = { ref, configured: false, writable: true }
      }
    }
    return { items }
  }

  async setCredential(params: CredentialsSetParams) {
    this.assertOpen()
    if (params.value === null) {
      this.storedCredentials.delete(params.ref)
    } else {
      const trimmed = params.value.trim()
      if (!trimmed) {
        throw new ProtocolError('INVALID_CREDENTIAL_VALUE', 'Credential value must be non-empty')
      }
      this.storedCredentials.set(params.ref, trimmed)
    }
    const res = await this.describeCredentials({ refs: [params.ref] })
    return { info: res.items[params.ref]! }
  }

  async accountState(params: AccountStateParams = {}): Promise<AccountStateResult> {
    this.assertOpen()
    return this.buildAccountResult(params.includeDetails === true)
  }

  async accountSignIn(params: AccountSignInParams = {}): Promise<AccountStateResult> {
    this.assertOpen()
    this.clearAccountAttemptWork()
    const controller = new AbortController()
    this.accountAttemptAbort = controller
    this.nextAccountAttemptNum += 1
    const attemptId = `mock-attempt-${this.nextAccountAttemptNum}`

    const emitAttemptPhase = (
      phase: AccountSignInPhase,
      extra?: Partial<Omit<AccountAttemptSnapshot, 'id' | 'phase'>>,
    ): void => {
      if (controller.signal.aborted || this.closed) return
      if (this.accountAttempt !== null && this.accountAttempt.id === attemptId && this.accountAttempt.phase === 'succeeded' && phase !== 'succeeded') {
        return
      }
      const prev = this.accountAttempt?.id === attemptId ? this.accountAttempt : null
      this.accountAttempt = {
        id: attemptId,
        phase,
        ...(prev?.authorizeUrl !== undefined ? { authorizeUrl: prev.authorizeUrl } : {}),
        ...(prev?.expiresAt !== undefined ? { expiresAt: prev.expiresAt } : {}),
        ...extra,
      }
      if (phase === 'succeeded') {
        this.accountStatus = 'credential-stored'
      }
      this.emit({ kind: 'account.updated', state: this.buildAccountResult(false) })
    }

    if (this.accountSignInDriver) {
      emitAttemptPhase('initializing')
      try {
        await this.accountSignInDriver({ attemptId, params, signal: controller.signal, emitPhase: emitAttemptPhase })
      } catch (err) {
        if (controller.signal.aborted || this.closed) return this.buildAccountResult(false)
        throw err
      }
      return this.buildAccountResult(false)
    }

    emitAttemptPhase('initializing')
    emitAttemptPhase('waiting-browser', {
      authorizeUrl: `https://platform.deepseek.com/auth/authorize?mock_attempt=${attemptId}`,
      expiresAt: Date.now() + 300_000,
    })

    const terminalExtra =
      this.signInTerminalPhase === 'failed' ? { errorCode: this.signInErrorCode } : undefined
    const remainingPhases: AccountSignInPhase[] = ['exchanging', 'committing', this.signInTerminalPhase]

    if (this.signInMode === 'immediate') {
      for (const phase of remainingPhases) {
        emitAttemptPhase(phase, phase === this.signInTerminalPhase ? terminalExtra : undefined)
      }
      return this.buildAccountResult(false)
    }

    let index = 0
    const scheduleNext = (): void => {
      this.accountStepTimer = setTimeout(() => {
        this.accountStepTimer = null
        if (controller.signal.aborted || this.closed || this.accountAttempt?.id !== attemptId) return
        const phase = remainingPhases[index]
        if (phase === undefined) return
        index += 1
        emitAttemptPhase(phase, phase === this.signInTerminalPhase ? terminalExtra : undefined)
        if (index < remainingPhases.length) {
          scheduleNext()
        } else if (this.accountAttemptAbort === controller) {
          this.accountAttemptAbort = null
        }
      }, Math.max(0, this.signInStepDelayMs))
      this.accountStepTimer.unref?.()
    }
    scheduleNext()
    return this.buildAccountResult(false)
  }

  async accountCancelSignIn(params: AccountCancelSignInParams): Promise<AccountStateResult> {
    this.assertOpen()
    const current = this.accountAttempt
    const isTerminal =
      current !== null &&
      (current.phase === 'succeeded' ||
        current.phase === 'cancelled' ||
        current.phase === 'expired' ||
        current.phase === 'failed')
    if (current !== null && !isTerminal && current.id === params.attemptId) {
      this.clearAccountAttemptWork()
      this.accountAttempt = { ...current, phase: 'cancelled' }
      this.emit({ kind: 'account.updated', state: this.buildAccountResult(false) })
    }
    return this.buildAccountResult(false)
  }

  async accountSignOut(_params: AccountSignOutParams = {}): Promise<AccountStateResult> {
    this.assertOpen()
    this.clearAccountAttemptWork()
    this.accountStatus = 'signed-out'
    this.accountAttempt = null
    this.emit({ kind: 'account.updated', state: this.buildAccountResult(false) })
    return this.buildAccountResult(false)
  }

  async discoverModels(params: ProviderDiscoverModelsParams): Promise<ProviderDiscoverModelsResult> {
    this.assertOpen()
    this.discoverModelCalls.push(structuredClone(params))
    if (this.onDiscoverModels) {
      return structuredClone(await this.onDiscoverModels(structuredClone(params)))
    }
    if (this.discoverModelsError !== undefined) {
      if (this.discoverModelsError instanceof Error) throw this.discoverModelsError
      throw new ProtocolError('MODEL_DISCOVERY_FAILED', this.discoverModelsError)
    }
    return { models: structuredClone(this.discoverModelsResult) }
  }

  async refreshProviders() {
    this.assertOpen()
    if (this.onRefreshProviders) {
      this.initSnapshot.providers = structuredClone(this.onRefreshProviders())
    }
    return { providers: structuredClone(this.initSnapshot.providers) }
  }

  async applyAuxiliary(params: RuntimeApplyAuxiliaryParams): Promise<RuntimeApplyAuxiliaryResult> {
    this.assertOpen()
    return {
      applied: params.rows.map((row) => row.id),
      missing: [],
      appliedConfigs: Object.fromEntries(params.rows.map((row) => [row.id, structuredClone(row.config)])),
    }
  }

  onEvent(listener: (event: BridgeEvent, seq: number) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  onDisconnect(listener: (info: DisconnectInfo) => void): () => void {
    this.disconnectListeners.add(listener)
    return () => {
      this.disconnectListeners.delete(listener)
    }
  }

  close(): void {
    this.closed = true
    this.settlePendingOnCancel()
    this.clearAccountAttemptWork()
    this.eventListeners.clear()
    this.disconnectListeners.clear()
  }

  private clearAccountAttemptWork(): void {
    if (this.accountStepTimer !== null) {
      clearTimeout(this.accountStepTimer)
      this.accountStepTimer = null
    }
    if (this.accountAttemptAbort !== null) {
      this.accountAttemptAbort.abort()
      this.accountAttemptAbort = null
    }
  }

  private buildAccountResult(includeDetails: boolean): AccountStateResult {
    const result: AccountStateResult = {
      status: this.accountStatus,
      attempt: this.accountAttempt === null ? null : structuredClone(this.accountAttempt),
      webServerReady: this.webServerReady,
    }
    if (includeDetails && this.accountStatus === 'credential-stored') {
      result.profile = structuredClone(this.accountProfile)
      result.balance = structuredClone(this.accountBalance)
    }
    return result
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new ProtocolError('SOCKET_CLOSED', 'MockEngine is closed')
    }
  }

  private requireSession(sessionId: string) {
    const rec = this.sessions.get(sessionId)
    if (!rec) {
      throw new ProtocolError('SESSION_NOT_FOUND', `Session ${sessionId} not found`)
    }
    return rec
  }

  private persistActiveTurnHistory(turnId: string): void {
    const history = this.activeTurnHistory
    if (history === null || history.turn.turnId !== turnId) return
    history.turn.steps = history.steps
    history.record.history.push(history.turn)
    this.activeTurnHistory = null
  }

  private findModelMeta(providerId: string, modelId: string) {
    return this.initSnapshot.providers
      .find((p) => p.id === providerId)
      ?.models.find((m) => m.id === modelId)
  }

  private createApprovalPromise(req: {
    toolName: string
    callId?: string
    reason?: string
    displayReason?: string
  }): Promise<ApprovalOutcome> {
    this.nextReqNum += 1
    const requestId = `approval-${this.nextReqNum}`
    return new Promise<ApprovalOutcome>((resolve) => {
      this.pendingApproval = { requestId, resolve }
      this.emit({
        kind: 'approval.requested',
        requestId,
        toolName: req.toolName,
        callId: req.callId,
        reason: req.reason,
        displayReason: req.displayReason,
      })
    })
  }

  private createQuestionPromise(questions: AskUserQuestionItem[]): Promise<AskUserQuestionAnswer> {
    this.nextReqNum += 1
    const requestId = `question-${this.nextReqNum}`
    return new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      this.pendingQuestion = { requestId, resolve, reject }
      this.emit({
        kind: 'question.requested',
        requestId,
        questions,
      })
    })
  }

  private settlePendingOnCancel(): void {
    if (this.pendingApproval) {
      const pending = this.pendingApproval
      this.pendingApproval = null
      pending.resolve('cancelled')
    }
    if (this.pendingQuestion) {
      const pending = this.pendingQuestion
      this.pendingQuestion = null
      pending.reject(new ProtocolError('ASK_ABORTED', 'Question cancelled'))
    }
  }

  private async defaultTurnDriver(ctx: MockTurnContext): Promise<void> {
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'thinking', text: 'Planning response...' })
    ctx.emit({ kind: 'tool.started', turnId: ctx.turnId, callId: 'call-1', name: 'edit', argumentsJson: '{}' })
    const diffs: FileDiff[] = [{ path: 'README.md', oldText: 'old', newText: 'new' }]
    ctx.emit({
      kind: 'tool.finished',
      turnId: ctx.turnId,
      callId: 'call-1',
      name: 'edit',
      ok: true,
      summary: 'Updated README.md',
      diffs,
    })
    ctx.emit({
      kind: 'text.delta',
      turnId: ctx.turnId,
      channel: 'assistant',
      text: `Echo: ${ctx.params.text}`,
    })
  }
}
