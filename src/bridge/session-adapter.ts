import { randomUUID } from 'node:crypto'
import { ProtocolError } from '../protocol/types.js'
import { parseImageMapBlock } from '../protocol/image-refs.js'
import { admitTurnImages } from './image-attachments.js'
import { getOptionalService } from './dsh-types.js'
import type {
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
}

export interface SessionAdapter {
  create(params: SessionCreateParams): Promise<SessionCreateResult>
  list(): Promise<SessionListResult>
  resume(params: SessionResumeParams): Promise<SessionResumeResult>
  compact(params: SessionCompactParams): Promise<SessionCompactResult>
  send(params: TurnSendParams): Promise<TurnSendResult>
  cancel(params: TurnCancelParams): Promise<TurnCancelResult>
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

export function foldHistory(events: readonly DshSessionEvent[], maxRecentTurns: number): SessionResumeResult['history'] {
  const turns = new Map<string, HistoryTurn>()
  const toolCalls = new Map<string, { turnId: string; tool: HistoryToolEntry }>()
  let openTurn: string | undefined

  const ensureTurn = (turnId: string): HistoryTurn => {
    const existing = turns.get(turnId)
    if (existing !== undefined) return existing
    const created: HistoryTurn = { turnId, userText: '', assistantText: '', tools: [], steps: [] }
    turns.set(turnId, created)
    return created
  }

  const appendTextStep = (turn: HistoryTurn, kind: 'thinking' | 'assistant', text: string): void => {
    if (text === '') return
    const steps = turn.steps ?? (turn.steps = [])
    const last = steps[steps.length - 1]
    if (last?.kind === kind) {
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
      if (message.source?.kind !== 'user' || openTurn === undefined) continue
      const turn = ensureTurn(openTurn)
      const parsed = parseImageMapBlock(messageText(message))
      turn.userText += parsed.text
      if (parsed.entries.length > 0) {
        const images = turn.images ?? (turn.images = [])
        for (const entry of parsed.entries) {
          if (!images.some((image) => image.index === entry.index)) {
            images.push({ index: entry.index, path: entry.path })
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
  const recent = limit === 0 ? [] : ordered.slice(-limit)
  const catalog = new Map<number, string>()
  for (const turn of ordered) {
    for (const image of turn.images ?? []) {
      if (!catalog.has(image.index)) catalog.set(image.index, image.path)
    }
  }
  const images: ImageReference[] = [...catalog.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, imagePath]) => ({ index, path: imagePath }))
  return {
    totalTurns,
    omittedTurns: Math.max(0, totalTurns - recent.length),
    turns: recent,
    ...(images.length > 0 ? { images } : {}),
  }
}

export function createSessionAdapter(ctx: DshContext, deps: SessionAdapterDeps): SessionAdapter {
  let activeSession: ActiveSession | undefined
  const disposers: DshDisposer[] = []
  const metrics = new SessionMetricsTracker()
  const liveToolCalls = new Map<string, string>()
  let liveTurn: string | undefined
  let streamAttemptId: string | undefined
  let streamAttemptEmittedDelta = false

  const resetStreamAttemptTracking = (): void => {
    streamAttemptId = undefined
    streamAttemptEmittedDelta = false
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
  }

  const installActive = (sessionId: string, handle: DshAgentHandle): ActiveSession => {
    const session = handle.agent.session
    const installed: ActiveSession = { sessionId, session, agent: handle.agent, handle }
    activeSession = installed
    metrics.reset()
    resetStreamAttemptTracking()
    return installed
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
    if (activeSession === undefined || session.id !== activeSession.sessionId) return
    const turnMetrics = metrics.onEvent(event)
    const data = parseEventData(event)
    if (event.type === 'turn/start') {
      const turnId = turnIdOf(data?.turn) ?? ''
      liveTurn = turnId
      resetStreamAttemptTracking()
      deps.emit({ kind: 'turn.started', sessionId: activeSession.sessionId, turnId })
      return
    }
    if (event.type === 'tool/call') {
      const turnId = turnIdOf(data?.turn) ?? liveTurn ?? ''
      const callId = textOf(data?.callId) ?? ''
      const name = textOf(data?.name) ?? 'unknown'
      liveToolCalls.set(callId, name)
      deps.emit({
        kind: 'tool.started',
        turnId,
        callId,
        name,
        argumentsJson: argumentsTextOf(data?.arguments) ?? '{}',
      })
      return
    }
    if (event.type === 'tool/result') {
      const turnId = turnIdOf(data?.turn) ?? liveTurn ?? ''
      const message = record(data?.message) as DshMessage | undefined
      const callId = message?.toolCallId ?? ''
      const name = liveToolCalls.get(callId) ?? 'unknown'
      liveToolCalls.delete(callId)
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
      const sessions: SessionListItem[] = rows.map((row) => ({
        id: row.header.id,
        ...(row.header.title === undefined ? {} : { title: row.header.title }),
        ...(row.header.cwd === undefined ? {} : { cwd: row.header.cwd }),
        ...(row.header.updatedAt === undefined ? {} : { updatedAt: row.header.updatedAt }),
        ...(row.live === undefined ? {} : { live: row.live }),
      }))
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
        const needsSelection = hasSelection(params.overrideSelection)
          || current?.provider === undefined
          || current?.model === undefined
        if (needsSelection && selection !== undefined) installed.agent.model.select(selection)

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
      const active = requireActive(params.sessionId)
      if (params.images !== undefined && params.images.length > 0) {
        await assertModelAcceptsImages(ctx, active)
      }
      const attachments = getOptionalService<DshAttachmentStore>(ctx, 'attachments')
      const imageRefs = await admitTurnImages(attachments, params.images)
      const content: DshContentBlock[] = [{ type: 'text', text: params.text }]
      for (const ref of imageRefs) content.push({ type: 'image', attachment: ref })
      const message: DshUserMessage = {
        id: randomUUID(),
        role: 'user',
        content,
        source: { kind: 'user' },
      }
      if (params.mode === 'steer') active.agent.steer(message)
      else active.agent.followup(message)
      return { accepted: true }
    },

    async cancel(params) {
      const active = requireActive(params.sessionId)
      active.agent.cancel({ kind: 'user' })
      deps.clearPending?.(params.sessionId)
      await active.agent.whenIdle()
      return { cancelled: true }
    },

    async dispose() {
      for (const dispose of disposers.splice(0)) dispose()
      deps.clearPending?.()
      await releaseActive()
    },
  }
}
