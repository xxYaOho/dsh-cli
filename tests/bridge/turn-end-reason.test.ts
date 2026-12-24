import assert from 'node:assert/strict'
import test from 'node:test'
import { mapTurnEndReason } from '../../dist/bridge/session-adapter.js'

test('mapTurnEndReason maps completed and aborted reasons', () => {
  assert.deepEqual(mapTurnEndReason({ kind: 'completed' }), { reason: 'completed' })
  assert.deepEqual(mapTurnEndReason({ kind: 'aborted' }), { reason: 'cancelled' })
})

test('mapTurnEndReason surfaces max-tokens as a visible truncation error', () => {
  const mapped = mapTurnEndReason({ kind: 'max-tokens' })
  assert.equal(mapped.reason, 'error')
  assert.match(mapped.error ?? '', /maxTokens/)
  assert.match(mapped.error ?? '', /truncated/)
})

test('mapTurnEndReason preserves error details and handles unknown reasons', () => {
  assert.deepEqual(
    mapTurnEndReason({ kind: 'error', error: { message: 'upstream failed' } }),
    { reason: 'error', error: 'upstream failed' },
  )
  assert.deepEqual(
    mapTurnEndReason({ kind: 'error' }),
    { reason: 'error', error: 'Turn failed' },
  )
  assert.deepEqual(
    mapTurnEndReason({ kind: 'budget-exceeded' }),
    { reason: 'error', error: 'Turn ended: budget-exceeded' },
  )
  assert.deepEqual(
    mapTurnEndReason(undefined),
    { reason: 'error', error: 'Turn ended: unknown' },
  )
})
