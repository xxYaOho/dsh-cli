import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import { DshTuiApp } from '../../dist/tui/app.js'
import type { ProcessTurnRecord } from '../../dist/tui/process-store.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(cond: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await sleep(10)
  }
}

interface Harness {
  mt: MemoryTerminal
  engine: MockEngine
  app: DshTuiApp
  close: () => Promise<void>
}

async function createHarness(): Promise<Harness> {
  const mt = new MemoryTerminal(100, 24, false)
  const engine = new MockEngine({ initialStatus: { cwd: process.cwd(), branch: 'main' } })
  const init = await engine.init()
  const session = await engine.createSession({ cwd: process.cwd() })
  const app = new DshTuiApp(engine, init, session, { version: '0.1.0', terminal: mt })
  app.start()
  app.tui.renderNow()
  return {
    mt,
    engine,
    app,
    close: async () => {
      await app.dispose()
    },
  }
}

function transcriptPlain(app: DshTuiApp, width = 120): string {
  return app.transcript.render(width).map((line) => stripTerminalSequences(line)).join('\n')
}

function sessionHistory(app: DshTuiApp): Array<{ role: string; text: string }> {
  return (app as unknown as { sessionHistory: Array<{ role: string; text: string }> }).sessionHistory
    .map((message) => ({ ...message }))
}

function processTurns(app: DshTuiApp): readonly ProcessTurnRecord[] {
  return (app as unknown as { processStore: { turns: readonly ProcessTurnRecord[] } }).processStore.turns
}

function deferredOps(app: DshTuiApp): Array<{ kind: string; text?: string }> {
  return (app as unknown as { deferredMainOps: Array<{ kind: string; text?: string }> }).deferredMainOps
    .map((op) => (op.text === undefined ? { kind: op.kind } : { kind: op.kind, text: op.text }))
}

function assistantState(app: DshTuiApp) {
  return app as unknown as {
    activeAssistantMd: unknown
    activeAssistantSegmentText: string
    activeHistoryAssistant: unknown
    assistantTurnText: string
  }
}

function toolBoxState(app: DshTuiApp) {
  return app.toolBox as unknown as { thinkingActive: boolean; thinkingText: string }
}

function turnStarted(app: DshTuiApp, turnId: string): void {
  app.handleEvent({ kind: 'turn.started', sessionId: app.sessionId, turnId })
}

function assistantDelta(app: DshTuiApp, turnId: string, text: string): void {
  app.handleEvent({ kind: 'text.delta', turnId, channel: 'assistant', text })
}

function stepStarted(app: DshTuiApp, turnId: string, step: number): void {
  app.handleEvent({ kind: 'turn.step-started', turnId, step })
}

test('turn.stream-reset clears uncommitted attempt while preserving completed tool step and earlier text', async () => {
  const h = await createHarness()
  try {
    const { app } = h
    turnStarted(app, 'turn-1')
    assistantDelta(app, 'turn-1', 'FIRST_ANSWER')
    app.tui.renderNow()
    assert.ok(transcriptPlain(app).includes('FIRST_ANSWER'))

    app.handleEvent({ kind: 'tool.started', turnId: 'turn-1', callId: 'call-1', name: 'read', argumentsJson: '{"path":"a.ts"}' })
    app.handleEvent({ kind: 'tool.finished', turnId: 'turn-1', callId: 'call-1', name: 'read', ok: true, summary: 'file content' })
    app.handleEvent({ kind: 'tool.started', turnId: 'turn-1', callId: 'call-live', name: 'bash', argumentsJson: '{"command":"sleep 1"}' })
    app.handleEvent({ kind: 'text.delta', turnId: 'turn-1', channel: 'thinking', text: 'OLD_THINKING' })
    assistantDelta(app, 'turn-1', 'OLD_ATTEMPT')
    app.handleEvent({ kind: 'tool.call.delta', turnId: 'turn-1', callId: 'pending-call', name: 'bash', argumentsDelta: '{"command":"rm' })
    app.tui.renderNow()

    assert.ok(transcriptPlain(app).includes('OLD_ATTEMPT'))
    assert.equal(app.transcript.blockCount, 6, 'banner + first answer + three live process rows + old attempt')
    assert.equal(app.transcript.children.length, 9, 'banner + first answer + three process rows + old attempt with separators')
    assert.equal(app.toolBox.activeCount, 2, 'started live tool and unstarted delta are both active before reset')
    assert.deepEqual(sessionHistory(app), [
      { role: 'assistant', text: 'FIRST_ANSWER' },
      { role: 'assistant', text: 'OLD_ATTEMPT' },
    ])
    assert.deepEqual(processTurns(app)[0]?.steps.map((step) => step.kind), [
      'assistant',
      'tool',
      'tool',
      'thinking',
      'assistant',
    ])

    app.handleEvent({ kind: 'turn.stream-reset', turnId: 'turn-1' })

    const afterReset = transcriptPlain(app)
    assert.ok(afterReset.includes('FIRST_ANSWER'), 'completed earlier assistant text is kept')
    assert.ok(!afterReset.includes('OLD_ATTEMPT'), 'uncommitted attempt markdown block is removed')
    assert.ok(!afterReset.includes('OLD_THINKING'))
    assert.ok(afterReset.includes('Read a.ts'), 'committed live tool row remains expanded')
    assert.equal(app.transcript.blockCount, 4, 'banner + first answer + two kept tool rows without a stale block')
    assert.equal(app.transcript.children.length, 6, 'process rows stay gap-free after removal')

    assert.deepEqual(sessionHistory(app), [{ role: 'assistant', text: 'FIRST_ANSWER' }])
    const steps = processTurns(app)[0]?.steps ?? []
    assert.deepEqual(steps.map((step) => step.kind), ['assistant', 'tool', 'tool'])
    assert.deepEqual(
      steps.filter((step) => step.kind === 'tool').map((step) => step.kind === 'tool' ? step.tool.callId : ''),
      ['call-1', 'call-live'],
    )
    assert.equal(processTurns(app)[0]?.status, 'running')
    assert.equal(processTurns(app)[0]?.endedAt, undefined)

    assert.equal(app.toolBox.activeCount, 1, 'started tool survives; unstarted delta is discarded')
    assert.equal(toolBoxState(app).thinkingActive, false)
    assert.equal(toolBoxState(app).thinkingText, '')
    const activity = app.toolBox.render(80).map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(activity.includes('Running'), activity)
    assert.ok(!activity.includes('OLD_THINKING'), activity)

    const state = assistantState(app)
    assert.equal(state.activeAssistantMd, null)
    assert.equal(state.activeAssistantSegmentText, '')
    assert.equal(state.activeHistoryAssistant, null)
    assert.equal(state.assistantTurnText, '')
    assert.equal(app.isRunning, true)
    assert.deepEqual(deferredOps(app), [])

    assistantDelta(app, 'turn-1', 'NEW_ATTEMPT')
    app.tui.renderNow()
    const afterNew = transcriptPlain(app)
    assert.ok(afterNew.includes('FIRST_ANSWER'))
    assert.ok(afterNew.includes('NEW_ATTEMPT'))
    assert.ok(!afterNew.includes('OLD_ATTEMPT'))
    assert.equal(app.transcript.blockCount, 5)
    assert.equal(app.transcript.children.length, 8)
    assert.deepEqual(sessionHistory(app), [
      { role: 'assistant', text: 'FIRST_ANSWER' },
      { role: 'assistant', text: 'NEW_ATTEMPT' },
    ])
    const updatedSteps = processTurns(app)[0]?.steps ?? []
    assert.deepEqual(updatedSteps.map((step) => step.kind), ['assistant', 'tool', 'tool', 'assistant'])
    const lastStep = updatedSteps[updatedSteps.length - 1]
    assert.equal(lastStep?.kind === 'assistant' ? lastStep.text : '', 'NEW_ATTEMPT')
    assert.equal(app.toolBox.activeCount, 1)

    app.handleEvent({ kind: 'turn.finished', turnId: 'turn-1', reason: 'completed' })
    assert.equal(app.isRunning, false)
    assert.ok(!transcriptPlain(app).includes('OLD_ATTEMPT'))
    assert.deepEqual(sessionHistory(app), [
      { role: 'assistant', text: 'FIRST_ANSWER' },
      { role: 'assistant', text: 'NEW_ATTEMPT' },
    ])
  } finally {
    await h.close()
  }
})

test('turn.step-started commits step one and a same-step retry later only clears the new step attempt', async () => {
  const h = await createHarness()
  try {
    const { app } = h
    turnStarted(app, 'turn-1')
    stepStarted(app, 'turn-1', 1)
    app.handleEvent({ kind: 'text.delta', turnId: 'turn-1', channel: 'thinking', text: '# STEP1_THINK' })
    assistantDelta(app, 'turn-1', 'STEP1_ANSWER')
    app.tui.renderNow()
    assert.ok(transcriptPlain(app).includes('STEP1_ANSWER'))
    assert.ok(transcriptPlain(app).includes('STEP1_THINK'))

    stepStarted(app, 'turn-1', 2)
    assistantDelta(app, 'turn-1', 'STEP2_OLD_ATTEMPT')
    app.tui.renderNow()
    const bothSteps = transcriptPlain(app)
    assert.ok(bothSteps.includes('STEP1_ANSWER'), bothSteps)
    assert.ok(bothSteps.includes('STEP1_THINK'), bothSteps)
    assert.ok(bothSteps.includes('STEP2_OLD_ATTEMPT'), bothSteps)
    assert.deepEqual(sessionHistory(app), [
      { role: 'assistant', text: 'STEP1_ANSWER' },
      { role: 'assistant', text: 'STEP2_OLD_ATTEMPT' },
    ])

    app.handleEvent({ kind: 'turn.stream-reset', turnId: 'turn-1' })
    const afterReset = transcriptPlain(app)
    assert.ok(afterReset.includes('STEP1_ANSWER'), afterReset)
    assert.ok(afterReset.includes('STEP1_THINK'), afterReset)
    assert.ok(!afterReset.includes('STEP2_OLD_ATTEMPT'), afterReset)
    assert.deepEqual(sessionHistory(app), [{ role: 'assistant', text: 'STEP1_ANSWER' }])

    assistantDelta(app, 'turn-1', 'STEP2_NEW_ATTEMPT')
    app.tui.renderNow()
    const final = transcriptPlain(app)
    assert.ok(final.includes('STEP1_ANSWER'), final)
    assert.ok(final.includes('STEP2_NEW_ATTEMPT'), final)
    assert.deepEqual(sessionHistory(app), [
      { role: 'assistant', text: 'STEP1_ANSWER' },
      { role: 'assistant', text: 'STEP2_NEW_ATTEMPT' },
    ])
    assert.deepEqual(
      processTurns(app)[0]?.steps.map((step) => step.kind === 'assistant' ? step.text : step.kind),
      ['thinking', 'STEP1_ANSWER', 'STEP2_NEW_ATTEMPT'],
    )

    app.handleEvent({ kind: 'turn.finished', turnId: 'turn-1', reason: 'completed' })
    assert.ok(transcriptPlain(app).includes('STEP1_ANSWER'))
    assert.ok(transcriptPlain(app).includes('STEP2_NEW_ATTEMPT'))
  } finally {
    await h.close()
  }
})

test('turn.step-started inside /about keeps committed deferred step text through a step-two retry', async () => {
  const h = await createHarness()
  try {
    const { app } = h
    turnStarted(app, 'turn-about-step')
    stepStarted(app, 'turn-about-step', 1)
    assistantDelta(app, 'turn-about-step', 'STEP1_PART1')
    app.tui.renderNow()
    assert.ok(transcriptPlain(app).includes('STEP1_PART1'))

    app.openAboutScreen()
    await waitFor(() => app.isAboutOpen, 2000, 'about open')
    assistantDelta(app, 'turn-about-step', '_STEP1_PART2')
    stepStarted(app, 'turn-about-step', 2)
    assistantDelta(app, 'turn-about-step', 'STEP2_ATTEMPT1')
    app.handleEvent({ kind: 'turn.stream-reset', turnId: 'turn-about-step' })
    assistantDelta(app, 'turn-about-step', 'STEP2_ATTEMPT2')

    h.mt.emitInput('q')
    await waitFor(() => !app.isAboutOpen, 2000, 'about closed')
    const final = transcriptPlain(app)
    assert.ok(final.includes('STEP1_PART1'), final)
    assert.ok(final.includes('_STEP1_PART2'), final)
    assert.ok(final.includes('STEP2_ATTEMPT2'), final)
    assert.ok(!final.includes('STEP2_ATTEMPT1'), final)
    assert.deepEqual(sessionHistory(app), [
      { role: 'assistant', text: 'STEP1_PART1_STEP1_PART2' },
      { role: 'assistant', text: 'STEP2_ATTEMPT2' },
    ])

    app.handleEvent({ kind: 'turn.finished', turnId: 'turn-about-step', reason: 'completed' })
  } finally {
    await h.close()
  }
})

test('turn.step-started ignores stale turn ids', async () => {
  const h = await createHarness()
  try {
    const { app } = h
    turnStarted(app, 'turn-1')
    assistantDelta(app, 'turn-1', 'CURRENT_STEP_CONTENT')
    stepStarted(app, 'stale-turn', 2)
    app.tui.renderNow()
    assert.ok(transcriptPlain(app).includes('CURRENT_STEP_CONTENT'))
    assert.deepEqual(sessionHistory(app), [{ role: 'assistant', text: 'CURRENT_STEP_CONTENT' }])
    app.handleEvent({ kind: 'turn.finished', turnId: 'turn-1', reason: 'completed' })
  } finally {
    await h.close()
  }
})

test('turn.stream-reset ignores stale turn ids, idle state, and never clears earlier turns', async () => {
  const h = await createHarness()
  try {
    const { app } = h
    turnStarted(app, 'turn-1')
    assistantDelta(app, 'turn-1', 'TURN_ONE_ANSWER')
    app.tui.renderNow()
    assert.ok(transcriptPlain(app).includes('TURN_ONE_ANSWER'))

    app.handleEvent({ kind: 'turn.stream-reset', turnId: 'stale-turn' })
    assert.ok(transcriptPlain(app).includes('TURN_ONE_ANSWER'), 'stale turn reset must be ignored')
    assert.deepEqual(sessionHistory(app), [{ role: 'assistant', text: 'TURN_ONE_ANSWER' }])
    assert.deepEqual(processTurns(app)[0]?.steps.map((step) => step.kind), ['assistant'])

    app.handleEvent({ kind: 'turn.finished', turnId: 'turn-1', reason: 'completed' })
    app.handleEvent({ kind: 'turn.stream-reset', turnId: 'turn-1' })
    assert.ok(transcriptPlain(app).includes('TURN_ONE_ANSWER'), 'reset without an active turn is ignored')
    assert.deepEqual(sessionHistory(app), [{ role: 'assistant', text: 'TURN_ONE_ANSWER' }])

    turnStarted(app, 'turn-2')
    assistantDelta(app, 'turn-2', 'TURN_TWO_OLD')
    app.tui.renderNow()
    assert.ok(transcriptPlain(app).includes('TURN_TWO_OLD'))
    app.handleEvent({ kind: 'turn.stream-reset', turnId: 'turn-2' })

    const plain = transcriptPlain(app)
    assert.ok(plain.includes('TURN_ONE_ANSWER'), 'earlier turn content stays intact')
    assert.ok(!plain.includes('TURN_TWO_OLD'))
    assert.deepEqual(sessionHistory(app), [{ role: 'assistant', text: 'TURN_ONE_ANSWER' }])
    assert.equal(processTurns(app).length, 2)
    assert.deepEqual(processTurns(app)[0]?.steps.map((step) => step.kind), ['assistant'])
    assert.deepEqual(processTurns(app)[1]?.steps, [])
    assert.equal(processTurns(app)[1]?.status, 'running')
  } finally {
    await h.close()
  }
})

test('turn.stream-reset drops only assistant-delta deferred ops and preserves the order of other ops (full-screen subscreen)', async () => {
  const h = await createHarness()
  try {
    const { app } = h
    turnStarted(app, 'turn-deferred')
    assistantDelta(app, 'turn-deferred', 'FROZEN_OLD')
    app.tui.renderNow()
    app.openAboutScreen()
    await waitFor(() => app.isAboutOpen, 2000, 'about open')

    assistantDelta(app, 'turn-deferred', '_FIRST')
    app.handleEvent({ kind: 'approval.requested', requestId: 'req-1', toolName: 'bash' })
    assistantDelta(app, 'turn-deferred', '_SECOND')
    assert.deepEqual(deferredOps(app).map((op) => op.kind), ['assistant-delta', 'card', 'assistant-delta'])

    app.handleEvent({ kind: 'turn.stream-reset', turnId: 'turn-deferred' })
    assert.deepEqual(deferredOps(app), [{ kind: 'card' }])

    assistantDelta(app, 'turn-deferred', 'DEFERRED_NEW')
    const deferred = deferredOps(app)
    assert.deepEqual(deferred.map((op) => op.kind), ['card', 'assistant-delta'])
    assert.equal(deferred[1]?.text, 'DEFERRED_NEW')

    h.mt.emitInput('q')
    await waitFor(() => !app.isAboutOpen, 2000, 'about closed')
    assert.ok(transcriptPlain(app).includes('DEFERRED_NEW'))
    assert.ok(!transcriptPlain(app).includes('FROZEN_OLD'))
    assert.ok(!transcriptPlain(app).includes('_FIRST'))
    assert.ok(!transcriptPlain(app).includes('_SECOND'))

    app.handleEvent({ kind: 'turn.finished', turnId: 'turn-deferred', reason: 'completed' })
  } finally {
    await h.close()
  }
})

test('drawer open keeps the main turn live: deltas and stream-reset apply without deferral', async () => {
  const h = await createHarness()
  try {
    const { app } = h
    app.openSidebar('process')
    await waitFor(() => app.isSidebarOpen, 2000, 'drawer open')
    assert.equal(deferredOps(app).length, 0)

    turnStarted(app, 'turn-live-drawer')
    assistantDelta(app, 'turn-live-drawer', 'LIVE_DURING_DRAWER')
    assert.equal(deferredOps(app).length, 0, 'drawer open must not defer main ops')
    app.tui.renderNow()
    const screen = app.tui.getScreenLines().map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(screen.includes('LIVE_DURING_DRAWER'), 'main transcript keeps rendering under the drawer')
    assert.ok(screen.includes('Quotes') && screen.includes('Esc 关闭'), 'drawer remains visible on the same screen')
    assert.ok(transcriptPlain(app).includes('LIVE_DURING_DRAWER'))
    app.handleEvent({ kind: 'tool.started', turnId: 'turn-live-drawer', callId: 'live-call', name: 'read', argumentsJson: '{}' })
    app.handleEvent({ kind: 'tool.finished', turnId: 'turn-live-drawer', callId: 'live-call', name: 'read', ok: true, summary: 'ok' })

    assistantDelta(app, 'turn-live-drawer', 'LIVE_BEFORE_RESET')
    app.tui.renderNow()
    app.tui.renderNow()
    assert.ok(transcriptPlain(app).includes('LIVE_BEFORE_RESET'))
    app.handleEvent({ kind: 'turn.stream-reset', turnId: 'turn-live-drawer' })
    app.tui.renderNow()
    assert.ok(!transcriptPlain(app).includes('LIVE_BEFORE_RESET'), 'stream reset removes the uncommitted attempt immediately')
    assert.ok(transcriptPlain(app).includes('LIVE_DURING_DRAWER'), 'committed text stays')
    assert.equal(app.isSidebarOpen, true, 'stream reset keeps the drawer open')
    assert.equal(deferredOps(app).length, 0)

    app.handleEvent({ kind: 'turn.finished', turnId: 'turn-live-drawer', reason: 'completed' })
  } finally {
    await h.close()
  }
})

test('approval card steals focus from the open drawer; Esc closes the card first and returns focus to the drawer', async () => {
  const h = await createHarness()
  try {
    const { app } = h
    app.openSidebar('process')
    await waitFor(() => app.isSidebarOpen, 2000, 'drawer open')
    assert.equal(app.isDrawerFocused, true)

    app.handleEvent({ kind: 'approval.requested', requestId: 'req-drawer', toolName: 'bash' })
    app.tui.renderNow()
    assert.equal(app.hasActiveCard(), true)
    assert.equal(app.isDrawerFocused, false, 'approval card takes keyboard focus')
    assert.equal(app.isSidebarOpen, true, 'drawer stays visible under the card')

    h.mt.emitInput('\x1b')
    await sleep(10)
    app.tui.renderNow()
    assert.equal(app.hasActiveCard(), false, 'first Esc closes the approval card')
    assert.equal(app.isSidebarOpen, true, 'drawer stays open')
    assert.equal(app.isDrawerFocused, true, 'focus returns to the drawer after the card closes')

    h.mt.emitInput('\x1b')
    app.tui.renderNow()
    assert.equal(app.isSidebarOpen, false, 'second Esc closes the drawer')
    assert.equal(app.tui.getFocusedComponent(), app.editor, 'focus returns to the editor')
  } finally {
    await h.close()
  }
})

test('selector overlay opens above an open drawer; Esc closes the selector first and returns focus to the drawer', async () => {
  const h = await createHarness()
  try {
    const { app } = h
    app.openSidebar('process')
    await waitFor(() => app.isSidebarOpen, 2000, 'drawer open')
    assert.equal(app.isDrawerFocused, true)

    await (app as unknown as { runBuiltinCommand(name: string, args: string): Promise<void> }).runBuiltinCommand('effort', '')
    app.tui.renderNow()
    assert.equal(app.isDrawerFocused, false, 'selector overlay takes focus')
    assert.ok(app.getActiveOverlayBounds(), 'selector overlay bounds exist above the drawer')
    assert.equal(app.isSidebarOpen, true, 'drawer stays open under the selector')

    h.mt.emitInput('\x1b')
    await sleep(10)
    app.tui.renderNow()
    assert.equal(app.getActiveOverlayBounds(), undefined, 'first Esc closes the selector')
    assert.equal(app.isSidebarOpen, true, 'drawer survives selector close')
    assert.equal(app.isDrawerFocused, true, 'focus returns to the drawer')

    h.mt.emitInput('\x1b')
    app.tui.renderNow()
    assert.equal(app.isSidebarOpen, false, 'second Esc closes the drawer')
    assert.equal(app.tui.getFocusedComponent(), app.editor)
  } finally {
    await h.close()
  }
})

type OverlayKind = 'about'

const OVERLAY_CASES: Array<{
  kind: OverlayKind
  isOpen: (app: DshTuiApp) => boolean
  open: (h: Harness) => void
  close: (h: Harness) => void
}> = [
  {
    kind: 'about',
    isOpen: (app) => app.isAboutOpen,
    open: (h) => {
      h.app.openAboutScreen()
    },
    close: (h) => {
      h.mt.emitInput('q')
    },
  },
]

for (const overlay of OVERLAY_CASES) {
  test(`turn.stream-reset removes frozen uncommitted markdown while ${overlay.kind} overlay is open`, async () => {
    const h = await createHarness()
    try {
      const { app } = h
      const turnId = `turn-${overlay.kind}`
      turnStarted(app, turnId)
      assistantDelta(app, turnId, 'OVERLAY_OLD_FROZEN')
      app.tui.renderNow()
      assert.ok(transcriptPlain(app).includes('OVERLAY_OLD_FROZEN'))

      overlay.open(h)
      await waitFor(() => overlay.isOpen(app), 2000, `${overlay.kind} overlay open`)
      assert.equal(assistantState(app).activeAssistantMd, null, 'overlay open froze the active markdown reference')

      assistantDelta(app, turnId, '_LATE')
      app.handleEvent({ kind: 'tool.call.delta', turnId, callId: 'pending-overlay', name: 'bash', argumentsDelta: '{"command":"st' })
      assert.deepEqual(deferredOps(app), [{ kind: 'assistant-delta', text: '_LATE' }])

      app.handleEvent({ kind: 'turn.stream-reset', turnId })

      assert.equal(app.transcript.blockCount, 1, 'only the banner remains')
      assert.equal(app.transcript.children.length, 1, 'no leftover separator after frozen block removal')
      const afterReset = transcriptPlain(app)
      assert.ok(!afterReset.includes('OVERLAY_OLD_FROZEN'), 'frozen markdown block is removed')
      assert.ok(!afterReset.includes('_LATE'))
      assert.deepEqual(sessionHistory(app), [])
      assert.deepEqual(processTurns(app)[0]?.steps, [])
      assert.deepEqual(deferredOps(app), [], 'pending assistant-delta ops from the discarded attempt are dropped')
      assert.equal(app.toolBox.activeCount, 0)
      assert.equal(app.isRunning, true)

      assistantDelta(app, turnId, 'OVERLAY_NEW_ATTEMPT')
      assert.ok(!transcriptPlain(app).includes('OVERLAY_NEW_ATTEMPT'), 'new attempt stays deferred while overlay is open')
      assert.deepEqual(sessionHistory(app), [{ role: 'assistant', text: 'OVERLAY_NEW_ATTEMPT' }])
      assert.deepEqual(deferredOps(app), [{ kind: 'assistant-delta', text: 'OVERLAY_NEW_ATTEMPT' }])

      overlay.close(h)
      await waitFor(() => !overlay.isOpen(app), 2000, `${overlay.kind} overlay closed`)

      const resumed = transcriptPlain(app)
      assert.ok(resumed.includes('OVERLAY_NEW_ATTEMPT'), resumed)
      assert.ok(!resumed.includes('OVERLAY_OLD_FROZEN'), resumed)
      assert.ok(!resumed.includes('_LATE'), resumed)
      assert.equal(app.transcript.blockCount, 2, 'banner + new attempt markdown block')
      assert.equal(app.transcript.children.length, 3, 'banner, one separator, new attempt block')
      assert.deepEqual(deferredOps(app), [])

      app.handleEvent({ kind: 'turn.finished', turnId, reason: 'completed' })
      assert.equal(app.isRunning, false)
    } finally {
      await h.close()
    }
  })
}
