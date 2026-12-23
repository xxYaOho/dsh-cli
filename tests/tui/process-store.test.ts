import assert from 'node:assert/strict'
import test from 'node:test'
import type { HistoryTurn } from '../../dist/protocol/types.js'
import { TurnProcessStore } from '../../dist/tui/process-store.js'

function readStarted(callId: string, path = `${callId}.ts`) {
  return { callId, name: 'read', argumentsJson: JSON.stringify({ path }) }
}

function readFinished(callId: string, ok = true, summary = 'ok') {
  return { callId, name: 'read', ok, summary, ...(ok ? {} : { error: summary }) }
}

function blockKinds(blocks: ReturnType<TurnProcessStore['flushAllPending']>): string[] {
  return blocks.map((block) => block.kind)
}

test('thinking and successful read-only tools flush at their barriers with deterministic timing', () => {
  let now = 100
  const store = new TurnProcessStore({ now: () => now })
  store.startTurn('turn-1', 'inspect')

  store.appendThinkingDelta('# inspect\n')
  now = 130
  const first = store.recordToolStarted(readStarted('read-a'))
  assert.deepEqual(first, [{ kind: 'thinking', text: '# inspect\n', durationMs: 30 }])

  now = 145
  assert.deepEqual(store.recordToolFinished(readFinished('read-a')), [])
  now = 150
  const flushed = store.flushExploreGroup()
  assert.equal(flushed.length, 1)
  assert.equal(flushed[0]?.kind, 'explore')
  const tool = flushed[0]?.kind === 'explore' ? flushed[0].tools[0] : undefined
  assert.equal(tool?.argumentsJson, '{"path":"read-a.ts"}')
  assert.equal(tool?.finished, true)
  assert.equal(tool?.ok, true)

  const step = store.turns[0]?.steps.find((candidate) => candidate.kind === 'tool')
  assert.equal(step?.kind === 'tool' ? step.durationMs : -1, 15)
})

test('only ok read-only tools enter pendingExplore; failed read flushes prior success before reporting itself', () => {
  const store = new TurnProcessStore()
  store.startTurn('turn-2')

  store.recordToolStarted(readStarted('read-a'))
  assert.deepEqual(store.recordToolFinished(readFinished('read-a')), [])
  store.recordToolStarted(readStarted('read-b'))

  const failed = store.recordToolFinished(readFinished('read-b', false, 'permission denied'))
  assert.deepEqual(blockKinds(failed), ['explore', 'tool'])
  const explored = failed[0]?.kind === 'explore' ? failed[0].tools : []
  assert.deepEqual(explored.map((tool) => tool.callId), ['read-a'])
  const error = failed[1]?.kind === 'tool' ? failed[1].tool : undefined
  assert.equal(error?.callId, 'read-b')
  assert.equal(error?.ok, false)
  assert.equal(error?.error, 'permission denied')

  assert.deepEqual(store.flushExploreGroup(), [])
  const webResult = store.recordToolFinished({
    callId: 'search-ok',
    name: 'web_search',
    ok: true,
    summary: 'results',
  })
  assert.deepEqual(blockKinds(webResult), ['tool'])
  assert.equal(webResult[0]?.kind === 'tool' ? webResult[0].tool.callId : undefined, 'search-ok')
})

test('a non-read tool flushes only completed parallel reads and keeps unfinished reads active', () => {
  const store = new TurnProcessStore()
  store.startTurn('turn-3')
  store.recordToolStarted(readStarted('read-a'))
  store.recordToolStarted(readStarted('read-b'))
  assert.deepEqual(store.recordToolFinished(readFinished('read-a')), [])

  const barrier = store.recordToolStarted({
    callId: 'edit-1',
    name: 'edit',
    argumentsJson: '{"path":"app.ts"}',
  })
  assert.deepEqual(blockKinds(barrier), ['explore'])
  assert.deepEqual(
    barrier[0]?.kind === 'explore' ? barrier[0].tools.map((tool) => tool.callId) : [],
    ['read-a'],
  )

  const edited = store.recordToolFinished({
    callId: 'edit-1',
    name: 'edit',
    ok: true,
    summary: 'edited',
    diffs: [{ path: 'app.ts', oldText: 'old', newText: 'new' }],
  })
  assert.deepEqual(blockKinds(edited), ['edited'])

  assert.deepEqual(store.recordToolFinished(readFinished('read-b')), [])
  const assistantBarrier = store.appendAssistantDelta('answer')
  assert.deepEqual(blockKinds(assistantBarrier), ['explore'])
  assert.deepEqual(
    assistantBarrier[0]?.kind === 'explore' ? assistantBarrier[0].tools.map((tool) => tool.callId) : [],
    ['read-b'],
  )
})

test('alternating segments flush in event order', () => {
  const store = new TurnProcessStore()
  store.startTurn('turn-4')
  const outputs: string[] = []
  store.appendThinkingDelta('first thought')
  outputs.push(...blockKinds(store.recordToolStarted(readStarted('read-a'))))
  store.recordToolFinished(readFinished('read-a'))
  outputs.push(...blockKinds(store.appendThinkingDelta('second thought')))
  outputs.push(...blockKinds(store.recordToolStarted({ callId: 'edit-1', name: 'edit', argumentsJson: '{}' })))
  outputs.push(...blockKinds(store.recordToolFinished({
    callId: 'edit-1',
    name: 'edit',
    ok: true,
    summary: 'edited',
    diffs: [{ path: 'a.ts', oldText: 'a', newText: 'b' }],
  })))
  store.appendAssistantDelta('final answer')
  store.appendAssistantDelta(' continued')

  assert.deepEqual(outputs, ['thinking', 'explore', 'thinking', 'edited'])
  assert.deepEqual(store.turns[0]?.steps.map((step) => step.kind), [
    'thinking',
    'tool',
    'thinking',
    'tool',
    'assistant',
  ])
  const assistant = store.turns[0]?.steps.at(-1)
  assert.equal(assistant?.kind === 'assistant' ? assistant.text : '', 'final answer continued')
})

test('a read completed during a write flushes before the write result in completion order', () => {
  const store = new TurnProcessStore()
  store.startTurn('turn-4b')
  store.recordToolStarted(readStarted('read-a'))
  store.recordToolStarted(readStarted('read-b'))
  store.recordToolFinished(readFinished('read-a'))
  assert.deepEqual(blockKinds(store.recordToolStarted({ callId: 'edit-1', name: 'edit', argumentsJson: '{}' })), ['explore'])

  assert.deepEqual(store.recordToolFinished(readFinished('read-b')), [])
  const blocks = store.recordToolFinished({
    callId: 'edit-1',
    name: 'edit',
    ok: true,
    summary: 'edited',
    diffs: [{ path: 'a.ts', oldText: 'a', newText: 'b' }],
  })
  assert.deepEqual(blockKinds(blocks), ['explore', 'edited'])
  assert.equal(blocks[0]?.kind === 'explore' ? blocks[0].tools[0]?.callId : undefined, 'read-b')
})

test('flushAllPending and finishTurn close active work once without losing unfinished tools', () => {
  const store = new TurnProcessStore()
  store.startTurn('turn-5')
  store.recordToolStarted(readStarted('read-a'))
  store.recordToolStarted(readStarted('read-b'))
  store.recordToolFinished(readFinished('read-a'))

  const blocks = store.flushAllPending()
  assert.deepEqual(blockKinds(blocks), ['explore', 'tool'])
  assert.deepEqual(blocks[0]?.kind === 'explore' ? blocks[0].tools.map((tool) => tool.callId) : [], ['read-a'])
  const unfinished = blocks[1]?.kind === 'tool' ? blocks[1].tool : undefined
  assert.equal(unfinished?.callId, 'read-b')
  assert.equal(unfinished?.finished, false)

  assert.deepEqual(store.finishTurn('cancelled'), [])
  assert.deepEqual(store.finishTurn('error'), [])
  assert.equal(store.turns[0]?.status, 'cancelled')
  assert.equal(store.turns[0]?.steps.filter((step) => step.kind === 'tool').length, 2)
})

test('duplicate tool results are ignored and time never becomes negative', () => {
  let now = 200
  const store = new TurnProcessStore({ now: () => now })
  store.startTurn('turn-6')
  store.recordToolStarted({ callId: 'bash-1', name: 'bash', argumentsJson: '{"command":"true"}' })
  now = 150
  const first = store.recordToolFinished({ callId: 'bash-1', name: 'bash', ok: true, summary: 'ok' })
  assert.deepEqual(blockKinds(first), ['tool'])
  assert.deepEqual(store.recordToolFinished({ callId: 'bash-1', name: 'bash', ok: true, summary: 'duplicate' }), [])

  const step = store.turns[0]?.steps.find((candidate) => candidate.kind === 'tool')
  assert.equal(step?.kind === 'tool' ? step.tool.summary : '', 'ok')
  assert.equal(step?.kind === 'tool' ? step.durationMs : -1, 0)

  now = 120
  assert.deepEqual(store.finishTurn(), [])
  assert.equal(store.turns[0]?.endedAt, 200)
})

test('tool deltas are retained when the full started arguments are empty', () => {
  const store = new TurnProcessStore()
  store.startTurn('turn-7')
  store.recordToolDelta('call-a', 'read', '{"path":"')
  store.recordToolDelta('call-a', undefined, 'src/a.ts"}')
  store.recordToolStarted({ callId: 'call-a', name: 'read', argumentsJson: '' })
  store.recordToolFinished(readFinished('call-a'))
  const block = store.flushExploreGroup()[0]
  assert.equal(block?.kind === 'explore' ? block.tools[0]?.argumentsJson : undefined, '{"path":"src/a.ts"}')
})

test('importResumeHistory replaces prior state, prefers steps and degrades to legacy fields', () => {
  let now = 300
  const store = new TurnProcessStore({ now: () => now })
  store.startTurn('live-turn')
  store.appendAssistantDelta('stale')

  const history: HistoryTurn[] = [
    {
      turnId: 'history-1',
      userText: 'first',
      thinkingText: 'legacy value must not win',
      assistantText: 'legacy answer',
      tools: [],
      steps: [
        { kind: 'thinking', text: 'step thought' },
        {
          kind: 'tool',
          tool: {
            callId: 'call-a',
            name: 'bash',
            argumentsJson: '{"command":"sleep 10"}',
            finished: false,
            ok: false,
            summary: '',
          },
        },
        { kind: 'assistant', text: 'step answer' },
      ],
    },
    {
      turnId: 'history-2',
      userText: 'second',
      thinkingText: 'legacy thought',
      assistantText: 'legacy answer 2',
      tools: [{ callId: 'call-b', name: 'read', ok: true, summary: 'file' }],
    },
  ]
  store.importResumeHistory(history)

  assert.deepEqual(store.turns.map((turn) => turn.turnId), ['history-1', 'history-2'])
  assert.deepEqual(store.turns[0]?.steps.map((step) => step.kind), ['thinking', 'tool', 'assistant'])
  const resumedTool = store.turns[0]?.steps[1]
  assert.equal(resumedTool?.kind === 'tool' ? resumedTool.tool.argumentsJson : undefined, '{"command":"sleep 10"}')
  assert.equal(resumedTool?.kind === 'tool' ? resumedTool.tool.finished : undefined, false)

  assert.deepEqual(store.turns[1]?.steps.map((step) => step.kind), ['thinking', 'tool', 'assistant'])
  const legacyTool = store.turns[1]?.steps[1]
  assert.equal(legacyTool?.kind === 'tool' ? legacyTool.tool.finished : undefined, true)

  store.clear()
  assert.equal(store.turns.length, 0)
  now += 1
})
