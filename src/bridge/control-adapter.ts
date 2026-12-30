import { randomUUID } from 'node:crypto'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import { APPROVAL_OUTCOMES, ProtocolError } from '../protocol/types.js'
import type {
  AccountCancelSignInParams,
  AccountSignInParams,
  AccountSignOutParams,
  AccountStateParams,
  AccountStateResult,
  ApprovalOutcome,
  AskUserQuestionAnswer,
  AskUserQuestionItem,
  BridgeEvent,
  ConfigPreviewModelEffortsParams,
  ConfigPreviewModelEffortsResult,
  ConfigSetEffortParams,
  ConfigSetEffortResult,
  ConfigSetModelParams,
  ConfigSetModelResult,
  ConfigSetPermissionParams,
  ConfigSetPermissionResult,
  ConfigSetPlanModeParams,
  ConfigSetPlanModeResult,
  CredentialsDescribeParams,
  CredentialsDescribeResult,
  CredentialsSetParams,
  CredentialsSetResult,
  McpStatusParams,
  McpStatusResult,
  ProviderDiscoverModelsParams,
  ProviderDiscoverModelsResult,
  RuntimeInitResult,
  RuntimeRefreshProvidersResult,
  SkillCatalogEntry,
  StatusSnapshot,
  WorktreeActionParams,
  WorktreeActionResult,
  WorktreeListParams,
  WorktreeListResult,
} from '../protocol/types.js'
import { ModelEffortPolicy } from '../protocol/model-effort-policy.js'
import { record, type BuildStatusOptions } from './bridge-utils.js'
import { createAccountAdapter } from './account-adapter.js'
import { createCatalogAdapter } from './catalog-adapter.js'
import { createWorktreeAdapter } from './worktree-adapter.js'
import type {
  DshAgent,
  DshApprovalRequest,
  DshContext,
  DshDisposer,
  DshSession,
  DshUserQuestionRequest,
} from './dsh-types.js'
import type { SessionAdapter } from './session-adapter.js'

export { buildAccountClientMeta } from './account-adapter.js'

const LOCALIZED_TEXT_KEYS: Record<UiLocale, readonly string[]> = {
  zh: ['zh', 'zh-CN', 'zh_CN', 'en'],
  en: ['en', 'zh', 'zh-CN', 'zh_CN'],
}

export function normalizeLocalizedText(value: unknown, locale: UiLocale = detectTerminalLocale()): string | undefined {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const textRecord = value as Record<string, unknown>
  for (const key of LOCALIZED_TEXT_KEYS[locale]) {
    const candidate = textRecord[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  for (const candidate of Object.values(textRecord)) {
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
  readonly statusGitCacheTtlMs?: number
}

export interface ControlAdapter {
  collectRuntimeCatalog(): Promise<RuntimeInitResult>
  listSkillsFor(agent?: DshAgent, cwd?: string): Promise<SkillCatalogEntry[]>
  buildStatus(agent: DshAgent, session: DshSession, options?: BuildStatusOptions): Promise<StatusSnapshot>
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

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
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

export function createControlAdapter(ctx: DshContext, deps: ControlAdapterDeps): ControlAdapter {
  const disposers: DshDisposer[] = []
  const approvals = new Map<string, PendingApproval>()
  const questions = new Map<string, PendingQuestion>()

  const account = createAccountAdapter(ctx, {
    emit: deps.emit,
    dshVersion: deps.dshVersion,
    ...(deps.logoutGraceMs === undefined ? {} : { logoutGraceMs: deps.logoutGraceMs }),
    ...(deps.accountDetailsTimeoutMs === undefined ? {} : { accountDetailsTimeoutMs: deps.accountDetailsTimeoutMs }),
  })

  const catalog = createCatalogAdapter(ctx, {
    sessions: deps.sessions,
    emit: deps.emit,
    routeSource: deps.routeSource,
    dshVersion: deps.dshVersion,
    ...(deps.providerCatalogTimeoutMs === undefined ? {} : { providerCatalogTimeoutMs: deps.providerCatalogTimeoutMs }),
    ...(deps.effortPolicy === undefined ? {} : { effortPolicy: deps.effortPolicy }),
    ...(deps.statusGitCacheTtlMs === undefined ? {} : { statusGitCacheTtlMs: deps.statusGitCacheTtlMs }),
  })

  const worktrees = createWorktreeAdapter(ctx, {
    sessions: deps.sessions,
    emit: deps.emit,
    buildStatus: catalog.buildStatus,
    listSkillsFor: catalog.listSkillsFor,
  })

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

  return {
    collectRuntimeCatalog: () => catalog.collectRuntimeCatalog(),
    listSkillsFor: (agent, cwd) => catalog.listSkillsFor(agent, cwd),
    buildStatus: (agent, session, options) => catalog.buildStatus(agent, session, options),
    setModel: (params) => catalog.setModel(params),
    previewModelEfforts: (params) => catalog.previewModelEfforts(params),
    setEffort: (params) => catalog.setEffort(params),
    setPermission: (params) => catalog.setPermission(params),
    setPlanMode: (params) => catalog.setPlanMode(params),
    listWorktrees: (params) => worktrees.listWorktrees(params),
    runWorktreeAction: (params) => worktrees.runWorktreeAction(params),
    mcpStatus: (params) => catalog.mcpStatus(params),
    describeCredentials: (params) => catalog.describeCredentials(params),
    setCredential: (params) => catalog.setCredential(params),
    accountState: (params) => account.accountState(params),
    accountSignIn: (params) => account.accountSignIn(params),
    accountCancelSignIn: (params) => account.accountCancelSignIn(params),
    accountSignOut: (params) => account.accountSignOut(params),
    discoverModels: (params) => catalog.discoverModels(params),
    refreshProviders: () => catalog.refreshProviders(),
    clearPending,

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

    dispose() {
      account.dispose()
      clearPending()
      catalog.dispose()
      for (const dispose of disposers.splice(0)) dispose()
    },
  }
}
