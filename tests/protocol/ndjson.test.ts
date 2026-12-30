import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  NdjsonLineDecoder,
  NdjsonSocketClient,
  NdjsonSocketServer,
  createPrivateSocketPath,
  encodeWireMessage,
} from '../../dist/protocol/ndjson.js'
import { ProtocolError, type WireMessage } from '../../dist/protocol/types.js'

test('NdjsonLineDecoder handles split chunks, coalesced lines, invalid JSON and oversized lines', () => {
  const decoder = new NdjsonLineDecoder(128)
  const msgs: WireMessage[] = []
  const errs: ProtocolError[] = []

  const m1: WireMessage = { type: 'req', id: '1', method: 'session.list', params: {} }
  const m2: WireMessage = { type: 'res', id: '1', ok: true, result: { sessions: [] } }
  const combined = encodeWireMessage(m1) + encodeWireMessage(m2) + '{bad-json\n'

  // Split in the middle of first frame
  decoder.push(combined.slice(0, 14), (m) => msgs.push(m), (e) => errs.push(e))
  assert.equal(msgs.length, 0)
  decoder.push(combined.slice(14), (m) => msgs.push(m), (e) => errs.push(e))

  assert.equal(msgs.length, 2)
  assert.deepEqual(msgs[0], m1)
  assert.deepEqual(msgs[1], m2)
  assert.equal(errs.length, 1)
  assert.equal(errs[0]?.code, 'INVALID_JSON')

  // Oversized line
  decoder.push(`${'x'.repeat(200)}\n`, (m) => msgs.push(m), (e) => errs.push(e))
  assert.equal(errs.length, 2)
  assert.equal(errs[1]?.code, 'LINE_TOO_LARGE')

  // Malformed wire frames (missing error object on ok:false res, missing kind on event)
  decoder.push(
    '{"type":"res","id":"1","ok":false}\n{"type":"event","seq":1,"event":{}}\n',
    (m) => msgs.push(m),
    (e) => errs.push(e),
  )
  assert.equal(errs.length, 4)
  assert.equal(errs[2]?.code, 'INVALID_FRAME')
  assert.equal(errs[3]?.code, 'INVALID_FRAME')
})

test('NdjsonSocketServer + Client: 0700 dir, 0600 socket, short path, out-of-order concurrent RPCs and disconnect reject', async () => {
  const runDir = createPrivateSocketPath('dsh-ndj-')
  assert.ok(Buffer.byteLength(runDir.socketPath, 'utf8') < 100, `socket path too long: ${runDir.socketPath}`)
  assert.equal(fs.statSync(runDir.dir).mode & 0o777, 0o700)

  const server = new NdjsonSocketServer(runDir.socketPath)
  const client = new NdjsonSocketClient(runDir.socketPath)
  let releasePending!: () => void
  const gate = new Promise<void>((r) => {
    releasePending = r
  })

  server.onRequest(async (method, params) => {
    if (method === 'session.list') {
      await gate
      return { sessions: [{ id: 'slow-1' }] } as never
    }
    if (method === 'mcp.status') {
      const p = params as { restart?: string }
      if (p.restart === 'boom') {
        throw new ProtocolError('MCP_RESTART_FAILED', 'cannot restart boom')
      }
      return { servers: [] } as never
    }
    if (method === 'session.compact') {
      // Never resolves to test disconnect rejection
      return new Promise(() => {}) as never
    }
    throw new ProtocolError('UNHANDLED', method)
  })

  try {
    await server.listen()
    assert.equal(fs.statSync(runDir.socketPath).mode & 0o777, 0o600)
    await client.connect()
    // Out-of-order responses: slow request starts first, fast request finishes first
    const slowPromise = client.request('session.list', {})
    const fastRes = await client.request('mcp.status', {})
    assert.deepEqual(fastRes, { servers: [] })
    releasePending()
    const slowRes = await slowPromise
    assert.deepEqual(slowRes, { sessions: [{ id: 'slow-1' }] })

    // Error propagation
    await assert.rejects(
      () => client.request('mcp.status', { restart: 'boom' }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'MCP_RESTART_FAILED',
    )

    // Event emission
    const receivedEvents: string[] = []
    const unsub = client.onEvent((ev, seq) => {
      receivedEvents.push(`${seq}:${ev.kind}`)
    })
    server.emitEvent({ kind: 'turn.started', sessionId: 's1', turnId: 't1' })
    await new Promise((r) => setTimeout(r, 25))
    assert.deepEqual(receivedEvents, ['1:turn.started'])
    unsub()

    // In-flight request rejected with SOCKET_CLOSED when server closes
    let disconnected = false
    client.onDisconnect(() => {
      disconnected = true
    })
    const hanging = client.request('session.compact', { sessionId: 's1' })
    await server.close()
    await assert.rejects(
      () => hanging,
      (err: unknown) => err instanceof ProtocolError && err.code === 'SOCKET_CLOSED',
    )
    assert.equal(disconnected, true)
    assert.equal(fs.existsSync(runDir.socketPath), false)
  } finally {
    client.close()
    await server.close()
    fs.rmSync(runDir.dir, { recursive: true, force: true })
  }
})

test('NdjsonSocketClient.notifyExternalDisconnect destroys socket and suppresses subsequent events', async () => {
  const runDir = createPrivateSocketPath('dsh-ndj-ext-')
  const server = new NdjsonSocketServer(runDir.socketPath)
  server.onRequest(async () => ({ servers: [] }))
  await server.listen()

  const client = new NdjsonSocketClient(runDir.socketPath)
  try {
    await client.connect()
    const received: string[] = []
    client.onEvent((ev) => received.push(ev.kind))
    client.notifyExternalDisconnect({ reason: 'protocol violation' })
    server.emitEvent({ kind: 'turn.started', sessionId: 's1', turnId: 't1' })
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(received, [])
  } finally {
    client.close()
    await server.close()
    fs.rmSync(runDir.dir, { recursive: true, force: true })
  }
})
