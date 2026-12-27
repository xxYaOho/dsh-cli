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
