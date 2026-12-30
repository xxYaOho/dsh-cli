import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { MockEngine, type MockTurnDriver } from '../../dist/protocol/mock-engine.js'
import { ProtocolError, type TurnSendParams } from '../../dist/protocol/types.js'
import { DshTuiApp } from '../../dist/tui/app.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await sleep(10)
  }
}

async function createHarness(driver: MockTurnDriver) {
  const mt = new MemoryTerminal(110, 32, false)
  const engine = new MockEngine({
    initialStatus: { cwd: process.cwd(), branch: 'main' },
    onTurn: driver,
  })
  const init = await engine.init()
  const created = await engine.createSession({ cwd: process.cwd() })
  const app = new DshTuiApp(engine, init, created, {
    version: '0.1.0',
    terminal: mt,
    locale: 'zh',
    presetFiles: ['README.md'],
    readClipboard: () => '',
    writeClipboard: () => true,
  })
  app.start()
  app.tui.renderNow()
  await sleep(15)
  return { mt, engine, app }
}

function screenPlain(app: DshTuiApp): string {
  app.tui.renderNow()
  return app.tui.getScreenLines().map((l) => stripTerminalSequences(l)).join('\n')
}

function hintBarPlain(app: DshTuiApp): string {
  app.tui.renderNow()
  return app.hintBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
}

function transcriptPlain(app: DshTuiApp): string {
  app.tui.renderNow()
  return app.transcript.render(140).map((line) => stripTerminalSequences(line)).join('\n')
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1
}

test('Message insert: Ctrl+Enter steers the running turn without consuming queued follow-ups, while Enter still queues', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let turnCount = 0
  const h = await createHarness(async (ctx) => {
    turnCount += 1
    if (turnCount === 1) {
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: '首轮运行中' })
      await firstGate
      return
    }
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: `第 ${turnCount} 轮完成` })
  })
  try {
    await h.app.submitPrompt('开始任务')
    await h.app.submitPrompt('先排队一条')
    assert.equal(h.app.isRunning, true)
    assert.equal(h.app.queuedCount, 1)
    assert.equal(h.engine.sentTurns.length, 1)

    // 空草稿按插话键不消费本地队列，也不发送。
    h.mt.emitInput('\x1b[13;5u')
    assert.equal(h.engine.sentTurns.length, 1)
    assert.equal(h.app.queuedCount, 1)

    h.app.editor.setText('插入到当前轮')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => h.engine.sentTurns.length === 2, 1000, 'Ctrl+Enter steer call')
    assert.equal(h.engine.sentTurns[1]?.text, '插入到当前轮')
    assert.equal(h.engine.sentTurns[1]?.mode, 'steer')
    assert.equal(h.app.editor.getText(), '')
    assert.equal(h.app.queuedCount, 1, 'steer must leave local follow-up queue intact')
    assert.equal(h.app.isRunning, true, 'steer must not start a new turn')
    assert.ok(screenPlain(h.app).includes('插入到当前轮'), 'steered message stays visible in transcript')
    assert.ok(hintBarPlain(h.app).includes('已插话'), 'hint bar should acknowledge the inserted message')

    h.app.editor.setText('再排一条')
    h.mt.emitInput('\r')
    await waitFor(() => h.app.queuedCount === 2, 1000, 'Enter still queues while running')
    assert.equal(h.engine.sentTurns.length, 2)
    assert.equal(h.app.editor.getText(), '')

    releaseFirst()
    await waitFor(() => !h.app.isRunning && h.app.queuedCount === 0, 3000, 'queued follow-ups flushed')
    assert.deepEqual(
      h.engine.sentTurns.map((turn: TurnSendParams) => [turn.text, turn.mode]),
      [
        ['开始任务', 'followup'],
        ['插入到当前轮', 'steer'],
        ['先排队一条', 'followup'],
        ['再排一条', 'followup'],
      ],
    )
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('Message insert: steer lifecycle shows submitted, claimed, and discarded states on the user bubble', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const h = await createHarness(async (ctx) => {
    if (ctx.params.text === '启动长回合') {
      await firstGate
      return
    }
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: '完成' })
  })
  try {
    await h.app.submitPrompt('启动长回合')

    h.app.editor.setText('第一条插话')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => h.engine.sentTurns.length === 2, 1000, 'first steer sent')
    const firstMessageId = h.engine.sentMessageIds[1]!
    await waitFor(
      () => transcriptPlain(h.app).includes('插话已提交 · 当前步骤结束后生效'),
      1000,
      'first steer pending state',
    )
    assert.ok(hintBarPlain(h.app).includes('已插话'))

    h.engine.emit({ kind: 'steer.received', messageId: firstMessageId })
    const received = transcriptPlain(h.app)
    assert.ok(received.includes('插话已接收 · 准备进入下一步'), received)
    assert.ok(!received.includes('插话已读取'), received)
    assert.ok(hintBarPlain(h.app).includes('插话已接收 · 准备进入下一步'), hintBarPlain(h.app))

    h.engine.emit({ kind: 'steer.requeued', messageId: firstMessageId })
    const requeued = transcriptPlain(h.app)
    assert.ok(requeued.includes('插话已退回队列 · 等待下一步'), requeued)
    assert.ok(hintBarPlain(h.app).includes('插话已退回队列 · 等待下一步'), hintBarPlain(h.app))

    h.engine.emit({ kind: 'steer.received', messageId: firstMessageId })
    h.engine.emit({ kind: 'steer.claimed', messageId: firstMessageId })
    const claimed = transcriptPlain(h.app)
    assert.ok(claimed.includes('第一条插话'), claimed)
    assert.ok(claimed.includes('插话已读取'), claimed)
    assert.ok(!claimed.includes('当前步骤结束后生效'), claimed)
    assert.ok(hintBarPlain(h.app).includes('插话已读取'), hintBarPlain(h.app))

    // Terminal claimed state is not overwritten by stale non-terminal or discard events.
    h.engine.emit({ kind: 'steer.discarded', messageId: firstMessageId })
    h.engine.emit({ kind: 'steer.requeued', messageId: firstMessageId })
    const stillClaimed = transcriptPlain(h.app)
    assert.equal(countOccurrences(stillClaimed, '插话已读取'), 1, stillClaimed)
    assert.ok(!stillClaimed.includes('插话未读取 · 已取消'), stillClaimed)

    h.app.editor.setText('第二条插话')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => h.engine.sentTurns.length === 3, 1000, 'second steer sent')
    const secondMessageId = h.engine.sentMessageIds[2]!
    await waitFor(
      () => transcriptPlain(h.app).includes('插话已提交 · 当前步骤结束后生效'),
      1000,
      'second steer pending state',
    )

    h.engine.emit({ kind: 'steer.discarded', messageId: secondMessageId })
    const discarded = transcriptPlain(h.app)
    assert.ok(discarded.includes('第二条插话'), discarded)
    assert.ok(discarded.includes('插话未读取 · 已取消'), discarded)
    assert.ok(!discarded.includes('插话已提交 · 当前步骤结束后生效'), discarded)
    assert.ok(hintBarPlain(h.app).includes('插话未读取 · 已取消'), hintBarPlain(h.app))

    // Terminal discarded state is not revived by late claim/receive events.
    h.engine.emit({ kind: 'steer.received', messageId: secondMessageId })
    h.engine.emit({ kind: 'steer.claimed', messageId: secondMessageId })
    const stillDiscarded = transcriptPlain(h.app)
    assert.equal(countOccurrences(stillDiscarded, '插话未读取 · 已取消'), 1, stillDiscarded)
    assert.equal(countOccurrences(stillDiscarded, '插话已读取'), 1, stillDiscarded)

    const history = (h.app as unknown as { sessionHistory: Array<{ role: string; text: string }> }).sessionHistory
    assert.ok(history.some((entry) => entry.text === '第一条插话'), 'claimed steer stays in session history')
    assert.ok(!history.some((entry) => entry.text === '第二条插话'), 'discarded steer leaves session history')
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('Message insert: steer claimed before sendTurn resolves is applied when the message id binds', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const h = await createHarness(async (ctx) => {
    if (ctx.params.text === '启动长回合') {
      await firstGate
      return
    }
  })
  const originalSendTurn = h.engine.sendTurn.bind(h.engine)
  h.engine.sendTurn = async (params) => {
    const result = await originalSendTurn(params)
    if (params.mode === 'steer') h.engine.emit({ kind: 'steer.claimed', messageId: result.messageId })
    return result
  }
  try {
    await h.app.submitPrompt('启动长回合')
    h.app.editor.setText('抢跑插话')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => h.engine.sentTurns.length === 2, 1000, 'steer sent')
    await waitFor(() => transcriptPlain(h.app).includes('插话已读取'), 1000, 'buffered claimed state applied')
    assert.ok(!transcriptPlain(h.app).includes('当前步骤结束后生效'), transcriptPlain(h.app))
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('Message insert: cancelling a running turn consumes the bridge discard event and marks pending steers discarded', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const h = await createHarness(async (ctx) => {
    if (ctx.params.text === '启动长回合') {
      await firstGate
      return
    }
  })
  try {
    await h.app.submitPrompt('启动长回合')
    h.app.editor.setText('待取消插话')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => h.engine.sentTurns.length === 2, 1000, 'steer sent')
    const steerMessageId = h.engine.sentMessageIds[1]!
    await waitFor(
      () => transcriptPlain(h.app).includes('插话已提交 · 当前步骤结束后生效'),
      1000,
      'steer pending before cancel',
    )

    const originalCancel = h.engine.cancelTurn.bind(h.engine)
    h.engine.cancelTurn = async (params) => {
      // Real bridge order: inbox discard is reported before turn.finished(cancelled).
      h.engine.emit({ kind: 'steer.discarded', messageId: steerMessageId })
      assert.ok(
        transcriptPlain(h.app).includes('插话未读取 · 已取消'),
        'explicit bridge discard must mark the bubble before turn.finished',
      )
      return originalCancel(params)
    }

    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning, 1500, 'turn cancelled')
    const plain = transcriptPlain(h.app)
    assert.ok(plain.includes('待取消插话'), plain)
    assert.ok(plain.includes('插话未读取 · 已取消'), plain)
    assert.ok(plain.includes('本轮已取消'), plain)
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('Message insert: turn.finished cancelled still discards unresolved steers when no discard event arrives', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const h = await createHarness(async (ctx) => {
    if (ctx.params.text === '启动长回合') {
      await firstGate
      return
    }
  })
  try {
    await h.app.submitPrompt('启动长回合')
    h.app.editor.setText('无事件兜底插话')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => h.engine.sentTurns.length === 2, 1000, 'steer sent')
    await waitFor(
      () => transcriptPlain(h.app).includes('插话已提交 · 当前步骤结束后生效'),
      1000,
      'steer pending before cancel',
    )
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning, 1500, 'turn cancelled')
    assert.ok(transcriptPlain(h.app).includes('插话未读取 · 已取消'))
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('Message insert: a cancelled turn before sendTurn resolves keeps the steer discarded', async () => {
  let releaseTurn!: () => void
  const turnGate = new Promise<void>((resolve) => {
    releaseTurn = resolve
  })
  let turnId = ''
  const h = await createHarness(async (ctx) => {
    if (ctx.params.text === '启动长回合') {
      turnId = ctx.turnId
      await turnGate
    }
  })
  let steerParams: TurnSendParams | undefined
  let resolveSteer!: (result: { accepted: true; messageId: string }) => void
  let markSteerStarted!: () => void
  const steerStarted = new Promise<void>((resolve) => {
    markSteerStarted = resolve
  })
  const originalSend = h.engine.sendTurn.bind(h.engine)
  h.engine.sendTurn = async (params) => {
    if (params.mode !== 'steer') return originalSend(params)
    steerParams = params
    markSteerStarted()
    return await new Promise((resolve) => {
      resolveSteer = resolve
    })
  }
  try {
    await h.app.submitPrompt('启动长回合')
    h.app.editor.setText('取消前提交的插话')
    h.mt.emitInput('\x1b[13;5u')
    await steerStarted
    await waitFor(() => transcriptPlain(h.app).includes('插话提交中…'), 1000, 'submitting bubble')
    assert.ok(turnId !== '')
    const messageId = steerParams?.messageId
    assert.ok(messageId !== undefined)

    h.engine.emit({ kind: 'turn.finished', turnId, reason: 'cancelled' })
    await waitFor(() => transcriptPlain(h.app).includes('插话未读取 · 已取消'), 1000, 'cancelled steer state')
    resolveSteer({ accepted: true, messageId })
    await sleep(20)
    const plain = transcriptPlain(h.app)
    assert.ok(plain.includes('插话未读取 · 已取消'), plain)
    assert.ok(!plain.includes('插话已提交 · 当前步骤结束后生效'), plain)
    const history = (h.app as unknown as { sessionHistory: Array<{ role: string; text: string }> }).sessionHistory
    assert.ok(!history.some((entry) => entry.text === '取消前提交的插话'))
  } finally {
    releaseTurn()
    await h.app.dispose()
  }
})

test('Message insert: sendTurn rejection does not overwrite a claimed steer and late claim upgrades failed', async () => {
  let releaseTurn!: () => void
  const turnGate = new Promise<void>((resolve) => {
    releaseTurn = resolve
  })
  const h = await createHarness(async (ctx) => {
    if (ctx.params.text === '启动长回合') {
      await turnGate
      return
    }
  })
  let scenario: 'claimed-before-reject' | 'reject-then-late-claim' = 'claimed-before-reject'
  let steerMessageId = ''
  const originalSend = h.engine.sendTurn.bind(h.engine)
  h.engine.sendTurn = async (params) => {
    if (params.mode !== 'steer') return originalSend(params)
    steerMessageId = params.messageId ?? ''
    if (scenario === 'claimed-before-reject') {
      h.engine.emit({ kind: 'steer.claimed', messageId: steerMessageId })
      throw new Error('response lost after claim')
    }
    throw new Error('response lost before claim')
  }
  try {
    await h.app.submitPrompt('启动长回合')
    h.app.editor.setText('已读取但响应丢失')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => transcriptPlain(h.app).includes('插话已读取'), 1000, 'claimed before reject')
    await waitFor(() => transcriptPlain(h.app).includes('response lost after claim'), 1000, 'reject visible')
    const firstPlain = transcriptPlain(h.app)
    assert.ok(firstPlain.includes('插话已读取'), firstPlain)
    assert.ok(!firstPlain.includes('插话发送失败'), firstPlain)
    const history = (h.app as unknown as { sessionHistory: Array<{ role: string; text: string }> }).sessionHistory
    assert.ok(history.some((entry) => entry.text === '已读取但响应丢失'))

    scenario = 'reject-then-late-claim'
    h.app.editor.setText('失败后迟到的已读取')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => transcriptPlain(h.app).includes('插话发送失败'), 1000, 'failed steer visible')
    await waitFor(() => transcriptPlain(h.app).includes('response lost before claim'), 1000, 'second reject visible')
    const failedPlain = transcriptPlain(h.app)
    assert.equal(countOccurrences(failedPlain, '插话已读取'), 1, failedPlain)
    assert.equal(countOccurrences(failedPlain, '插话发送失败'), 1, failedPlain)
    assert.ok(!history.some((entry) => entry.text === '失败后迟到的已读取'))

    h.engine.emit({ kind: 'steer.claimed', messageId: steerMessageId })
    const recoveredPlain = transcriptPlain(h.app)
    assert.equal(countOccurrences(recoveredPlain, '插话已读取'), 2, recoveredPlain)
    assert.equal(countOccurrences(recoveredPlain, '插话发送失败'), 0, recoveredPlain)
    assert.ok(history.some((entry) => entry.text === '失败后迟到的已读取'))

    h.engine.emit({ kind: 'steer.discarded', messageId: steerMessageId })
    assert.equal(countOccurrences(transcriptPlain(h.app), '插话已读取'), 2, 'claimed stays terminal')
    assert.ok(history.some((entry) => entry.text === '失败后迟到的已读取'))
  } finally {
    releaseTurn()
    await h.app.dispose()
  }
})

test('Message insert: multiple steers keep per-bubble states, hint, and history across partial claim and discard', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const h = await createHarness(async (ctx) => {
    if (ctx.params.text === '启动长回合') {
      await firstGate
      return
    }
  })
  try {
    await h.app.submitPrompt('启动长回合')
    h.app.editor.setText('插话甲')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => h.engine.sentTurns.length === 2, 1000, 'first steer sent')
    h.app.editor.setText('插话乙')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => h.engine.sentTurns.length === 3, 1000, 'second steer sent')
    const firstId = h.engine.sentMessageIds[1]!
    const secondId = h.engine.sentMessageIds[2]!
    await waitFor(
      () => countOccurrences(transcriptPlain(h.app), '插话已提交 · 当前步骤结束后生效') === 2,
      1000,
      'both steers pending',
    )
    const history = (h.app as unknown as { sessionHistory: Array<{ role: string; text: string }> }).sessionHistory

    h.engine.emit({ kind: 'steer.claimed', messageId: firstId })
    const partial = transcriptPlain(h.app)
    assert.equal(countOccurrences(partial, '插话已读取'), 1, partial)
    assert.equal(countOccurrences(partial, '插话已提交 · 当前步骤结束后生效'), 1, partial)
    assert.ok(hintBarPlain(h.app).includes('已插话 · 当前步骤结束后生效'), hintBarPlain(h.app))
    assert.ok(history.some((entry) => entry.text === '插话甲'))
    assert.ok(history.some((entry) => entry.text === '插话乙'))

    h.engine.emit({ kind: 'steer.discarded', messageId: secondId })
    const settled = transcriptPlain(h.app)
    assert.equal(countOccurrences(settled, '插话已读取'), 1, settled)
    assert.equal(countOccurrences(settled, '插话未读取 · 已取消'), 1, settled)
    assert.equal(countOccurrences(settled, '插话已提交 · 当前步骤结束后生效'), 0, settled)
    assert.ok(hintBarPlain(h.app).includes('插话未读取 · 已取消'), hintBarPlain(h.app))
    assert.ok(history.some((entry) => entry.text === '插话甲'))
    assert.ok(!history.some((entry) => entry.text === '插话乙'))
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('Message insert: disconnect discards unresolved steers but keeps claimed steers', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const h = await createHarness(async (ctx) => {
    if (ctx.params.text === '启动长回合') {
      await firstGate
      return
    }
  })
  try {
    await h.app.submitPrompt('启动长回合')
    h.app.editor.setText('已读取插话')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => h.engine.sentTurns.length === 2, 1000, 'first steer sent')
    h.app.editor.setText('待断连插话')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => h.engine.sentTurns.length === 3, 1000, 'second steer sent')
    const firstId = h.engine.sentMessageIds[1]!
    const history = (h.app as unknown as { sessionHistory: Array<{ role: string; text: string }> }).sessionHistory

    h.engine.emit({ kind: 'steer.claimed', messageId: firstId })
    h.engine.simulateDisconnect({ reason: 'test disconnect' })
    await sleep(10)
    const plain = transcriptPlain(h.app)
    assert.equal(countOccurrences(plain, '插话已读取'), 1, plain)
    assert.equal(countOccurrences(plain, '插话未读取 · 已取消'), 1, plain)
    assert.ok(plain.includes('后端连接已断开'), plain)
    assert.ok(history.some((entry) => entry.text === '已读取插话'))
    assert.ok(!history.some((entry) => entry.text === '待断连插话'))
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('Message insert: stale image steer settling after session switch cannot leak into the new session', async () => {
  interface SteerInternals {
    pendingShellContext: unknown[]
    sessionHistory: Array<{ role: string; text: string }>
    steerRecordsByMessageId: Map<string, { state: string }>
    pushPendingShellContext(record: unknown): void
    dispatchSteer(item: {
      text: string
      modelText: string
      files: string[]
      images: Array<{ index: number; path: string }>
      displayImages: Array<{ index: number; path: string }>
    }): Promise<void>
    createFreshSession(clearScreen: boolean): Promise<void>
  }

  const runCase = async (outcome: 'reject' | 'resolve'): Promise<void> => {
    let releaseTurn!: () => void
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve
    })
    const h = await createHarness(async (ctx) => {
      if (ctx.params.text === '旧回合') await turnGate
    })
    let pendingParams: TurnSendParams | undefined
    let resolveSend!: (result: { accepted: true; messageId: string }) => void
    let rejectSend!: (error: Error) => void
    let markSteerStarted!: () => void
    const steerStarted = new Promise<void>((resolve) => {
      markSteerStarted = resolve
    })
    const originalSend = h.engine.sendTurn.bind(h.engine)
    h.engine.sendTurn = async (params) => {
      if (params.mode !== 'steer') return originalSend(params)
      pendingParams = params
      markSteerStarted()
      return await new Promise((resolve, reject) => {
        resolveSend = resolve
        rejectSend = reject
      })
    }
    try {
      await h.app.submitPrompt('旧回合')
      const internals = h.app as unknown as SteerInternals
      internals.pushPendingShellContext({
        id: 1,
        command: 'printf OLD_SECRET',
        cwd: '/tmp',
        startedAt: 0,
        timeoutMs: 1000,
        output: 'OLD_SECRET\n',
        outputTruncated: false,
        revision: 1,
        status: 'success',
        exitCode: 0,
        signal: null,
        durationMs: 1,
        timedOut: false,
        cancelled: false,
      })
      const oldSessionId = h.app.sessionId
      const pendingSteer = internals.dispatchSteer({
        text: '旧带图插话',
        modelText: '旧带图插话',
        files: [],
        images: [{ index: 1, path: '/tmp/old-image.png' }],
        displayImages: [{ index: 1, path: '/tmp/old-image.png' }],
      })
      await steerStarted
      assert.ok(pendingParams?.text.includes('OLD_SECRET'), 'old shell context must be attached to the pending steer')
      const oldMessageId = pendingParams?.messageId
      assert.ok(oldMessageId !== undefined)
      const oldRecord = internals.steerRecordsByMessageId.get(oldMessageId)
      assert.ok(oldRecord)

      releaseTurn()
      await waitFor(() => !h.app.isRunning, 2000, 'old turn finished')
      await internals.createFreshSession(false)
      assert.notEqual(h.app.sessionId, oldSessionId)
      assert.equal(internals.pendingShellContext.length, 0)
      assert.equal(internals.sessionHistory.length, 0)
      assert.equal(internals.steerRecordsByMessageId.size, 0)
      const hintBefore = hintBarPlain(h.app)

      if (outcome === 'reject') {
        rejectSend(new ProtocolError('SESSION_NOT_ACTIVE', `Session ${oldSessionId} is not the active Bridge session`))
      } else {
        resolveSend({ accepted: true, messageId: oldMessageId })
      }
      await pendingSteer
      await sleep(20)

      assert.equal(internals.pendingShellContext.length, 0, 'stale shell context must not return to the new session')
      assert.equal(internals.sessionHistory.length, 0, 'stale steer must not enter the new session history')
      assert.equal(internals.steerRecordsByMessageId.size, 0, 'stale message id must not enter the new session index')
      assert.equal(hintBarPlain(h.app), hintBefore, 'new session hint bar must stay unchanged')
      const plain = transcriptPlain(h.app)
      assert.ok(!plain.includes('SESSION_NOT_ACTIVE'), plain)
      assert.ok(!plain.includes('操作失败'), plain)
      assert.ok(!plain.includes('插话已提交 · 当前步骤结束后生效'), plain)
      assert.equal(oldRecord?.state, 'discarded', 'stale record settles silently on its own')
    } finally {
      releaseTurn()
      await h.app.dispose()
    }
  }

  await runCase('reject')
  await runCase('resolve')
})

test('Message insert fallback: Ctrl+X then Ctrl+S steers, unrelated keys pass through, and idle shortcut submits normally', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const h = await createHarness(async (ctx) => {
    if (ctx.params.text === '运行中任务') {
      await firstGate
      return
    }
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: '完成' })
  })
  try {
    await h.app.submitPrompt('运行中任务')

    h.mt.emitInput('\x18')
    h.mt.emitInput('a')
    assert.equal(h.app.editor.getText(), 'a', 'non-chord key after Ctrl+X must still reach the editor')

    h.app.editor.setText('兜底插话')
    h.mt.emitInput('\x18')
    h.mt.emitInput('\x13')
    await waitFor(() => h.engine.sentTurns.some((turn) => turn.mode === 'steer'), 1000, 'chord steer call')
    assert.equal(h.engine.sentTurns[1]?.text, '兜底插话')
    assert.equal(h.engine.sentTurns[1]?.mode, 'steer')
    assert.equal(h.app.editor.getText(), '')

    releaseFirst()
    await waitFor(() => !h.app.isRunning, 2000, 'running turn finished')

    h.app.editor.setText('空闲提交')
    h.mt.emitInput('\x1b[27;5;13~')
    await waitFor(() => h.engine.sentTurns.length === 3, 1000, 'idle modifyOtherKeys Ctrl+Enter submit')
    assert.equal(h.engine.sentTurns[2]?.text, '空闲提交')
    assert.equal(h.engine.sentTurns[2]?.mode, 'followup')
    assert.equal(h.app.editor.getText(), '')
    await waitFor(() => !h.app.isRunning, 2000, 'idle submit turn finished')
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('Message insert: Ctrl+S steers in raw and Kitty encodings, ignores key release, and submits when idle', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let turnCount = 0
  const h = await createHarness(async (ctx) => {
    turnCount += 1
    if (turnCount === 1) {
      await firstGate
      return
    }
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: '完成' })
  })
  try {
    await h.app.submitPrompt('运行中任务')
    await h.app.submitPrompt('排队一条')
    assert.equal(h.app.queuedCount, 1)

    // 空草稿按 Ctrl+S 不消费队列，Kitty 释放事件也不应触发第二次发送。
    h.mt.emitInput('\x1b[115;5u')
    h.mt.emitInput('\x1b[115;5:3u')
    await sleep(30)
    assert.equal(h.engine.sentTurns.length, 1)
    assert.equal(h.app.queuedCount, 1)

    h.app.editor.setText('Kitty 插话')
    h.mt.emitInput('\x1b[115;5u')
    h.mt.emitInput('\x1b[115;5:3u')
    await waitFor(() => h.engine.sentTurns.length === 2, 1000, 'Kitty Ctrl+S steer call')
    assert.equal(h.engine.sentTurns[1]?.text, 'Kitty 插话')
    assert.equal(h.engine.sentTurns[1]?.mode, 'steer')
    assert.equal(h.app.editor.getText(), '')
    assert.equal(h.app.queuedCount, 1, 'Ctrl+S steer must leave local follow-up queue intact')

    h.app.editor.setText('raw 插话')
    h.mt.emitInput('\x13')
    await waitFor(() => h.engine.sentTurns.length === 3, 1000, 'raw Ctrl+S steer call')
    assert.equal(h.engine.sentTurns[2]?.text, 'raw 插话')
    assert.equal(h.engine.sentTurns[2]?.mode, 'steer')
    assert.equal(h.app.queuedCount, 1)
    await sleep(30)
    assert.equal(h.engine.sentTurns.length, 3, 'Ctrl+S release event must not steer twice')

    releaseFirst()
    await waitFor(() => !h.app.isRunning && h.app.queuedCount === 0, 3000, 'turn and queue settle')
    assert.equal(h.engine.sentTurns[3]?.text, '排队一条')

    h.app.editor.setText('空闲 Ctrl+S 提交')
    h.mt.emitInput('\x1b[115;5u')
    await waitFor(() => h.engine.sentTurns.length === 5, 1000, 'idle Ctrl+S submit')
    assert.equal(h.engine.sentTurns[4]?.text, '空闲 Ctrl+S 提交')
    assert.equal(h.engine.sentTurns[4]?.mode, 'followup')
    assert.equal(h.app.editor.getText(), '')
    await waitFor(() => !h.app.isRunning, 2000, 'idle submit turn finished')
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('Message insert: Caps Lock Kitty Ctrl+S normalizes to Ctrl+S and ignores release', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const h = await createHarness(async (ctx) => {
    if (ctx.params.text === '运行中任务') {
      await firstGate
      return
    }
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: '完成' })
  })
  try {
    await h.app.submitPrompt('运行中任务')
    h.app.editor.setText('CapsLock 插话')
    // 83='S', modifier 69 = caps_lock(64) + ctrl(4) + 1；Rex/Ghostty 在 Caps Lock
    // 开启时可产生这种变体，pi-tui 默认不会把它匹配为 ctrl+s。
    h.mt.emitInput('\x1b[83;69u')
    h.mt.emitInput('\x1b[83;69:3u')
    await waitFor(() => h.engine.sentTurns.length === 2, 1000, 'Caps Lock Ctrl+S steer call')
    assert.equal(h.engine.sentTurns[1]?.text, 'CapsLock 插话')
    assert.equal(h.engine.sentTurns[1]?.mode, 'steer')
    assert.equal(h.app.editor.getText(), '')
    await sleep(30)
    assert.equal(h.engine.sentTurns.length, 2, 'Caps Lock Ctrl+S release must not steer twice')
    releaseFirst()
    await waitFor(() => !h.app.isRunning, 2000, 'turn finished')
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('Message insert: Ctrl+Enter and Ctrl+S are ignored while an approval card owns input', async () => {
  const h = await createHarness(async (ctx) => {
    await ctx.requestApproval({ toolName: 'bash', reason: '需要权限' }).catch(() => {})
  })
  try {
    await h.app.submitPrompt('触发审批')
    await waitFor(() => h.app.getActiveCardKind() === 'approval', 2000, 'approval card')
    h.app.editor.setText('不应插话')
    h.mt.emitInput('\x1b[13;5u')
    h.mt.emitInput('\x1b[115;5u')
    h.mt.emitInput('\x13')
    await sleep(30)
    assert.equal(h.engine.sentTurns.length, 1)
    assert.equal(h.app.editor.getText(), '不应插话')
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning && !h.app.hasActiveCard(), 2000, 'approval card cancelled')
  } finally {
    await h.app.dispose()
  }
})

test('H1: local settle when cancelTurn returns cancelled:false still flushes queued follow-up', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((r) => {
    releaseFirst = r
  })
  let turnCount = 0
  const h = await createHarness(async (ctx) => {
    turnCount += 1
    if (turnCount === 1) {
      await firstGate
      return
    }
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: '第二条完成' })
  })
  try {
    await h.app.submitPrompt('第一条')
    assert.equal(h.app.isRunning, true)
    await h.app.submitPrompt('排队第二条')
    assert.equal(h.app.queuedCount, 1)

    h.engine.cancelTurn = async () => ({ cancelled: false })
    await (h.app as unknown as { requestCancelTurn(): Promise<void> }).requestCancelTurn()

    assert.equal(h.engine.sentTurns.length, 2, 'queued follow-up must be dispatched after local cancel settle')
    await waitFor(() => !h.app.isRunning && h.app.queuedCount === 0, 3000, 'second turn settled')
    assert.equal(h.engine.sentTurns.map((t: TurnSendParams) => t.text)[1], '排队第二条')
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('H1: failed sendTurn reports error and advances remaining queued follow-ups', async () => {
  const sendCalls: string[] = []
  let rejectFirst!: (err: Error) => void
  const firstSendGate = new Promise<never>((_, rej) => {
    rejectFirst = rej
  })
  const h = await createHarness(async (ctx) => {
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: '后续轮回复' })
  })
  const origSend = h.engine.sendTurn.bind(h.engine)
  h.engine.sendTurn = async (params: TurnSendParams) => {
    sendCalls.push(params.text)
    if (sendCalls.length === 1) return firstSendGate
    return origSend(params)
  }
  try {
    const firstSubmit = h.app.submitPrompt('会失败的第一条')
    await h.app.submitPrompt('失败后仍排队的第二条')
    assert.equal(h.app.queuedCount, 1)

    rejectFirst(new Error('gateway timeout'))
    await firstSubmit

    assert.deepEqual(sendCalls, ['会失败的第一条', '失败后仍排队的第二条'])
    assert.equal(h.app.queuedCount, 0)
    await waitFor(() => !h.app.isRunning, 3000, 'second turn finished')
    assert.ok(screenPlain(h.app).includes('gateway timeout'), 'send failure error must remain visible in transcript')
  } finally {
    await h.app.dispose()
  }
})

test('H1 safety: transport failure disconnect does NOT dispatch queued messages to dead backend', async () => {
  const sendCalls: string[] = []
  let rejectFirst!: (err: Error) => void
  const firstSendGate = new Promise<never>((_, rej) => {
    rejectFirst = rej
  })
  const h = await createHarness(async () => {})
  const origSend = h.engine.sendTurn.bind(h.engine)
  h.engine.sendTurn = async (params: TurnSendParams) => {
    sendCalls.push(params.text)
    if (sendCalls.length === 1) return firstSendGate
    return origSend(params)
  }
  try {
    const firstSubmit = h.app.submitPrompt('断连中的第一条')
    await h.app.submitPrompt('不应发出的排队消息')
    assert.equal(h.app.queuedCount, 1)

    rejectFirst(new ProtocolError('SOCKET_CLOSED', 'socket closed'))
    await firstSubmit

    assert.deepEqual(sendCalls, ['断连中的第一条'])
    assert.equal(h.app.queuedCount, 0)
    const hintText = h.app.hintBar.render(120).map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(hintText.includes('后端已断开'), hintText)
  } finally {
    await h.app.dispose()
  }
})
