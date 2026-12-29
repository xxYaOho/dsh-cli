import assert from 'node:assert/strict'
import test from 'node:test'
import { clampModelEffort, resolveModelDefaultEffort } from '../../dist/protocol/model-effort.js'

test('resolveModelDefaultEffort inherits desired effort, falls back to low, clamps deterministically and isolates off', () => {
  // Acceptance: default sonnet.high switching to a non-alias model supporting high stays high.
  assert.equal(resolveModelDefaultEffort({ supported: ['low', 'medium', 'high'], desired: 'high' }), 'high')

  // Acceptance: when desired is unavailable, fall back to low when supported.
  assert.equal(resolveModelDefaultEffort({ supported: ['low', 'medium', 'high'] }), 'low')
  assert.equal(resolveModelDefaultEffort({ supported: ['low', 'medium', 'high'], desired: 'unknown-level' }), 'low')

  // Acceptance: unsupported desired picks the highest supported level not above it.
  assert.equal(resolveModelDefaultEffort({ supported: ['low', 'medium'], desired: 'high' }), 'medium')
  assert.equal(resolveModelDefaultEffort({ supported: ['low', 'high'], desired: 'medium' }), 'low')
  assert.equal(resolveModelDefaultEffort({ supported: ['low', 'medium', 'high'], desired: 'max' }), 'high')
  assert.equal(resolveModelDefaultEffort({ supported: ['medium', 'high'], desired: 'medium' }), 'medium')

  // When no supported level is <= desired, pick the lowest supported level.
  assert.equal(resolveModelDefaultEffort({ supported: ['medium', 'high'], desired: 'low' }), 'medium')
  assert.equal(resolveModelDefaultEffort({ supported: ['high', 'max'], desired: 'low' }), 'high')
  assert.equal(resolveModelDefaultEffort({ supported: ['high', 'max'], desired: 'medium' }), 'high')
  // Standard ids use canonical escalation order; the lowest level wins even if provider order is unsorted.
  assert.equal(clampModelEffort('minimal', ['high', 'low']), 'low')

  // Acceptance: a model listing off/none must not make other models default to off.
  const full = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  assert.equal(resolveModelDefaultEffort({ supported: full, desired: 'high' }), 'high')
  assert.equal(resolveModelDefaultEffort({ supported: full }), 'low')
  assert.equal(resolveModelDefaultEffort({ supported: ['off', 'high'], desired: 'high' }), 'high')
  assert.equal(resolveModelDefaultEffort({ supported: ['off', 'low', 'high'], desired: 'high' }), 'high')
  assert.equal(resolveModelDefaultEffort({ supported: ['off', 'low', 'high'] }), 'low')

  // Desired off/none never spreads through the default resolver; fallback low avoids off/none when possible.
  assert.equal(resolveModelDefaultEffort({ supported: ['off', 'low', 'high'], desired: 'off' }), 'low')
  assert.equal(resolveModelDefaultEffort({ supported: ['off', 'low', 'high'], desired: 'none' }), 'low')
  assert.equal(resolveModelDefaultEffort({ supported: ['off', 'high'] }), 'high')
  assert.equal(resolveModelDefaultEffort({ supported: ['off', 'high'], desired: 'off' }), 'high')
  assert.equal(clampModelEffort('low', ['none', 'high']), 'high')

  // Direct clamp keeps an explicit off-like choice when the target supports it.
  assert.equal(clampModelEffort('off', ['off', 'low', 'high']), 'off')
  assert.equal(clampModelEffort('off', ['none', 'high']), 'none')
  assert.equal(clampModelEffort('off', ['low', 'high']), 'low')

  // Only off/none available still yields a supported level.
  assert.equal(resolveModelDefaultEffort({ supported: ['off'] }), 'off')
  assert.equal(resolveModelDefaultEffort({ supported: ['none', 'off'] }), 'none')
  assert.equal(resolveModelDefaultEffort({ supported: ['off'], desired: 'high' }), 'off')

  // Non-reasoning targets and opaque adapter ids.
  assert.equal(resolveModelDefaultEffort({ supported: [], desired: 'high' }), undefined)
  assert.equal(resolveModelDefaultEffort({ supported: ['e-xhigh'], desired: 'medium' }), 'e-xhigh')
  assert.equal(resolveModelDefaultEffort({ supported: ['custom-x'] }), 'custom-x')

  // Mixed/standard ids with an unknown desired level use the same low fallback.
  assert.equal(resolveModelDefaultEffort({ supported: ['custom-x', 'low', 'medium'], desired: 'unknown-level' }), 'low')
  assert.equal(resolveModelDefaultEffort({ supported: ['custom-x', 'low', 'medium'], desired: 'high' }), 'medium')
})
