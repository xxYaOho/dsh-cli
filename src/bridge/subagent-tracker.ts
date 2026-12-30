import { ProtocolError } from '../protocol/types.js'
import type { BridgeEvent } from '../protocol/types.js'
import { record, type RecordLike } from './bridge-utils.js'
import type { DshMessage, DshSessionEvent } from './dsh-types.js'
import {
  argumentsTextOf,
  closingTextFromNotice,
  declaredDelegationName,
  errorMessageFromTool,
  isDelegationToolName,
  mapTurnEndReason,
  messageText,
  narrowDiffs,
  parseEventData,
  reasoningText,
  textOf,
  turnIdOf,
} from './dsh-event-normalizer.js'

/** Bound on remembered settlement message ids per subagent. */
const MAX_TRACKED_SETTLE_IDS = 32

export interface SubagentDescendantRecord {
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

export interface SubagentTrackerDeps {
  emit(event: BridgeEvent): void
  activeSessionId(): string | undefined
  liveTurn(): string | undefined
}

export interface SubagentTracker {
  clear(): void
  rebuild(events: readonly DshSessionEvent[], rootSessionId: string | undefined): void
  requireTreeDescendant(activeSessionId: string, agentSessionId: string): SubagentDescendantRecord
  registerDescendantFromCatalog(parentSessionId: string, data: RecordLike | undefined, emitStarted?: boolean): void
  trackOpenDelegation(sessionId: string, callId: string, declaredName: string | undefined): void
  untrackOpenDelegation(sessionId: string, callId: string): void
  handleDescendantSessionEvent(sessionId: string, event: DshSessionEvent): void
  handleSettlementNotice(message: DshMessage): void
}

export function createSubagentTracker(deps: SubagentTrackerDeps): SubagentTracker {
  const subagentDescendants = new Map<string, SubagentDescendantRecord>()
  const openDelegationCalls = new Map<string, Map<string, { name?: string; seq: number }>>()
  const descendantToolNames = new Map<string, Map<string, string>>()
  let delegationCallSeq = 0

  const clear = (): void => {
    subagentDescendants.clear()
    openDelegationCalls.clear()
    descendantToolNames.clear()
    delegationCallSeq = 0
  }

  /** Verify one target is a registered descendant of the active session's subagent tree. */
  const requireTreeDescendant = (activeSessionId: string, agentSessionId: string): SubagentDescendantRecord => {
    let cursor = subagentDescendants.get(agentSessionId)
    while (cursor !== undefined) {
      if (cursor.parentSessionId === activeSessionId) return cursor
      cursor = subagentDescendants.get(cursor.parentSessionId)
    }
    throw new ProtocolError(
      'SUBAGENT_NOT_FOUND',
      `Subagent session ${agentSessionId} is not registered with session ${activeSessionId}`,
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
    const parentDepth = parentSessionId === deps.activeSessionId() ? 0 : parent?.depth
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

  const handleSettlementNotice = (message: DshMessage): void => {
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
          parentSessionId: deps.activeSessionId() ?? entry.parentSessionId,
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
      turnId: deps.liveTurn() ?? '',
      text: messageText(message),
      ...(summary === undefined ? {} : { summary }),
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(senderSessionId === undefined ? {} : { agentSessionId: senderSessionId }),
      ...(entry?.name === undefined ? {} : { name: entry.name }),
    })
  }

  const handleDescendantSessionEvent = (sessionId: string, event: DshSessionEvent): void => {
    const descendant = subagentDescendants.get(sessionId)
    if (descendant === undefined) {
      // Ignore sessions outside this bridge's active subagent tree so unrelated
      // live sessions cannot inject subagent events into the active UI.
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

  const rebuild = (events: readonly DshSessionEvent[], rootSessionId: string | undefined): void => {
    clear()
    if (rootSessionId === undefined) return
    for (const event of events) {
      if (event.type !== 'subagent/catalog') continue
      registerDescendantFromCatalog(rootSessionId, parseEventData(event), false)
    }
  }

  return {
    clear,
    rebuild,
    requireTreeDescendant,
    registerDescendantFromCatalog,
    trackOpenDelegation,
    untrackOpenDelegation,
    handleDescendantSessionEvent,
    handleSettlementNotice,
  }
}
