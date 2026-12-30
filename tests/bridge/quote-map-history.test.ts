import assert from 'node:assert/strict'
import test from 'node:test'
import { foldHistory } from '../../dist/bridge/session-adapter.js'

test('foldHistory strips quote mapping blocks and keeps per-turn quotes when indexes repeat across turns', () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    {
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [
          {
            type: 'text',
            text: [
              '[quote-1]',
              '第一段评论',
              '',
              '[quote-map]',
              '[quote-1] source: session line 2',
              '> 第一段原文',
              '> 原文第二行',
              '[/quote-map]',
            ].join('\n'),
          },
        ],
      },
    },
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'A1' }] } } },
    { type: 'turn/start', data: { turn: 2 } },
    {
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [
          {
            type: 'text',
            text: [
              '[quote-1]',
              '第二段评论',
              '',
              '[quote-map]',
              '[quote-1] source: clipboard',
              '> 剪贴板原文',
              '[/quote-map]',
            ].join('\n'),
          },
        ],
      },
    },
    { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'A2' }] } } },
  ]
  const history = foldHistory(events, 2)
  assert.equal(history.totalTurns, 2)
  assert.equal(history.omittedTurns, 0)
  assert.equal(history.turns.length, 2)
  assert.equal(history.turns[0]?.userText, '[quote-1]\n第一段评论')
  assert.deepEqual(history.turns[0]?.quotes, [
    { index: 1, text: '第一段原文\n原文第二行', source: 'session', sourceLine: 2 },
  ])
  assert.equal(history.turns[1]?.userText, '[quote-1]\n第二段评论')
  assert.deepEqual(history.turns[1]?.quotes, [
    { index: 1, text: '剪贴板原文', source: 'clipboard' },
  ])
  assert.equal(Object.hasOwn(history, 'quotes'), false, 'no session-wide quote catalog with per-turn numbering')
  const omitted = foldHistory(events, 1)
  assert.equal(omitted.turns.length, 1)
  assert.deepEqual(omitted.turns[0]?.quotes, [{ index: 1, text: '剪贴板原文', source: 'clipboard' }])
  assert.equal(Object.hasOwn(omitted, 'quotes'), false)
})
