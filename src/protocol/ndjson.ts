/**
 * Line-delimited JSON framing and Unix Domain Socket transport.
 * Guarantees short socket paths (< 104 bytes on macOS), 0700 private dirs,
 * umask(0o077) 0600 socket creation, and clean SOCKET_CLOSED rejection on disconnect.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  ProtocolError,
  type BridgeEvent,
  type BridgeHandlerMap,
  type BridgeMethod,
  type BridgeMethodMap,
  type DisconnectInfo,
  type WireError,
  type WireMessage,
} from './types.js'

export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024 // 16 MiB
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000

export function encodeWireMessage(message: WireMessage): string {
  return `${JSON.stringify(message)}\n`
}

function validateWireMessage(parsed: unknown): parsed is WireMessage {
  if (!parsed || typeof parsed !== 'object') return false
  const obj = parsed as Record<string, unknown>
  if (obj.type === 'req') {
    return typeof obj.id === 'string' && typeof obj.method === 'string'
  }
  if (obj.type === 'res') {
    if (typeof obj.id !== 'string' || typeof obj.ok !== 'boolean') return false
    if (obj.ok) return true
    const err = obj.error
    return (
      Boolean(err) &&
      typeof err === 'object' &&
      typeof (err as Record<string, unknown>).code === 'string' &&
      typeof (err as Record<string, unknown>).message === 'string'
    )
  }
  if (obj.type === 'event') {
    const ev = obj.event
    return (
      typeof obj.seq === 'number' &&
      Boolean(ev) &&
      typeof ev === 'object' &&
      typeof (ev as Record<string, unknown>).kind === 'string'
    )
  }
  return false
}

export class NdjsonLineDecoder {
  private readonly maxLineBytes: number
  private buffer: Buffer = Buffer.alloc(0)

  constructor(maxLineBytes = DEFAULT_MAX_LINE_BYTES) {
    this.maxLineBytes = maxLineBytes
  }

  push(chunk: Buffer | string, onMessage: (msg: WireMessage) => void, onError: (err: ProtocolError) => void): void {
    const incoming = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming])

    let newlineIdx = this.buffer.indexOf(0x0a)
    while (newlineIdx !== -1) {
      const lineBuf = this.buffer.subarray(0, newlineIdx)
      this.buffer = this.buffer.subarray(newlineIdx + 1)

      if (lineBuf.length > this.maxLineBytes) {
        onError(new ProtocolError('LINE_TOO_LARGE', `NDJSON line exceeds ${this.maxLineBytes} bytes`))
      } else {
        const trimmed = lineBuf.toString('utf8').trim()
        if (trimmed.length > 0) {
          try {
            const parsed: unknown = JSON.parse(trimmed)
            if (!validateWireMessage(parsed)) {
              onError(new ProtocolError('INVALID_FRAME', 'Malformed NDJSON frame object'))
            } else {
              onMessage(parsed)
            }
          } catch (err) {
            onError(new ProtocolError('INVALID_JSON', `Failed to parse NDJSON frame: ${(err as Error).message}`))
          }
        }
      }
      newlineIdx = this.buffer.indexOf(0x0a)
    }

    if (this.buffer.length > this.maxLineBytes) {
      this.buffer = Buffer.alloc(0)
      onError(new ProtocolError('LINE_TOO_LARGE', `Incomplete NDJSON line exceeds ${this.maxLineBytes} bytes`))
    }
  }
}

export interface PrivateRunDir {
  dir: string
  socketPath: string
}

/**
 * Create a short-path 0700 temp directory under os.tmpdir() so macOS sun_path
 * (104-byte limit) is never exceeded.
 */
export function createPrivateSocketPath(prefix = 'dsh-cli-'): PrivateRunDir {
  const token = crypto.randomBytes(6).toString('hex')
  const baseTmp = fs.realpathSync(os.tmpdir())
  const dir = path.join(baseTmp, `${prefix}${token}`)
  fs.mkdirSync(dir, { mode: 0o700, recursive: false })
  fs.chmodSync(dir, 0o700)
  const socketPath = path.join(dir, 'b.sock')
  if (Buffer.byteLength(socketPath, 'utf8') >= 104) {
    // Fallback to /tmp if os.tmpdir() is unusually long
    fs.rmSync(dir, { recursive: true, force: true })
    const fallbackDir = path.join('/tmp', `${prefix}${token}`)
    fs.mkdirSync(fallbackDir, { mode: 0o700, recursive: false })
    fs.chmodSync(fallbackDir, 0o700)
    return { dir: fallbackDir, socketPath: path.join(fallbackDir, 'b.sock') }
  }
  return { dir, socketPath }
}

export type ServerRequestHandler = <M extends BridgeMethod>(
  method: M,
  params: BridgeMethodMap[M]['params'],
) => Promise<BridgeMethodMap[M]['result']>

function dispatchBridgeHandler<M extends BridgeMethod>(
  handlers: BridgeHandlerMap,
  method: M,
  params: unknown,
): Promise<BridgeMethodMap[M]['result']> | BridgeMethodMap[M]['result'] {
  if (!Object.prototype.hasOwnProperty.call(handlers, method)) {
    throw new ProtocolError('UNKNOWN_METHOD', `Unknown method ${String(method)}`)
  }
  const handler = handlers[method] as (
    params: BridgeMethodMap[M]['params'],
  ) => Promise<BridgeMethodMap[M]['result']> | BridgeMethodMap[M]['result']
  return handler(params as BridgeMethodMap[M]['params'])
}

export class NdjsonSocketServer {
  private readonly socketPath: string
  private readonly maxLineBytes: number
  private readonly server: net.Server
  private readonly clients = new Set<net.Socket>()
  private handler: ServerRequestHandler | null = null
  private handlerMap: BridgeHandlerMap | null = null
  private eventSeq = 0
  private closed = false

  constructor(socketPath: string, options?: { maxLineBytes?: number }) {
    this.socketPath = socketPath
    this.maxLineBytes = options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
    this.server = net.createServer((socket) => this.handleConnection(socket))
  }

  onRequest(handler: ServerRequestHandler): void {
    this.handler = handler
    this.handlerMap = null
  }

  onRequestMap(handlers: BridgeHandlerMap): void {
    this.handlerMap = handlers
    this.handler = null
  }

  async listen(): Promise<void> {
    if (fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath)
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        this.server.off('listening', onListening)
        reject(err)
      }
      const onListening = (): void => {
        this.server.off('error', onError)
        resolve()
      }
      this.server.once('error', onError)
      this.server.once('listening', onListening)
      this.server.listen(this.socketPath)
    })
    fs.chmodSync(this.socketPath, 0o600)
  }

  emitEvent(event: BridgeEvent): number {
    this.eventSeq += 1
    const seq = this.eventSeq
    const payload = encodeWireMessage({ type: 'event', seq, event })
    for (const client of this.clients) {
      if (!client.destroyed && client.writable) {
        client.write(payload)
      }
    }
    return seq
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const client of this.clients) {
      client.destroy()
    }
    this.clients.clear()
    if (this.server.listening) {
      await new Promise<void>((resolve) => {
        this.server.close(() => resolve())
      })
    }
    try {
      if (fs.existsSync(this.socketPath)) {
        fs.unlinkSync(this.socketPath)
      }
    } catch {
      // Ignore cleanup race
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.clients.add(socket)
    const decoder = new NdjsonLineDecoder(this.maxLineBytes)

    socket.on('data', (chunk) => {
      decoder.push(
        chunk,
        (msg) => {
          if (msg.type === 'req') {
            void this.dispatchRequest(socket, msg.id, msg.method, msg.params)
          }
        },
        (err) => {
          if (!socket.destroyed && socket.writable) {
            socket.write(
              encodeWireMessage({
                type: 'res',
                id: '',
                ok: false,
                error: { code: err.code, message: err.message },
              }),
            )
          }
        },
      )
    })

    const cleanup = (): void => {
      this.clients.delete(socket)
    }
    socket.once('close', cleanup)
    socket.once('error', cleanup)
  }

  private async dispatchRequest(
    socket: net.Socket,
    id: string,
    method: BridgeMethod,
    params: unknown,
  ): Promise<void> {
    const handler = this.handler
    const handlerMap = this.handlerMap
    if (!handler && !handlerMap) {
      this.writeResponse(socket, id, {
        ok: false,
        error: { code: 'NO_HANDLER', message: `No handler registered for ${method}` },
      })
      return
    }
    try {
      const result = handlerMap !== null
        ? await dispatchBridgeHandler(handlerMap, method, params)
        : await handler!(method, params as never)
      this.writeResponse(socket, id, { ok: true, result })
    } catch (err) {
      const wireErr: WireError =
        err instanceof ProtocolError
          ? { code: err.code, message: err.message }
          : {
              code:
                typeof (err as { code?: unknown })?.code === 'string'
                  ? (err as { code: string }).code
                  : 'INTERNAL_ERROR',
              message: err instanceof Error ? err.message : String(err),
            }
      this.writeResponse(socket, id, { ok: false, error: wireErr })
    }
  }

  private writeResponse(
    socket: net.Socket,
    id: string,
    outcome: { ok: true; result: unknown } | { ok: false; error: WireError },
  ): void {
    if (socket.destroyed || !socket.writable) return
    if (outcome.ok) {
      socket.write(encodeWireMessage({ type: 'res', id, ok: true, result: outcome.result }))
    } else {
      socket.write(encodeWireMessage({ type: 'res', id, ok: false, error: outcome.error }))
    }
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (err: ProtocolError) => void
  timer?: NodeJS.Timeout
}

export class NdjsonSocketClient {
  private readonly socketPath: string
  private readonly maxLineBytes: number
  private readonly defaultTimeoutMs: number
  private readonly defaultLogPath?: string
  private socket: net.Socket | null = null
  private nextId = 0
  private readonly pending = new Map<string, PendingRequest>()
  private readonly eventListeners = new Set<(event: BridgeEvent, seq: number) => void>()
  private readonly disconnectListeners = new Set<(info: DisconnectInfo) => void>()
  private readonly errorListeners = new Set<(err: ProtocolError) => void>()
  private disconnected = false

  constructor(
    socketPath: string,
    options?: { maxLineBytes?: number; defaultTimeoutMs?: number; logPath?: string },
  ) {
    this.socketPath = socketPath
    this.maxLineBytes = options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.defaultLogPath = options?.logPath
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new ProtocolError('ABORTED', 'Socket connect aborted')
    }
    this.disconnected = false
    const socket = net.createConnection({ path: this.socketPath })
    this.socket = socket

    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        socket.destroy()
        reject(new ProtocolError('ABORTED', 'Socket connect aborted'))
      }
      const onConnect = (): void => {
        socket.off('error', onError)
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      const onError = (err: Error): void => {
        socket.off('connect', onConnect)
        signal?.removeEventListener('abort', onAbort)
        reject(new ProtocolError('CONNECT_FAILED', err.message, { cause: err }))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      socket.once('connect', onConnect)
      socket.once('error', onError)
    })

    const decoder = new NdjsonLineDecoder(this.maxLineBytes)
    socket.on('data', (chunk) => {
      decoder.push(
        chunk,
        (msg) => this.handleMessage(msg),
        (err) => {
          for (const listener of this.errorListeners) {
            listener(err)
          }
        },
      )
    })

    socket.once('error', (err) => {
      this.handleDisconnect({ reason: err.message })
    })
    socket.once('close', () => {
      this.handleDisconnect({ reason: 'Socket closed' })
    })
  }

  request<M extends BridgeMethod>(
    method: M,
    params: BridgeMethodMap[M]['params'],
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<BridgeMethodMap[M]['result']> {
    const socket = this.socket
    if (!socket || socket.destroyed || !socket.writable || this.disconnected) {
      return Promise.reject(new ProtocolError('SOCKET_CLOSED', `Cannot send ${method}: socket is closed`))
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new ProtocolError('ABORTED', `Request ${method} aborted`))
    }

    this.nextId += 1
    const id = String(this.nextId)
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs

    return new Promise<BridgeMethodMap[M]['result']>((resolve, reject) => {
      const entry: PendingRequest = {
        resolve: (value) => resolve(value as BridgeMethodMap[M]['result']),
        reject,
      }

      const cleanupAbort = (): void => {
        options?.signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return
        if (entry.timer) clearTimeout(entry.timer)
        reject(new ProtocolError('ABORTED', `Request ${method} aborted`))
      }

      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return
          cleanupAbort()
          reject(new ProtocolError('REQUEST_TIMEOUT', `Request ${method} timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        entry.timer.unref?.()
      }

      options?.signal?.addEventListener('abort', onAbort, { once: true })

      const wrappedResolve = entry.resolve
      const wrappedReject = entry.reject
      entry.resolve = (v) => {
        if (entry.timer) clearTimeout(entry.timer)
        cleanupAbort()
        wrappedResolve(v)
      }
      entry.reject = (e) => {
        if (entry.timer) clearTimeout(entry.timer)
        cleanupAbort()
        wrappedReject(e)
      }

      this.pending.set(id, entry)
      const frame = encodeWireMessage({ type: 'req', id, method, params })
      socket.write(frame, (err) => {
        if (err && this.pending.delete(id)) {
          entry.reject(new ProtocolError('SOCKET_WRITE_FAILED', err.message, { cause: err }))
        }
      })
    })
  }

  onEvent(listener: (event: BridgeEvent, seq: number) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  onDisconnect(listener: (info: DisconnectInfo) => void): () => void {
    this.disconnectListeners.add(listener)
    return () => {
      this.disconnectListeners.delete(listener)
    }
  }

  onProtocolError(listener: (err: ProtocolError) => void): () => void {
    this.errorListeners.add(listener)
    return () => {
      this.errorListeners.delete(listener)
    }
  }

  notifyExternalDisconnect(info: DisconnectInfo): void {
    this.handleDisconnect(info)
  }

  close(): void {
    const socket = this.socket
    this.socket = null
    if (socket && !socket.destroyed) {
      socket.destroy()
    }
    this.handleDisconnect({ reason: 'Client closed' })
  }

  private handleMessage(msg: WireMessage): void {
    if (this.disconnected) return
    if (msg.type === 'event') {
      for (const listener of this.eventListeners) {
        listener(msg.event, msg.seq)
      }
      return
    }
    if (msg.type === 'res') {
      const pending = this.pending.get(msg.id)
      if (!pending) {
        if (!msg.ok && msg.id === '') {
          const protoErr = new ProtocolError(msg.error.code, msg.error.message)
          for (const listener of this.errorListeners) {
            listener(protoErr)
          }
        }
        return
      }
      this.pending.delete(msg.id)
      if (msg.ok) {
        pending.resolve(msg.result)
      } else {
        pending.reject(new ProtocolError(msg.error.code, msg.error.message))
      }
    }
  }

  private handleDisconnect(info: DisconnectInfo): void {
    if (this.disconnected) return
    this.disconnected = true
    const socket = this.socket
    this.socket = null
    if (socket && !socket.destroyed) {
      socket.destroy()
    }
    const enriched: DisconnectInfo =
      info.logPath === undefined && this.defaultLogPath !== undefined
        ? { ...info, logPath: this.defaultLogPath }
        : info
    const err = new ProtocolError('SOCKET_CLOSED', enriched.reason)
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      entry.reject(err)
    }
    for (const listener of this.disconnectListeners) {
      listener(enriched)
    }
  }
}
