import type { FileDiff } from '../protocol/types.js'
import type { DshMessage, DshSessionEvent } from './dsh-types.js'
import { record, type RecordLike } from './bridge-utils.js'

export function textOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function argumentsTextOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value === undefined) return undefined
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

export function messageText(message: DshMessage | undefined): string {
  if (message?.content === undefined || !Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

export function reasoningText(message: DshMessage | undefined): string {
  if (message?.content === undefined || !Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block.type === 'reasoning' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

export function narrowDiffs(meta: unknown): FileDiff[] | undefined {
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

export function errorMessageFromTool(data: RecordLike, message: DshMessage | undefined): string | undefined {
  if (message?.isError !== true) return undefined
  const error = record(data.error)
  const reason = textOf(error?.reason) ?? textOf(error?.code) ?? textOf(error?.name)
  return reason ?? (messageText(message) || 'Tool execution failed')
}

export function parseEventData(event: DshSessionEvent): RecordLike | undefined {
  return record(event.data) ?? record(event.payload)
}

export function turnIdOf(value: unknown): string | undefined {
  return typeof value === 'number' || typeof value === 'string' ? String(value) : undefined
}

export function nonEmptyIdOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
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

export function isDelegationToolName(name: string): boolean {
  return name === 'subagent' || name === 'subagent_fork'
}

export function declaredDelegationName(argumentsJson: string | undefined): string | undefined {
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

export const SETTLED_CLOSING_MARKER = 'Its closing message:'

export function closingTextFromNotice(text: string): string | undefined {
  const index = text.indexOf(SETTLED_CLOSING_MARKER)
  if (index === -1) return undefined
  const closing = text.slice(index + SETTLED_CLOSING_MARKER.length).trim()
  return closing === '' ? undefined : closing
}
