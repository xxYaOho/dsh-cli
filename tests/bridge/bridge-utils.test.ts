import assert from 'node:assert/strict'
import test from 'node:test'
import { ProtocolError } from '../../dist/protocol/types.js'
import {
  abortableDelay,
  mapBridgeError,
  mapMcpServers,
  record,
} from '../../dist/bridge/bridge-utils.js'

test('record narrows non-array objects only', () => {
  assert.deepEqual(record({ a: 1 }), { a: 1 })
  assert.equal(record(null), undefined)
  assert.equal(record(undefined), undefined)
  assert.equal(record(['a']), undefined)
  assert.equal(record('a'), undefined)
})

test('mapMcpServers maps state, toolCount, and error fallback fields', () => {
  assert.deepEqual(
    mapMcpServers([
      { name: 'one', status: { state: 'connected', toolCount: 3 } },
      { name: 'two', status: { state: 'failed', reason: 'reason-error' } },
      { name: 'three', status: { state: 'failed', lastError: 'last-error' } },
      { name: 'four' },
    ]),
    [
      { name: 'one', status: 'connected', toolCount: 3 },
      { name: 'two', status: 'failed', lastError: 'reason-error' },
      { name: 'three', status: 'failed', lastError: 'last-error' },
      { name: 'four', status: 'unknown' },
    ],
  )
})

test('abortableDelay unrefs its timer and resolves on abort or pre-aborted signals', async () => {
  const originalSetTimeout = globalThis.setTimeout
  let unrefCalls = 0
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    const timer = originalSetTimeout(fn, ms)
    const originalUnref = timer.unref.bind(timer)
    timer.unref = () => {
      unrefCalls += 1
      return originalUnref()
    }
    return timer
  }) as typeof setTimeout
  try {
    const controller = new AbortController()
    const pending = abortableDelay(10_000, controller.signal)
    await Promise.resolve()
    assert.equal(unrefCalls, 1)
    controller.abort()
    await pending

    const alreadyAborted = new AbortController()
    alreadyAborted.abort()
    await abortableDelay(10_000, alreadyAborted.signal)
    await abortableDelay(0)
    assert.equal(unrefCalls, 1, 'zero or already-aborted delays do not allocate timers')
  } finally {
    globalThis.setTimeout = originalSetTimeout
  }
})

test('mapBridgeError passes through an existing ProtocolError unchanged', () => {
  const cause = new Error('root cause')
  const original = new ProtocolError('ALREADY_TYPED', 'classified failure', { cause })
  const mapped = mapBridgeError(original, 'FALLBACK')
  assert.equal(mapped, original)
  assert.equal(mapped.code, 'ALREADY_TYPED')
  assert.equal(mapped.cause, cause)
})

test('mapBridgeError classifies unknown errors, preserves cause, and applies context', () => {
  const cause = new Error('boom')
  const mapped = mapBridgeError(cause, 'SET_MODEL_FAILED', { contextMessage: 'Could not switch model' })
  assert.ok(mapped instanceof ProtocolError)
  assert.equal(mapped.code, 'SET_MODEL_FAILED')
  assert.equal(mapped.message, 'Could not switch model: boom')
  assert.equal(mapped.cause, cause)

  const stringCause = { reason: 'nope' }
  const withoutContext = mapBridgeError(stringCause, 'CREDENTIALS_SET_FAILED')
  assert.equal(withoutContext.code, 'CREDENTIALS_SET_FAILED')
  assert.equal(withoutContext.message, '[object Object]')
  assert.equal(withoutContext.cause, stringCause)
})

test('mapBridgeError redacts every configured secret from new and existing ProtocolErrors', () => {
  const secretA = 'sk-super-secret-a'
  const secretB = 'token-b'
  const raw = `key ${secretA} repeated ${secretA} and ${secretB}`
  const mapped = mapBridgeError(new Error(raw), 'MODEL_DISCOVERY_FAILED', {
    redactSecrets: [secretA, '', secretB],
  })
  assert.equal(mapped.code, 'MODEL_DISCOVERY_FAILED')
  assert.equal(mapped.message.includes(secretA), false)
  assert.equal(mapped.message.includes(secretB), false)
  assert.equal(mapped.message, 'key [redacted] repeated [redacted] and [redacted]')

  const existing = new ProtocolError('MODEL_DISCOVERY_FAILED', raw)
  const redactedExisting = mapBridgeError(existing, 'OTHER', { redactSecrets: [secretA, secretB] })
  assert.notEqual(redactedExisting, existing)
  assert.equal(redactedExisting.code, 'MODEL_DISCOVERY_FAILED')
  assert.equal(redactedExisting.message.includes(secretA), false)
  assert.equal(redactedExisting.message.includes(secretB), false)
  assert.equal(redactedExisting.cause, existing)
})
