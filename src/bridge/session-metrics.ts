/**
 * Replay-aware session token/cache and decode-speed fold for the bridge.
 * Mirrors the durable session events visible to the host without importing DSH
 * packages so the CLI/bridge boundary remains a plain protocol contract.
 */

import type { TurnMetrics } from '../protocol/types.js'
import type { DshSessionEvent } from './dsh-types.js'

interface UsageBuckets {
  uncachedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

interface LastUsageSample extends UsageBuckets {
  turn: unknown
  step: unknown
  cacheReported: boolean
}

interface OpenStep {
  turn: unknown
  step: unknown
  startTime: number | undefined
  firstTokenTime: number | undefined
}

type UnknownRecord = Record<string, unknown>

function record(value: unknown): UnknownRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as UnknownRecord
    : undefined
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function eventTime(event: DshSessionEvent): number | undefined {
  return typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : undefined
}

function eventData(event: DshSessionEvent): UnknownRecord | undefined {
  return record(event.data) ?? record(event.payload)
}

function sameCoordinate(left: unknown, right: unknown): boolean {
  return left === right && (typeof left === 'number' || typeof left === 'string')
}

function normalizeUsage(value: unknown): { buckets: UsageBuckets; cacheReported: boolean } | undefined {
  const usage = record(value)
  if (usage === undefined) return undefined
  const inputTokens = finiteNonNegative(usage.inputTokens)
  const outputTokens = finiteNonNegative(usage.outputTokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const cacheRead = finiteNonNegative(usage.cacheReadTokens)
  if (usage.cacheReadTokens !== undefined && cacheRead === undefined) return undefined
  const cacheWrite = finiteNonNegative(usage.cacheWriteTokens)
  if (usage.cacheWriteTokens !== undefined && cacheWrite === undefined) return undefined
  return {
    buckets: {
      uncachedInputTokens: inputTokens,
      outputTokens,
      cacheReadTokens: cacheRead ?? 0,
      cacheWriteTokens: cacheWrite ?? 0,
    },
    cacheReported: cacheRead !== undefined,
  }
}

function streamLastUsage(stream: unknown): unknown {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const item = record(stream[index])
    if (item?.type !== 'chunk') continue
    const chunk = record(item.chunk)
    if (chunk?.type === 'usage') return chunk.usage
  }
  return undefined
}

function streamHasFinish(stream: unknown): boolean {
  if (!Array.isArray(stream)) return false
  for (const candidate of stream) {
    const item = record(candidate)
    if (item?.type !== 'chunk') continue
    const chunk = record(item.chunk)
    if (chunk?.type === 'finish') return true
  }
  return false
}

function isTokenDeltaChunk(chunk: UnknownRecord): boolean {
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
    return typeof chunk.text === 'string' && chunk.text !== ''
  }
  if (chunk.type === 'tool-call-delta') {
    return (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta !== '')
      || chunk.name !== undefined
  }
  return false
}

function firstMemberTime(recordValue: UnknownRecord, fragments: readonly unknown[]): number | undefined {
  const time0 = typeof recordValue.time0 === 'number' && Number.isFinite(recordValue.time0)
    ? recordValue.time0
    : undefined
  if (time0 === undefined) return undefined
  const dt = Array.isArray(recordValue.dt) ? recordValue.dt : []
  let time = time0
  for (let index = 0; index < fragments.length; index += 1) {
    if (index > 0) {
      const gap = dt[index - 1]
      if (typeof gap !== 'number' || !Number.isFinite(gap)) return undefined
      time += gap
    }
    const fragment = fragments[index]
    if (typeof fragment === 'string' && fragment !== '') return time
  }
  return undefined
}

/** Time of the first provider token delta in a compact durable assistant stream. */
export function assistantStreamFirstTokenTime(stream: unknown): number | undefined {
  if (!Array.isArray(stream)) return undefined
  for (const candidate of stream) {
    const item = record(candidate)
    if (item === undefined) continue
    if (item.type === 'chunk') {
      const chunk = record(item.chunk)
      if (chunk === undefined) continue
      if (isTokenDeltaChunk(chunk)) {
        return typeof item.time === 'number' && Number.isFinite(item.time) ? item.time : undefined
      }
      continue
    }
    if (item.type === 'text-chunks' || item.type === 'reasoning-chunks') {
      if (!Array.isArray(item.texts)) continue
      const time = firstMemberTime(item, item.texts)
      if (time !== undefined) return time
      continue
    }
    if (item.type === 'tool-call-chunks') {
      if (item.name !== undefined) {
        return typeof item.time0 === 'number' && Number.isFinite(item.time0) ? item.time0 : undefined
      }
      if (!Array.isArray(item.args)) continue
      const time = firstMemberTime(item, item.args)
      if (time !== undefined) return time
    }
  }
  return undefined
}

/**
 * Folds session events into cumulative prompt cache-hit data and exact
 * per-turn decode throughput (`outputTokens / decodeMs`).
 */
export class SessionMetricsTracker {
  private totals: UsageBuckets = {
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }
  private lastSample: LastUsageSample | undefined
  private sampleCount = 0
  private unreportedCacheSamples = 0
  private openStep: OpenStep | undefined
  private turnDecodeMs = 0
  private turnDecodeTokens = 0

  reset(): void {
    this.totals = {
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }
    this.lastSample = undefined
    this.sampleCount = 0
    this.unreportedCacheSamples = 0
    this.openStep = undefined
    this.turnDecodeMs = 0
    this.turnDecodeTokens = 0
  }

  /**
   * Cache-hit share of all prompt-side billed input reported by the session.
   * Missing cache reporting keeps the value unavailable rather than implying 0%.
   */
  cacheHitPercent(): number | undefined {
    if (this.sampleCount === 0 || this.unreportedCacheSamples > 0) return undefined
    const billedInput = this.totals.uncachedInputTokens
      + this.totals.cacheReadTokens
      + this.totals.cacheWriteTokens
    if (billedInput <= 0) return undefined
    const percent = (this.totals.cacheReadTokens / billedInput) * 100
    return Math.max(0, Math.min(100, percent))
  }

  /**
   * Apply one durable session event. Returns exact turn metrics on `turn/end`
   * when that turn reported both a first token and provider output tokens.
   */
  onEvent(event: DshSessionEvent): TurnMetrics | undefined {
    const data = eventData(event)
    const type = event.type

    if (type === 'turn/start') {
      this.openStep = undefined
      this.turnDecodeMs = 0
      this.turnDecodeTokens = 0
      return undefined
    }

    if (type === 'turn/end') {
      const metrics = this.buildTurnMetrics()
      this.openStep = undefined
      this.turnDecodeMs = 0
      this.turnDecodeTokens = 0
      return metrics
    }

    if (type === 'step/start') {
      const time = eventTime(event)
      this.openStep = {
        turn: data?.turn,
        step: data?.step,
        startTime: time,
        firstTokenTime: undefined,
      }
      return undefined
    }

    if (type === 'step/end') {
      this.openStep = undefined
      return undefined
    }

    if (type === 'llm/retry-started') {
      if (
        this.lastSample !== undefined
        && sameCoordinate(this.lastSample.turn, data?.turn)
        && sameCoordinate(this.lastSample.step, data?.step)
      ) {
        this.lastSample = undefined
      }
      return undefined
    }

    if (type === 'assistant/message' || type === 'assistant/attempt') {
      this.trackDecode(event, data, type)
      this.trackUsage(event, data, type)
    }
    return undefined
  }

  private buildTurnMetrics(): TurnMetrics | undefined {
    if (this.turnDecodeMs <= 0 || this.turnDecodeTokens <= 0) return undefined
    const tokensPerSecond = this.turnDecodeTokens / (this.turnDecodeMs / 1000)
    if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return undefined
    return {
      outputTokens: this.turnDecodeTokens,
      decodeMs: this.turnDecodeMs,
      tokensPerSecond,
    }
  }

  private trackDecode(event: DshSessionEvent, data: UnknownRecord | undefined, type: string): void {
    const open = this.openStep
    if (open === undefined || data === undefined) return
    if (!sameCoordinate(open.turn, data.turn) || !sameCoordinate(open.step, data.step)) return
    if (open.firstTokenTime === undefined) {
      const first = assistantStreamFirstTokenTime(data.stream)
      if (first !== undefined) open.firstTokenTime = first
    }
    if (type !== 'assistant/message') return
    const usage = record(data.usage)
    const outputTokens = finiteNonNegative(usage?.outputTokens)
    const finishTime = eventTime(event)
    if (open.firstTokenTime !== undefined && outputTokens !== undefined && finishTime !== undefined) {
      this.turnDecodeMs += Math.max(0, finishTime - open.firstTokenTime)
      this.turnDecodeTokens += outputTokens
    }
    this.openStep = undefined
  }

  private trackUsage(event: DshSessionEvent, data: UnknownRecord | undefined, type: string): void {
    if (data === undefined) return
    const rawSample = type === 'assistant/message' && data.usage !== undefined
      ? data.usage
      : streamLastUsage(data.stream)
    const normalized = normalizeUsage(rawSample)
    if (normalized === undefined) return

    const previous = this.lastSample !== undefined
      && sameCoordinate(this.lastSample.turn, data.turn)
      && sameCoordinate(this.lastSample.step, data.step)
      ? this.lastSample
      : undefined
    const closesSlot = type === 'assistant/attempt' && streamHasFinish(data.stream)
    const nextLast: LastUsageSample | undefined = closesSlot
      ? undefined
      : {
          ...normalized.buckets,
          turn: data.turn,
          step: data.step,
          cacheReported: normalized.cacheReported,
        }

    if (previous !== undefined) {
      const same = previous.uncachedInputTokens === normalized.buckets.uncachedInputTokens
        && previous.outputTokens === normalized.buckets.outputTokens
        && previous.cacheReadTokens === normalized.buckets.cacheReadTokens
        && previous.cacheWriteTokens === normalized.buckets.cacheWriteTokens
        && previous.cacheReported === normalized.cacheReported
      if (same) {
        if (closesSlot) this.lastSample = undefined
        return
      }
      this.totals.uncachedInputTokens += normalized.buckets.uncachedInputTokens - previous.uncachedInputTokens
      this.totals.outputTokens += normalized.buckets.outputTokens - previous.outputTokens
      this.totals.cacheReadTokens += normalized.buckets.cacheReadTokens - previous.cacheReadTokens
      this.totals.cacheWriteTokens += normalized.buckets.cacheWriteTokens - previous.cacheWriteTokens
      if (previous.cacheReported && !normalized.cacheReported) this.unreportedCacheSamples += 1
      else if (!previous.cacheReported && normalized.cacheReported) this.unreportedCacheSamples -= 1
      this.lastSample = nextLast
      return
    }

    this.totals.uncachedInputTokens += normalized.buckets.uncachedInputTokens
    this.totals.outputTokens += normalized.buckets.outputTokens
    this.totals.cacheReadTokens += normalized.buckets.cacheReadTokens
    this.totals.cacheWriteTokens += normalized.buckets.cacheWriteTokens
    this.sampleCount += 1
    if (!normalized.cacheReported) this.unreportedCacheSamples += 1
    this.lastSample = nextLast
  }
}
