/**
 * Replay-aware session token/cache and decode-speed fold for the bridge.
 * Mirrors the durable session events visible to the host without importing DSH
 * packages so the CLI/bridge boundary remains a plain protocol contract.
 */

import type { SessionRhythmSnapshot, TokenUsageSnapshot, TurnMetrics } from '../protocol/types.js'
import type { DshSessionEvent } from './dsh-types.js'
import { record, type RecordLike } from './bridge-utils.js'

const CHARS_PER_TOKEN = 4
const BLOCK_OVERHEAD = 4
const AVAILABLE_SKILLS_RE = /<available_skills>[\s\S]*?<\/available_skills>/g
const SKILL_CONTENT_RE = /<skill_content\b[^>]*>[\s\S]*?<\/skill_content>/g

export interface ToolSchemaSplit {
  readonly builtinToolsTokens: number
  readonly mcpToolsTokens: number
}

export interface SkillTokenSplit {
  readonly catalogTokens: number
  readonly loadedTokens: number
}

export interface SessionTelemetrySnapshot {
  readonly tokenUsage?: TokenUsageSnapshot
  readonly sessionRhythm?: SessionRhythmSnapshot
  readonly compactionCount: number
  readonly toolSchemaSplit?: ToolSchemaSplit
  readonly skillTokens: SkillTokenSplit
}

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

type UnknownRecord = RecordLike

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

function estimateJsonToolsTokens(tools: readonly unknown[]): number {
  if (tools.length === 0) return 0
  return Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
}

function extractMessageTexts(data: UnknownRecord | undefined): string[] {
  const message = record(data?.message)
  if (message === undefined) return []
  const content = message.content
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  const out: string[] = []
  for (const block of content) {
    const b = record(block)
    if (typeof b?.text === 'string' && b.text !== '') out.push(b.text)
  }
  return out
}

function estimateTagTokens(texts: readonly string[], pattern: RegExp): number {
  let chars = 0
  for (const text of texts) {
    pattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = pattern.exec(text)) !== null) {
      chars += match[0].length
    }
  }
  return chars > 0 ? Math.ceil(chars / CHARS_PER_TOKEN) : 0
}

/**
 * Folds session events into cumulative prompt cache-hit data, exact
 * per-turn decode throughput (`outputTokens / decodeMs`), session rhythm,
 * compaction count, and MCP/Skill context breakdown hints.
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

  private closedTurns = new Set<string | number>()
  private closedSteps = 0
  private totalLlmMs = 0
  private totalToolMs = 0
  private totalTtftMs = 0
  private totalTtftSteps = 0
  private totalDecodeMs = 0
  private totalDecodeTokens = 0
  private openTools = new Map<string, number>()

  private compactions = 0
  private latestToolSplit: ToolSchemaSplit | undefined
  private skillCatalogBySeq = new Map<number, number>()
  private skillLoadedBySeq = new Map<number, number>()
  private syntheticSeq = -1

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
    this.closedTurns.clear()
    this.closedSteps = 0
    this.totalLlmMs = 0
    this.totalToolMs = 0
    this.totalTtftMs = 0
    this.totalTtftSteps = 0
    this.totalDecodeMs = 0
    this.totalDecodeTokens = 0
    this.openTools.clear()
    this.compactions = 0
    this.latestToolSplit = undefined
    this.skillCatalogBySeq.clear()
    this.skillLoadedBySeq.clear()
    this.syntheticSeq = -1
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

  tokenUsage(): TokenUsageSnapshot | undefined {
    if (this.sampleCount === 0) return undefined
    const total = this.totals.uncachedInputTokens
      + this.totals.cacheReadTokens
      + this.totals.cacheWriteTokens
      + this.totals.outputTokens
    if (total <= 0) return undefined
    return {
      uncachedInputTokens: this.totals.uncachedInputTokens,
      cacheReadTokens: this.totals.cacheReadTokens,
      cacheWriteTokens: this.totals.cacheWriteTokens,
      outputTokens: this.totals.outputTokens,
    }
  }

  sessionRhythm(): SessionRhythmSnapshot | undefined {
    if (this.closedTurns.size === 0 && this.closedSteps === 0) return undefined
    return {
      turns: this.closedTurns.size,
      steps: this.closedSteps,
      llmMs: this.totalLlmMs,
      toolMs: this.totalToolMs,
      ttftMs: this.totalTtftMs,
      ttftSteps: this.totalTtftSteps,
      decodeMs: this.totalDecodeMs,
      decodeTokens: this.totalDecodeTokens,
    }
  }

  compactionCount(): number {
    return this.compactions
  }

  toolSchemaSplit(): ToolSchemaSplit | undefined {
    return this.latestToolSplit
  }

  skillTokenUsage(): SkillTokenSplit {
    let catalogTokens = 0
    for (const v of this.skillCatalogBySeq.values()) catalogTokens += v
    let loadedTokens = 0
    for (const v of this.skillLoadedBySeq.values()) loadedTokens += v
    return { catalogTokens, loadedTokens }
  }

  telemetry(): SessionTelemetrySnapshot {
    const usage = this.tokenUsage()
    const rhythm = this.sessionRhythm()
    return {
      ...(usage === undefined ? {} : { tokenUsage: usage }),
      ...(rhythm === undefined ? {} : { sessionRhythm: rhythm }),
      compactionCount: this.compactions,
      ...(this.latestToolSplit === undefined ? {} : { toolSchemaSplit: this.latestToolSplit }),
      skillTokens: this.skillTokenUsage(),
    }
  }

  /**
   * Apply one durable session event. Returns exact turn metrics on `turn/end`
   * when that turn reported both a first token and provider output tokens.
   */
  onEvent(event: DshSessionEvent): TurnMetrics | undefined {
    const data = eventData(event)
    const type = event.type

    if (type === 'request/header') {
      this.trackRequestHeader(data)
      return undefined
    }

    if (type === 'compaction/summary' || type === 'compaction/prune') {
      if (type === 'compaction/summary') this.compactions += 1
      const shadowed = data?.shadowedSeqs
      if (Array.isArray(shadowed)) {
        for (const seq of shadowed) {
          if (typeof seq === 'number') {
            this.skillCatalogBySeq.delete(seq)
            this.skillLoadedBySeq.delete(seq)
          }
        }
      }
      return undefined
    }

    if (type === 'tool/call') {
      const callId = typeof data?.callId === 'string' ? data.callId : undefined
      const time = eventTime(event)
      if (callId !== undefined && time !== undefined) this.openTools.set(callId, time)
      return undefined
    }

    if (type === 'tool/result') {
      const callId = typeof data?.callId === 'string' ? data.callId : undefined
      const time = eventTime(event)
      if (callId !== undefined) {
        const started = this.openTools.get(callId)
        this.openTools.delete(callId)
        if (started !== undefined && time !== undefined) {
          this.totalToolMs += Math.max(0, time - started)
        }
      }
      this.trackSkillBlocks(event, data)
      return undefined
    }

    if (type === 'system/message' || type === 'user/message' || type === 'context/inject') {
      this.trackSkillBlocks(event, data)
      return undefined
    }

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
      this.closedSteps += 1
      if (typeof data?.turn === 'number' || typeof data?.turn === 'string') {
        this.closedTurns.add(data.turn)
      }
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

  private trackRequestHeader(data: UnknownRecord | undefined): void {
    const header = record(data?.header)
    const tools = header?.tools
    if (!Array.isArray(tools)) return
    const builtin: unknown[] = []
    const mcp: unknown[] = []
    for (const tool of tools) {
      const entry = record(tool)
      const name = typeof entry?.name === 'string' ? entry.name : ''
      if (name.startsWith('mcp__')) mcp.push(tool)
      else builtin.push(tool)
    }
    this.latestToolSplit = {
      builtinToolsTokens: estimateJsonToolsTokens(builtin),
      mcpToolsTokens: estimateJsonToolsTokens(mcp),
    }
  }

  private trackSkillBlocks(event: DshSessionEvent, data: UnknownRecord | undefined): void {
    const texts = extractMessageTexts(data)
    if (texts.length === 0) return
    const seq = typeof event.seq === 'number' ? event.seq : (this.syntheticSeq -= 1)
    const catalogTokens = estimateTagTokens(texts, AVAILABLE_SKILLS_RE)
    if (catalogTokens > 0) this.skillCatalogBySeq.set(seq, catalogTokens)
    const loadedTokens = estimateTagTokens(texts, SKILL_CONTENT_RE)
    if (loadedTokens > 0) this.skillLoadedBySeq.set(seq, loadedTokens)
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
    if (open.startTime !== undefined && finishTime !== undefined) {
      this.totalLlmMs += Math.max(0, finishTime - open.startTime)
    }
    if (open.startTime !== undefined && open.firstTokenTime !== undefined) {
      this.totalTtftMs += Math.max(0, open.firstTokenTime - open.startTime)
      this.totalTtftSteps += 1
    }
    if (open.firstTokenTime !== undefined && outputTokens !== undefined && finishTime !== undefined) {
      const decodeMs = Math.max(0, finishTime - open.firstTokenTime)
      this.turnDecodeMs += decodeMs
      this.turnDecodeTokens += outputTokens
      this.totalDecodeMs += decodeMs
      this.totalDecodeTokens += outputTokens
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
