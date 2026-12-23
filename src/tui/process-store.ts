import type {
  FileDiff,
  HistoryStep,
  HistoryToolEntry,
  HistoryTurn,
} from '../protocol/types.js'
import { classifyToolActivity } from './activity-wave.js'

export interface ProcessThinkingStep {
  kind: 'thinking'
  text: string
  durationMs: number
}

export interface ProcessToolStep {
  kind: 'tool'
  tool: HistoryToolEntry
  durationMs: number
}

export interface ProcessAssistantStep {
  kind: 'assistant'
  text: string
}

export type ProcessStep = ProcessThinkingStep | ProcessToolStep | ProcessAssistantStep
export type ProcessTurnStatus = 'running' | 'completed' | 'cancelled' | 'error'
export type ProcessTurnEndReason = Exclude<ProcessTurnStatus, 'running'>

export interface ProcessTurnRecord {
  turnId: string
  userText: string
  status: ProcessTurnStatus
  startedAt: number
  endedAt?: number
  steps: ProcessStep[]
}

export type ProcessBlock =
  | { kind: 'thinking'; text: string; durationMs: number }
  | { kind: 'explore'; tools: HistoryToolEntry[] }
  | { kind: 'edited'; tool: HistoryToolEntry }
  | { kind: 'tool'; tool: HistoryToolEntry }

export interface TurnProcessStoreOptions {
  now?: () => number
}

export interface ToolStartedInput {
  callId: string
  name: string
  argumentsJson: string
}

export interface ToolFinishedInput {
  callId: string
  name: string
  ok: boolean
  summary: string
  diffs?: FileDiff[]
  error?: string
}

interface ThinkingBuffer {
  text: string
  startedAt: number
}

interface PendingExploreEntry {
  tool: HistoryToolEntry
}

interface ActiveTool {
  name: string
  argumentsJson: string
  startedAt: number
  step: ProcessToolStep
}

interface ActiveTurn {
  record: ProcessTurnRecord
  thinking: ThinkingBuffer | null
  pendingExplore: PendingExploreEntry[]
  activeTools: Map<string, ActiveTool>
  toolDeltas: Map<string, { name?: string; text: string }>
  terminalTools: Set<string>
}

function nonNegativeElapsed(startedAt: number, endedAt: number): number {
  return Math.max(0, endedAt - startedAt)
}

function copyTool(tool: HistoryToolEntry): HistoryToolEntry {
  return {
    ...tool,
    finished: tool.finished ?? true,
    ...(tool.diffs === undefined ? {} : { diffs: tool.diffs.map((diff) => ({ ...diff })) }),
  }
}

function historyStepToProcessStep(step: HistoryStep): ProcessStep {
  if (step.kind === 'thinking') return { kind: 'thinking', text: step.text, durationMs: 0 }
  if (step.kind === 'assistant') return { kind: 'assistant', text: step.text }
  return { kind: 'tool', tool: copyTool(step.tool), durationMs: 0 }
}

export class TurnProcessStore {
  private readonly records: ProcessTurnRecord[] = []
  private readonly now: () => number
  private active: ActiveTurn | null = null

  constructor(options: TurnProcessStoreOptions = {}) {
    this.now = options.now ?? Date.now
  }

  get turns(): readonly ProcessTurnRecord[] {
    return this.records
  }

  startTurn(turnId: string, userText = ''): void {
    const startedAt = this.now()
    const record: ProcessTurnRecord = {
      turnId,
      userText,
      status: 'running',
      startedAt,
      steps: [],
    }
    this.records.push(record)
    this.active = {
      record,
      thinking: null,
      pendingExplore: [],
      activeTools: new Map(),
      toolDeltas: new Map(),
      terminalTools: new Set(),
    }
  }

  appendThinkingDelta(text: string): ProcessBlock[] {
    if (text === '' || this.active === null) return []
    const blocks: ProcessBlock[] = []
    if (this.active.thinking === null) {
      blocks.push(...this.flushExploreGroup())
      this.active.thinking = { text: '', startedAt: this.now() }
    }
    this.active.thinking.text += text
    return blocks
  }

  flushThinking(): ProcessBlock[] {
    if (this.active === null || this.active.thinking === null) return []
    const thinking = this.active.thinking
    this.active.thinking = null
    if (thinking.text === '') return []
    const durationMs = nonNegativeElapsed(thinking.startedAt, this.now())
    this.active.record.steps.push({ kind: 'thinking', text: thinking.text, durationMs })
    return [{ kind: 'thinking', text: thinking.text, durationMs }]
  }

  recordToolDelta(callId: string, name: string | undefined, argumentsDelta: string): void {
    if (this.active === null || callId === '' || argumentsDelta === '') return
    if (this.active.activeTools.has(callId) || this.active.terminalTools.has(callId)) return
    const previous = this.active.toolDeltas.get(callId)
    this.active.toolDeltas.set(callId, {
      ...(name ?? previous?.name ? { name: name ?? previous?.name } : {}),
      text: (previous?.text ?? '') + argumentsDelta,
    })
  }

  recordToolStarted(input: ToolStartedInput): ProcessBlock[] {
    if (this.active === null) return []
    if (this.active.activeTools.has(input.callId) || this.active.terminalTools.has(input.callId)) return []

    const blocks = this.flushThinking()
    const activity = classifyToolActivity(input.name, input.argumentsJson)
    if (!activity.readOnlyExplore) blocks.push(...this.flushExploreGroup())

    const delta = this.active.toolDeltas.get(input.callId)
    this.active.toolDeltas.delete(input.callId)
    const argumentsJson = input.argumentsJson === '' && delta !== undefined ? delta.text : input.argumentsJson
    const tool: HistoryToolEntry = {
      callId: input.callId,
      name: input.name,
      argumentsJson,
      finished: false,
      ok: false,
      summary: '',
    }
    const step: ProcessToolStep = { kind: 'tool', tool, durationMs: 0 }
    this.active.record.steps.push(step)
    this.active.activeTools.set(input.callId, {
      name: input.name,
      argumentsJson,
      startedAt: this.now(),
      step,
    })
    return blocks
  }

  recordToolFinished(input: ToolFinishedInput): ProcessBlock[] {
    if (this.active === null || this.active.terminalTools.has(input.callId)) return []

    const blocks: ProcessBlock[] = []
    const activeTool = this.active.activeTools.get(input.callId)
    const delta = this.active.toolDeltas.get(input.callId)
    const name = activeTool?.name ?? input.name
    const argumentsJson = activeTool?.argumentsJson ?? delta?.text ?? '{}'
    const activity = classifyToolActivity(name, argumentsJson)

    if (activeTool === undefined) blocks.push(...this.flushThinking())
    if (!(activity.readOnlyExplore && input.ok)) blocks.push(...this.flushExploreGroup())

    let step: ProcessToolStep
    let startedAt: number
    if (activeTool === undefined) {
      const tool: HistoryToolEntry = {
        callId: input.callId,
        name,
        argumentsJson,
        finished: true,
        ok: input.ok,
        summary: input.summary,
      }
      step = { kind: 'tool', tool, durationMs: 0 }
      this.active.record.steps.push(step)
      startedAt = this.now()
    } else {
      step = activeTool.step
      startedAt = activeTool.startedAt
      this.active.activeTools.delete(input.callId)
    }

    const tool = step.tool
    tool.finished = true
    tool.ok = input.ok
    tool.summary = input.summary
    if (input.diffs !== undefined) tool.diffs = input.diffs.map((diff) => ({ ...diff }))
    else delete tool.diffs
    if (input.error !== undefined) tool.error = input.error
    else delete tool.error
    step.durationMs = nonNegativeElapsed(startedAt, this.now())
    this.active.toolDeltas.delete(input.callId)
    this.active.terminalTools.add(input.callId)

    if (activity.readOnlyExplore && input.ok) {
      this.active.pendingExplore.push({ tool })
      return blocks
    }

    if (activity.verb === 'Editing' && input.ok && input.diffs !== undefined && input.diffs.length > 0) {
      blocks.push({ kind: 'edited', tool })
    } else {
      blocks.push({ kind: 'tool', tool })
    }
    return blocks
  }

  flushExploreGroup(): ProcessBlock[] {
    if (this.active === null || this.active.pendingExplore.length === 0) return []
    const tools = this.active.pendingExplore.map((entry) => entry.tool)
    this.active.pendingExplore = []
    return [{ kind: 'explore', tools }]
  }

  flushAllPending(): ProcessBlock[] {
    if (this.active === null) return []
    const blocks: ProcessBlock[] = []
    blocks.push(...this.flushThinking())
    blocks.push(...this.flushExploreGroup())
    for (const activeTool of this.active.activeTools.values()) {
      this.active.terminalTools.add(activeTool.step.tool.callId)
      blocks.push({ kind: 'tool', tool: activeTool.step.tool })
    }
    this.active.activeTools.clear()
    this.active.toolDeltas.clear()
    return blocks
  }

  appendAssistantDelta(text: string): ProcessBlock[] {
    if (text === '' || this.active === null) return []
    const blocks: ProcessBlock[] = []
    blocks.push(...this.flushThinking())
    blocks.push(...this.flushExploreGroup())
    const last = this.active.record.steps[this.active.record.steps.length - 1]
    if (last?.kind === 'assistant') {
      last.text += text
    } else {
      this.active.record.steps.push({ kind: 'assistant', text })
    }
    return blocks
  }

  finishTurn(reason: ProcessTurnEndReason = 'completed'): ProcessBlock[] {
    if (this.active === null) return []
    const active = this.active
    const blocks = this.flushAllPending()
    active.record.status = reason
    active.record.endedAt = Math.max(active.record.startedAt, this.now())
    this.active = null
    return blocks
  }

  importResumeHistory(turns: readonly HistoryTurn[]): void {
    this.clear()
    for (const turn of turns) {
      const steps = turn.steps === undefined
        ? this.legacyHistorySteps(turn)
        : turn.steps.map(historyStepToProcessStep)
      this.records.push({
        turnId: turn.turnId,
        userText: turn.userText,
        status: 'completed',
        startedAt: 0,
        endedAt: 0,
        steps,
      })
    }
  }

  clear(): void {
    this.records.length = 0
    this.active = null
  }

  private legacyHistorySteps(turn: HistoryTurn): ProcessStep[] {
    const steps: ProcessStep[] = []
    if (turn.thinkingText !== undefined && turn.thinkingText !== '') {
      steps.push({ kind: 'thinking', text: turn.thinkingText, durationMs: 0 })
    }
    for (const tool of turn.tools) steps.push({ kind: 'tool', tool: copyTool(tool), durationMs: 0 })
    if (turn.assistantText !== '') steps.push({ kind: 'assistant', text: turn.assistantText })
    return steps
  }
}
