import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeLocalizedText } from '../../dist/bridge/control-adapter.js'

test('normalizeLocalizedText returns strings and prefers locale-matching object values', () => {
  assert.equal(normalizeLocalizedText('plain reason', 'zh'), 'plain reason')
  assert.equal(normalizeLocalizedText({ en: 'Approve?', zh: '允许执行？' }, 'zh'), '允许执行？')
  assert.equal(normalizeLocalizedText({ en: 'Approve?', zh: '允许执行？' }, 'en'), 'Approve?')
  assert.equal(normalizeLocalizedText({ en: 'Approve?', 'zh-CN': '允许？' }, 'zh'), '允许？')
  assert.equal(normalizeLocalizedText({ zh: '   ', en: 'Fallback' }, 'zh'), 'Fallback')
  assert.equal(normalizeLocalizedText({ fr: 'Autoriser ?' }, 'en'), 'Autoriser ?')
  assert.equal(normalizeLocalizedText({ en: 42, zh: '' }, 'en'), undefined)
  assert.equal(normalizeLocalizedText(undefined), undefined)
  assert.equal(normalizeLocalizedText(null), undefined)
  assert.equal(normalizeLocalizedText(['x']), undefined)
})

test('normalizeLocalizedText follows the system locale when no explicit locale is given', () => {
  const previousLcAll = process.env.LC_ALL
  const previousLang = process.env.LANG
  try {
    process.env.LC_ALL = 'zh_CN.UTF-8'
    process.env.LANG = 'zh_CN.UTF-8'
    assert.equal(normalizeLocalizedText({ en: 'Approve?', zh: '允许执行？' }), '允许执行？')
    process.env.LC_ALL = 'en_US.UTF-8'
    process.env.LANG = 'en_US.UTF-8'
    assert.equal(normalizeLocalizedText({ en: 'Approve?', zh: '允许执行？' }), 'Approve?')
  } finally {
    if (previousLcAll === undefined) delete process.env.LC_ALL
    else process.env.LC_ALL = previousLcAll
    if (previousLang === undefined) delete process.env.LANG
    else process.env.LANG = previousLang
  }
})
