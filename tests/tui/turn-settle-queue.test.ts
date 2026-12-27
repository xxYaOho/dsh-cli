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

function statusBarPlain(app: DshTuiApp): string {
  app.tui.renderNow()
  return app.statusBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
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
    assert.ok(statusBarPlain(h.app).includes('已插话'), 'status bar should acknowledge the inserted message')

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

test('Message insert: Ctrl+Enter is ignored while an approval card owns input', async () => {
  const h = await createHarness(async (ctx) => {
    await ctx.requestApproval({ toolName: 'bash', reason: '需要权限' }).catch(() => {})
  })
  try {
    await h.app.submitPrompt('触发审批')
    await waitFor(() => h.app.getActiveCardKind() === 'approval', 2000, 'approval card')
    h.app.editor.setText('不应插话')
    h.mt.emitInput('\x1b[13;5u')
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
    const statusText = h.app.statusBar.render(120).map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(statusText.includes('后端已断开'))
  } finally {
    await h.app.dispose()
  }
})
