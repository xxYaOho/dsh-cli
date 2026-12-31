import { randomUUID } from 'node:crypto'
import { ProtocolError } from '../protocol/types.js'
import type { ModelSelectionOverride } from '../protocol/shared-types.js'
import type {
  AgentInterruptParams,
  AgentInterruptResult,
  AgentSendParams,
  AgentSendResult,
  BridgeEvent,
  SessionCompactParams,
  SessionCompactResult,
  SessionCreateParams,
  SessionCreateResult,
  SessionListItem,
  SessionListResult,
  SessionResumeParams,
  SessionResumeResult,
  SkillCatalogEntry,
  StatusSnapshot,
  TurnCancelParams,
  TurnCancelResult,
  TurnSendParams,
  TurnSendResult,
} from '../protocol/types.js'
import { admitTurnImages } from './image-attachments.js'
import { mapBridgeError, record, type BuildStatusOptions } from './bridge-utils.js'
import { getOptionalService } from './dsh-types.js'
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
import {
  argumentsTextOf,
  declaredDelegationName,
  errorMessageFromTool,
  isDelegationToolName,
  mapTurnEndReason,
  messageText,
  narrowDiffs,
  nonEmptyIdOf,
  parseEventData,
  textOf,
  turnIdOf,
} from './dsh-event-normalizer.js'
import { foldHistory } from './history-fold.js'
import { createSubagentTracker } from './subagent-tracker.js'
import { SessionMetricsTracker, type SessionTelemetrySnapshot } from './session-metrics.js'

export { foldHistory } from './history-fold.js'
export { mapTurnEndReason } from './dsh-event-normalizer.js'

export interface ActiveSession {
  readonly sessionId: string
  readonly session: DshSession
  readonly agent: DshAgent
  readonly handle: DshAgentHandle
}

export interface SessionAdapterDeps {
  emit(event: BridgeEvent): void
  buildStatus(agent: DshAgent, session: DshSession, options?: BuildStatusOptions): Promise<StatusSnapshot>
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
  getTelemetry?(session: DshSession): SessionTelemetrySnapshot | undefined
  dispose(): Promise<void>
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

/** Bridge-side cap for `agent.send`; the socket client waits longer so this error arrives first. */
const SUBAGENT_SEND_TIMEOUT_MS = 10_000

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

  const subagents = createSubagentTracker({
    emit: deps.emit,
    activeSessionId: () => activeSession?.sessionId,
    liveTurn: () => liveTurn,
  })

  const resetStreamAttemptTracking = (): void => {
    streamAttemptId = undefined
    streamAttemptEmittedDelta = false
  }

  const clearSubagentTracking = (): void => {
    subagents.clear()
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
      subagents.handleDescendantSessionEvent(session.id, event)
      return
    }
    const turnMetrics = metrics.onEvent(event)
    const data = parseEventData(event)
    if (event.type === 'subagent/catalog') {
      subagents.registerDescendantFromCatalog(activeSession.sessionId, data)
      return
    }
    if (event.type === 'user/message') {
      const message = (data ?? record(event) ?? event) as DshMessage
      const messageId = nonEmptyIdOf(message.id)
      if (messageId !== undefined && trackedSteers.delete(messageId)) {
        deps.emit({ kind: 'steer.claimed', messageId })
      }
      subagents.handleSettlementNotice(message)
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
        subagents.trackOpenDelegation(activeSession.sessionId, callId, declaredDelegationName(argumentsJson))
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
      if (isDelegationToolName(name)) subagents.untrackOpenDelegation(activeSession.sessionId, callId)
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
    getTelemetry: (session) => {
      if (activeSession === undefined || activeSession.session !== session) return undefined
      return metrics.telemetry()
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
      const status = await deps.buildStatus(installed.agent, installed.session, { fresh: true })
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
          subagents.rebuild(loaded.events, activeSession?.sessionId)
        }
        const history = foldHistory(loaded.events, params.maxRecentTurns ?? 20)
        const status = await deps.buildStatus(installed.agent, installed.session, { fresh: true })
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
      try {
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
      } catch (error) {
        throw mapBridgeError(error, 'TURN_SEND_FAILED')
      }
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
      const entry = subagents.requireTreeDescendant(active.sessionId, params.agentSessionId)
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
      const subagentsService = requireSubagentControl(ctx)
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
        timer.unref?.()
      })
      try {
        const receipt = await Promise.race([
          subagentsService.prompt({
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
      subagents.requireTreeDescendant(active.sessionId, params.agentSessionId)
      const subagentsService = requireSubagentControl(ctx)
      try {
        subagentsService.interruptByUser(params.agentSessionId)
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
