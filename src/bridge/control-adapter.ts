import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { getOptionalService } from './dsh-types.js'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import { ModelEffortPolicy } from '../protocol/model-effort-policy.js'
import {
  APPROVAL_OUTCOMES,
  ProtocolError,
  type AccountAttemptSnapshot,
  type AccountCancelSignInParams,
  type AccountSignInParams,
  type AccountSignInPhase,
  type AccountSignOutParams,
  type AccountStateParams,
  type AccountStateResult,
  type AgentModeEntry,
  type ApprovalOutcome,
  type AskUserQuestionAnswer,
  type AskUserQuestionItem,
  type BridgeEvent,
  type ConfigPreviewModelEffortsParams,
  type ConfigPreviewModelEffortsResult,
  type ConfigSetEffortParams,
  type ConfigSetEffortResult,
  type ConfigSetModelParams,
  type ConfigSetModelResult,
  type ConfigSetPermissionParams,
  type ConfigSetPermissionResult,
  type ConfigSetPlanModeParams,
  type ConfigSetPlanModeResult,
  type CredentialDescribeItem,
  type CredentialsDescribeParams,
  type CredentialsDescribeResult,
  type CredentialsSetParams,
  type CredentialsSetResult,
  type DiscoveredModelEntry,
  type McpServerStatus,
  type McpStatusParams,
  type McpStatusResult,
  type ModelInputModality,
  type PermissionCatalogEntry,
  type ProviderCatalogEntry,
  type ProviderDiscoverModelsParams,
  type ProviderDiscoverModelsResult,
  type ProviderModelEntry,
  type RuntimeCapabilities,
  type RuntimeInitResult,
  type RuntimeRefreshProvidersResult,
  type SkillCatalogEntry,
  type StatusSnapshot,
  type WorktreeActionParams,
  type WorktreeActionResult,
  type WorktreeEntry,
  type WorktreeListParams,
  type WorktreeListResult,
} from '../protocol/types.js'
import type {
  DshAccountClientMetadata,
  DshAccountView,
  DshAgent,
  DshAgentPresets,
  DshApprovalRequest,
  DshCompaction,
  DshContext,
  DshDeepSeekAccount,
  DshDisposer,
  DshLlmProviderInfo,
  DshLlmResolvedModelInfo,
  DshMcpManager,
  DshMcpServerView,
  DshPermissionPresets,
  DshPlanMode,
  DshSession,
  DshSessionEvent,
  DshTokenMeter,
  DshUserQuestionRequest,
  DshWebServer,
  DshWorktrees,
} from './dsh-types.js'
import type { ActiveSession, SessionAdapter } from './session-adapter.js'

const execFileAsync = promisify(execFile)

const LOCALIZED_TEXT_KEYS: Record<UiLocale, readonly string[]> = {
  zh: ['zh', 'zh-CN', 'zh_CN', 'en'],
  en: ['en', 'zh', 'zh-CN', 'zh_CN'],
}

export function normalizeLocalizedText(value: unknown, locale: UiLocale = detectTerminalLocale()): string | undefined {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  for (const key of LOCALIZED_TEXT_KEYS[locale]) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  for (const candidate of Object.values(record)) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  return undefined
}

export interface ControlAdapterDeps {
  readonly sessions: SessionAdapter
  readonly emit: (event: BridgeEvent) => void
  readonly routeSource: string
  readonly dshVersion: string
  readonly logoutGraceMs?: number
  readonly accountDetailsTimeoutMs?: number
  readonly providerCatalogTimeoutMs?: number
  readonly effortPolicy?: ModelEffortPolicy
}

export interface ControlAdapter {
  collectRuntimeCatalog(): Promise<RuntimeInitResult>
  listSkillsFor(agent?: DshAgent, cwd?: string): Promise<SkillCatalogEntry[]>
  buildStatus(agent: DshAgent, session: DshSession): Promise<StatusSnapshot>
  respondApproval(requestId: string, outcome: ApprovalOutcome): Promise<{ ok: true }>
  respondQuestion(requestId: string, answer: AskUserQuestionAnswer): Promise<{ ok: true }>
  setModel(params: ConfigSetModelParams): Promise<ConfigSetModelResult>
  previewModelEfforts(params: ConfigPreviewModelEffortsParams): ConfigPreviewModelEffortsResult
  setEffort(params: ConfigSetEffortParams): Promise<ConfigSetEffortResult>
  setPermission(params: ConfigSetPermissionParams): Promise<ConfigSetPermissionResult>
  setPlanMode(params: ConfigSetPlanModeParams): Promise<ConfigSetPlanModeResult>
  listWorktrees(params: WorktreeListParams): Promise<WorktreeListResult>
  runWorktreeAction(params: WorktreeActionParams): Promise<WorktreeActionResult>
  mcpStatus(params: McpStatusParams): Promise<McpStatusResult>
  describeCredentials(params: CredentialsDescribeParams): Promise<CredentialsDescribeResult>
  setCredential(params: CredentialsSetParams): Promise<CredentialsSetResult>
  accountState(params?: AccountStateParams): Promise<AccountStateResult>
  accountSignIn(params?: AccountSignInParams): Promise<AccountStateResult>
  accountCancelSignIn(params: AccountCancelSignInParams): Promise<AccountStateResult>
  accountSignOut(params?: AccountSignOutParams): Promise<AccountStateResult>
  discoverModels(params: ProviderDiscoverModelsParams): Promise<ProviderDiscoverModelsResult>
  refreshProviders(): Promise<RuntimeRefreshProvidersResult>
  clearPending(sessionId?: string): void
  dispose(): void
}

interface RecordLike {
  readonly [key: string]: unknown
}

interface PendingApproval {
  readonly sessionId: string
  readonly agentId: string
  readonly settle: (outcome: ApprovalOutcome) => void
}

interface PendingQuestion {
  readonly sessionId: string
  readonly agentId: string
  readonly questions: readonly AskUserQuestionItem[]
  readonly settle: (answer: AskUserQuestionAnswer) => void
  readonly fail: (error: Error) => void
}

function record(value: unknown): RecordLike | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as RecordLike
    : undefined
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function mapMcpServers(views: readonly DshMcpServerView[]): McpServerStatus[] {
  return views.map((view) => {
    const mapped: McpServerStatus = {
      name: view.name,
      status: view.status?.state ?? 'unknown',
    }
    if (view.status?.toolCount !== undefined) mapped.toolCount = view.status.toolCount
    const error = view.status?.lastError ?? view.status?.reason
    if (error !== undefined) mapped.lastError = error
    return mapped
  })
}

function mapModel(model: DshLlmResolvedModelInfo): ProviderModelEntry {
  const entry: ProviderModelEntry = { id: model.id, name: model.name || model.id }
  if (model.description !== undefined) entry.description = model.description
  if (model.context?.contextWindow !== undefined) entry.contextWindow = model.context.contextWindow
  if (model.inputModalities !== undefined) {
    const modalities = model.inputModalities.filter(
      (modality): modality is ModelInputModality => modality === 'text' || modality === 'image',
    )
    entry.inputModalities = modalities
  }
  if (model.reasoning !== undefined) {
    const reasoning: NonNullable<ProviderModelEntry['reasoning']> = {
      efforts: model.reasoning.efforts.map((effort) => ({
        id: effort.id,
        name: effort.name || effort.id,
        ...(effort.description === undefined ? {} : { description: effort.description }),
      })),
    }
    if (model.reasoning.defaultEffort !== undefined) reasoning.defaultEffort = model.reasoning.defaultEffort
    entry.reasoning = reasoning
  }
  return entry
}

const TERMINAL_ACCOUNT_PHASES: ReadonlySet<AccountSignInPhase> = new Set([
  'succeeded',
  'cancelled',
  'expired',
  'failed',
])

function isTerminalAccountPhase(phase: AccountSignInPhase): boolean {
  return TERMINAL_ACCOUNT_PHASES.has(phase)
}

export function buildAccountClientMeta(
  dshVersion: string,
  locale: 'zh' | 'en' = detectTerminalLocale(),
): DshAccountClientMetadata {
  return {
    version: dshVersion,
    locale: locale === 'zh' ? 'zh-CN' : 'en-US',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  }
}

function mapAccountAttempt(attempt: DshAccountView['attempt']): AccountAttemptSnapshot | null {
  if (attempt === null) return null
  return {
    id: attempt.id,
    phase: attempt.phase,
    ...(attempt.authorizeUrl === undefined ? {} : { authorizeUrl: attempt.authorizeUrl }),
    ...(attempt.expiresAt === undefined ? {} : { expiresAt: attempt.expiresAt }),
    ...(attempt.errorCode === undefined ? {} : { errorCode: attempt.errorCode }),
  }
}

function mapAccountState(view: DshAccountView, webServerReady: boolean): AccountStateResult {
  return {
    status: view.status,
    attempt: mapAccountAttempt(view.attempt),
    webServerReady,
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = (): void => {
      signal.removeEventListener('abort', done)
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

async function settleAccountDetail<T>(
  task: () => Promise<T | null>,
  timeoutMs: number,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs)
  })
  try {
    return await Promise.race([
      Promise.resolve().then(task).catch(() => null),
      timeout,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function toProtocolError(error: unknown, fallbackCode: string): ProtocolError {
  if (error instanceof ProtocolError) return error
  const message = error instanceof Error && error.message !== '' ? error.message : String(error)
  return new ProtocolError(fallbackCode, message)
}

function redactSecret(text: string, secret: string | undefined): string {
  if (secret === undefined || secret === '') return text
  return text.split(secret).join('[redacted]')
}

function copyQuestions(questions: readonly AskUserQuestionItem[]): AskUserQuestionItem[] {
  return questions.map((question) => ({
    id: question.id,
    question: question.question,
    ...(question.detail === undefined ? {} : { detail: question.detail }),
    ...(question.header === undefined ? {} : { header: question.header }),
    ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
    ...(question.options === undefined
      ? {}
      : {
          options: question.options.map((option) => ({
            label: option.label,
            ...(option.description === undefined ? {} : { description: option.description }),
          })),
        }),
  }))
}

function validateAnswer(answer: AskUserQuestionAnswer, questions: readonly AskUserQuestionItem[]): void {
  const candidate = record(answer)
  if (candidate === undefined || !Array.isArray(candidate.answers)) {
    throw new ProtocolError('INVALID_QUESTION_ANSWER', 'Answer must contain an answers array')
  }
  const expectedIds = new Set(questions.map((question) => question.id))
  const seen = new Set<string>()
  for (const raw of candidate.answers) {
    const item = record(raw)
    const id = stringValue(item?.id)
    if (id === undefined || !expectedIds.has(id) || seen.has(id) || !Array.isArray(item?.selected)) {
      throw new ProtocolError('INVALID_QUESTION_ANSWER', 'Answer has an unknown, duplicate, or malformed question id')
    }
    seen.add(id)
    if (!item.selected.every((value) => typeof value === 'string')) {
      throw new ProtocolError('INVALID_QUESTION_ANSWER', 'Each selected value must be a string')
    }
    if (item.custom !== undefined && typeof item.custom !== 'string') {
      throw new ProtocolError('INVALID_QUESTION_ANSWER', 'Custom answer must be a string')
    }
  }
  if (seen.size !== expectedIds.size) {
    throw new ProtocolError('INVALID_QUESTION_ANSWER', 'Answer must address every question exactly once')
  }
}

async function git(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const result = await execFileAsync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: 3_000,
      maxBuffer: 1024 * 1024,
    })
    return result.stdout
  } catch {
    return undefined
  }
}

interface ParsedWorktree {
  readonly path: string
  readonly branch?: string
}

function parsePorcelain(output: string): ParsedWorktree[] {
  const items: ParsedWorktree[] = []
  for (const block of output.split(/\n\s*\n/)) {
    let worktreePath: string | undefined
    let branch: string | undefined
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) worktreePath = line.slice('worktree '.length)
      else if (line.startsWith('branch refs/heads/')) branch = line.slice('branch refs/heads/'.length)
    }
    if (worktreePath !== undefined) items.push({ path: worktreePath, ...(branch === undefined ? {} : { branch }) })
  }
  return items
}

function pathContains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function isManagedPoolPath(repositoryRoot: string, candidate: string): boolean {
  const relative = path.relative(repositoryRoot, candidate)
  const normalized = relative.split(path.sep).join('/')
  return normalized === '.agents/worktrees' || normalized.startsWith('.agents/worktrees/')
}

export function createControlAdapter(ctx: DshContext, deps: ControlAdapterDeps): ControlAdapter {
  const disposers: DshDisposer[] = []
  const effortPolicy = deps.effortPolicy ?? new ModelEffortPolicy()
  const approvals = new Map<string, PendingApproval>()
  const questions = new Map<string, PendingQuestion>()
  const lifecycle = new AbortController()
  let accountWatchController: AbortController | null = null

  const accountService = (): DshDeepSeekAccount | undefined =>
    ctx.get !== undefined ? getOptionalService<DshDeepSeekAccount>(ctx, 'deepseekAccount') : ctx.deepseekAccount
  const webServerService = (): DshWebServer | undefined =>
    ctx.get !== undefined ? getOptionalService<DshWebServer>(ctx, 'webServer') : ctx.webServer
  const requireAccountService = (): DshDeepSeekAccount => {
    const account = accountService()
    if (account === undefined) {
      throw new ProtocolError('ACCOUNT_UNAVAILABLE', 'deepseekAccount service is not available')
    }
    return account
  }

  const permissionService = (): DshPermissionPresets | undefined => getOptionalService<DshPermissionPresets>(ctx, 'permissionPresets')
  const mcpService = (): DshMcpManager | undefined => getOptionalService<DshMcpManager>(ctx, 'mcpManager')
  const agentPresetsService = (): DshAgentPresets | undefined => getOptionalService<DshAgentPresets>(ctx, 'agentPresets')
  const planServiceFor = (agent?: DshAgent): DshPlanMode | undefined =>
    (agent !== undefined ? agentPresetsService()?.serviceFor<DshPlanMode>(agent, 'planMode') : undefined)
    ?? getOptionalService<DshPlanMode>(ctx, 'planMode')
  const tokenService = (): DshTokenMeter | undefined => getOptionalService<DshTokenMeter>(ctx, 'tokenMeter')
  const compactionServiceFor = (agent?: DshAgent): DshCompaction | undefined =>
    (agent !== undefined ? agentPresetsService()?.serviceFor<DshCompaction>(agent, 'compaction') : undefined)
    ?? getOptionalService<DshCompaction>(ctx, 'compaction')
  const worktreeService = (): DshWorktrees | undefined => getOptionalService<DshWorktrees>(ctx, 'worktrees')

  const MODE_METADATA: Record<string, { name: string; description: string; supportsPlan: boolean }> = {
    standard: { name: '标准模式', description: '默认完整编码套件（文件、终端、技能、Plan）', supportsPlan: true },
    chat: { name: '聊天模式', description: '纯对话与联网搜索，不读写本地文件', supportsPlan: false },
    ptc: { name: 'PTC 模式', description: '标准能力 + 批量工具代码编排', supportsPlan: true },
    minimal: { name: '极简模式', description: '持久终端与读图基础套件', supportsPlan: false },
  }

  const modes = async (): Promise<AgentModeEntry[]> => {
    const presets = agentPresetsService()
    if (presets === undefined) {
      return [{ id: 'standard', ...MODE_METADATA.standard! }]
    }
    try {
      const listed = await presets.list()
      const items: AgentModeEntry[] = []
      for (const preset of listed) {
        if (preset.id === 'cordis' || preset.broken !== undefined) continue
        const meta = MODE_METADATA[preset.id]
        const description = meta?.description ?? preset.description
        items.push({
          id: preset.id,
          name: meta?.name ?? preset.name ?? preset.id,
          ...(description ? { description } : {}),
          supportsPlan: meta?.supportsPlan ?? false,
        })
      }
      return items.length > 0 ? items : [{ id: 'standard', ...MODE_METADATA.standard! }]
    } catch {
      return [{ id: 'standard', ...MODE_METADATA.standard! }]
    }
  }

  const permissions = (): PermissionCatalogEntry[] => permissionService()?.catalog().options.map((option) => ({
    name: option.value,
    ...(option.name === undefined ? {} : { label: option.name }),
    ...(option.description === undefined ? {} : { description: option.description }),
  })) ?? []

  const listSkillsFor = async (agent?: DshAgent, cwd?: string): Promise<SkillCatalogEntry[]> => {
    try {
      const resolvedCwd = cwd
        ?? (agent !== undefined ? ctx.workingDirectory.get(agent.session) : undefined)
        ?? process.cwd()
      const entries = await ctx.skills.list({
        cwd: resolvedCwd,
        ...(agent !== undefined ? { scope: agent } : {}),
      })
      return entries
        .filter((entry) => entry.invocation?.userInvocable !== false)
        .map((entry) => ({ name: entry.name, description: entry.description ?? '' }))
    } catch {
      return []
    }
  }

  const mcpServers = (): McpServerStatus[] => mapMcpServers(mcpService()?.list() ?? [])

  const capabilities = (): RuntimeCapabilities => ({
    autoReview: permissionService()?.catalog().options.some((option) => option.value === 'auto') ?? false,
    worktree: worktreeService() !== undefined,
    mcp: mcpService() !== undefined,
    planMode: planServiceFor(deps.sessions.active()?.agent) !== undefined || agentPresetsService() !== undefined,
    compaction: compactionServiceFor(deps.sessions.active()?.agent) !== undefined || agentPresetsService() !== undefined,
  })

  const buildStatus = async (agent: DshAgent, session: DshSession): Promise<StatusSnapshot> => {
    const selection = agent.model.current() ?? ctx.agentDefaultModel.currentSelection()
    if (selection === undefined) {
      throw new ProtocolError('NO_MODEL_SELECTED', 'The active session has no model selection')
    }
    const cwd = ctx.workingDirectory.get(session) ?? await ctx.workingDirectory.ensure(agent)
    const branchOutput = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const branch = branchOutput?.trim()
    const topLevel = (await git(cwd, ['rev-parse', '--show-toplevel']))?.trim()
    const listing = await git(cwd, ['worktree', 'list', '--porcelain'])
    const parsed = listing === undefined ? [] : parsePorcelain(listing)
    const mainPath = parsed[0]?.path
    const worktreePath = topLevel !== undefined && mainPath !== undefined && path.resolve(topLevel) !== path.resolve(mainPath)
      ? topLevel
      : undefined
    const presets = agentPresetsService()
    const mode = presets?.composedPreset(agent.ctx) ?? presets?.presetForSession(session) ?? undefined
    const plan = planServiceFor(agent)?.get(agent)
    const pressure = tokenService()?.contextPressure(session)
    const contextWindow = pressure?.contextWindow
    const contextTokens = pressure?.pressureTokens
    const contextPercent = contextWindow !== undefined && contextWindow > 0 && contextTokens !== undefined
      ? contextTokens / contextWindow * 100
      : undefined
    const cacheHitPercent = deps.sessions.getCacheHitPercent?.(session)
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort }),
      routeSource: deps.routeSource,
      permission: permissionService()?.current(session) ?? 'unknown',
      ...(mode === undefined ? {} : { mode }),
      planMode: plan?.active ?? false,
      ...(plan?.pending === undefined ? {} : { planPending: plan.pending }),
      cwd,
      ...(branch === undefined || branch === '' || branch === 'HEAD' ? {} : { branch }),
      ...(worktreePath === undefined ? {} : { worktreePath }),
      ...(contextTokens === undefined ? {} : { contextTokens }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(contextPercent === undefined ? {} : { contextPercent }),
      ...(cacheHitPercent === undefined ? {} : { cacheHitPercent }),
    }
  }

  const requireActive = (sessionId: string): ActiveSession => deps.sessions.requireActive(sessionId)

  const settleApprovals = (sessionId?: string): void => {
    for (const [requestId, pending] of approvals) {
      if (sessionId !== undefined && pending.sessionId !== sessionId) continue
      approvals.delete(requestId)
      pending.settle('cancelled')
    }
  }

  const settleQuestions = (sessionId?: string): void => {
    for (const [requestId, pending] of questions) {
      if (sessionId !== undefined && pending.sessionId !== sessionId) continue
      questions.delete(requestId)
      const error = new Error('Question cancelled because the turn was cancelled')
      error.name = 'AbortError'
      pending.fail(error)
    }
  }

  const clearPending = (sessionId?: string): void => {
    settleApprovals(sessionId)
    settleQuestions(sessionId)
  }

  disposers.push(ctx.on('approval/request', async (request: DshApprovalRequest, next: () => Promise<ApprovalOutcome>) => {
    const active = deps.sessions.active()
    if (active === undefined || (request.agent?.id !== undefined && request.agent.id !== active.sessionId)) return next()
    if (request.signal?.aborted === true) return 'cancelled'
    const requestId = randomUUID()
    const reason = normalizeLocalizedText(request.reason)
    const displayReason = normalizeLocalizedText(request.displayReason)
    deps.emit({
      kind: 'approval.requested',
      requestId,
      toolName: request.toolName,
      ...(request.callId === undefined ? {} : { callId: request.callId }),
      ...(reason === undefined ? {} : { reason }),
      ...(displayReason === undefined ? {} : { displayReason }),
    })
    return await new Promise<ApprovalOutcome>((resolve) => {
      const onAbort = (): void => {
        if (approvals.delete(requestId)) resolve('cancelled')
      }
      const pending: PendingApproval = {
        sessionId: active.sessionId,
        agentId: active.agent.id,
        settle: (outcome) => {
          request.signal?.removeEventListener('abort', onAbort)
          resolve(outcome)
        },
      }
      approvals.set(requestId, pending)
      request.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }))

  disposers.push(ctx.on('user-questions/request', async (
    request: DshUserQuestionRequest,
    next: () => Promise<AskUserQuestionAnswer>,
  ) => {
    const active = deps.sessions.active()
    if (active === undefined || request.agent?.id !== active.sessionId) return next()
    if (request.signal?.aborted === true) {
      const error = new Error('Question cancelled')
      error.name = 'AbortError'
      throw error
    }
    const requestId = randomUUID()
    const shown = copyQuestions(request.questions)
    deps.emit({ kind: 'question.requested', requestId, questions: shown })
    return await new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      const onAbort = (): void => {
        if (questions.delete(requestId)) {
          const error = new Error('Question cancelled')
          error.name = 'AbortError'
          reject(error)
        }
      }
      const pending: PendingQuestion = {
        sessionId: active.sessionId,
        agentId: active.agent.id,
        questions: shown,
        settle: (answer) => {
          request.signal?.removeEventListener('abort', onAbort)
          resolve(answer)
        },
        fail: (error) => {
          request.signal?.removeEventListener('abort', onAbort)
          reject(error)
        },
      }
      questions.set(requestId, pending)
      request.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }))

  let statusEmitSeq = 0
  disposers.push(ctx.on('session/event', (session: DshSession, event: DshSessionEvent) => {
    const active = deps.sessions.active()
    if (active === undefined || active.sessionId !== session.id) return
    if (event.type !== 'plan/mode' && event.type !== 'step/start' && event.type !== 'step/end') return
    if (event.type === 'plan/mode' && planServiceFor(active.agent) === undefined) return
    const seq = ++statusEmitSeq
    void buildStatus(active.agent, active.session)
      .then((status) => {
        if (seq === statusEmitSeq && deps.sessions.active()?.sessionId === session.id) {
          deps.emit({ kind: 'status.updated', status })
        }
      })
      .catch(() => undefined)
  }))

  disposers.push(ctx.on('mcp-manager/status', () => {
    deps.emit({ kind: 'mcp.updated', servers: mcpServers() })
  }))

  const collectProvidersCatalog = async (): Promise<ProviderCatalogEntry[]> => {
    const timeoutMs = deps.providerCatalogTimeoutMs ?? 10_000
    const deadline = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        deadline.abort()
        reject(new Error(`Provider catalog refresh timed out after ${timeoutMs}ms`))
      }, timeoutMs)
    })
    const collectOne = async (provider: DshLlmProviderInfo): Promise<ProviderCatalogEntry> => {
      const catalog: ProviderCatalogEntry = {
        id: provider.id,
        ...(provider.name === undefined ? {} : { displayName: provider.name }),
        models: [],
      }
      try {
        const models = await Promise.race([ctx.llm.listModels(provider.id), timeoutPromise])
        const entries = await Promise.all(models.map(async (model) => {
          try {
            const resolved = await Promise.race([
              ctx.llm.resolveModelInfo(provider.id, model.id, deadline.signal),
              timeoutPromise,
            ])
            return mapModel(resolved)
          } catch (error) {
            if (deadline.signal.aborted) throw error
            return { id: model.id, name: model.name || model.id } satisfies ProviderModelEntry
          }
        }))
        catalog.models = entries
      } catch (error) {
        catalog.error = error instanceof Error ? error.message : String(error)
      }
      return catalog
    }
    try {
      return await Promise.all(ctx.llm.listProviders().map(collectOne))
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      deadline.abort()
    }
  }

  const accountState = async (params: AccountStateParams = {}): Promise<AccountStateResult> => {
    const account = requireAccountService()
    let initial: DshAccountView
    try {
      initial = await account.getState()
    } catch (error) {
      throw toProtocolError(error, 'ACCOUNT_STATE_FAILED')
    }
    const result: AccountStateResult = {
      ...mapAccountState(initial, webServerService() !== undefined),
    }
    if (params.includeDetails === true && initial.status === 'credential-stored') {
      const meta = buildAccountClientMeta(deps.dshVersion, params.locale)
      const timeoutMs = deps.accountDetailsTimeoutMs ?? 3_000
      const [profile, balance] = await Promise.all([
        settleAccountDetail(() => account.getProfile(meta), timeoutMs),
        settleAccountDetail(() => account.getBalance(meta), timeoutMs),
      ])
      let latest = initial
      try {
        latest = await account.getState()
      } catch {
        // Keep the pre-detail local snapshot if the follow-up read fails.
      }
      result.status = latest.status
      result.attempt = mapAccountAttempt(latest.attempt)
      if (latest.status === 'credential-stored') {
        if (profile?.status === 'ready') {
          result.profile = {
            id: profile.value.id ?? null,
            name: profile.value.name ?? null,
            contact: profile.value.contact ?? null,
          }
        }
        if (balance?.status === 'ready') {
          result.balance = {
            wallets: balance.value.map((wallet) => ({ currency: wallet.currency, balance: wallet.balance })),
            bonusWallets: balance.bonusWallets.map((wallet) => ({ currency: wallet.currency, balance: wallet.balance })),
          }
        }
      }
    }
    return result
  }

  const accountSignIn = async (params: AccountSignInParams = {}): Promise<AccountStateResult> => {
    const account = requireAccountService()
    const webServer = webServerService()
    if (webServer === undefined) {
      throw new ProtocolError('WEBSERVER_UNAVAILABLE', 'webServer service is not available')
    }
    let origin: string
    try {
      origin = webServer.getOrigin()
    } catch {
      throw new ProtocolError('WEBSERVER_UNAVAILABLE', 'webServer origin is not ready')
    }

    accountWatchController?.abort()
    const controller = new AbortController()
    accountWatchController = controller
    const signal = AbortSignal.any([controller.signal, lifecycle.signal])
    const meta = buildAccountClientMeta(deps.dshVersion, params.locale)

    let targetAttemptId: string | undefined
    let terminalReached = false
    const buffered: DshAccountView[] = []

    const handleView = (view: DshAccountView): void => {
      if (signal.aborted) return
      if (targetAttemptId === undefined) {
        buffered.push(view)
        return
      }
      const attempt = view.attempt
      if (attempt === null || attempt.id !== targetAttemptId) return
      deps.emit({ kind: 'account.updated', state: mapAccountState(view, webServerService() !== undefined) })
      if (isTerminalAccountPhase(attempt.phase)) {
        terminalReached = true
        controller.abort()
      }
    }

    const watchRun = (async () => {
      try {
        for await (const update of account.watch(signal)) {
          if (signal.aborted) break
          handleView(update.state)
          if (terminalReached) break
        }
      } catch {
        // Aborted by a newer attempt, terminal state, or bridge disposal.
      } finally {
        if (accountWatchController === controller) accountWatchController = null
      }
    })()

    let started: DshAccountView
    try {
      started = await account.startSignIn(meta, origin, 'web')
    } catch (error) {
      controller.abort()
      await watchRun
      throw toProtocolError(error, 'ACCOUNT_SIGN_IN_FAILED')
    }

    targetAttemptId = started.attempt?.id
    for (const view of buffered.splice(0)) {
      handleView(view)
      if (terminalReached) break
    }
    if (!terminalReached && started.attempt !== null && isTerminalAccountPhase(started.attempt.phase)) {
      controller.abort()
    }
    return mapAccountState(started, webServerService() !== undefined)
  }

  const accountCancelSignIn = async (params: AccountCancelSignInParams): Promise<AccountStateResult> => {
    const account = requireAccountService()
    if (typeof params.attemptId !== 'string' || params.attemptId.length === 0) {
      throw new ProtocolError('INVALID_ATTEMPT_ID', 'attemptId must be a non-empty string')
    }
    try {
      const view = await account.cancelSignIn(params.attemptId)
      return mapAccountState(view, webServerService() !== undefined)
    } catch (error) {
      throw toProtocolError(error, 'ACCOUNT_CANCEL_FAILED')
    }
  }

  const accountSignOut = async (params: AccountSignOutParams = {}): Promise<AccountStateResult> => {
    const account = requireAccountService()
    try {
      await account.signOut(buildAccountClientMeta(deps.dshVersion, params.locale))
    } catch (error) {
      throw toProtocolError(error, 'ACCOUNT_SIGN_OUT_FAILED')
    }
    await abortableDelay(deps.logoutGraceMs ?? 800, lifecycle.signal)
    try {
      const latest = await account.getState()
      return mapAccountState(latest, webServerService() !== undefined)
    } catch (error) {
      throw toProtocolError(error, 'ACCOUNT_STATE_FAILED')
    }
  }

  const discoverModels = async (params: ProviderDiscoverModelsParams): Promise<ProviderDiscoverModelsResult> => {
    if (typeof ctx.llm?.discoverModels !== 'function') {
      throw new ProtocolError('MODEL_DISCOVERY_FAILED', 'Model discovery is not available in llm service')
    }
    const apiKey = typeof params.apiKey === 'string' && params.apiKey !== '' ? params.apiKey : undefined
    try {
      const discovered = await ctx.llm.discoverModels('llm-pi-ai', {
        api: params.api,
        baseURL: params.baseURL,
        ...(apiKey === undefined ? {} : { apiKey: params.apiKey }),
        ...(params.provider === undefined ? {} : { provider: params.provider }),
      }, AbortSignal.timeout(12_000))
      const models: DiscoveredModelEntry[] = discovered.map((model) => {
        const entry: DiscoveredModelEntry = { id: model.id }
        if (model.name !== undefined) entry.name = model.name
        if (model.contextWindow !== undefined) entry.contextWindow = model.contextWindow
        if (model.maxTokens !== undefined) entry.maxTokens = model.maxTokens
        if (model.inputModalities !== undefined) {
          entry.inputModalities = model.inputModalities.filter(
            (modality): modality is ModelInputModality => modality === 'text' || modality === 'image',
          )
        }
        return entry
      })
      return { models }
    } catch (error) {
      const raw = error instanceof Error && error.message !== '' ? error.message : 'Model discovery failed'
      throw new ProtocolError('MODEL_DISCOVERY_FAILED', redactSecret(raw, apiKey))
    }
  }

  const refreshProviders = async (): Promise<RuntimeRefreshProvidersResult> => ({
    providers: await collectProvidersCatalog(),
  })

  return {
    buildStatus,
    listSkillsFor,
    clearPending,
    accountState,
    accountSignIn,
    accountCancelSignIn,
    accountSignOut,
    discoverModels,
    refreshProviders,
    dispose() {
      lifecycle.abort()
      accountWatchController?.abort()
      accountWatchController = null
      clearPending()
      for (const dispose of disposers.splice(0)) dispose()
    },

    async collectRuntimeCatalog() {
      const providers = await collectProvidersCatalog()
      return {
        dshVersion: deps.dshVersion,
        routeSource: deps.routeSource,
        providers,
        permissions: permissions(),
        modes: await modes(),
        skills: await listSkillsFor(),
        mcpServers: mcpServers(),
        capabilities: capabilities(),
      }
    },

    async respondApproval(requestId, outcome) {
      if (!APPROVAL_OUTCOMES.includes(outcome)) {
        throw new ProtocolError('INVALID_APPROVAL_OUTCOME', `Unknown approval outcome: ${String(outcome)}`)
      }
      const pending = approvals.get(requestId)
      if (pending === undefined) throw new ProtocolError('INVALID_REQUEST_ID', `No pending approval ${requestId}`)
      approvals.delete(requestId)
      pending.settle(outcome)
      return { ok: true }
    },

    async respondQuestion(requestId, answer) {
      const pending = questions.get(requestId)
      if (pending === undefined) throw new ProtocolError('INVALID_REQUEST_ID', `No pending question ${requestId}`)
      validateAnswer(answer, pending.questions)
      questions.delete(requestId)
      pending.settle(answer)
      return { ok: true }
    },

    async setModel(params) {
      const active = requireActive(params.sessionId)
      const resolved = await ctx.llm.resolveModelInfo(params.provider, params.model, AbortSignal.timeout(5_000))
      const current = active.agent.model.current()
      if (current !== undefined) {
        effortPolicy.rememberSelection(params.sessionId, {
          provider: current.provider,
          model: current.model,
          ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
        })
      }
      const reasoning = resolved.reasoning
      const supported = reasoning?.efforts.map((effort) => effort.id) ?? []
      let reasoningEffort: string | undefined
      if (reasoning !== undefined) {
        reasoningEffort = effortPolicy.resolveSelection({
          sessionId: params.sessionId,
          ...(current === undefined
            ? {}
            : {
                current: {
                  provider: current.provider,
                  model: current.model,
                  ...(current.reasoningEffort === undefined ? {} : { effort: current.reasoningEffort }),
                },
              }),
          target: { provider: params.provider, model: params.model },
          supported,
        })
      }
      active.agent.model.select({
        provider: params.provider,
        model: params.model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      })
      effortPolicy.rememberSelection(params.sessionId, {
        provider: params.provider,
        model: params.model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      })
      return {
        status: await buildStatus(active.agent, active.session),
        efforts: reasoning?.efforts.map((effort) => ({
          id: effort.id,
          name: effort.name || effort.id,
          ...(effort.description === undefined ? {} : { description: effort.description }),
        })) ?? [],
        ...(reasoning?.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }),
      }
    },

    previewModelEfforts(params) {
      const active = requireActive(params.sessionId)
      if (!Array.isArray(params.targets)) {
        throw new ProtocolError('INVALID_ARG', 'targets must be an array')
      }
      const current = active.agent.model.current()
      const currentSelection = current === undefined
        ? undefined
        : {
            provider: current.provider,
            model: current.model,
            ...(current.reasoningEffort === undefined ? {} : { effort: current.reasoningEffort }),
          }
      const efforts: ConfigPreviewModelEffortsResult['efforts'] = {}
      for (const target of params.targets) {
        if (
          typeof target?.provider !== 'string' || target.provider.length === 0 ||
          typeof target?.model !== 'string' || target.model.length === 0 ||
          !Array.isArray(target?.supported) ||
          !target.supported.every((level) => typeof level === 'string')
        ) {
          throw new ProtocolError('INVALID_ARG', 'targets entries must have provider, model, and supported string levels')
        }
        const resolved = effortPolicy.resolveSelection({
          sessionId: params.sessionId,
          ...(currentSelection === undefined ? {} : { current: currentSelection }),
          target: { provider: target.provider, model: target.model },
          supported: target.supported,
        })
        if (resolved === undefined) continue
        const providerEfforts = efforts[target.provider] ?? (efforts[target.provider] = {})
        providerEfforts[target.model] = resolved
      }
      return { efforts }
    },

    async setEffort(params) {
      const active = requireActive(params.sessionId)
      const current = active.agent.model.current()
      if (current === undefined) throw new ProtocolError('NO_MODEL_SELECTED', 'The active session has no model selection')
      const resolved = await ctx.llm.resolveModelInfo(current.provider, current.model, AbortSignal.timeout(5_000))
      if (!resolved.reasoning?.efforts.some((effort) => effort.id === params.effort)) {
        throw new ProtocolError('INVALID_EFFORT', `Effort ${params.effort} is not supported by ${current.provider}/${current.model}`)
      }
      active.agent.model.select({ provider: current.provider, model: current.model, reasoningEffort: params.effort })
      effortPolicy.rememberExplicit(params.sessionId, current.provider, current.model, params.effort)
      return { status: await buildStatus(active.agent, active.session) }
    },

    async setPermission(params) {
      const active = requireActive(params.sessionId)
      const permissionPresets = permissionService()
      if (permissionPresets === undefined) {
        throw new ProtocolError('PERMISSION_UNAVAILABLE', 'permissionPresets service is not available')
      }
      permissionPresets.set(active.session, params.preset)
      return { status: await buildStatus(active.agent, active.session) }
    },

    async setPlanMode(params) {
      const active = requireActive(params.sessionId)
      const planMode = planServiceFor(active.agent)
      if (planMode === undefined) throw new ProtocolError('PLAN_MODE_UNAVAILABLE', 'planMode service is not available')
      const result = planMode.set(active.agent, params.active)
      const status = await buildStatus(active.agent, active.session)
      deps.emit({ kind: 'status.updated', status })
      return { result, status }
    },

    async listWorktrees(params) {
      const active = requireActive(params.sessionId)
      const currentPath = ctx.workingDirectory.get(active.session) ?? await ctx.workingDirectory.ensure(active.agent)
      const output = await git(currentPath, ['worktree', 'list', '--porcelain'])
      if (output === undefined) return { isGitRepo: false, currentPath, items: [] }
      const parsed = parsePorcelain(output)
      if (parsed.length === 0) return { isGitRepo: false, currentPath, items: [] }
      const repositoryRoot = parsed[0]?.path
      const items: WorktreeEntry[] = parsed.map((item) => ({
        path: item.path,
        ...(item.branch === undefined ? {} : { branch: item.branch }),
        name: path.basename(item.path),
        active: pathContains(item.path, currentPath),
        managed: repositoryRoot !== undefined && item.path !== repositoryRoot && isManagedPoolPath(repositoryRoot, item.path),
      }))
      return {
        isGitRepo: true,
        ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
        currentPath,
        items,
      }
    },

    async runWorktreeAction(params) {
      const active = requireActive(params.sessionId)
      const worktrees = worktreeService()
      if (worktrees === undefined) throw new ProtocolError('WORKTREE_UNAVAILABLE', 'worktrees service is not available')
      let result
      if (params.action === 'create') {
        result = await worktrees.create(active.agent, {
          ...(params.name === undefined ? {} : { name: params.name }),
          ...(params.from === undefined ? {} : { from: params.from }),
        })
      } else if (params.action === 'enter') {
        result = await worktrees.enter(active.agent, { name: params.name })
      } else {
        result = await worktrees.exit(active.agent)
      }
      const currentPath = await ctx.workingDirectory.ensure(active.agent)
      const status = await buildStatus(active.agent, active.session)
      const scopedSkills = await listSkillsFor(active.agent, currentPath)
      deps.emit({ kind: 'status.updated', status })
      return {
        path: currentPath,
        ...(result.branch === undefined ? {} : { branch: result.branch }),
        ...(result.repositoryRoot === undefined ? {} : { repositoryRoot: result.repositoryRoot }),
        status,
        skills: scopedSkills,
      }
    },

    async mcpStatus(params) {
      if (params.restart !== undefined) {
        const mcpManager = mcpService()
        if (mcpManager === undefined) throw new ProtocolError('MCP_UNAVAILABLE', 'mcpManager service is not available')
        await mcpManager.restart(params.restart)
        try {
          await mcpManager.whenSettled(AbortSignal.timeout(8_000))
        } catch {
          // A timed-out status read still returns every server's latest known state.
        }
      }
      return { servers: mcpServers() }
    },

    async describeCredentials(params) {
      const creds = ctx.credentials
      if (creds === undefined || typeof creds.describe !== 'function') {
        throw new ProtocolError('CREDENTIALS_UNAVAILABLE', 'credentials.describe is not available')
      }
      const items: Record<string, CredentialDescribeItem> = {}
      const refPattern = /^[A-Za-z_][A-Za-z0-9_]*$/
      for (const rawRef of params.refs) {
        const ref = rawRef.trim()
        if (!refPattern.test(ref)) {
          throw new ProtocolError('INVALID_CREDENTIAL_REF', `Invalid credential reference "${rawRef}"`)
        }
        const info = await creds.describe(ref)
        items[ref] = {
          ref,
          configured: Boolean(info.configured),
          writable: Boolean(info.writable),
          ...(info.source !== undefined ? { source: info.source } : {}),
          ...(info.masked !== undefined ? { masked: info.masked } : {}),
        }
      }
      return { items }
    },

    async setCredential(params) {
      const creds = ctx.credentials
      const ref = params.ref.trim()
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) {
        throw new ProtocolError('INVALID_CREDENTIAL_REF', `Invalid credential reference "${params.ref}"`)
      }
      if (creds === undefined || typeof creds.describe !== 'function') {
        throw new ProtocolError('CREDENTIALS_UNAVAILABLE', 'credentials service is not available')
      }
      if (params.value === null) {
        if (typeof creds.unset !== 'function') {
          throw new ProtocolError('CREDENTIALS_UNAVAILABLE', 'credentials.unset is not available')
        }
        await creds.unset(ref)
      } else {
        const trimmed = params.value.trim()
        if (trimmed.length === 0) {
          throw new ProtocolError('INVALID_CREDENTIAL_VALUE', 'Credential value must be non-empty (pass null to unset)')
        }
        if (typeof creds.set !== 'function') {
          throw new ProtocolError('CREDENTIALS_UNAVAILABLE', 'credentials.set is not available')
        }
        await creds.set(ref, trimmed)
      }
      const info = await creds.describe(ref)
      return {
        info: {
          ref,
          configured: Boolean(info.configured),
          writable: Boolean(info.writable),
          ...(info.source !== undefined ? { source: info.source } : {}),
          ...(info.masked !== undefined ? { masked: info.masked } : {}),
        },
      }
    },
  }
}
