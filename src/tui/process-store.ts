import type {
  FileDiff,
  HistoryStep,
  HistoryToolEntry,
  HistoryTurn,
  TurnMetrics,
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
  metrics?: TurnMetrics
}

export interface ProcessPhaseCounts {
  commands: number
  reads: number
  searches: number
  skills: number
  tools: number
}

export interface ProcessPhaseBlock {
  kind: 'phase'
  durationMs?: number
  hadThinking: boolean
  counts: ProcessPhaseCounts
  edits: HistoryToolEntry[]
  failures: HistoryToolEntry[]
}

export type ProcessBlock =
  | ProcessPhaseBlock
  | { kind: 'thinking'; text: string; durationMs: number }
  | { kind: 'explore'; tools: HistoryToolEntry[] }
  | { kind: 'edited'; tool: HistoryToolEntry }
  | { kind: 'tool'; tool: HistoryToolEntry }

export type ProcessDisplayBlock = ProcessPhaseBlock | { kind: 'assistant'; text: string }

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

interface ActiveTool {
  name: string
  argumentsJson: string
  startedAt: number
  step: ProcessToolStep
}

interface ActiveTurn {
  record: ProcessTurnRecord
  phase: PhaseAccumulator
  thinking: ThinkingBuffer | null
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

function emptyPhaseCounts(): ProcessPhaseCounts {
  return { commands: 0, reads: 0, searches: 0, skills: 0, tools: 0 }
}

class PhaseAccumulator {
  private startedAt: number | undefined
  private hadThinking = false
  private counts: ProcessPhaseCounts = emptyPhaseCounts()
  private edits: HistoryToolEntry[] = []
  private failures: HistoryToolEntry[] = []

  start(at: number | undefined): void {
    if (at === undefined || !Number.isFinite(at)) return
    if (this.startedAt === undefined || at < this.startedAt) this.startedAt = at
  }

  noteThinking(at?: number): void {
    this.start(at)
    this.hadThinking = true
  }

  noteTool(tool: HistoryToolEntry, at?: number): void {
    this.start(at)
    const copied = copyTool(tool)
    if (copied.finished === false || copied.ok !== true) {
      this.failures.push(copied)
      return
    }
    const activity = classifyToolActivity(copied.name, copied.argumentsJson)
    if (activity.verb === 'Editing' && copied.diffs !== undefined && copied.diffs.length > 0) {
      this.edits.push(copied)
      return
    }
    const name = copied.name.trim().toLowerCase()
    if (name === 'bash' || name === 'pwsh') {
      this.counts.commands += 1
    } else if (name === 'read' || name === 'read_image') {
      this.counts.reads += 1
    } else if (name === 'glob' || name === 'grep' || name === 'web_search' || name === 'web_fetch') {
      this.counts.searches += 1
    } else if (name === 'skill') {
      this.counts.skills += 1
    } else {
      this.counts.tools += 1
    }
  }

  take(now?: number): ProcessPhaseBlock | undefined {
    const hasTools = Object.values(this.counts).some((count) => count > 0)
      || this.edits.length > 0
      || this.failures.length > 0
    const hasContent = this.hadThinking || hasTools
    const durationMs = this.startedAt !== undefined && now !== undefined
      ? nonNegativeElapsed(this.startedAt, now)
      : undefined
    const block: ProcessPhaseBlock | undefined = hasContent
      ? {
          kind: 'phase',
          ...(durationMs === undefined ? {} : { durationMs }),
          hadThinking: this.hadThinking,
          counts: { ...this.counts },
          edits: this.edits,
          failures: this.failures,
        }
      : undefined
    this.startedAt = undefined
    this.hadThinking = false
    this.counts = emptyPhaseCounts()
    this.edits = []
    this.failures = []
    return block
  }
}

export function foldProcessStepsForDisplay(steps: readonly ProcessStep[]): ProcessDisplayBlock[] {
  const blocks: ProcessDisplayBlock[] = []
  const phase = new PhaseAccumulator()
  for (const step of steps) {
    if (step.kind === 'thinking') {
      phase.noteThinking()
      continue
    }
    if (step.kind === 'tool') {
      phase.noteTool(step.tool)
      continue
    }
    const folded = phase.take()
    if (folded !== undefined) blocks.push(folded)
    if (step.text !== '') blocks.push({ kind: 'assistant', text: step.text })
  }
  const folded = phase.take()
  if (folded !== undefined) blocks.push(folded)
  return blocks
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
    const phase = new PhaseAccumulator()
    phase.start(startedAt)
    this.active = {
      record,
      phase,
      thinking: null,
      activeTools: new Map(),
      toolDeltas: new Map(),
      terminalTools: new Set(),
    }
  }

  appendThinkingDelta(text: string): ProcessBlock[] {
    if (text === '' || this.active === null) return []
    if (this.active.thinking === null) {
      const startedAt = this.now()
      this.active.thinking = { text: '', startedAt }
      this.active.phase.start(startedAt)
    }
    this.active.thinking.text += text
    return []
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

    this.commitThinking()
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
    const startedAt = this.now()
    this.active.phase.start(startedAt)
    this.active.activeTools.set(input.callId, {
      name: input.name,
      argumentsJson,
      startedAt,
      step,
    })
    return []
  }

  recordToolFinished(input: ToolFinishedInput): ProcessBlock[] {
    if (this.active === null || this.active.terminalTools.has(input.callId)) return []

    const activeTool = this.active.activeTools.get(input.callId)
    const delta = this.active.toolDeltas.get(input.callId)
    const name = activeTool?.name ?? input.name
    const argumentsJson = activeTool?.argumentsJson ?? delta?.text ?? '{}'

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
    this.active.phase.noteTool(tool, startedAt)
    return []
  }

  flushPhase(includeActive = false): ProcessBlock[] {
    if (this.active === null) return []
    this.commitThinking()
    if (includeActive) {
      for (const activeTool of this.active.activeTools.values()) {
        if (this.active.terminalTools.has(activeTool.step.tool.callId)) continue
        this.active.terminalTools.add(activeTool.step.tool.callId)
        this.active.phase.noteTool(activeTool.step.tool, activeTool.startedAt)
      }
      this.active.activeTools.clear()
      this.active.toolDeltas.clear()
    }
    const block = this.active.phase.take(this.now())
    return block === undefined ? [] : [block]
  }

  flushAllPending(): ProcessBlock[] {
    return this.flushPhase(true)
  }

  appendAssistantDelta(text: string): ProcessBlock[] {
    if (text === '' || this.active === null) return []
    this.commitThinking()
    const block = this.active.phase.take(this.now())
    const last = this.active.record.steps[this.active.record.steps.length - 1]
    if (last?.kind === 'assistant') {
      last.text += text
    } else {
      this.active.record.steps.push({ kind: 'assistant', text })
    }
    return block === undefined ? [] : [block]
  }

  discardCurrentAttemptSegment(): ProcessBlock[] {
    if (this.active === null) return []
    const active = this.active
    let lastToolIndex = -1
    for (let index = active.record.steps.length - 1; index >= 0; index -= 1) {
      if (active.record.steps[index]?.kind === 'tool') {
        lastToolIndex = index
        break
      }
    }
    active.record.steps.splice(lastToolIndex + 1)
    active.thinking = null
    for (const callId of [...active.toolDeltas.keys()]) {
      if (!active.activeTools.has(callId)) active.toolDeltas.delete(callId)
    }
    const committedPhase = active.phase.take(this.now())
    return committedPhase === undefined ? [] : [committedPhase]
  }

  finishTurn(reason: ProcessTurnEndReason = 'completed', metrics?: TurnMetrics): ProcessBlock[] {
    if (this.active === null) return []
    const active = this.active
    const blocks = this.flushAllPending()
    active.record.status = reason
    active.record.endedAt = Math.max(active.record.startedAt, this.now())
    if (metrics !== undefined) active.record.metrics = { ...metrics }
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

  private commitThinking(): void {
    if (this.active === null || this.active.thinking === null) return
    const thinking = this.active.thinking
    this.active.thinking = null
    if (thinking.text === '') return
    const durationMs = nonNegativeElapsed(thinking.startedAt, this.now())
    this.active.record.steps.push({ kind: 'thinking', text: thinking.text, durationMs })
    this.active.phase.noteThinking(thinking.startedAt)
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
