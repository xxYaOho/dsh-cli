import { randomUUID } from 'node:crypto'
import { ProtocolError } from '../protocol/types.js'
import { parsePromptMapBlocks } from '../protocol/prompt-maps.js'
import { stripShellContextBlocks } from '../protocol/shell-context.js'
import { admitTurnImages } from './image-attachments.js'
import { getOptionalService } from './dsh-types.js'
import type {
  AgentInterruptParams,
  AgentInterruptResult,
  AgentSendParams,
  AgentSendResult,
  BridgeEvent,
  FileDiff,
  HistoryToolEntry,
  HistoryTurn,
  ModelSelectionOverride,
  SessionCompactParams,
  SessionCompactResult,
  SessionCreateParams,
  SessionCreateResult,
  SessionListItem,
  SessionListResult,
  SessionResumeParams,
  SessionResumeResult,
  HistoryStep,
  ImageReference,
  QuoteReference,
  SkillCatalogEntry,
  StatusSnapshot,
  TurnCancelParams,
  TurnCancelResult,
  TurnSendParams,
  TurnSendResult,
} from '../protocol/types.js'
import type {
  DshAgent,
  DshAgentHandle,
  DshAgentPresets,
  DshAssistantStreamEvent,
  DshAttachmentStore,
  DshContentBlock,
  DshContext,
  DshDisposer,
  DshMessage,
  DshModelSelection,
  DshSession,
  DshSessionEvent,
  DshCompaction,
  DshPermissionPresets,
  DshSubagents,
  DshUserMessage,
} from './dsh-types.js'
import { SessionMetricsTracker } from './session-metrics.js'

export interface ActiveSession {
  readonly sessionId: string
  readonly session: DshSession
  readonly agent: DshAgent
  readonly handle: DshAgentHandle
}

export interface SessionAdapterDeps {
  emit(event: BridgeEvent): void
  buildStatus(agent: DshAgent, session: DshSession): Promise<StatusSnapshot>
  listSkillsFor?(agent: DshAgent, cwd?: string): Promise<SkillCatalogEntry[]>
  clearPending?(sessionId?: string): void
  rememberSelection?(sessionId: string, selection: DshModelSelection): void
  clearSessionSelection?(sessionId: string): void
}

export interface SessionAdapter {
  create(params: SessionCreateParams): Promise<SessionCreateResult>
  list(): Promise<SessionListResult>
  resume(params: SessionResumeParams): Promise<SessionResumeResult>
  compact(params: SessionCompactParams): Promise<SessionCompactResult>
  send(params: TurnSendParams): Promise<TurnSendResult>
  cancel(params: TurnCancelParams): Promise<TurnCancelResult>
  agentSend(params: AgentSendParams): Promise<AgentSendResult>
  agentInterrupt(params: AgentInterruptParams): Promise<AgentInterruptResult>
  active(): ActiveSession | undefined
  requireActive(sessionId: string): ActiveSession
  getCacheHitPercent?(session: DshSession): number | undefined
  dispose(): Promise<void>
}

interface RecordLike {
  readonly [key: string]: unknown
}

function record(value: unknown): RecordLike | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as RecordLike
    : undefined
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

async function assertModelAcceptsImages(ctx: DshContext, active: ActiveSession): Promise<void> {
  const selection = active.agent.model.current() ?? ctx.agentDefaultModel.currentSelection()
  if (selection === undefined) return
  let inputModalities: readonly string[] | undefined
  try {
    const info = await ctx.llm.resolveModelInfo(selection.provider, selection.model, AbortSignal.timeout(5_000))
    inputModalities = info.inputModalities
  } catch {
    return
  }
  if (inputModalities === undefined || inputModalities.includes('image')) return
  throw new ProtocolError(
    'MODEL_DOES_NOT_SUPPORT_IMAGES',
    `Model ${selection.provider}/${selection.model} does not accept image input. Switch to a model that declares image input, or enable it with settings.json "multimodal": true or --multimodal for this provider/model (advanced: defaultInput/input arrays or --default-input text,image).`,
  )
}

function argumentsTextOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value === undefined) return undefined
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

function messageText(message: DshMessage | undefined): string {
  if (message?.content === undefined || !Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

function reasoningText(message: DshMessage | undefined): string {
  if (message?.content === undefined || !Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block.type === 'reasoning' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

function narrowDiffs(meta: unknown): FileDiff[] | undefined {
  const container = record(meta)
  if (container === undefined || !Array.isArray(container.diffs)) return undefined
  const diffs: FileDiff[] = []
  for (const candidate of container.diffs) {
    const item = record(candidate)
    if (
      item === undefined
      || typeof item.path !== 'string'
      || (typeof item.oldText !== 'string' && item.oldText !== null)
      || typeof item.newText !== 'string'
    ) {
      return undefined
    }
    diffs.push({ path: item.path, oldText: item.oldText, newText: item.newText })
  }
  return diffs.length > 0 ? diffs : undefined
}

function errorMessageFromTool(data: RecordLike, message: DshMessage | undefined): string | undefined {
  if (message?.isError !== true) return undefined
  const error = record(data.error)
  const reason = textOf(error?.reason) ?? textOf(error?.code) ?? textOf(error?.name)
  return reason ?? (messageText(message) || 'Tool execution failed')
}

function mapAgentError(error: unknown): never {
  const candidate = record(error)
  if (candidate?.name === 'SessionAlreadyOwnedError') {
    throw new ProtocolError('SESSION_ALREADY_OWNED', textOf(candidate.message) ?? 'Session is already owned by another writer', { cause: error })
  }
  if (error instanceof ProtocolError) throw error
  const code = textOf(candidate?.code)
  if (code !== undefined) {
    throw new ProtocolError(code, textOf(candidate?.message) ?? String(error), { cause: error })
  }
  throw new ProtocolError('DSH_ERROR', error instanceof Error ? error.message : String(error), { cause: error })
}

export function mapTurnEndReason(
  reasonInput: unknown,
): { reason: 'completed' | 'cancelled' | 'error'; error?: string } {
  const reason = record(reasonInput)
  const kind = textOf(reason?.kind)
  if (kind === 'aborted') return { reason: 'cancelled' }
  if (kind === 'error') {
    const detail = record(reason?.error)
    return { reason: 'error', error: textOf(detail?.message) ?? 'Turn failed' }
  }
  if (kind === 'max-tokens') {
    return {
      reason: 'error',
      error:
        'Output reached the maxTokens limit and was truncated; incomplete tool calls were discarded. Increase --max-tokens or split large writes into smaller chunks.',
    }
  }
  if (kind !== 'completed') {
    return { reason: 'error', error: `Turn ended: ${kind ?? 'unknown'}` }
  }
  return { reason: 'completed' }
}

function hasSelection(value: ModelSelectionOverride | DshModelSelection | undefined): boolean {
  if (value === undefined) return false
  const effort = 'effort' in value
    ? value.effort
    : 'reasoningEffort' in value ? value.reasoningEffort : undefined
  return value.provider !== undefined || value.model !== undefined || effort !== undefined
}

function mergeSelection(
  override: ModelSelectionOverride | undefined,
  current: DshModelSelection | undefined,
  fallback: DshModelSelection | undefined,
): DshModelSelection | undefined {
  const provider = override?.provider ?? current?.provider ?? fallback?.provider
  const model = override?.model ?? current?.model ?? fallback?.model
  const reasoningEffort = override?.effort ?? current?.reasoningEffort ?? fallback?.reasoningEffort
  if (provider === undefined || provider === '' || model === undefined || model === '') return undefined
  return reasoningEffort === undefined
    ? { provider, model }
    : { provider, model, reasoningEffort }
}

function parseEventData(event: DshSessionEvent): RecordLike | undefined {
  return record(event.data) ?? record(event.payload)
}

function turnIdOf(value: unknown): string | undefined {
  return typeof value === 'number' || typeof value === 'string' ? String(value) : undefined
}

function nonEmptyIdOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function isDelegationToolName(name: string): boolean {
  return name === 'subagent' || name === 'subagent_fork'
}

function declaredDelegationName(argumentsJson: string | undefined): string | undefined {
  if (argumentsJson === undefined || argumentsJson === '') return undefined
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const name = (parsed as RecordLike).name
      return typeof name === 'string' && name !== '' ? name : undefined
    }
  } catch {
    // Delegation arguments are streamed JSON; an unparseable prefix has no name yet.
  }
  return undefined
}

const SETTLED_CLOSING_MARKER = 'Its closing message:'
/** Bridge-side cap for `agent.send`; the socket client waits longer so this error arrives first. */
const SUBAGENT_SEND_TIMEOUT_MS = 10_000
/** Bound on remembered settlement message ids per subagent. */
const MAX_TRACKED_SETTLE_IDS = 32

function closingTextFromNotice(text: string): string | undefined {
  const index = text.indexOf(SETTLED_CLOSING_MARKER)
  if (index === -1) return undefined
  const closing = text.slice(index + SETTLED_CLOSING_MARKER.length).trim()
  return closing === '' ? undefined : closing
}

interface SubagentDescendantRecord {
  parentSessionId: string
  agentSessionId: string
  name: string
  label?: string
  depth: number
  mode: 'one-shot' | 'continuable' | 'external' | 'unknown'
  parentCallId?: string
  seenSettleIds?: string[]
  lastNoIdSettleKey?: string
}

export function foldHistory(events: readonly DshSessionEvent[], maxRecentTurns: number): SessionResumeResult['history'] {
  const turns = new Map<string, HistoryTurn>()
  const toolCalls = new Map<string, { turnId: string; tool: HistoryToolEntry }>()
  let openTurn: string | undefined
  const pendingNotices: string[] = []

  const ensureTurn = (turnId: string): HistoryTurn => {
    const existing = turns.get(turnId)
    if (existing !== undefined) return existing
    const created: HistoryTurn = { turnId, userText: '', assistantText: '', tools: [], steps: [] }
    turns.set(turnId, created)
    return created
  }

  const appendTurnNotice = (turn: HistoryTurn, notice: string): void => {
    const notices = turn.notices ?? (turn.notices = [])
    notices.push(notice)
  }

  const appendTextStep = (turn: HistoryTurn, kind: 'thinking' | 'assistant', text: string): void => {
    if (text === '') return
    const steps = turn.steps ?? (turn.steps = [])
    const last = steps[steps.length - 1]
    // Each assistant/message is one model step; keep adjacent steps separate so
    // a steer continuation restores as the same multiple Markdown blocks as live view.
    if (kind === 'thinking' && last?.kind === kind) {
      last.text += text
      return
    }
    steps.push({ kind, text })
  }

  for (const event of events) {
    const data = parseEventData(event)
    if (event.type === 'turn/start') {
      const turnId = turnIdOf(data?.turn)
      if (turnId !== undefined) {
        ensureTurn(turnId)
        openTurn = turnId
        if (pendingNotices.length > 0) {
          const turn = ensureTurn(turnId)
          for (const notice of pendingNotices.splice(0)) appendTurnNotice(turn, notice)
        }
      }
      continue
    }
    if (event.type === 'turn/end') {
      const turnId = turnIdOf(data?.turn)
      if (turnId !== undefined) ensureTurn(turnId)
      if (openTurn === turnId) openTurn = undefined
      continue
    }
    if (event.type === 'user/message') {
      const message = (data ?? record(event) ?? event) as DshMessage
      if (message.source?.kind === 'subagent-settled') {
        const notice = messageText(message)
        if (notice !== '') {
          if (openTurn !== undefined) appendTurnNotice(ensureTurn(openTurn), notice)
          else pendingNotices.push(notice)
        }
        continue
      }
      if (message.source?.kind !== 'user' || openTurn === undefined) continue
      const turn = ensureTurn(openTurn)
      // Each user message (initial prompt or steer) may start with its own
      // tagged local-shell context; strip it before concatenating into the turn.
      const parsed = parsePromptMapBlocks(stripShellContextBlocks(messageText(message)))
      if (parsed.text !== '') {
        turn.userText = turn.userText === '' ? parsed.text : `${turn.userText}\n\n${parsed.text}`
      }
      if (parsed.images.length > 0) {
        const images = turn.images ?? (turn.images = [])
        for (const entry of parsed.images) {
          if (!images.some((image) => image.index === entry.index)) {
            images.push({ index: entry.index, path: entry.path })
          }
        }
      }
      if (parsed.quotes.length > 0) {
        const quotes = turn.quotes ?? (turn.quotes = [])
        for (const entry of parsed.quotes) {
          if (!quotes.some((quote) => quote.index === entry.index)) {
            quotes.push({
              index: entry.index,
              text: entry.text,
              source: entry.source,
              ...(entry.sourceLine !== undefined ? { sourceLine: entry.sourceLine } : {}),
            })
          }
        }
      }
      continue
    }
    if (event.type === 'assistant/message') {
      const turnId = turnIdOf(data?.turn)
      if (turnId === undefined) continue
      const turn = ensureTurn(turnId)
      const message = record(data?.message) as DshMessage | undefined
      const reasoning = reasoningText(message)
      if (reasoning !== '') {
        turn.thinkingText = (turn.thinkingText ?? '') + reasoning
        appendTextStep(turn, 'thinking', reasoning)
      }
      const assistant = messageText(message)
      turn.assistantText += assistant
      appendTextStep(turn, 'assistant', assistant)
      continue
    }
    if (event.type === 'tool/call') {
      const turnId = turnIdOf(data?.turn)
      const callId = textOf(data?.callId)
      const name = textOf(data?.name)
      if (turnId !== undefined && callId !== undefined && name !== undefined) {
        const turn = ensureTurn(turnId)
        const argumentsJson = argumentsTextOf(data?.arguments)
        const tool: HistoryToolEntry = {
          callId,
          name,
          ...(argumentsJson === undefined ? {} : { argumentsJson }),
          finished: false,
          ok: false,
          summary: '',
        }
        turn.steps ??= []
        turn.steps.push({ kind: 'tool', tool })
        toolCalls.set(callId, { turnId, tool })
      }
      continue
    }
    if (event.type === 'tool/result') {
      const turnId = turnIdOf(data?.turn)
      const message = record(data?.message) as DshMessage | undefined
      const callId = message?.toolCallId ?? ''
      if (turnId === undefined) continue
      const turn = ensureTurn(turnId)
      const known = toolCalls.get(callId)
      const ok = message?.isError !== true
      const summary = messageText(message)
      const tool: HistoryToolEntry = known?.tool ?? { callId, name: 'unknown', ok, summary }
      tool.finished = true
      tool.ok = ok
      tool.summary = summary
      const diffs = narrowDiffs(data?.meta)
      if (diffs !== undefined) tool.diffs = diffs
      const error = errorMessageFromTool(data ?? {}, message)
      if (error !== undefined) tool.error = error
      if (known === undefined) {
        turn.steps ??= []
        turn.steps.push({ kind: 'tool', tool })
      }
      turn.tools.push(tool)
    }
  }

  const totalTurns = turns.size
  const limit = maxRecentTurns <= 0 ? 0 : Math.floor(maxRecentTurns)
  const ordered = [...turns.values()].sort((a, b) => Number(a.turnId) - Number(b.turnId))
  if (pendingNotices.length > 0 && ordered.length > 0) {
    const last = ordered[ordered.length - 1]
    if (last !== undefined) for (const notice of pendingNotices.splice(0)) appendTurnNotice(last, notice)
  }
  const recent = limit === 0 ? [] : ordered.slice(-limit)
  const catalog = new Map<number, string>()
  const quoteCatalog = new Map<number, QuoteReference>()
  for (const turn of ordered) {
    for (const image of turn.images ?? []) {
      if (!catalog.has(image.index)) catalog.set(image.index, image.path)
    }
    for (const quote of turn.quotes ?? []) {
      if (!quoteCatalog.has(quote.index)) quoteCatalog.set(quote.index, quote)
    }
  }
  const images: ImageReference[] = [...catalog.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, imagePath]) => ({ index, path: imagePath }))
  const quotes: QuoteReference[] = [...quoteCatalog.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, quote]) => quote)
  return {
    totalTurns,
    omittedTurns: Math.max(0, totalTurns - recent.length),
    turns: recent,
    ...(images.length > 0 ? { images } : {}),
    ...(quotes.length > 0 ? { quotes } : {}),
  }
}

function requireSubagentControl(ctx: DshContext): DshSubagents {
  const subagents = getOptionalService<DshSubagents>(ctx, 'subagents')
  if (subagents === undefined) {
    throw new ProtocolError(
      'SUBAGENT_CONTROL_UNAVAILABLE',
      'The DSH subagent control service is unavailable in this backend',
    )
  }
  return subagents
}

/** Map DSH subagent control failures onto stable protocol error codes. */
function mapSubagentControlError(error: unknown): ProtocolError {
  if (error instanceof ProtocolError) return error
  const rawCode = typeof (error as { code?: unknown } | null)?.code === 'string'
    ? (error as { code: string }).code
    : undefined
  const message = error instanceof Error ? error.message : String(error)
  if (rawCode !== undefined && rawCode !== '') {
    return new ProtocolError(rawCode.replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase(), message, { cause: error })
  }
  return new ProtocolError('SUBAGENT_CONTROL_FAILED', message, { cause: error })
}

export function createSessionAdapter(ctx: DshContext, deps: SessionAdapterDeps): SessionAdapter {
  let activeSession: ActiveSession | undefined
  const disposers: DshDisposer[] = []
  const metrics = new SessionMetricsTracker()
  const liveToolCalls = new Map<string, string>()
  let liveTurn: string | undefined
  let streamAttemptId: string | undefined
  let streamAttemptEmittedDelta = false
  let cancelEpoch = 0
  const trackedSteers = new Map<string, 'queued' | 'received'>()
  const subagentDescendants = new Map<string, SubagentDescendantRecord>()
  const openDelegationCalls = new Map<string, Map<string, { name?: string; seq: number }>>()
  const descendantToolNames = new Map<string, Map<string, string>>()
  let delegationCallSeq = 0

  const resetStreamAttemptTracking = (): void => {
    streamAttemptId = undefined
    streamAttemptEmittedDelta = false
  }

  const clearSubagentTracking = (): void => {
    subagentDescendants.clear()
    openDelegationCalls.clear()
    descendantToolNames.clear()
    delegationCallSeq = 0
  }

  /** Verify one target is a registered descendant of the active session's subagent tree. */
  const requireTreeDescendant = (active: ActiveSession, agentSessionId: string): SubagentDescendantRecord => {
    let cursor = subagentDescendants.get(agentSessionId)
    while (cursor !== undefined) {
      if (cursor.parentSessionId === active.sessionId) return cursor
      cursor = subagentDescendants.get(cursor.parentSessionId)
    }
    throw new ProtocolError(
      'SUBAGENT_NOT_FOUND',
      `Subagent session ${agentSessionId} is not registered with session ${active.sessionId}`,
    )
  }

  const trackOpenDelegation = (sessionId: string, callId: string, declaredName: string | undefined): void => {
    if (callId === '') return
    let open = openDelegationCalls.get(sessionId)
    if (open === undefined) {
      open = new Map()
      openDelegationCalls.set(sessionId, open)
    }
    delegationCallSeq += 1
    open.set(callId, { ...(declaredName === undefined ? {} : { name: declaredName }), seq: delegationCallSeq })
  }

  const untrackOpenDelegation = (sessionId: string, callId: string): void => {
    openDelegationCalls.get(sessionId)?.delete(callId)
  }

  /** Bind one catalog child to the parent's still-open delegation tool call. */
  const bindDelegationCall = (parentSessionId: string, entry: SubagentDescendantRecord): void => {
    const open = openDelegationCalls.get(parentSessionId)
    if (open === undefined || open.size === 0) return
    let matched: string | undefined
    if (entry.name !== undefined) {
      for (const [callId, info] of open) {
        if (info.name !== undefined && info.name === entry.name) {
          matched = callId
          break
        }
      }
    }
    if (matched === undefined) {
      let oldestSeq = Number.POSITIVE_INFINITY
      for (const [callId, info] of open) {
        if (info.seq < oldestSeq) {
          oldestSeq = info.seq
          matched = callId
        }
      }
    }
    if (matched === undefined) return
    open.delete(matched)
    entry.parentCallId = matched
  }

  const registerDescendantFromCatalog = (
    parentSessionId: string,
    data: RecordLike | undefined,
    emitStarted = true,
  ): void => {
    const childId = textOf(data?.childId)
    if (childId === undefined || childId === '') return
    const existing = subagentDescendants.get(childId)
    if (existing !== undefined) {
      if (existing.parentCallId === undefined) bindDelegationCall(parentSessionId, existing)
      return
    }
    const modeValue = textOf(data?.mode)
    const mode: SubagentDescendantRecord['mode'] =
      modeValue === 'one-shot' || modeValue === 'continuable' || modeValue === 'external'
        ? modeValue
        : 'unknown'
    const parent = subagentDescendants.get(parentSessionId)
    const parentDepth = parentSessionId === activeSession?.sessionId ? 0 : parent?.depth
    const depth = parentDepth === undefined ? 1 : parentDepth + 1
    const name = textOf(data?.name) ?? textOf(data?.label) ?? 'subagent'
    const label = textOf(data?.label)
    const entry: SubagentDescendantRecord = {
      parentSessionId,
      agentSessionId: childId,
      name,
      ...(label === undefined ? {} : { label }),
      depth,
      mode,
    }
    subagentDescendants.set(childId, entry)
    bindDelegationCall(parentSessionId, entry)
    if (!emitStarted) return
    deps.emit({
      kind: 'subagent.started',
      agentSessionId: childId,
      parentSessionId,
      ...(entry.parentCallId === undefined ? {} : { parentCallId: entry.parentCallId }),
      name,
      ...(label === undefined ? {} : { label }),
      depth,
      mode,
    })
  }

  const emitSettlementNotice = (message: DshMessage): void => {
    const source = record(message.source)
    if (source === undefined || source.kind !== 'subagent-settled') return
    const senderSessionId = textOf(source.senderSessionId)
    const summary = textOf(source.summary)
    const stopReason = textOf(source.stopReason)
    const closingText = closingTextFromNotice(messageText(message))
    const entry = senderSessionId === undefined ? undefined : subagentDescendants.get(senderSessionId)
    if (entry !== undefined) {
      let duplicate = false
      const messageId = message.id !== undefined && message.id !== '' ? message.id : undefined
      if (messageId !== undefined) {
        const seen = entry.seenSettleIds ?? (entry.seenSettleIds = [])
        duplicate = seen.includes(messageId)
        if (!duplicate) {
          seen.push(messageId)
          if (seen.length > MAX_TRACKED_SETTLE_IDS) seen.shift()
        }
        entry.lastNoIdSettleKey = undefined
      } else {
        // Without a message id, merge only an adjacent repeat and let child
        // turn boundaries break the window so identical later rounds still emit.
        const key = `${summary ?? ''}\u0000${stopReason ?? ''}\u0000${closingText ?? ''}`
        duplicate = entry.lastNoIdSettleKey === key
        entry.lastNoIdSettleKey = key
      }
      if (!duplicate) {
        deps.emit({
          kind: 'subagent.finished',
          agentSessionId: entry.agentSessionId,
          parentSessionId: activeSession?.sessionId ?? entry.parentSessionId,
          name: entry.name,
          ...(entry.label === undefined ? {} : { label: entry.label }),
          ...(summary === undefined ? {} : { summary }),
          ...(closingText === undefined ? {} : { closingText }),
          ...(stopReason === undefined ? {} : { stopReason }),
        })
      }
    }
    deps.emit({
      kind: 'turn.notice',
      turnId: liveTurn ?? '',
      text: messageText(message),
      ...(summary === undefined ? {} : { summary }),
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(senderSessionId === undefined ? {} : { agentSessionId: senderSessionId }),
      ...(entry?.name === undefined ? {} : { name: entry.name }),
    })
  }

  const handleDescendantSessionEvent = (session: DshSession, event: DshSessionEvent): void => {
    const sessionId = session.id
    const descendant = subagentDescendants.get(sessionId)
    if (descendant === undefined) {
      // A live session outside this bridge's tree only pulls itself in through
      // its own catalog (for example a grandchild announced by an unknown parent).
      if (event.type === 'subagent/catalog') registerDescendantFromCatalog(sessionId, parseEventData(event))
      return
    }
    const data = parseEventData(event)
    if (event.type === 'subagent/catalog') {
      registerDescendantFromCatalog(sessionId, data)
      return
    }
    if (event.type === 'turn/start') {
      descendant.lastNoIdSettleKey = undefined
      deps.emit({
        kind: 'subagent.turn.started',
        agentSessionId: sessionId,
        turnId: turnIdOf(data?.turn) ?? '',
      })
      return
    }
    if (event.type === 'turn/end') {
      descendant.lastNoIdSettleKey = undefined
      const mapped = mapTurnEndReason(data?.reason)
      deps.emit({
        kind: 'subagent.turn.finished',
        agentSessionId: sessionId,
        turnId: turnIdOf(data?.turn) ?? '',
        reason: mapped.reason,
        ...(mapped.error === undefined ? {} : { error: mapped.error }),
      })
      return
    }
    if (event.type === 'tool/call') {
      const turnId = turnIdOf(data?.turn)
      const callId = textOf(data?.callId) ?? ''
      const name = textOf(data?.name) ?? 'unknown'
      const argumentsJson = argumentsTextOf(data?.arguments) ?? '{}'
      let toolNames = descendantToolNames.get(sessionId)
      if (toolNames === undefined) {
        toolNames = new Map()
        descendantToolNames.set(sessionId, toolNames)
      }
      toolNames.set(callId, name)
      if (isDelegationToolName(name)) trackOpenDelegation(sessionId, callId, declaredDelegationName(argumentsJson))
      deps.emit({
        kind: 'subagent.tool.started',
        agentSessionId: sessionId,
        ...(turnId === undefined ? {} : { turnId }),
        callId,
        name,
        argumentsJson,
      })
      return
    }
    if (event.type === 'tool/result') {
      const turnId = turnIdOf(data?.turn)
      const message = record(data?.message) as DshMessage | undefined
      const callId = message?.toolCallId ?? ''
      const name = descendantToolNames.get(sessionId)?.get(callId) ?? 'unknown'
      descendantToolNames.get(sessionId)?.delete(callId)
      if (isDelegationToolName(name)) untrackOpenDelegation(sessionId, callId)
      const finished: BridgeEvent = {
        kind: 'subagent.tool.finished',
        agentSessionId: sessionId,
        ...(turnId === undefined ? {} : { turnId }),
        callId,
        name,
        ok: message?.isError !== true,
        summary: messageText(message),
      }
      const diffs = narrowDiffs(data?.meta)
      if (diffs !== undefined) finished.diffs = diffs
      const error = errorMessageFromTool(data ?? {}, message)
      if (error !== undefined) finished.error = error
      deps.emit(finished)
      return
    }
    if (event.type === 'assistant/message') {
      const message = record(data?.message) as DshMessage | undefined
      const turnId = turnIdOf(data?.turn)
      const reasoning = reasoningText(message)
      if (reasoning !== '') {
        deps.emit({
          kind: 'subagent.text',
          agentSessionId: sessionId,
          ...(turnId === undefined ? {} : { turnId }),
          channel: 'thinking',
          text: reasoning,
        })
      }
      const text = messageText(message)
      if (text !== '') {
        deps.emit({
          kind: 'subagent.text',
          agentSessionId: sessionId,
          ...(turnId === undefined ? {} : { turnId }),
          channel: 'assistant',
          text,
        })
      }
    }
  }

  const rebuildSubagentRegistry = (events: readonly DshSessionEvent[]): void => {
    clearSubagentTracking()
    const rootId = activeSession?.sessionId
    if (rootId === undefined) return
    for (const event of events) {
      if (event.type !== 'subagent/catalog') continue
      registerDescendantFromCatalog(rootId, parseEventData(event), false)
    }
  }

  const requireActive = (sessionId: string): ActiveSession => {
    if (activeSession === undefined || activeSession.sessionId !== sessionId) {
      throw new ProtocolError('SESSION_NOT_ACTIVE', `Session ${sessionId} is not the active Bridge session`)
    }
    return activeSession
  }

  const releaseActive = async (): Promise<void> => {
    const previous = activeSession
    activeSession = undefined
    if (previous !== undefined) {
      deps.clearPending?.(previous.sessionId)
      await previous.handle.dispose()
    }
    liveToolCalls.clear()
    liveTurn = undefined
    metrics.reset()
    resetStreamAttemptTracking()
    trackedSteers.clear()
    clearSubagentTracking()
  }

  const installActive = (sessionId: string, handle: DshAgentHandle): ActiveSession => {
    const session = handle.agent.session
    const installed: ActiveSession = { sessionId, session, agent: handle.agent, handle }
    activeSession = installed
    metrics.reset()
    resetStreamAttemptTracking()
    trackedSteers.clear()
    clearSubagentTracking()
    return installed
  }

  const retireUnqueuedSteers = (active: ActiveSession): void => {
    if (trackedSteers.size === 0) return
    const inbox = active.agent.inbox
    if (inbox === undefined) return
    const queuedIds = new Set<string>()
    for (const message of [...(inbox.nextStep ?? []), ...(inbox.nextTurn ?? [])]) {
      const messageId = nonEmptyIdOf(message?.id)
      if (messageId !== undefined) queuedIds.add(messageId)
    }
    for (const messageId of [...trackedSteers.keys()]) {
      if (queuedIds.has(messageId)) continue
      trackedSteers.delete(messageId)
      deps.emit({ kind: 'steer.discarded', messageId })
    }
  }

  disposers.push(ctx.on('agent/assistant-stream', (event: DshAssistantStreamEvent) => {
    if (activeSession === undefined || event.agent.id !== activeSession.sessionId) return
    if (event.frame.type !== 'chunk') return
    const turnId = turnIdOf(event.frame.turn) ?? liveTurn ?? ''
    const attemptId = nonEmptyIdOf(event.frame.attemptId)
    if (attemptId !== undefined && streamAttemptId !== attemptId) {
      if (streamAttemptId !== undefined && streamAttemptEmittedDelta) {
        deps.emit({ kind: 'turn.stream-reset', turnId })
      }
      streamAttemptId = attemptId
      streamAttemptEmittedDelta = false
    }
    const chunk = event.frame.chunk
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      deps.emit({
        kind: 'text.delta',
        turnId,
        channel: chunk.type === 'reasoning-delta' ? 'thinking' : 'assistant',
        text: chunk.text ?? '',
      })
      if (attemptId !== undefined) streamAttemptEmittedDelta = true
      return
    }
    if (chunk.type === 'tool-call-delta') {
      deps.emit({
        kind: 'tool.call.delta',
        turnId,
        callId: chunk.id ?? '',
        ...(chunk.name === undefined ? {} : { name: chunk.name }),
        argumentsDelta: chunk.argumentsDelta ?? '',
      })
      if (attemptId !== undefined) streamAttemptEmittedDelta = true
    }
  }))

  disposers.push(ctx.on('session/event', (session: DshSession, event: DshSessionEvent) => {
    if (activeSession === undefined) return
    if (session.id !== activeSession.sessionId) {
      handleDescendantSessionEvent(session, event)
      return
    }
    const turnMetrics = metrics.onEvent(event)
    const data = parseEventData(event)
    if (event.type === 'subagent/catalog') {
      registerDescendantFromCatalog(activeSession.sessionId, data)
      return
    }
    if (event.type === 'user/message') {
      const message = (data ?? record(event) ?? event) as DshMessage
      const messageId = nonEmptyIdOf(message.id)
      if (messageId !== undefined && trackedSteers.delete(messageId)) {
        deps.emit({ kind: 'steer.claimed', messageId })
      }
      emitSettlementNotice(message)
      return
    }
    if (event.type === 'turn/start') {
      const turnId = turnIdOf(data?.turn) ?? ''
      liveTurn = turnId
      resetStreamAttemptTracking()
      deps.emit({ kind: 'turn.started', sessionId: activeSession.sessionId, turnId })
      return
    }
    if (event.type === 'step/start') {
      const turnId = turnIdOf(data?.turn) ?? liveTurn ?? ''
      const step = typeof data?.step === 'number' ? data.step : undefined
      resetStreamAttemptTracking()
      if (step !== undefined) deps.emit({ kind: 'turn.step-started', turnId, step })
      return
    }
    if (event.type === 'tool/call') {
      const turnId = turnIdOf(data?.turn) ?? liveTurn ?? ''
      const callId = textOf(data?.callId) ?? ''
      const name = textOf(data?.name) ?? 'unknown'
      const argumentsJson = argumentsTextOf(data?.arguments) ?? '{}'
      if (isDelegationToolName(name)) {
        trackOpenDelegation(activeSession.sessionId, callId, declaredDelegationName(argumentsJson))
      }
      liveToolCalls.set(callId, name)
      deps.emit({
        kind: 'tool.started',
        turnId,
        callId,
        name,
        argumentsJson,
      })
      return
    }
    if (event.type === 'tool/result') {
      const turnId = turnIdOf(data?.turn) ?? liveTurn ?? ''
      const message = record(data?.message) as DshMessage | undefined
      const callId = message?.toolCallId ?? ''
      const name = liveToolCalls.get(callId) ?? 'unknown'
      liveToolCalls.delete(callId)
      if (isDelegationToolName(name)) untrackOpenDelegation(activeSession.sessionId, callId)
      const finished: BridgeEvent = {
        kind: 'tool.finished',
        turnId,
        callId,
        name,
        ok: message?.isError !== true,
        summary: messageText(message),
      }
      const diffs = narrowDiffs(data?.meta)
      if (diffs !== undefined) finished.diffs = diffs
      const error = errorMessageFromTool(data ?? {}, message)
      if (error !== undefined) finished.error = error
      deps.emit(finished)
      return
    }
    if (event.type === 'turn/end') {
      const turnId = turnIdOf(data?.turn) ?? liveTurn ?? ''
      const mapped = mapTurnEndReason(data?.reason)
      retireUnqueuedSteers(activeSession)
      deps.emit({
        kind: 'turn.finished',
        turnId,
        reason: mapped.reason,
        ...(mapped.error === undefined ? {} : { error: mapped.error }),
        ...(turnMetrics === undefined ? {} : { metrics: turnMetrics }),
      })
      if (liveTurn === turnId) liveTurn = undefined
      resetStreamAttemptTracking()
    }
  }))

  const trackedSteerIdFromPayload = (payload: unknown): string | undefined => {
    if (activeSession === undefined) return undefined
    const data = record(payload)
    const agent = record(data?.agent)
    if (textOf(agent?.id) !== activeSession.sessionId) return undefined
    const message = record(data?.message)
    const messageId = textOf(message?.id)
    return messageId !== undefined && trackedSteers.has(messageId) ? messageId : undefined
  }

  disposers.push(ctx.on('agent/inbox/inserted', (payload: unknown) => {
    const messageId = trackedSteerIdFromPayload(payload)
    if (messageId === undefined || trackedSteers.get(messageId) !== 'received') return
    trackedSteers.set(messageId, 'queued')
    deps.emit({ kind: 'steer.requeued', messageId })
  }))
  disposers.push(ctx.on('agent/inbox/claimed', (payload: unknown) => {
    const messageId = trackedSteerIdFromPayload(payload)
    if (messageId === undefined || trackedSteers.get(messageId) === 'received') return
    trackedSteers.set(messageId, 'received')
    deps.emit({ kind: 'steer.received', messageId })
  }))
  disposers.push(ctx.on('agent/inbox/discarded', (payload: unknown) => {
    const messageId = trackedSteerIdFromPayload(payload)
    if (messageId === undefined) return
    trackedSteers.delete(messageId)
    deps.emit({ kind: 'steer.discarded', messageId })
  }))

  return {
    active: () => activeSession,
    requireActive,
    getCacheHitPercent: (session) => {
      if (activeSession === undefined || activeSession.session !== session) return undefined
      return metrics.cacheHitPercent()
    },

    async create(params) {
      const fallback = ctx.agentDefaultModel.currentSelection()
      const selection = mergeSelection(params.initialSelection, undefined, fallback)
      if (selection === undefined) {
        throw new ProtocolError('NO_MODEL_SELECTED', 'No model was selected by the caller or default profile')
      }
      if (params.initialMode === 'cordis') {
        throw new ProtocolError('INVALID_MODE', 'Mode "cordis" is disabled in dsc')
      }
      const presets = getOptionalService<DshAgentPresets>(ctx, 'agentPresets')
      let resolvedPresetId: string | undefined
      if (presets !== undefined) {
        try {
          const resolved = await presets.resolve(params.initialMode)
          resolvedPresetId = resolved.id
        } catch (error) {
          throw new ProtocolError(
            'INVALID_MODE',
            error instanceof Error ? error.message : `Unknown mode: ${String(params.initialMode)}`,
          )
        }
      } else if (params.initialMode !== undefined && params.initialMode !== 'standard') {
        throw new ProtocolError('MODE_UNAVAILABLE', 'agentPresets service is not available')
      }
      await releaseActive()
      const sessionId = randomUUID()
      let handle: DshAgentHandle
      try {
        handle = await ctx.agents.create({
          sessionId,
          meta: {
            cwd: params.cwd,
            ...(resolvedPresetId === undefined ? {} : { agentPreset: resolvedPresetId }),
          },
          agentOptions: selection,
          ...(presets === undefined
            ? {}
            : {
                setup: async (agentCtx) => {
                  await presets.mount(agentCtx, resolvedPresetId)
                },
              }),
        })
      } catch (error) {
        mapAgentError(error)
      }
      const installed = installActive(sessionId, handle)
      installed.agent.model.select(selection)
      if (selection.reasoningEffort !== undefined) deps.rememberSelection?.(sessionId, selection)
      if (params.initialPermission !== undefined) {
        const permissionPresets = getOptionalService<DshPermissionPresets>(ctx, 'permissionPresets')
        if (permissionPresets === undefined) {
          await releaseActive()
          throw new ProtocolError('PERMISSION_UNAVAILABLE', 'permissionPresets service is not available')
        }
        try {
          permissionPresets.set(installed.session, params.initialPermission)
        } catch (error) {
          await releaseActive()
          mapAgentError(error)
        }
      }
      const status = await deps.buildStatus(installed.agent, installed.session)
      const skills = deps.listSkillsFor ? await deps.listSkillsFor(installed.agent, status.cwd) : undefined
      return {
        sessionId,
        status,
        ...(skills !== undefined ? { skills } : {}),
      }
    },

    async list() {
      const rows = await ctx.sessionQuery.listSessions()
      const sessions: SessionListItem[] = rows.map((row) => {
        const origin = row.header.origin
        return {
          id: row.header.id,
          ...(row.header.title === undefined ? {} : { title: row.header.title }),
          ...(row.header.cwd === undefined ? {} : { cwd: row.header.cwd }),
          ...(row.header.updatedAt === undefined ? {} : { updatedAt: row.header.updatedAt }),
          ...(origin === undefined ? {} : { origin }),
          ...(row.live === undefined ? {} : { live: row.live }),
        }
      })
      return { sessions }
    },

    async resume(params) {
      let installed: ActiveSession
      const resumedNewly = activeSession?.sessionId !== params.sessionId
      if (!resumedNewly && activeSession !== undefined) {
        installed = activeSession
      } else {
        await releaseActive()
        const presets = getOptionalService<DshAgentPresets>(ctx, 'agentPresets')
        let handle: DshAgentHandle
        try {
          handle = await ctx.agents.resume({
            resumeSessionId: params.sessionId,
            ...(presets === undefined
              ? {}
              : {
                  setup: async (agentCtx, agent) => {
                    await presets.mount(agentCtx, presets.presetForSession(agent.session) ?? undefined)
                  },
                }),
          })
        } catch (error) {
          mapAgentError(error)
        }
        installed = installActive(params.sessionId, handle)
      }

      try {
        const current = installed.agent.model.current()
        const fallback = ctx.agentDefaultModel.currentSelection()
        const selection = mergeSelection(params.overrideSelection, current, fallback)
        const overrideHasSelection = hasSelection(params.overrideSelection)
        const needsSelection = overrideHasSelection
          || current?.provider === undefined
          || current?.model === undefined
        const selectApplied = needsSelection && selection !== undefined
        if (selectApplied) installed.agent.model.select(selection)
        // An explicit selection override starts a fresh desired-effort baseline;
        // resuming without one keeps the session's sticky desired effort.
        if (overrideHasSelection) deps.clearSessionSelection?.(params.sessionId)
        // Remember only the selection actually in effect on the session: a resume
        // that skipped select must not record a fallback effort that was never
        // applied to the current model.
        const effectiveSelection = selectApplied ? selection : current
        if (effectiveSelection?.reasoningEffort !== undefined) {
          deps.rememberSelection?.(params.sessionId, effectiveSelection)
        }

        if (params.overridePermission !== undefined) {
          const permissionPresets = getOptionalService<DshPermissionPresets>(ctx, 'permissionPresets')
          if (permissionPresets === undefined) {
            throw new ProtocolError('PERMISSION_UNAVAILABLE', 'permissionPresets service is not available')
          }
          try {
            permissionPresets.set(installed.session, params.overridePermission)
          } catch (error) {
            mapAgentError(error)
          }
        }

        const loaded = await ctx.sessionQuery.readSession(params.sessionId)
        if (resumedNewly) {
          metrics.reset()
          for (const event of loaded.events) metrics.onEvent(event)
          rebuildSubagentRegistry(loaded.events)
        }
        const history = foldHistory(loaded.events, params.maxRecentTurns ?? 20)
        const status = await deps.buildStatus(installed.agent, installed.session)
        const skills = deps.listSkillsFor ? await deps.listSkillsFor(installed.agent, status.cwd) : undefined
        return {
          sessionId: params.sessionId,
          status,
          ...(skills !== undefined ? { skills } : {}),
          history,
        }
      } catch (error) {
        if (resumedNewly) await releaseActive()
        throw error
      }
    },

    async compact(params) {
      const active = requireActive(params.sessionId)
      if (active.agent.status !== 'idle') {
        throw new ProtocolError('AGENT_BUSY', 'The active agent is not idle')
      }
      const presets = getOptionalService<DshAgentPresets>(ctx, 'agentPresets')
      const compaction = presets?.serviceFor<DshCompaction>(active.agent, 'compaction')
        ?? getOptionalService<DshCompaction>(ctx, 'compaction')
      if (compaction === undefined) throw new ProtocolError('COMPACTION_UNAVAILABLE', 'compaction service is not available')
      let result
      try {
        result = await compaction.compactNow(active.agent, AbortSignal.timeout(30_000))
      } catch (error) {
        mapAgentError(error)
      }
      if (result === null) return { compacted: false }
      try {
        const status = await deps.buildStatus(active.agent, active.session)
        deps.emit({ kind: 'status.updated', status })
      } catch {
        // Status refresh is best-effort after a successful compaction.
      }
      return {
        compacted: true,
        ...(result.summarySeq === undefined ? {} : { summarySeq: result.summarySeq }),
        ...(result.shadowedTokenCount === undefined ? {} : { shadowedTokenCount: result.shadowedTokenCount }),
      }
    },

    async send(params) {
      if (params.messageId !== undefined && (typeof params.messageId !== 'string' || params.messageId.length === 0)) {
        throw new ProtocolError('INVALID_PARAMS', 'messageId must be a non-empty string')
      }
      const active = requireActive(params.sessionId)
      const cancelEpochAtStart = cancelEpoch
      if (params.images !== undefined && params.images.length > 0) {
        await assertModelAcceptsImages(ctx, active)
      }
      const attachments = getOptionalService<DshAttachmentStore>(ctx, 'attachments')
      const imageRefs = await admitTurnImages(attachments, params.images)
      if (activeSession !== active) {
        throw new ProtocolError('SESSION_NOT_ACTIVE', `Session ${params.sessionId} is not the active Bridge session`)
      }
      if (params.mode === 'steer' && cancelEpoch !== cancelEpochAtStart) {
        throw new ProtocolError('TURN_CANCELLED', 'Turn was cancelled before the steer was admitted')
      }
      const content: DshContentBlock[] = [{ type: 'text', text: params.text }]
      for (const ref of imageRefs) content.push({ type: 'image', attachment: ref })
      const message: DshUserMessage = {
        id: params.messageId ?? randomUUID(),
        role: 'user',
        content,
        source: { kind: 'user' },
      }
      if (params.mode === 'steer') {
        trackedSteers.set(message.id, 'queued')
        try {
          active.agent.steer(message)
        } catch (error) {
          trackedSteers.delete(message.id)
          throw error
        }
      } else {
        active.agent.followup(message)
      }
      return { accepted: true, messageId: message.id }
    },

    async cancel(params) {
      const active = requireActive(params.sessionId)
      cancelEpoch += 1
      active.agent.cancel({ kind: 'user' })
      deps.clearPending?.(params.sessionId)
      await active.agent.whenIdle()
      return { cancelled: true }
    },

    async agentSend(params) {
      const active = requireActive(params.sessionId)
      const entry = requireTreeDescendant(active, params.agentSessionId)
      if (entry.mode !== 'continuable') {
        throw new ProtocolError(
          'SUBAGENT_NOT_CONTINUABLE',
          `Subagent ${entry.name} is ${entry.mode} and cannot receive messages`,
        )
      }
      if (typeof params.text !== 'string' || params.text.trim() === '') {
        throw new ProtocolError('INVALID_PARAMS', 'Subagent message text must not be empty')
      }
      if (params.delivery !== 'queue' && params.delivery !== 'steer') {
        throw new ProtocolError('INVALID_PARAMS', 'Subagent delivery must be queue or steer')
      }
      const subagents = requireSubagentControl(ctx)
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Reject before aborting: DSH rejects the prompt synchronously from
          // its abort listener with gateway/cancelled, which must not mask the timeout.
          reject(
            new ProtocolError(
              'SUBAGENT_SEND_TIMEOUT',
              `Subagent ${entry.name} did not accept the message within ${SUBAGENT_SEND_TIMEOUT_MS}ms`,
            ),
          )
          controller.abort()
        }, SUBAGENT_SEND_TIMEOUT_MS)
      })
      try {
        const receipt = await Promise.race([
          subagents.prompt({
            requestId: randomUUID(),
            childSessionId: params.agentSessionId,
            delivery: params.delivery,
            content: [{ type: 'text', text: params.text }],
          }, controller.signal),
          timeout,
        ])
        return { messageId: receipt.messageId }
      } catch (error) {
        throw mapSubagentControlError(error)
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },

    async agentInterrupt(params) {
      const active = requireActive(params.sessionId)
      requireTreeDescendant(active, params.agentSessionId)
      const subagents = requireSubagentControl(ctx)
      try {
        subagents.interruptByUser(params.agentSessionId)
        return { accepted: true }
      } catch (error) {
        throw mapSubagentControlError(error)
      }
    },

    async dispose() {
      for (const dispose of disposers.splice(0)) dispose()
      deps.clearPending?.()
      await releaseActive()
    },
  }
}
