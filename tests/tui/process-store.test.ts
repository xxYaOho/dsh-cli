import assert from 'node:assert/strict'
import test from 'node:test'
import type { HistoryTurn } from '../../dist/protocol/types.js'
import {
  foldProcessStepsForDisplay,
  TurnProcessStore,
  type ProcessBlock,
  type ProcessPhaseBlock,
} from '../../dist/tui/process-store.js'

function readStarted(callId: string, path = `${callId}.ts`) {
  return { callId, name: 'read', argumentsJson: JSON.stringify({ path }) }
}

function readFinished(callId: string, ok = true, summary = 'ok') {
  return { callId, name: 'read', ok, summary, ...(ok ? {} : { error: summary }) }
}

function firstPhase(blocks: readonly ProcessBlock[]): ProcessPhaseBlock {
  const block = blocks[0]
  assert.equal(block?.kind, 'phase')
  assert.equal(blocks.length, 1)
  return block as ProcessPhaseBlock
}

test('phase aggregation folds thinking and successful work until the assistant barrier while preserving detailed steps', () => {
  let now = 1000
  const store = new TurnProcessStore({ now: () => now })
  store.startTurn('turn-1', 'inspect')

  store.appendThinkingDelta('first thought ')
  store.appendThinkingDelta('continued')
  now = 1200
  assert.deepEqual(store.recordToolStarted(readStarted('read-a')), [])
  now = 1250
  assert.deepEqual(store.recordToolFinished(readFinished('read-a')), [])
  store.recordToolStarted(readStarted('read-b'))
  store.recordToolFinished(readFinished('read-b'))
  store.appendThinkingDelta('second thought')
  now = 1400
  store.recordToolStarted({
    callId: 'bash-1',
    name: 'bash',
    argumentsJson: '{"command":"pnpm test"}',
  })
  now = 1500
  store.recordToolFinished({ callId: 'bash-1', name: 'bash', ok: true, summary: 'ok output' })
  store.recordToolStarted({
    callId: 'skill-1',
    name: 'skill',
    argumentsJson: '{"name":"yes-wiki"}',
  })
  store.recordToolFinished({ callId: 'skill-1', name: 'skill', ok: true, summary: 'loaded' })
  store.recordToolFinished({
    callId: 'search-1',
    name: 'web_search',
    ok: true,
    summary: 'results',
  })
  store.recordToolStarted({
    callId: 'edit-1',
    name: 'edit',
    argumentsJson: '{"path":"src/a.ts"}',
  })
  store.recordToolFinished({
    callId: 'edit-1',
    name: 'edit',
    ok: true,
    summary: 'edited',
    diffs: [{ path: 'src/a.ts', oldText: 'a', newText: 'b' }],
  })
  store.recordToolStarted(readStarted('read-fail'))
  store.recordToolFinished(readFinished('read-fail', false, 'permission denied'))

  now = 2000
  const blocks = store.appendAssistantDelta('answer')
  const phase = firstPhase(blocks)
  assert.equal(phase.durationMs, 1000)
  assert.equal(phase.hadThinking, true)
  assert.deepEqual(phase.counts, { commands: 1, reads: 2, searches: 1, skills: 1, tools: 0 })
  assert.deepEqual(phase.edits.map((tool) => tool.callId), ['edit-1'])
  assert.deepEqual(phase.failures.map((tool) => tool.callId), ['read-fail'])
  assert.equal(phase.failures[0]?.error, 'permission denied')
  assert.deepEqual(store.appendAssistantDelta(' continued'), [])
  assert.deepEqual(store.finishTurn(), [])

  const steps = store.turns[0]?.steps ?? []
  assert.deepEqual(steps.map((step) => step.kind), [
    'thinking',
    'tool',
    'tool',
    'thinking',
    'tool',
    'tool',
    'tool',
    'tool',
    'tool',
    'assistant',
  ])
  assert.equal(steps[0]?.kind === 'thinking' ? steps[0].text : '', 'first thought continued')
  assert.equal(steps[1]?.kind === 'tool' ? steps[1].tool.argumentsJson : '', '{"path":"read-a.ts"}')
  assert.equal(steps[5]?.kind === 'tool' ? steps[5].tool.argumentsJson : '', '{"name":"yes-wiki"}')
  const lastStep = steps[steps.length - 1]
  assert.equal(
    lastStep?.kind === 'assistant' ? lastStep.text : '',
    'answer continued',
  )
})

test('thinking-only phases stay minimal and assistant deltas only flush once', () => {
  let now = 500
  const store = new TurnProcessStore({ now: () => now })
  store.startTurn('turn-2')
  store.appendThinkingDelta('only thinking')
  now = 750
  const blocks = store.finishTurn()
  const phase = firstPhase(blocks)
  assert.equal(phase.hadThinking, true)
  assert.deepEqual(phase.counts, { commands: 0, reads: 0, searches: 0, skills: 0, tools: 0 })
  assert.equal(phase.durationMs, 250)
  assert.deepEqual(phase.edits, [])
  assert.deepEqual(phase.failures, [])
  assert.deepEqual(store.turns[0]?.steps.map((step) => step.kind), ['thinking'])

  const second = new TurnProcessStore({ now: () => now })
  second.startTurn('turn-2b')
  second.appendThinkingDelta('before answer')
  now = 1000
  assert.equal(firstPhase(second.appendAssistantDelta('answer')).hadThinking, true)
  assert.deepEqual(second.appendAssistantDelta(' more'), [])
  assert.deepEqual(second.finishTurn(), [])
})

test('phase buffers keep edits, failures and unfinished tools as high-signal items without double flushing', () => {
  const store = new TurnProcessStore()
  store.startTurn('turn-3')
  store.recordToolStarted(readStarted('read-ok'))
  store.recordToolFinished(readFinished('read-ok'))
  store.recordToolStarted(readStarted('read-fail'))
  store.recordToolFinished(readFinished('read-fail', false, 'permission denied'))
  store.recordToolStarted({ callId: 'edit-1', name: 'edit', argumentsJson: '{"path":"a.ts"}' })
  store.recordToolFinished({
    callId: 'edit-1',
    name: 'edit',
    ok: true,
    summary: 'edited',
    diffs: [
      { path: 'a.ts', oldText: 'a', newText: 'b' },
      { path: 'b.ts', oldText: 'x', newText: 'y' },
    ],
  })
  store.recordToolStarted({ callId: 'edit-nodiff', name: 'edit', argumentsJson: '{"path":"c.ts"}' })
  store.recordToolFinished({ callId: 'edit-nodiff', name: 'edit', ok: true, summary: 'no change' })
  store.recordToolStarted({ callId: 'bash-ok', name: 'bash', argumentsJson: '{"command":"true"}' })
  store.recordToolFinished({ callId: 'bash-ok', name: 'bash', ok: true, summary: 'ok' })
  store.recordToolStarted({ callId: 'skill-ok', name: 'skill', argumentsJson: '{"skill":"yes-wiki"}' })
  store.recordToolFinished({ callId: 'skill-ok', name: 'skill', ok: true, summary: 'ok' })
  store.recordToolStarted({ callId: 'pending', name: 'bash', argumentsJson: '{"command":"sleep 10"}' })

  const phase = firstPhase(store.flushAllPending())
  assert.deepEqual(phase.counts, { commands: 1, reads: 1, searches: 0, skills: 1, tools: 1 })
  assert.equal(phase.edits[0]?.diffs?.length, 2)
  assert.deepEqual(phase.failures.map((tool) => tool.callId), ['read-fail', 'pending'])
  assert.equal(phase.failures[1]?.finished, false)
  assert.deepEqual(store.flushAllPending(), [])
  assert.deepEqual(store.finishTurn('cancelled'), [])
  assert.equal(store.turns[0]?.status, 'cancelled')
  assert.equal(store.turns[0]?.steps.filter((step) => step.kind === 'tool').length, 7)
})

test('assistant output closes a phase and subsequent work starts a new one', () => {
  let now = 100
  const store = new TurnProcessStore({ now: () => now })
  store.startTurn('turn-4')
  store.recordToolStarted(readStarted('read-a'))
  store.recordToolFinished(readFinished('read-a'))
  now = 200
  const first = firstPhase(store.appendAssistantDelta('middle'))
  assert.equal(first.counts.reads, 1)
  assert.equal(first.durationMs, 100)

  now = 250
  store.recordToolStarted({ callId: 'bash-a', name: 'bash', argumentsJson: '{"command":"ls"}' })
  now = 400
  store.recordToolFinished({ callId: 'bash-a', name: 'bash', ok: true, summary: 'ok' })
  const second = firstPhase(store.appendAssistantDelta('final'))
  assert.equal(second.counts.commands, 1)
  assert.equal(second.durationMs, 150)
  assert.deepEqual(store.finishTurn(), [])
  assert.deepEqual(store.turns[0]?.steps.map((step) => step.kind), ['tool', 'assistant', 'tool', 'assistant'])
})

test('phase barriers flush completed work without swallowing active tools at turn end', () => {
  const store = new TurnProcessStore()
  store.startTurn('turn-5')
  store.recordToolStarted(readStarted('read-a'))
  store.recordToolFinished(readFinished('read-a'))
  store.recordToolStarted(readStarted('read-b'))

  const atApproval = firstPhase(store.flushPhase())
  assert.equal(atApproval.counts.reads, 1)
  assert.deepEqual(atApproval.failures, [])
  assert.deepEqual(store.flushPhase(), [])

  const atEnd = firstPhase(store.finishTurn('cancelled'))
  assert.deepEqual(atEnd.failures.map((tool) => tool.callId), ['read-b'])
  assert.equal(atEnd.failures[0]?.finished, false)
  assert.equal(store.turns[0]?.steps.filter((step) => step.kind === 'tool').length, 2)
})

test('duplicate tool results are ignored and time never becomes negative', () => {
  let now = 200
  const store = new TurnProcessStore({ now: () => now })
  store.startTurn('turn-6')
  store.recordToolStarted({ callId: 'bash-1', name: 'bash', argumentsJson: '{"command":"true"}' })
  now = 150
  store.recordToolFinished({ callId: 'bash-1', name: 'bash', ok: true, summary: 'ok' })
  assert.deepEqual(store.recordToolFinished({ callId: 'bash-1', name: 'bash', ok: true, summary: 'duplicate' }), [])

  const step = store.turns[0]?.steps.find((candidate) => candidate.kind === 'tool')
  assert.equal(step?.kind === 'tool' ? step.tool.summary : '', 'ok')
  assert.equal(step?.kind === 'tool' ? step.durationMs : -1, 0)

  now = 120
  assert.equal(firstPhase(store.finishTurn()).durationMs, 0)
  assert.equal(store.turns[0]?.endedAt, 200)
})

test('tool deltas are retained when the full started arguments are empty', () => {
  const store = new TurnProcessStore()
  store.startTurn('turn-7')
  store.recordToolDelta('call-a', 'skill', '{"name":"')
  store.recordToolDelta('call-a', undefined, 'yes-wiki"}')
  store.recordToolStarted({ callId: 'call-a', name: 'skill', argumentsJson: '' })
  store.recordToolFinished({ callId: 'call-a', name: 'skill', ok: true, summary: 'loaded' })
  const phase = firstPhase(store.finishTurn())
  assert.equal(phase.counts.skills, 1)
  const step = store.turns[0]?.steps[0]
  assert.equal(step?.kind === 'tool' ? step.tool.argumentsJson : '', '{"name":"yes-wiki"}')
})

test('history phases fold the same way while importResumeHistory keeps every detailed step', () => {
  const store = new TurnProcessStore()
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
        { kind: 'thinking', text: 'first thought' },
        {
          kind: 'tool',
          tool: {
            callId: 'read-1',
            name: 'read',
            argumentsJson: '{"path":"a.ts"}',
            ok: true,
            summary: 'file',
          },
        },
        {
          kind: 'tool',
          tool: {
            callId: 'bash-1',
            name: 'bash',
            argumentsJson: '{"command":"pnpm test"}',
            ok: true,
            summary: 'ok stdout',
          },
        },
        { kind: 'assistant', text: 'step answer' },
        { kind: 'thinking', text: 'second thought' },
        {
          kind: 'tool',
          tool: {
            callId: 'bash-fail',
            name: 'bash',
            argumentsJson: '{"command":"false"}',
            ok: false,
            summary: 'command failed',
            error: 'exit 1',
          },
        },
        { kind: 'assistant', text: 'final answer' },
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
  assert.deepEqual(store.turns[0]?.steps.map((step) => step.kind), [
    'thinking',
    'tool',
    'tool',
    'assistant',
    'thinking',
    'tool',
    'assistant',
  ])
  const firstDisplay = foldProcessStepsForDisplay(store.turns[0]?.steps ?? [])
  assert.deepEqual(firstDisplay.map((block) => block.kind), ['phase', 'assistant', 'phase', 'assistant'])
  const phaseOne = firstDisplay[0]
  assert.equal(phaseOne?.kind === 'phase' ? phaseOne.counts.reads : -1, 1)
  assert.equal(phaseOne?.kind === 'phase' ? phaseOne.counts.commands : -1, 1)
  assert.equal(phaseOne?.kind === 'phase' ? phaseOne.durationMs : 1, undefined)
  const phaseTwo = firstDisplay[2]
  assert.equal(phaseTwo?.kind === 'phase' ? phaseTwo.failures[0]?.callId : '', 'bash-fail')
  assert.equal(phaseTwo?.kind === 'phase' ? phaseTwo.failures[0]?.error : '', 'exit 1')

  assert.deepEqual(store.turns[1]?.steps.map((step) => step.kind), ['thinking', 'tool', 'assistant'])
  assert.equal(store.turns[1]?.steps[1]?.kind === 'tool' ? store.turns[1].steps[1].tool.finished : undefined, true)

  store.clear()
  assert.equal(store.turns.length, 0)
})

test('discardCurrentAttemptSegment keeps committed steps and earlier turns while resetting attempt buffers', () => {
  let now = 1000
  const store = new TurnProcessStore({ now: () => now })
  store.startTurn('turn-prev')
  store.appendAssistantDelta('PREV_ANSWER')
  assert.deepEqual(store.finishTurn(), [])

  store.startTurn('turn-discard', 'ask')
  store.recordToolStarted(readStarted('read-a'))
  now = 1050
  store.recordToolFinished(readFinished('read-a'))
  now = 1100
  store.appendThinkingDelta('OBSOLETE_THOUGHT')
  store.recordToolDelta('pending-call', 'bash', '{"command":"stale"')
  now = 1200
  const flushed = firstPhase(store.appendAssistantDelta('OBSOLETE_ANSWER'))
  assert.equal(flushed.counts.reads, 1)
  assert.equal(flushed.hadThinking, true)
  assert.deepEqual(store.turns[1]?.steps.map((step) => step.kind), ['tool', 'thinking', 'assistant'])

  assert.deepEqual(store.discardCurrentAttemptSegment(), [])
  const discardSteps = store.turns[1]?.steps ?? []
  assert.deepEqual(discardSteps.map((step) => step.kind), ['tool'])
  assert.equal(discardSteps[0]?.kind === 'tool' ? discardSteps[0].tool.callId : '', 'read-a')
  assert.equal(store.turns[1]?.status, 'running')
  assert.equal(store.turns[1]?.endedAt, undefined)
  assert.equal(store.turns[1]?.userText, 'ask')
  assert.deepEqual(store.flushPhase(), [], 'phase accumulator is reset and thinking buffer is discarded')

  store.recordToolStarted({ callId: 'pending-call', name: 'bash', argumentsJson: '' })
  const startedFromClearedDelta = store.turns[1]?.steps.at(-1)
  assert.equal(
    startedFromClearedDelta?.kind === 'tool' ? startedFromClearedDelta.tool.argumentsJson : 'missing',
    '',
    'unstarted tool delta residue must not be reused after discard',
  )

  now = 1300
  assert.deepEqual(store.appendAssistantDelta('NEW_ANSWER'), [])
  assert.deepEqual(store.turns[1]?.steps.map((step) => step.kind), ['tool', 'tool', 'assistant'])
  const lastStep = store.turns[1]?.steps.at(-1)
  assert.equal(lastStep?.kind === 'assistant' ? lastStep.text : '', 'NEW_ANSWER')
  const ending = store.finishTurn()
  assert.equal(firstPhase(ending).failures[0]?.callId, 'pending-call')
  assert.equal(store.turns[1]?.status, 'completed')

  const previous = store.turns[0]
  assert.equal(previous?.status, 'completed')
  assert.deepEqual(previous?.steps.map((step) => step.kind), ['assistant'])
  assert.equal(previous?.steps[0]?.kind === 'assistant' ? previous.steps[0].text : '', 'PREV_ANSWER')
})

test('discardCurrentAttemptSegment removes every assistant and thinking step when no tool exists', () => {
  let now = 500
  const store = new TurnProcessStore({ now: () => now })
  store.startTurn('turn-no-tool')
  store.appendThinkingDelta('ONLY_THOUGHT')
  now = 550
  firstPhase(store.appendAssistantDelta('ONLY_ANSWER'))
  store.appendThinkingDelta('UNCOMMITTED_BUFFER')
  assert.deepEqual(store.turns[0]?.steps.map((step) => step.kind), ['thinking', 'assistant'])

  assert.deepEqual(store.discardCurrentAttemptSegment(), [])
  assert.equal(store.turns[0]?.steps.length, 0)
  assert.equal(store.turns[0]?.status, 'running')
  assert.deepEqual(store.appendAssistantDelta('FRESH_ANSWER'), [])
  assert.deepEqual(store.turns[0]?.steps.map((step) => step.kind), ['assistant'])
  const fresh = store.turns[0]?.steps[0]
  assert.equal(fresh?.kind === 'assistant' ? fresh.text : '', 'FRESH_ANSWER')
})

test('discardCurrentAttemptSegment returns committed phase work and preserves started tools', () => {
  let now = 1000
  const store = new TurnProcessStore({ now: () => now })
  store.startTurn('turn-started')
  store.recordToolStarted(readStarted('done-read'))
  now = 1050
  store.recordToolFinished(readFinished('done-read'))
  now = 1100
  store.recordToolStarted(readStarted('live-read'))
  store.appendThinkingDelta('OBSOLETE_THOUGHT')
  now = 1200

  const committed = store.discardCurrentAttemptSegment()
  const phase = firstPhase(committed)
  assert.equal(phase.counts.reads, 1)
  assert.equal(store.turns[0]?.steps.length, 2)
  assert.deepEqual(store.turns[0]?.steps.map((step) => step.kind), ['tool', 'tool'])
  assert.equal(store.turns[0]?.status, 'running')

  now = 1300
  assert.deepEqual(store.recordToolFinished(readFinished('live-read')), [])
  const liveStep = store.turns[0]?.steps[1]
  assert.equal(liveStep?.kind === 'tool' ? liveStep.tool.finished : false, true)
  assert.equal(liveStep?.kind === 'tool' ? liveStep.durationMs : -1, 200)
  const tail = firstPhase(store.finishTurn())
  assert.equal(tail.counts.reads, 1)
})
