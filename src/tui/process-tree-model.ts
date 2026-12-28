import { replaceControlCharacters, stripTerminalSequences } from '@earendil-works/pi-tui'
import type { HistoryToolEntry } from '../protocol/types.js'
import { classifyToolActivity, extractThinkingHeadline } from './activity-wave.js'
import type { ProcessStep, ProcessTurnRecord, SubagentActivityRecord } from './process-store.js'

export interface ProcessTreeNode {
  id: string
  turnIndex: number
  stepIndex: number
  kind: ProcessStep['kind'] | 'subagent'
  thinkingText?: string
  thinkingDurationMs?: number
  tool?: HistoryToolEntry
  assistantText?: string
  subagent?: SubagentActivityRecord
}

const SUBAGENT_STATUS_LABELS: Record<NonNullable<SubagentActivityRecord['status']>, string> = {
  running: 'running',
  completed: 'done',
  cancelled: 'cancelled',
  error: 'failed',
}

function subagentStatusLabel(status: NonNullable<SubagentActivityRecord['status']> | undefined): string {
  return SUBAGENT_STATUS_LABELS[status ?? 'running']
}

function sanitize(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => replaceControlCharacters(stripTerminalSequences(line)))
    .join('\n')
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim() !== '')?.trim() ?? ''
}

function formatDuration(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return '0s'
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  return `${(durationMs / 1000).toFixed(durationMs < 10_000 ? 1 : 0)}s`
}

export function sanitizeProcessText(text: string): string {
  return sanitize(text)
}

export function inlineProcessText(text: string): string {
  return sanitize(text).replace(/\s+/g, ' ').trim()
}

export function buildProcessTreeNodes(turns: readonly ProcessTurnRecord[]): ProcessTreeNode[] {
  const nodes: ProcessTreeNode[] = []
  turns.forEach((turn, turnIndex) => {
    turn.steps.forEach((step, stepIndex) => {
      if (step.kind === 'assistant') {
        const previous = nodes[nodes.length - 1]
        if (previous?.turnIndex === turnIndex && previous.kind === 'assistant') {
          previous.assistantText = `${previous.assistantText ?? ''}${step.text}`
          return
        }
        nodes.push({
          id: `${turnIndex}:${turn.turnId}:${stepIndex}`,
          turnIndex,
          stepIndex,
          kind: 'assistant',
          assistantText: step.text,
        })
        return
      }
      if (step.kind === 'thinking') {
        nodes.push({
          id: `${turnIndex}:${turn.turnId}:${stepIndex}`,
          turnIndex,
          stepIndex,
          kind: 'thinking',
          thinkingText: step.text,
          thinkingDurationMs: step.durationMs,
        })
        return
      }
      nodes.push({
        id: `${turnIndex}:${turn.turnId}:${stepIndex}`,
        turnIndex,
        stepIndex,
        kind: 'tool',
        tool: step.tool,
      })
      if (step.subagent !== undefined) {
        nodes.push({
          id: `${turnIndex}:${turn.turnId}:${stepIndex}:subagent`,
          turnIndex,
          stepIndex,
          kind: 'subagent',
          subagent: step.subagent,
        })
      }
    })
  })
  return nodes
}

export function processTreeNodeTitle(node: ProcessTreeNode): string {
  if (node.kind === 'thinking') {
    const text = sanitize(node.thinkingText ?? '')
    const headline = extractThinkingHeadline(text) ?? firstLine(text)
    return headline === ''
      ? `Thought · ${formatDuration(node.thinkingDurationMs)}`
      : `Thought · ${formatDuration(node.thinkingDurationMs)} · ${headline}`
  }
  if (node.kind === 'assistant') {
    const preview = firstLine(sanitize(node.assistantText ?? ''))
    return preview === '' ? 'Assistant' : `Assistant · ${preview}`
  }
  if (node.kind === 'subagent') {
    const name = inlineProcessText(node.subagent?.name ?? '') || 'subagent'
    return `Subagent ${name} · ${subagentStatusLabel(node.subagent?.status)}`
  }
  const tool = node.tool
  // 对齐两屏公共语义：sidebar 用 !tool，inspector 用 tool === undefined，对类型内输入等价
  if (tool === undefined) return 'Tool'
  const target = classifyToolActivity(tool.name, tool.argumentsJson).target
  return target === undefined ? inlineProcessText(tool.name) : `${inlineProcessText(tool.name)} · ${inlineProcessText(target)}`
}

export function computeProcessViewportScroll(input: {
  scroll: number
  bodyHeight: number
  lineCount: number
  focusRange?: { start: number; end: number }
  revealFocus: boolean
}): { scroll: number; maxScroll: number } {
  const maxScroll = Math.max(0, input.lineCount - input.bodyHeight)
  let scroll = input.scroll
  if (input.revealFocus && input.focusRange !== undefined && input.bodyHeight > 0) {
    if (input.focusRange.start < scroll) scroll = input.focusRange.start
    if (input.focusRange.start >= scroll + input.bodyHeight) scroll = input.focusRange.start - input.bodyHeight + 1
  }
  scroll = Math.max(0, Math.min(scroll, maxScroll))
  return { scroll, maxScroll }
}
