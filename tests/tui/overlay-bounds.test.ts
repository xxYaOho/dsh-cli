import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { classifyQuoteCapture } from '../../dist/tui/clipboard.js'
import { QuestionCard } from '../../dist/tui/overlays.js'

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

test('classifyQuoteCapture truncates clipboard at 8000 code points without lone surrogates and flags truncation (T6)', () => {
  const raw = `${'a'.repeat(7995)}${'🚀'.repeat(10)}`
  const res = classifyQuoteCapture(raw, [], null)
  assert.equal(res.truncated, true)
  assert.equal(Array.from(res.quoteText).length, 8000)
  assert.equal(Array.from(res.quoteText).at(-1), '🚀')
  assert.equal(LONE_SURROGATE_RE.test(res.quoteText), false)

  const again = classifyQuoteCapture(raw, [], res.quoteText)
  assert.equal(again.reusedLastClipboard, true, 'unchanged long clipboard still dedupes against last quoted text')

  const short = classifyQuoteCapture('正常短引用', [], null)
  assert.equal(short.quoteText, '正常短引用')
  assert.notEqual(short.truncated, true)
})

test('QuestionCard custom input caps at 500 code points with visible notice and no lone surrogate (T6)', () => {
  const answers: unknown[] = []
  const qCard = new QuestionCard(
    'q-t6',
    [{ id: 'q1', question: '补充说明？', options: [] }],
    {
      onSubmit: (a) => answers.push(a),
      onCancel: () => {},
    },
  )
  qCard.setMaxRows(8)
  qCard.handleInput(`${'x'.repeat(499)}🚀🚀`)
  const rendered = stripTerminalSequences(qCard.render(60).join('\n'))
  assert.ok(rendered.includes('上限'), `expected visible limit notice in header:\n${rendered}`)
  assert.ok(rendered.includes('500'), `expected limit value 500 in notice:\n${rendered}`)

  qCard.handleInput('\r')
  assert.equal(answers.length, 1)
  const custom = (answers[0] as { answers: Array<{ custom?: string }> }).answers[0]?.custom ?? ''
  assert.equal(Array.from(custom).length, 500)
  assert.equal(custom, `${'x'.repeat(499)}🚀`)
  assert.equal(LONE_SURROGATE_RE.test(custom), false)

  let normalAnswers: unknown[] = []
  const normalCard = new QuestionCard(
    'q-t6-normal',
    [{ id: 'q1', question: '补充说明？', options: [] }],
    {
      onSubmit: (a) => {
        normalAnswers = [a]
      },
      onCancel: () => {},
    },
  )
  normalCard.setMaxRows(8)
  normalCard.handleInput('正常回答')
  assert.equal(stripTerminalSequences(normalCard.render(60).join('\n')).includes('上限'), false)
  normalCard.handleInput('\r')
  assert.equal((normalAnswers[0] as { answers: Array<{ custom?: string }> }).answers[0]?.custom, '正常回答')
})

