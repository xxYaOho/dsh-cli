import assert from 'node:assert/strict'
import test from 'node:test'
import { foldHistory } from '../../dist/bridge/session-adapter.js'

function userMessage(text: string) {
  return {
    type: 'user/message',
    data: {
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    },
  }
}

function toolResult(turn: number, callId: string, text: string) {
  return {
    type: 'tool/result',
    data: {
      turn,
      message: {
        toolCallId: callId,
        content: [{ type: 'text', text }],
      },
    },
  }
}

test('foldHistory preserves tool call, interleaved thinking and assistant order', () => {
  const history = foldHistory([
    { type: 'turn/start', data: { turn: 1 } },
    userMessage('inspect'),
    {
      type: 'tool/call',
      data: { turn: 1, callId: 'call-a', name: 'read', arguments: '{"path":"a.ts"}' },
    },
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        message: {
          content: [
            { type: 'reasoning', text: '# second pass\nchecking result' },
            { type: 'text', text: 'done' },
          ],
        },
      },
    },
    toolResult(1, 'call-a', 'file text'),
  ], 20)

  const turn = history.turns[0]
  assert.ok(turn)
  assert.deepEqual(turn.steps?.map((step) => step.kind), ['tool', 'thinking', 'assistant'])
  const toolStep = turn.steps?.[0]
  assert.ok(toolStep?.kind === 'tool')
  assert.equal(toolStep.tool.argumentsJson, '{"path":"a.ts"}')
  assert.equal(toolStep.tool.finished, true)
  assert.equal(toolStep.tool.ok, true)
  assert.equal(toolStep.tool.summary, 'file text')
  assert.equal(turn.thinkingText, '# second pass\nchecking result')
  assert.equal(turn.assistantText, 'done')
})

test('foldHistory strips shell context blocks from each user message before concatenating steer text', () => {
  const context = [
    '<local-shell-output id="1">',
    'command: echo x',
    'cwd: /tmp',
    'status: completed',
    'exit_code: 0',
    'duration_ms: 1',
    'output:',
    'x',
    '</local-shell-output>',
  ].join('\n')
  const history = foldHistory([
    { type: 'turn/start', data: { turn: 1 } },
    userMessage('initial prompt'),
    userMessage(`${context}\n\nsteer now`),
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ], 20)
  assert.equal(history.turns[0]?.userText, 'initial prompt\n\nsteer now')
  assert.equal(history.turns[0]?.userText.includes('<local-shell-output'), false)
})

test('foldHistory restores steer continuation as separate user text paragraphs and assistant steps', () => {
  const history = foldHistory([
    { type: 'turn/start', data: { turn: 1 } },
    userMessage('P1'),
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'A1' }] } } },
    userMessage('S1'),
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'A2' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ], 20)
  assert.equal(history.turns[0]?.userText, 'P1\n\nS1')
  assert.deepEqual(history.turns[0]?.steps?.map((step) => step.kind), ['assistant', 'assistant'])
  assert.deepEqual(
    history.turns[0]?.steps?.map((step) => step.kind === 'assistant' ? step.text : ''),
    ['A1', 'A2'],
  )
})

test('foldHistory keeps call order for parallel out-of-order results', () => {
  const history = foldHistory([
    { type: 'turn/start', data: { turn: 2 } },
    {
      type: 'tool/call',
      data: { turn: 2, callId: 'call-a', name: 'read', arguments: '{"path":"a.ts"}' },
    },
    {
      type: 'tool/call',
      data: { turn: 2, callId: 'call-b', name: 'glob', arguments: '{"pattern":"*.ts"}' },
    },
    toolResult(2, 'call-b', 'b.ts'),
    toolResult(2, 'call-a', 'a.ts'),
  ], 20)

  const steps = history.turns[0]?.steps ?? []
  assert.deepEqual(steps.map((step) => step.kind === 'tool' ? step.tool.callId : step.kind), ['call-a', 'call-b'])
  assert.equal(steps[0]?.kind === 'tool' ? steps[0].tool.summary : '', 'a.ts')
  assert.equal(steps[1]?.kind === 'tool' ? steps[1].tool.summary : '', 'b.ts')
})

test('foldHistory distinguishes an unfinished call from an empty successful result', () => {
  const pending = foldHistory([
    { type: 'turn/start', data: { turn: 3 } },
    {
      type: 'tool/call',
      data: { turn: 3, callId: 'call-open', name: 'bash', arguments: '{"command":"sleep 30"}' },
    },
  ], 20)
  const pendingStep = pending.turns[0]?.steps?.[0]
  assert.ok(pendingStep?.kind === 'tool')
  assert.equal(pendingStep.tool.finished, false)
  assert.equal(pendingStep.tool.ok, false)
  assert.equal(pendingStep.tool.summary, '')
  assert.equal(pending.turns[0]?.tools.length, 0)

  const finished = foldHistory([
    { type: 'turn/start', data: { turn: 3 } },
    {
      type: 'tool/call',
      data: { turn: 3, callId: 'call-empty', name: 'bash', arguments: '{}' },
    },
    toolResult(3, 'call-empty', ''),
  ], 20)
  const finishedStep = finished.turns[0]?.steps?.[0]
  assert.ok(finishedStep?.kind === 'tool')
  assert.equal(finishedStep.tool.finished, true)
  assert.equal(finishedStep.tool.ok, true)
  assert.equal(finishedStep.tool.summary, '')
})

test('foldHistory keeps orphan results as finished unknown tools without invented arguments', () => {
  const history = foldHistory([
    { type: 'turn/start', data: { turn: 4 } },
    toolResult(4, 'missing-call', 'orphan output'),
  ], 20)
  const tool = history.turns[0]?.tools[0]
  assert.ok(tool)
  assert.equal(tool.name, 'unknown')
  assert.equal(tool.finished, true)
  assert.equal(tool.ok, true)
  assert.equal(tool.summary, 'orphan output')
  assert.equal(Object.hasOwn(tool, 'argumentsJson'), false)
  assert.deepEqual(history.turns[0]?.steps, [{ kind: 'tool', tool }])
})

test('foldHistory keeps legacy thinkingText, assistantText and tools compatible', () => {
  const history = foldHistory([
    { type: 'turn/start', data: { turn: 5 } },
    userMessage('legacy'),
    {
      type: 'assistant/message',
      data: {
        turn: 5,
        message: {
          content: [
            { type: 'reasoning', text: 'legacy thought' },
            { type: 'text', text: 'legacy answer' },
          ],
        },
      },
    },
    toolResult(5, 'legacy-call', 'legacy output'),
  ], 20)

  const turn = history.turns[0]
  assert.ok(turn)
  assert.equal(turn.userText, 'legacy')
  assert.equal(turn.thinkingText, 'legacy thought')
  assert.equal(turn.assistantText, 'legacy answer')
  assert.equal(turn.tools[0]?.summary, 'legacy output')
  assert.ok(turn.steps && turn.steps.length > 0)
})

function settledMessage(text: string) {
  return {
    type: 'user/message',
    data: {
      source: { kind: 'subagent-settled', form: 'notice', summary: 'notice', senderSessionId: 'child-1' },
      content: [{ type: 'text', text }],
    },
  }
}

test('foldHistory records subagent-settled notices inside their turn', () => {
  const history = foldHistory([
    { type: 'turn/start', data: { turn: 1 } },
    settledMessage('Background subagent calc finished. Its closing message:CHILD_DONE 4'),
    {
      type: 'assistant/message',
      data: { turn: 1, message: { content: [{ type: 'text', text: 'ack' }] } },
    },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ], 20)

  const turn = history.turns[0]
  assert.ok(turn)
  assert.deepEqual(turn.notices, ['Background subagent calc finished. Its closing message:CHILD_DONE 4'])
  assert.equal(turn.userText, '')
})

test('foldHistory attaches notices delivered before their turn to that turn', () => {
  const history = foldHistory([
    { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } },
    settledMessage('early notice'),
    { type: 'turn/start', data: { turn: 1 } },
    {
      type: 'assistant/message',
      data: { turn: 1, message: { content: [{ type: 'text', text: 'reply' }] } },
    },
  ], 20)

  const turn = history.turns.find((entry) => entry.turnId === '1')
  assert.ok(turn)
  assert.deepEqual(turn.notices, ['early notice'])
})

test('foldHistory ignores user prompts and other runtime sources for notices', () => {
  const history = foldHistory([
    { type: 'turn/start', data: { turn: 1 } },
    userMessage('real prompt'),
    {
      type: 'user/message',
      data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'context body' }] },
    },
  ], 20)

  const turn = history.turns[0]
  assert.ok(turn)
  assert.equal(turn.notices, undefined)
  assert.equal(turn.userText, 'real prompt')
})

test('foldHistory appends trailing notices without a turn to the latest turn', () => {
  const history = foldHistory([
    { type: 'turn/start', data: { turn: 1 } },
    userMessage('prompt'),
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    settledMessage('stranded notice'),
  ], 20)

  const turn = history.turns[0]
  assert.ok(turn)
  assert.deepEqual(turn.notices, ['stranded notice'])
})
