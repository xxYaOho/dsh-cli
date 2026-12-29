import assert from 'node:assert/strict'
import test from 'node:test'
import { ModelEffortPolicy } from '../../dist/protocol/model-effort-policy.js'

test('ModelEffortPolicy keeps one sticky desired effort and clamps without spreading off', () => {
  const policy = new ModelEffortPolicy()

  // Startup alias effort seeds the global desired effort and inherits across models.
  policy.rememberSelection('s1', { provider: 'p', model: 'sonnet', reasoningEffort: 'high' })
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'sonnet', effort: 'high' },
      target: { provider: 'p', model: 'highCapable' },
      supported: ['low', 'medium', 'high'],
    }),
    'high',
  )

  // A target without the desired level clamps deterministically while keeping the desired effort.
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'sonnet', effort: 'high' },
      target: { provider: 'p', model: 'low-medium' },
      supported: ['low', 'medium'],
    }),
    'medium',
  )
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'low-medium', effort: 'medium' },
      target: { provider: 'p', model: 'highCapable' },
      supported: ['low', 'medium', 'high'],
    }),
    'high',
    'returning to a supporting model restores the prior desired effort',
  )
  // Recording the clamped selection must not overwrite the sticky desired effort.
  policy.rememberSelection('s1', { provider: 'p', model: 'low-medium', reasoningEffort: 'medium' })
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'low-medium', effort: 'medium' },
      target: { provider: 'p', model: 'highCapable' },
      supported: ['low', 'medium', 'high'],
    }),
    'high',
  )

  // Target without any supported level <= desired picks its lowest supported level.
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'highCapable', effort: 'high' },
      target: { provider: 'p', model: 'high-max' },
      supported: ['high', 'max'],
    }),
    'high',
  )

  // A model containing off does not turn off-like desired/default into off.
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'sonnet', effort: 'high' },
      target: { provider: 'p', model: 'offModel' },
      supported: ['off', 'low', 'medium', 'high'],
    }),
    'high',
  )

  // Missing desired/current effort falls back to low when supported.
  const empty = new ModelEffortPolicy()
  assert.equal(
    empty.resolveSelection({
      sessionId: 's0',
      current: { provider: 'p', model: 'plain' },
      target: { provider: 'p', model: 'highCapable' },
      supported: ['low', 'medium', 'high'],
    }),
    'low',
  )
  assert.equal(
    empty.resolveSelection({
      sessionId: 's0',
      current: { provider: 'p', model: 'plain' },
      target: { provider: 'p', model: 'off-low' },
      supported: ['off', 'low'],
    }),
    'low',
  )

  // Same-model selection keeps the effective current effort, or uses the fallback when empty.
  assert.equal(
    empty.resolveSelection({
      sessionId: 's0',
      current: { provider: 'p', model: 'sameHigh', effort: 'high' },
      target: { provider: 'p', model: 'sameHigh' },
      supported: ['low', 'medium', 'high'],
    }),
    'high',
  )
  assert.equal(
    empty.resolveSelection({
      sessionId: 's0',
      current: { provider: 'p', model: 'sameNoEffort' },
      target: { provider: 'p', model: 'sameNoEffort' },
      supported: ['low', 'medium', 'high'],
    }),
    'low',
  )

  // Explicit manual selection updates the global desired effort and stays sticky.
  policy.rememberExplicit('s1', 'p', 'manual', 'low')
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'sonnet', effort: 'high' },
      target: { provider: 'p', model: 'highCapable' },
      supported: ['low', 'medium', 'high'],
    }),
    'low',
  )
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'highCapable', effort: 'low' },
      target: { provider: 'p', model: 'manual' },
      supported: ['low', 'medium', 'high'],
    }),
    'low',
  )
  // Manual max keeps max where supported and clamps on lower models, then restores max.
  policy.rememberExplicit('s1', 'p', 'maxModel', 'max')
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'maxModel', effort: 'max' },
      target: { provider: 'p', model: 'highCapable' },
      supported: ['low', 'medium', 'high'],
    }),
    'high',
  )
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'highCapable', effort: 'high' },
      target: { provider: 'p', model: 'maxModel' },
      supported: ['low', 'medium', 'high', 'max'],
    }),
    'max',
  )

  // Per-session memory is isolated.
  assert.equal(
    policy.resolveSelection({
      sessionId: 's2',
      current: { provider: 'p', model: 'sonnet', effort: 'high' },
      target: { provider: 'p', model: 'highCapable' },
      supported: ['low', 'medium', 'high'],
    }),
    'high',
  )

  // Manual off/none stays with the model that actually landed on it and never spreads.
  policy.rememberExplicit('s1', 'p', 'offModel', 'off')
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'offModel', effort: 'off' },
      target: { provider: 'p', model: 'highCapable' },
      supported: ['off', 'low', 'medium', 'high'],
    }),
    'low',
    'off source does not propagate to another model even when it supports off',
  )
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'highCapable', effort: 'low' },
      target: { provider: 'p', model: 'offModel' },
      supported: ['off', 'low', 'medium', 'high'],
    }),
    'off',
    'returning to the model that landed on off restores it',
  )
  policy.rememberExplicit('s1', 'p', 'noneModel', 'none')
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'noneModel', effort: 'none' },
      target: { provider: 'p', model: 'fresh' },
      supported: ['none', 'off', 'low', 'high'],
    }),
    'low',
  )
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'fresh', effort: 'low' },
      target: { provider: 'p', model: 'noneModel' },
      supported: ['none', 'high'],
    }),
    'none',
  )

  // Clearing session memory drops the desired effort and actual values.
  policy.clearSession('s1')
  assert.equal(
    policy.resolveSelection({
      sessionId: 's1',
      current: { provider: 'p', model: 'highCapable', effort: 'high' },
      target: { provider: 'p', model: 'highCapable2' },
      supported: ['low', 'medium', 'high'],
    }),
    'high',
    'after clear, the current effective selection seeds the desired effort again',
  )
})
