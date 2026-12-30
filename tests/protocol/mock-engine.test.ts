import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import type { BridgeEvent, HistoryTurn } from '../../dist/protocol/types.js'

test('MockEngine handles streaming, approval/question cancellation, resume truncation, model effort adjustment and disconnect', async () => {
  const history: HistoryTurn[] = Array.from({ length: 5 }, (_, i) => ({
    turnId: `h-${i}`,
    userText: `msg ${i}`,
    assistantText: `ans ${i}`,
    tools: [],
  }))
  const engine = new MockEngine({
    initialHistory: { 'old-session': history },
  })

  const init = await engine.init({ routeSource: 'teatin env' })
  assert.equal(init.routeSource, 'teatin env')
  assert.equal(init.providers[0]?.models[0]?.reasoning?.efforts.length, 3)

  const created = await engine.createSession({ cwd: '/tmp/repo', initialPermission: 'auto' })
  assert.equal(created.status.permission, 'auto')

  // Resume with maxRecentTurns truncation and overrideSelection
  const resumed = await engine.resumeSession({
    sessionId: 'old-session',
    maxRecentTurns: 2,
    overrideSelection: { model: 'mock-lite' },
  })
  assert.equal(resumed.history.totalTurns, 5)
  assert.equal(resumed.history.omittedTurns, 3)
  assert.equal(resumed.history.turns.length, 2)
  assert.equal(resumed.status.model, 'mock-lite')

  // Switching to a model without reasoning clears unsupported effort
  const switched = await engine.setModel({
    sessionId: created.sessionId,
    provider: 'mock-provider',
    model: 'mock-lite',
  })
  assert.equal(switched.efforts.length, 0)
  assert.equal(switched.status.effort, undefined)

  // Approval waiting -> cancelTurn settles pending approval as cancelled and emits turn.finished(cancelled)
  let observedOutcome: string | null = null
  engine.setTurnDriver(async (ctx) => {
    observedOutcome = await ctx.requestApproval({ toolName: 'bash', reason: 'run script' })
  })
  const events: BridgeEvent[] = []
  engine.onEvent((ev) => events.push(ev))

  await engine.sendTurn({ sessionId: created.sessionId, text: 'run', mode: 'followup' })
  await new Promise((r) => setTimeout(r, 15))
  assert.ok(events.some((e) => e.kind === 'approval.requested'))
  const cancelRes = await engine.cancelTurn({ sessionId: created.sessionId })
  assert.equal(cancelRes.cancelled, true)
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(observedOutcome, 'cancelled')
  assert.ok(events.some((e) => e.kind === 'turn.finished' && e.reason === 'cancelled'))

  // Question answer flow
  let answeredText: string | undefined
  engine.setTurnDriver(async (ctx) => {
    const ans = await ctx.requestQuestion([
      { id: 'q1', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] },
    ])
    answeredText = ans.answers[0]?.selected[0]
  })
  events.length = 0
  await engine.sendTurn({ sessionId: created.sessionId, text: 'ask', mode: 'followup' })
  await new Promise((r) => setTimeout(r, 15))
  const qEv = events.find((e) => e.kind === 'question.requested')
  assert.ok(qEv && qEv.kind === 'question.requested')
  await engine.respondQuestion({
    requestId: qEv.requestId,
    answer: { answers: [{ id: 'q1', selected: ['B'] }] },
  })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(answeredText, 'B')

  // Disconnect callback
  let disconnectReason = ''
  engine.onDisconnect((info) => {
    disconnectReason = info.reason
  })
  engine.simulateDisconnect({ reason: 'backend crashed' })
  assert.equal(disconnectReason, 'backend crashed')
})

test('MockEngine keeps a cancelled turn and its unfinished tool step in resume history', async () => {
  const engine = new MockEngine()
  await engine.init()
  const created = await engine.createSession({ cwd: '/tmp/repo', initialPermission: 'auto' })
  let release: (() => void) | undefined
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })

  engine.setTurnDriver(async (ctx) => {
    ctx.emit({
      kind: 'tool.started',
      turnId: ctx.turnId,
      callId: 'call-open',
      name: 'bash',
      argumentsJson: '{"command":"sleep 30"}',
    })
    await blocked
  })

  await engine.sendTurn({ sessionId: created.sessionId, text: 'wait', mode: 'followup' })
  assert.equal((await engine.cancelTurn({ sessionId: created.sessionId })).cancelled, true)

  const resumed = await engine.resumeSession({ sessionId: created.sessionId })
  const turn = resumed.history.turns.at(-1)
  assert.equal(turn?.userText, 'wait')
  const step = turn?.steps?.find((candidate) => candidate.kind === 'tool')
  assert.ok(step?.kind === 'tool')
  assert.equal(step.tool.argumentsJson, '{"command":"sleep 30"}')
  assert.equal(step.tool.finished, false)
  assert.equal(step.tool.ok, false)
  assert.equal(step.tool.summary, '')

  release?.()
  await Promise.resolve()
})

test('MockEngine defaults dshVersion to package.json dshCompat.recommended and emits no spontaneous status.updated', async () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    dshCompat: { recommended: string }
  }
  const engine = new MockEngine()
  const init = await engine.init()
  assert.equal(init.dshVersion, pkg.dshCompat.recommended)
  assert.deepEqual(
    init.modes?.map((mode) => mode.id),
    ['standard', 'chat', 'ptc', 'minimal'],
  )

  const explicit = new MockEngine({ dshVersion: '9.9.9-test' })
  assert.equal((await explicit.init()).dshVersion, '9.9.9-test')
  explicit.close()

  const created = await engine.createSession({ cwd: '/tmp/proj' })
  const events: BridgeEvent[] = []
  engine.onEvent((event) => events.push(event))
  const switched = await engine.setModel({
    sessionId: created.sessionId,
    provider: 'mock-provider',
    model: 'mock-lite',
  })
  assert.equal(switched.status.model, 'mock-lite')
  await engine.setEffort({ sessionId: created.sessionId, effort: 'high' })
  await engine.setPermission({ sessionId: created.sessionId, preset: 'auto' })
  assert.equal(events.some((event) => event.kind === 'status.updated'), false)
  engine.close()
})
