import { ProtocolError } from '../protocol/types.js'
import type { McpServerStatus } from '../protocol/types.js'
import type { DshMcpServerView } from './dsh-types.js'

export interface BuildStatusOptions {
  readonly fresh?: boolean
}

export interface RecordLike {
  readonly [key: string]: unknown
}

export function record(value: unknown): RecordLike | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as RecordLike
    : undefined
}

export function mapMcpServers(views: readonly DshMcpServerView[]): McpServerStatus[] {
  return views.map((view) => {
    const mapped: McpServerStatus = {
      name: view.name,
      status: view.status?.state ?? 'unknown',
    }
    if (view.status?.toolCount !== undefined) mapped.toolCount = view.status.toolCount
    const error = view.status?.lastError ?? view.status?.reason
    if (error !== undefined) mapped.lastError = error
    return mapped
  })
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted === true) return Promise.resolve()
  return new Promise((resolve) => {
    const done = (): void => {
      signal?.removeEventListener('abort', done)
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, ms)
    timer.unref?.()
    signal?.addEventListener('abort', done, { once: true })
  })
}

export interface MapBridgeErrorOptions {
  readonly redactSecrets?: readonly string[]
  readonly contextMessage?: string
}

export function redactErrorText(text: string, secrets: readonly string[] | undefined): string {
  if (secrets === undefined || secrets.length === 0) return text
  let result = text
  for (const secret of secrets) {
    if (secret === '') continue
    result = result.split(secret).join('[redacted]')
  }
  return result
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message
  return String(error)
}

/**
 * Normalize any bridge failure into a ProtocolError while keeping an existing
 * ProtocolError's classification and the original failure as its cause.
 */
export function mapBridgeError(
  error: unknown,
  fallbackCode: string,
  options: MapBridgeErrorOptions = {},
): ProtocolError {
  if (error instanceof ProtocolError) {
    const redacted = redactErrorText(error.message, options.redactSecrets)
    if (redacted === error.message) return error
    return new ProtocolError(error.code, redacted, { cause: error })
  }
  const raw = errorMessageOf(error)
  const contextual = options.contextMessage === undefined
    ? raw
    : raw === '' ? options.contextMessage : `${options.contextMessage}: ${raw}`
  const message = redactErrorText(contextual, options.redactSecrets)
  return new ProtocolError(fallbackCode, message, { cause: error })
}
