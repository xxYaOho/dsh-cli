import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { MockEngine, type MockTurnDriver } from '../../dist/protocol/mock-engine.js'
import type {
  ConfigSetModelResult,
  HistoryTurn,
  WorktreeListResult,
} from '../../dist/protocol/types.js'
import { DshTuiApp } from '../../dist/tui/app.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await sleep(10)
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface Internals {
  sessionSwitching: boolean
  sessionEpoch: number
  overlayRequestSeq: number
  followUpQueue: Array<{ text: string }>
  runningState: boolean
  activeTurnProcessBlock: unknown | null
  activeOverlay: { close(): void; list: { render(width: number): readonly string[] } } | null
  sessionHistory: Array<{ role: string; text: string }>
  applyModelChoice(provider: string, model: string, effort?: string): Promise<void>
  runWorktree(action: 'enter' | 'create' | 'exit', wtName?: string): Promise<void>
  probeTerminalAppearance(): void
  imageController: { isImagePathsExpanded: boolean }
  localShell: { hasViewer: boolean; activeShell: unknown }
}

function internalsOf(app: DshTuiApp): Internals {
  return app as unknown as Internals
}

function transcriptPlain(app: DshTuiApp): string {
  return app.transcript.render(160).map((line) => stripTerminalSequences(line)).join('\n')
}

function hintPlain(app: DshTuiApp): string {
  return app.hintBar.render(160).map((line) => stripTerminalSequences(line)).join('\n')
}

function makeHistory(): HistoryTurn[] {
  return [
    {
      turnId: 'resume-turn-1',
      userText: 'target session earlier question',
      assistantText: 'target session earlier answer',
      tools: [{ callId: 'resume-tool-1', name: 'read', ok: true, summary: 'ok' }],
    },
  ]
}

async function createHarness(options: {
  locale?: 'en' | 'zh'
  driver?: MockTurnDriver
  onSavePrefs?: () => void
  start?: boolean
} = {}) {
  const mt = new MemoryTerminal(120, 32, false)
  const engine = new MockEngine({
    initialStatus: { cwd: process.cwd(), branch: 'main' },
    initialHistory: { 'target-sess': makeHistory() },
    ...(options.driver ? { onTurn: options.driver } : {}),
  })
  const init = await engine.init()
  const created = await engine.createSession({ cwd: process.cwd() })
  const app = new DshTuiApp(engine, init, created, {
    version: '0.1.0',
    terminal: mt,
    locale: options.locale ?? 'en',
    readClipboard: () => '',
    writeClipboard: () => true,
    ...(options.onSavePrefs ? { onSavePrefs: options.onSavePrefs } : {}),
  })
  if (options.start !== false) {
    app.start()
    app.tui.renderNow()
  }
  return { mt, engine, app }
}

function worktreeResult(branch: string): WorktreeListResult {
  return {
    isGitRepo: true,
    currentPath: process.cwd(),
    items: [{ path: `/tmp/${branch}`, branch, active: false, managed: true }],
  }
}

test('M3-1a: resumeById clears followUpQueue, cards, tool rows/activity, and restores editor focus', async () => {
  const h = await createHarness()
  try {
    const internals = internalsOf(h.app)
    internals.followUpQueue.push({ text: 'stale queued follow-up' })
    h.engine.emit({ kind: 'turn.started', sessionId: h.app.sessionId, turnId: 'dirty-turn' })
    h.engine.emit({ kind: 'tool.started', turnId: 'dirty-turn', callId: 'dirty-call-1', name: 'bash', argumentsJson: '{"command":"ls"}' })
    h.engine.emit({ kind: 'approval.requested', requestId: 'dirty-approval', toolName: 'bash' })
    internals.runningState = false
    h.app.tui.renderNow()
    assert.equal(h.app.queuedCount, 1)
    assert.equal(h.app.hasActiveCard(), true)
    assert.ok(internals.activeTurnProcessBlock !== null)
    assert.ok(h.app.toolBox.activeCount > 0)
    assert.notEqual(h.app.tui.getFocusedComponent(), h.app.editor)

    await h.app.submitPrompt('/resume target-sess')

    assert.equal(h.app.sessionId, 'target-sess')
    assert.equal(internals.followUpQueue.length, 0)
    assert.equal(h.app.queuedCount, 0)
    assert.equal(h.app.hasActiveCard(), false)
    assert.equal(h.app.editor.disableSubmit, false)
    assert.equal(internals.activeTurnProcessBlock, null)
    assert.equal(h.app.toolBox.activeCount, 0)
    assert.equal(h.app.tui.getFocusedComponent(), h.app.editor)
    assert.equal(h.app.editor.getText(), '')
    assert.ok(transcriptPlain(h.app).includes('target session earlier question'))
  } finally {
    await h.app.dispose()
  }
})

test('M3-1b: canSwitchSession guards running/cancelling/activeShell/sessionSwitching and concurrent /new is mutually exclusive', async () => {
  let releaseTurn!: () => void
  const turnGate = new Promise<void>((res) => { releaseTurn = res })
  const h = await createHarness({
    driver: async (ctx) => {
      if (ctx.params.text === 'hold turn') {
        await turnGate
      }
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'done' })
    },
  })
  try {
    const internals = internalsOf(h.app)
    assert.equal(h.app.canSwitchSession(), true)

    void h.app.submitPrompt('hold turn')
    await waitFor(() => h.app.isRunning, 1000, 'running state')
    assert.equal(h.app.canSwitchSession(), false)
    releaseTurn()
    await waitFor(() => !h.app.isRunning, 2000, 'turn finished')
    assert.equal(h.app.canSwitchSession(), true)

    await h.app.submitPrompt('! sleep 3')
    assert.ok(internals.localShell.activeShell)
    assert.equal(h.app.canSwitchSession(), false)
    await h.app.dispose()
    await sleep(10)

    const h2 = await createHarness()
    try {
      const internals2 = internalsOf(h2.app)
      const origCreate = h2.engine.createSession.bind(h2.engine)
      const createGate = deferred<void>()
      let createCalls = 0
      h2.engine.createSession = (async (params) => {
        createCalls += 1
        await createGate.promise
        return origCreate(params)
      }) as typeof h2.engine.createSession
      let resumeCalls = 0
      const origResume = h2.engine.resumeSession.bind(h2.engine)
      h2.engine.resumeSession = (async (params) => {
        resumeCalls += 1
        return origResume(params)
      }) as typeof h2.engine.resumeSession

      const firstNew = h2.app.submitPrompt('/new')
      assert.equal(internals2.sessionSwitching, true, 'sessionSwitching set synchronously before first await')
      assert.equal(h2.app.canSwitchSession(), false, 'canSwitchSession false during switch')

      const epochAtFirstSwitch = internals2.sessionEpoch
      const secondNew = h2.app.submitPrompt('/new')
      const resumeDuring = h2.app.submitPrompt('/resume target-sess')
      const modeDuring = h2.app.submitPrompt('/mode chat')
      await Promise.all([secondNew, resumeDuring, modeDuring])
      assert.equal(createCalls, 1, 'concurrent /new does not issue a second createSession RPC')
      assert.equal(resumeCalls, 0, 'concurrent /resume blocked during in-flight switch')
      assert.equal(internals2.sessionEpoch, epochAtFirstSwitch, 'rejected switch attempts do not advance epoch')

      createGate.resolve()
      await firstNew
      assert.equal(internals2.sessionSwitching, false)
      assert.equal(h2.app.canSwitchSession(), true)

      await h2.app.submitPrompt('! sleep 3')
      assert.ok(internals2.localShell.activeShell)
      const beforeShellSwitch = h2.app.sessionId
      await h2.app.submitPrompt('/new')
      await h2.app.submitPrompt('/resume target-sess')
      assert.equal(h2.app.sessionId, beforeShellSwitch, 'active shell blocks session switch')
    } finally {
      await h2.app.dispose()
    }
  } finally {
    releaseTurn()
    await h.app.dispose()
  }
})

test('M3-1c: resumeById checks cancellingState and ignores missing session failure cleanly', async () => {
  const h = await createHarness()
  try {
    const internals = internalsOf(h.app)
    const cancelGate = deferred<void>()
    h.engine.cancelTurn = (async () => {
      await cancelGate.promise
      return { cancelled: false }
    }) as typeof h.engine.cancelTurn

    h.app.handleEvent({ kind: 'turn.started', sessionId: h.app.sessionId, turnId: 't-cancel' })
    h.mt.emitInput('\x1b')
    await waitFor(() => h.app.isCancelling, 1000, 'cancelling state')
    assert.equal(h.app.canSwitchSession(), false)
    await h.app.submitPrompt('/resume target-sess')
    assert.notEqual(h.app.sessionId, 'target-sess')
    assert.equal(internals.sessionSwitching, false)
    cancelGate.resolve()
    await waitFor(() => !h.app.isCancelling && !h.app.isRunning, 1000, 'cancel settled')

    await h.app.submitPrompt('/resume non-existent-session')
    assert.notEqual(h.app.sessionId, 'non-existent-session')
    assert.equal(internals.sessionSwitching, false)
    assert.equal(h.app.canSwitchSession(), true)
  } finally {
    await h.app.dispose()
  }
})

test('M3-2a: stale /worktree overlay is discarded when resolving before (sessionSwitching window) and after switch RPC completes', async () => {
  const h = await createHarness()
  try {
    const internals = internalsOf(h.app)
    const gates: Array<ReturnType<typeof deferred<WorktreeListResult>>> = []
    h.engine.listWorktrees = (() => {
      const gate = deferred<WorktreeListResult>()
      gates.push(gate)
      return gate.promise
    }) as typeof h.engine.listWorktrees

    const origCreate = h.engine.createSession.bind(h.engine)
    let switchGate = deferred<void>()
    h.engine.createSession = (async (params: Parameters<typeof origCreate>[0]) => {
      await switchGate.promise
      return origCreate(params)
    }) as typeof h.engine.createSession

    // Case A: /worktree resolves while switch RPC is still pending (sessionSwitching === true).
    const wtBefore = h.app.submitPrompt('/worktree')
    const switchBefore = h.app.submitPrompt('/new')
    assert.equal(internals.sessionSwitching, true)
    assert.ok(gates[0])
    gates[0]!.resolve(worktreeResult('stale-during-switch'))
    await wtBefore
    await sleep(20)
    assert.equal(internals.activeOverlay, null)
    assert.equal(h.app.tui.hasOverlay(), false, 'stale /worktree overlay not mounted during switch window')

    switchGate.resolve()
    await switchBefore
    assert.equal(internals.sessionSwitching, false)
    assert.equal(internals.activeOverlay, null)

    // Case B: /worktree resolves after switch RPC already returned and committed.
    const wtAfter = h.app.submitPrompt('/worktree')
    assert.ok(gates[1])
    await h.app.submitPrompt('/new')
    assert.equal(internals.sessionSwitching, false)
    const sessionAfterSwitch = h.app.sessionId
    gates[1]!.resolve(worktreeResult('stale-after-switch'))
    await wtAfter
    await sleep(20)
    assert.equal(internals.activeOverlay, null)
    assert.equal(h.app.tui.hasOverlay(), false, 'stale /worktree overlay not mounted after switch completed')
    assert.equal(h.app.sessionId, sessionAfterSwitch)

    // Positive control: fresh /worktree in the new session mounts normally.
    const freshWt = h.app.submitPrompt('/worktree')
    assert.ok(gates[2])
    gates[2]!.resolve(worktreeResult('fresh-branch'))
    await freshWt
    assert.notEqual(internals.activeOverlay, null)
    assert.equal(h.app.tui.hasOverlay(), true)
    const freshOverlay = internalsOf(h.app).activeOverlay
    assert.ok(freshOverlay)
    const overlayText = freshOverlay.list.render(120).map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(overlayText.includes('fresh-branch'), overlayText)
    h.mt.emitInput('\x1b')

    // Case C: two concurrent /worktree lists resolve out of order -> newer request wins.
    const wtOld = h.app.submitPrompt('/worktree')
    const wtNew = h.app.submitPrompt('/worktree')
    gates[4]!.resolve(worktreeResult('newer-wt-branch'))
    await wtNew
    gates[3]!.resolve(worktreeResult('older-wt-branch'))
    await wtOld
    await sleep(10)
    const mountedOverlay = internalsOf(h.app).activeOverlay
    assert.ok(mountedOverlay, 'newer overlay remains mounted')
    const newestOverlayText = mountedOverlay.list.render(120).map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(newestOverlayText.includes('newer-wt-branch'), newestOverlayText)
    assert.ok(!newestOverlayText.includes('older-wt-branch'), newestOverlayText)
  } finally {
    await h.app.dispose()
  }
})

test('M3-2b: stale applyModelChoice post-await writes are discarded before/after switch and on failure, while recovery works', async () => {
  let savePrefsCalls = 0
  const h = await createHarness({ onSavePrefs: () => { savePrefsCalls += 1 } })
  try {
    const internals = internalsOf(h.app)
    const origCreate = h.engine.createSession.bind(h.engine)
    const modelGates: Array<ReturnType<typeof deferred<ConfigSetModelResult>>> = []
    h.engine.setModel = (() => {
      const gate = deferred<ConfigSetModelResult>()
      modelGates.push(gate)
      return gate.promise
    }) as typeof h.engine.setModel

    const modelBefore = h.app.status.model

    // 1) applyModelChoice resolves during switch RPC window (sessionSwitching === true).
    let createGate = deferred<void>()
    h.engine.createSession = (async (params) => {
      await createGate.promise
      return origCreate(params)
    }) as typeof h.engine.createSession
    const staleModel1 = internals.applyModelChoice('mock-provider', 'stale-model-1')
    const switch1 = h.app.submitPrompt('/new')
    assert.equal(internals.sessionSwitching, true)
    modelGates[0]!.resolve({ status: { ...h.app.status, model: 'stale-model-1' }, efforts: [] })
    await staleModel1
    assert.equal(h.app.status.model, modelBefore)
    createGate.resolve()
    await switch1
    assert.equal(h.app.status.model, modelBefore)
    assert.equal(savePrefsCalls, 0, 'stale applyModelChoice does not persist prefs')

    // 2) applyModelChoice resolves after switch RPC completed (sessionSwitching === false).
    const staleModel2 = internals.applyModelChoice('mock-provider', 'stale-model-2')
    await h.app.submitPrompt('/new')
    assert.equal(internals.sessionSwitching, false)
    modelGates[1]!.resolve({ status: { ...h.app.status, model: 'stale-model-2' }, efforts: [] })
    await staleModel2
    assert.equal(h.app.status.model, modelBefore)
    assert.equal(h.app.statusBar.getStatus().model, modelBefore)
    assert.equal(savePrefsCalls, 0)

    // Rejecting stale applyModelChoice after switch also drops its error output.
    const staleReject = internals.applyModelChoice('mock-provider', 'stale-reject')
    await h.app.submitPrompt('/new')
    modelGates[2]!.reject(new Error('stale setModel failure must not surface'))
    await staleReject
    assert.ok(!transcriptPlain(h.app).includes('stale setModel failure must not surface'))

    // 3) Switch fails: switchEpoch is retained, sessionSwitching cleared, error shown, pre-switch stale work dropped.
    const epochBeforeFail = internals.sessionEpoch
    h.engine.createSession = (async () => {
      throw new Error('switch failed intentionally')
    }) as typeof h.engine.createSession
    const modelBeforeFailedSwitch = internals.applyModelChoice('mock-provider', 'stale-model-after-fail')
    await h.app.submitPrompt('/new')
    assert.equal(internals.sessionSwitching, false)
    assert.equal(internals.sessionEpoch, epochBeforeFail + 1, 'failed switch retains incremented sessionEpoch')
    assert.ok(transcriptPlain(h.app).includes('switch failed intentionally'), 'switch failure still surfaces error')

    modelGates[3]!.resolve({ status: { ...h.app.status, model: 'stale-model-after-fail' }, efforts: [] })
    await modelBeforeFailedSwitch
    assert.equal(h.app.status.model, modelBefore, 'pre-switch applyModelChoice stays stale after failed switch')

    // 4) Recovery after failed switch: new operations capture current epoch and apply normally.
    const recovery = internals.applyModelChoice('mock-provider', 'fresh-model-after-fail')
    modelGates[4]!.resolve({ status: { ...h.app.status, model: 'fresh-model-after-fail' }, efforts: [] })
    await recovery
    assert.equal(h.app.status.model, 'fresh-model-after-fail')
    assert.equal(savePrefsCalls, 1)
  } finally {
    await h.app.dispose()
  }
})

test('M3-2c: runWorktree, togglePlanMode, compact and MCP post-await writes are dropped after session switch', async () => {
  const h = await createHarness()
  try {
    const internals = internalsOf(h.app)
    const wtActionGate = deferred<Awaited<ReturnType<MockEngine['runWorktreeAction']>>>()
    const planGate = deferred<Awaited<ReturnType<MockEngine['setPlanMode']>>>()
    const compactGate = deferred<Awaited<ReturnType<MockEngine['compactSession']>>>()
    const mcpGate = deferred<Awaited<ReturnType<MockEngine['getMcpStatus']>>>()

    h.engine.runWorktreeAction = (async () => wtActionGate.promise) as typeof h.engine.runWorktreeAction
    h.engine.setPlanMode = (async () => planGate.promise) as typeof h.engine.setPlanMode
    h.engine.compactSession = (async () => compactGate.promise) as typeof h.engine.compactSession
    h.engine.getMcpStatus = (async () => mcpGate.promise) as typeof h.engine.getMcpStatus

    const pWorktree = internals.runWorktree('enter', 'main')
    const pPlan = h.app.submitPrompt('/plan')
    const pCompact = h.app.submitPrompt('/compact')
    const pMcp = h.app.submitPrompt('/mcp')

    const beforeCwd = h.app.status.cwd
    const beforeMcpText = transcriptPlain(h.app)
    await h.app.submitPrompt('/new')
    assert.equal(internals.sessionSwitching, false)

    wtActionGate.resolve({
      path: '/tmp/changed-worktree',
      branch: 'main',
      repositoryRoot: '/tmp/changed-worktree',
      status: { ...h.app.status, cwd: '/tmp/changed-worktree' },
    })
    planGate.resolve({ result: 'committed', status: { ...h.app.status, planMode: true } })
    compactGate.resolve({ compacted: true, summarySeq: 0, shadowedTokenCount: 0 })
    mcpGate.resolve({ servers: [{ name: 'late-mcp', status: 'connected' }] })
    await Promise.all([pWorktree, pPlan, pCompact, pMcp])
    await sleep(10)

    assert.equal(h.app.status.cwd, beforeCwd)
    assert.equal(h.app.status.planMode, false)
    const afterText = transcriptPlain(h.app)
    assert.ok(!afterText.includes('Context compacted'))
    assert.ok(!afterText.includes('late-mcp'))
    assert.notEqual(afterText, beforeMcpText, 'only switch divider/history appended')
  } finally {
    await h.app.dispose()
  }
})

test('M3-3: createSession/resumeSession resolving or rejecting after dispose() touch zero state and zero rendering', async () => {
  for (const mode of ['create', 'resume'] as const) {
    for (const outcome of ['resolve', 'reject'] as const) {
      const h = await createHarness()
      const origCreate = h.engine.createSession.bind(h.engine)
      const origResume = h.engine.resumeSession.bind(h.engine)
      const gate = deferred<void>()
      h.engine.createSession = (async (params) => {
        await gate.promise
        return origCreate(params)
      }) as typeof h.engine.createSession
      h.engine.resumeSession = (async (params) => {
        await gate.promise
        return origResume(params)
      }) as typeof h.engine.resumeSession

      const pending = mode === 'create'
        ? h.app.submitPrompt('/new')
        : h.app.submitPrompt('/resume target-sess')
      await sleep(5)
      assert.equal(internalsOf(h.app).sessionSwitching, true)

      await h.app.dispose()

      let renderCalls = 0
      const tuiWithRender = h.app.tui as unknown as { requestRender: (force?: boolean) => void }
      tuiWithRender.requestRender = () => { renderCalls += 1 }
      let transcriptWrites = 0
      const t = h.app.transcript as unknown as Record<string, (...args: unknown[]) => unknown>
      for (const method of ['appendDivider', 'appendNotice', 'appendError', 'appendUserMessage', 'appendView', 'resetWithBanner']) {
        const orig = t[method]!.bind(h.app.transcript)
        t[method] = (...args: unknown[]) => {
          transcriptWrites += 1
          return orig(...args)
        }
      }
      let statusWrites = 0
      const origSetStatus = h.app.statusBar.setStatus.bind(h.app.statusBar)
      h.app.statusBar.setStatus = (s) => { statusWrites += 1; origSetStatus(s) }
      let editorWrites = 0
      const origSetText = h.app.editor.setText.bind(h.app.editor)
      h.app.editor.setText = (text: string) => { editorWrites += 1; origSetText(text) }

      const sessionBefore = h.app.sessionId
      const epochAfterDispose = internalsOf(h.app).sessionEpoch
      const blocksBefore = h.app.transcript.blockCount
      const ansiBefore = h.mt.peekWrites().length

      if (outcome === 'resolve') {
        gate.resolve()
      } else {
        gate.reject(new Error(`post-dispose ${mode} failure`))
      }
      await pending
      await sleep(30)

      assert.equal(h.app.sessionId, sessionBefore)
      assert.equal(internalsOf(h.app).sessionEpoch, epochAfterDispose)
      assert.equal(h.app.transcript.blockCount, blocksBefore)
      assert.equal(renderCalls, 0, `${mode}/${outcome}: no requestRender after dispose`)
      assert.equal(transcriptWrites, 0, `${mode}/${outcome}: no transcript mutation after dispose`)
      assert.equal(statusWrites, 0)
      assert.equal(editorWrites, 0)
      assert.equal(h.mt.peekWrites().length, ansiBefore, `${mode}/${outcome}: zero terminal output after dispose`)
    }
  }
})

test('M3-4a: Shift+Tab and Ctrl+O do not penetrate overlays, cards, drawer, or shell viewer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-m3-modal-'))
  const shot = path.join(dir, 'shot.png')
  fs.writeFileSync(shot, PNG)
  const h = await createHarness()
  try {
    let permCalls = 0
    const origSetPerm = h.engine.setPermission.bind(h.engine)
    h.engine.setPermission = (async (params) => {
      permCalls += 1
      return origSetPerm(params)
    }) as typeof h.engine.setPermission

    h.app.editor.handleInput(`\x1b[200~${shot}\x1b[201~`)
    assert.equal(h.app.editor.getText(), '[image-1]')

    // Non-modal baseline: both shortcuts act.
    h.mt.emitInput('\x1b[Z')
    await waitFor(() => permCalls === 1, 1000, 'baseline Shift+Tab applies permission')
    await h.app.submitPrompt('') // no-op
    h.mt.emitInput('\x0f')
    await sleep(10)
    const internals = internalsOf(h.app)
    assert.equal(internals.imageController.isImagePathsExpanded, true)
    assert.equal(permCalls, 1)

    // 1) activeOverlay open
    await h.app.submitPrompt('/mode')
    assert.notEqual(internals.activeOverlay, null)
    h.mt.emitInput('\x1b[Z')
    h.mt.emitInput('\x0f')
    await sleep(30)
    assert.equal(permCalls, 1, 'Shift+Tab blocked by activeOverlay')
    assert.equal(internals.imageController.isImagePathsExpanded, true, 'Ctrl+O blocked by activeOverlay')
    h.mt.emitInput('\x1b')
    assert.equal(internals.activeOverlay, null)

    // 2) approval card active
    h.engine.emit({ kind: 'approval.requested', requestId: 'modal-req-1', toolName: 'bash' })
    assert.equal(h.app.hasActiveCard(), true)
    h.mt.emitInput('\x1b[Z')
    h.mt.emitInput('\x0f')
    await sleep(30)
    assert.equal(permCalls, 1, 'Shift+Tab blocked by approval card')
    assert.equal(internals.imageController.isImagePathsExpanded, true, 'Ctrl+O blocked by approval card')
    assert.equal(h.app.hasActiveCard(), true, 'approval card stays mounted')

    // Dismiss card via Esc so drawer can open cleanly.
    h.mt.emitInput('\x1b')
    await sleep(10)
    assert.equal(h.app.hasActiveCard(), false)

    // 3) drawer active
    h.app.openSidebar()
    assert.equal(h.app.isSidebarOpen, true)
    h.mt.emitInput('\x1b[Z')
    h.mt.emitInput('\x0f')
    await sleep(30)
    assert.equal(permCalls, 1, 'Shift+Tab blocked by drawer')
    assert.equal(internals.imageController.isImagePathsExpanded, true, 'Ctrl+O blocked by drawer')
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isSidebarOpen, 1000, 'drawer closed')

    // 4) shell viewer open
    await h.app.submitPrompt('! echo viewer-modal-check')
    await waitFor(() => hintPlain(h.app).includes('exit 0') || transcriptPlain(h.app).includes('exit 0'), 3000, 'shell finished')
    await h.app.submitPrompt('/shell')
    assert.equal(internals.localShell.hasViewer, true)
    h.mt.emitInput('\x1b[Z')
    h.mt.emitInput('\x0f')
    await sleep(30)
    assert.equal(permCalls, 1, 'Shift+Tab blocked by shell viewer')
    assert.equal(internals.imageController.isImagePathsExpanded, true, 'Ctrl+O blocked by shell viewer')
    assert.equal(internals.localShell.hasViewer, true, 'shell viewer still open')
  } finally {
    await h.app.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('M3-4b: probeTerminalAppearance callbacks are ignored after dispose()', async () => {
  const h = await createHarness({ start: false })
  type Colors = { background?: { r: number; g: number; b: number } }
  let lateReply: ((colors: Colors) => void) | undefined
  const query = deferred<Colors>()
  const tuiWithQuery = h.app.tui as unknown as {
    queryTerminalColors: (opts: { timeoutMs: number; onLateReply?: (colors: Colors) => void }) => Promise<Colors>
  }
  tuiWithQuery.queryTerminalColors = (opts) => {
    lateReply = opts.onLateReply
    return query.promise
  }

  internalsOf(h.app).probeTerminalAppearance()
  assert.ok(lateReply)

  await h.app.dispose()

  let surfaceCalls = 0
  const drawer = (h.app as unknown as { drawer: { setSurfaceColors: (c: unknown) => void } }).drawer
  drawer.setSurfaceColors = () => { surfaceCalls += 1 }
  let invalidateCalls = 0
  h.app.tui.invalidate = () => { invalidateCalls += 1 }
  let renderCalls = 0
  const tuiWithRender = h.app.tui as unknown as { requestRender: (force?: boolean) => void }
  tuiWithRender.requestRender = () => { renderCalls += 1 }

  lateReply!({ background: { r: 252, g: 252, b: 252 } })
  query.resolve({ background: { r: 252, g: 252, b: 252 } })
  await sleep(20)

  assert.equal(surfaceCalls, 0)
  assert.equal(invalidateCalls, 0)
  assert.equal(renderCalls, 0)
})

test('M3-flicker: repeated session switches, cards and overlays keep zero 2J/3J and paired DEC 2026', async () => {
  const mt = new MemoryTerminal(110, 30, false)
  const engine = new MockEngine({ initialHistory: { 'target-sess': makeHistory() } })
  const init = await engine.init()
  const created = await engine.createSession({ cwd: process.cwd() })
  const app = new DshTuiApp(engine, init, created, {
    version: '0.1.0',
    terminal: mt,
    locale: 'en',
    readClipboard: () => '',
    writeClipboard: () => true,
  })
  app.start()
  app.tui.renderNow()
  mt.consumeWrites()

  const captured: string[] = []
  try {
    for (let round = 0; round < 3; round += 1) {
      engine.emit({ kind: 'approval.requested', requestId: `flicker-ap-${round}`, toolName: 'bash' })
      app.tui.renderNow()
      captured.push(mt.consumeWrites())
      mt.emitInput('\x1b')
      await app.submitPrompt('/mode')
      app.tui.renderNow()
      captured.push(mt.consumeWrites())
      mt.emitInput('\x1b')
      await app.submitPrompt('/new')
      await app.submitPrompt('/clear')
      await app.submitPrompt('/resume target-sess')
      await app.submitPrompt('/mode chat')
      app.tui.renderNow()
      captured.push(mt.consumeWrites())
    }
    await sleep(30)
    app.tui.renderNow()
    captured.push(mt.consumeWrites())

    const all = captured.join('')
    const count = (needle: string) => all.split(needle).length - 1
    assert.equal(count('\x1b[2J'), 0, 'zero clear2J during session switches')
    assert.equal(count('\x1b[3J'), 0, 'zero clear3J during session switches')
    const decH = count('\x1b[?2026h')
    const decL = count('\x1b[?2026l')
    assert.ok(decH > 0, 'DEC 2026 frames emitted')
    assert.equal(decH, decL, `DEC 2026 paired (${decH} vs ${decL})`)
  } finally {
    await app.dispose()
  }
})
