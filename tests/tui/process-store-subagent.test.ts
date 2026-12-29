import assert from 'node:assert/strict'
import test from 'node:test'
import type { HistoryTurn } from '../../dist/protocol/types.js'
import {
  TurnProcessStore,
  subagentStatusLabel,
  type ProcessToolStep,
} from '../../dist/tui/process-store.js'
import {
  buildProcessTreeNodes,
  processTreeNodeTitle,
  type ProcessTreeNode,
} from '../../dist/tui/process-tree-model.js'

function delegationStarted(callId: string, name = 'calc') {
  return {
    callId,
    name: 'subagent',
    argumentsJson: JSON.stringify({ name, description: 'd', prompt: 'p' }),
  }
}

function delegationFinished(callId: string) {
  return { callId, name: 'subagent', ok: true, summary: 'started subagent calc' }
}

function findSubagentNode(nodes: readonly ProcessTreeNode[]): ProcessTreeNode | undefined {
  return nodes.find((entry) => entry.kind === 'subagent')
}

test('delegation step gains a subagent record bound by parentCallId and appears in the tree', () => {
  const store = new TurnProcessStore()
  store.startTurn('1', 'delegate the math')
  store.recordToolStarted(delegationStarted('call-a'))
  store.recordSubagentStarted({ agentSessionId: 'child-1', parentCallId: 'call-a', name: 'calc', label: 'd', depth: 1 })

  const turn = store.turns[0]
  const toolStep = turn?.steps.find((step): step is ProcessToolStep => step.kind === 'tool')
  assert.ok(toolStep)
  assert.equal(toolStep.subagent?.name, 'calc')
  assert.equal(toolStep.subagent?.status, 'running')

  const nodes = buildProcessTreeNodes(store.turns)
  const node = findSubagentNode(nodes)
  assert.ok(node)
  assert.equal(node.id, '0:1:0:subagent')
  assert.equal(node.turnIndex, 0)
  assert.equal(node.stepIndex, 0)
  assert.equal(processTreeNodeTitle(node), 'Subagent calc · running')
})

test('recordSubagentStarted persists the delegation mode without changing the title', () => {
  const store = new TurnProcessStore()
  store.startTurn('1', 'delegate')
  store.recordToolStarted(delegationStarted('call-a'))
  store.recordSubagentStarted({
    agentSessionId: 'child-1',
    parentCallId: 'call-a',
    name: 'calc',
    depth: 1,
    mode: 'continuable',
  })

  const toolStep = store.turns[0]?.steps.find((step): step is ProcessToolStep => step.kind === 'tool')
  assert.equal(toolStep?.subagent?.mode, 'continuable')
  const node = findSubagentNode(buildProcessTreeNodes(store.turns))
  assert.ok(node)
  assert.equal(processTreeNodeTitle(node), 'Subagent calc · running')
})

test('child text, tools and completion stream into the record and update the tree title', () => {
  const store = new TurnProcessStore()
  store.startTurn('1', 'delegate')
  store.recordToolStarted(delegationStarted('call-a'))
  store.recordSubagentStarted({ agentSessionId: 'child-1', parentCallId: 'call-a', name: 'calc', depth: 1 })

  store.recordSubagentText('child-1', 'thinking', ' reasoning here')
  store.recordSubagentText('child-1', 'assistant', 'computing')
  store.recordSubagentText('child-1', 'assistant', ' 2+2')
  store.recordSubagentToolStarted({ agentSessionId: 'child-1', callId: 'ct-1', name: 'read', argumentsJson: '{"path":"a.ts"}' })
  store.recordSubagentToolFinished({ agentSessionId: 'child-1', callId: 'ct-1', name: 'read', ok: true, summary: 'file text' })
  store.recordSubagentFinished('child-1', { closingText: 'CHILD_DONE 4', stopReason: 'completed' })

  const toolStep = store.turns[0]?.steps.find((step): step is ProcessToolStep => step.kind === 'tool')
  const activity = toolStep?.subagent
  assert.ok(activity)
  assert.equal(activity.text, 'computing 2+2')
  assert.equal(activity.thinking, ' reasoning here')
  assert.equal(activity.status, 'completed')
  assert.equal(activity.closingText, 'CHILD_DONE 4')
  assert.deepEqual(activity.tools.map((tool) => [tool.name, tool.finished, tool.ok, tool.summary]), [
    ['read', true, true, 'file text'],
  ])

  const node = findSubagentNode(buildProcessTreeNodes(store.turns))
  assert.ok(node)
  assert.equal(processTreeNodeTitle(node), 'Subagent calc · done')

  store.recordSubagentFinished('child-1', { stopReason: 'aborted' })
  assert.equal(toolStep?.subagent?.status, 'completed')
  assert.equal(toolStep?.subagent?.stopReason, 'completed')
})

test('stopReason maps to cancelled and error statuses', () => {
  const store = new TurnProcessStore()
  store.startTurn('1', 'delegate')
  store.recordToolStarted(delegationStarted('call-a'))
  store.recordSubagentStarted({ agentSessionId: 'child-1', parentCallId: 'call-a', name: 'calc', depth: 1 })
  store.recordSubagentFinished('child-1', { stopReason: 'aborted' })
  const toolStep = store.turns[0]?.steps.find((step): step is ProcessToolStep => step.kind === 'tool')
  assert.equal(toolStep?.subagent?.status, 'cancelled')

  const store2 = new TurnProcessStore()
  store2.startTurn('1', 'delegate')
  store2.recordToolStarted(delegationStarted('call-a'))
  store2.recordSubagentStarted({ agentSessionId: 'child-2', parentCallId: 'call-a', name: 'calc', depth: 1 })
  store2.recordSubagentFinished('child-2', { stopReason: 'error' })
  const step2 = (store2.turns[0]?.steps ?? []).find((entry): entry is ProcessToolStep => entry.kind === 'tool')
  assert.equal(step2?.subagent?.status, 'error')
})

test('unbound child events bind to the latest open delegation call', () => {
  const store = new TurnProcessStore()
  store.startTurn('1', 'two delegations')
  store.recordToolStarted(delegationStarted('call-a', 'one'))
  store.recordSubagentStarted({ agentSessionId: 'child-1', name: 'one', depth: 1 })
  store.recordToolStarted(delegationStarted('call-b', 'two'))
  store.recordSubagentStarted({ agentSessionId: 'child-2', name: 'two', depth: 1 })
  store.recordSubagentText('child-2', 'assistant', 'second child output')

  const steps = store.turns[0]?.steps.filter((step): step is ProcessToolStep => step.kind === 'tool') ?? []
  assert.equal(steps[0]?.subagent?.agentSessionId, 'child-1')
  assert.equal(steps[1]?.subagent?.agentSessionId, 'child-2')
  assert.equal(steps[1]?.subagent?.text, 'second child output')
  assert.equal(steps[0]?.subagent?.text, '')
})

test('events without any delegation step are dropped and do not create nodes', () => {
  const store = new TurnProcessStore()
  store.startTurn('1', 'no delegation here')
  store.recordSubagentStarted({ agentSessionId: 'child-1', name: 'calc', depth: 1 })
  store.recordSubagentText('child-1', 'assistant', 'text')
  store.recordSubagentToolStarted({ agentSessionId: 'child-1', callId: 'ct', name: 'read', argumentsJson: '{}' })

  assert.equal(findSubagentNode(buildProcessTreeNodes(store.turns)), undefined)
  assert.deepEqual(store.turns[0]?.steps, [])
})

test('turn notices attach to their turn and survive resume import', () => {
  const store = new TurnProcessStore()
  store.startTurn('7', 'prompt')
  store.recordTurnNotice('7', 'Background subagent calc finished.')
  assert.deepEqual(store.turns[0]?.notices, ['Background subagent calc finished.'])

  store.recordTurnNotice('missing-turn', 'dropped')
  assert.deepEqual(store.turns[0]?.notices, ['Background subagent calc finished.'])

  const history: HistoryTurn[] = [
    {
      turnId: '9',
      userText: '',
      assistantText: '',
      tools: [],
      notices: ['Its closing message:CHILD_DONE 4'],
    },
  ]
  store.importResumeHistory(history)
  assert.deepEqual(store.turns[0]?.notices, ['Its closing message:CHILD_DONE 4'])
})

test('turns without subagent events build the exact same nodes as before', () => {
  const store = new TurnProcessStore()
  store.startTurn('1', 'plain turn')
  store.recordToolStarted({ callId: 'c1', name: 'read', argumentsJson: '{"path":"a.ts"}' })
  store.recordToolFinished({ callId: 'c1', name: 'read', ok: true, summary: 'file text' })
  store.appendAssistantDelta('plain answer')
  store.finishTurn('completed')

  const nodes = buildProcessTreeNodes(store.turns)
  assert.deepEqual(
    nodes.map((node) => [node.kind, node.tool?.name, node.assistantText]),
    [
      ['tool', 'read', undefined],
      ['assistant', undefined, 'plain answer'],
    ],
  )
})

test('clear and importResumeHistory reset subagent bindings', () => {
  const store = new TurnProcessStore()
  store.startTurn('1', 'delegate')
  store.recordToolStarted(delegationStarted('call-a'))
  store.recordSubagentStarted({ agentSessionId: 'child-1', parentCallId: 'call-a', name: 'calc', depth: 1 })
  store.clear()
  store.recordSubagentText('child-1', 'assistant', 'text')
  assert.deepEqual([...store.turns], [])

  store.startTurn('2', 'again')
  store.recordToolStarted(delegationStarted('call-b'))
  store.recordSubagentStarted({ agentSessionId: 'child-1', parentCallId: 'call-b', name: 'calc', depth: 1 })
  const step = (store.turns[0]?.steps ?? []).find((entry): entry is ProcessToolStep => entry.kind === 'tool')
  assert.equal(step?.subagent?.agentSessionId, 'child-1')
})

test('subagentStatusLabel maps every status', () => {
  assert.equal(subagentStatusLabel('running'), 'running')
  assert.equal(subagentStatusLabel('completed'), 'done')
  assert.equal(subagentStatusLabel('cancelled'), 'cancelled')
  assert.equal(subagentStatusLabel('error'), 'failed')
  assert.equal(subagentStatusLabel(undefined), 'running')
})

test('a follow-up turn wakes a settled subagent back to running', () => {
  const store = new TurnProcessStore()
  store.startTurn('1', 'delegate')
  store.recordToolStarted(delegationStarted('call-a'))
  store.recordSubagentStarted({ agentSessionId: 'child-1', parentCallId: 'call-a', name: 'calc', depth: 1 })
  store.recordSubagentFinished('child-1', { closingText: 'CHILD_DONE 4', stopReason: 'completed' })

  store.recordSubagentTurnStarted('child-1')
  const toolStep = store.turns[0]?.steps.find((step): step is ProcessToolStep => step.kind === 'tool')
  assert.equal(toolStep?.subagent?.status, 'running', 'follow-up turn restarts the running state')
  const wokenNode = findSubagentNode(buildProcessTreeNodes(store.turns))
  assert.ok(wokenNode)
  assert.equal(processTreeNodeTitle(wokenNode), 'Subagent calc · running')

  store.recordSubagentFinished('child-1', { stopReason: 'aborted' })
  assert.equal(toolStep?.subagent?.status, 'cancelled', 'the new turn settles through the stop reason')

  store.recordSubagentTurnStarted('missing-child')
  assert.equal(toolStep?.subagent?.status, 'cancelled', 'unknown ids leave records untouched')
})
