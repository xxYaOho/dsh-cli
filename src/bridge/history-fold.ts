import { parsePromptMapBlocks } from '../protocol/prompt-maps.js'
import { stripShellContextBlocks } from '../protocol/shell-context.js'
import type {
  HistoryToolEntry,
  HistoryTurn,
  ImageReference,
  SessionResumeResult,
} from '../protocol/types.js'
import { record } from './bridge-utils.js'
import type { DshMessage, DshSessionEvent } from './dsh-types.js'
import {
  argumentsTextOf,
  errorMessageFromTool,
  messageText,
  narrowDiffs,
  parseEventData,
  reasoningText,
  textOf,
  turnIdOf,
} from './dsh-event-normalizer.js'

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
