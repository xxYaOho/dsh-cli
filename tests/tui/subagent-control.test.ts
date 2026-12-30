import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import {
  ProtocolError,
  type AgentInterruptResult,
  type AgentSendParams,
  type AgentSendResult,
} from '../../dist/protocol/types.js'
import { DshTuiApp } from '../../dist/tui/app.js'
import type { SidebarPanel } from '../../dist/tui/sidebar.js'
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
  const mt = new MemoryTerminal(110, 32, false)
  const engine = new MockEngine({
    initialStatus: { cwd: process.cwd(), branch: 'main' },
    onTurn: async (ctx) => {
      ctx.emit({
        kind: 'tool.started',
        turnId: ctx.turnId,
        callId: 'delegate-1',
        name: 'subagent',
        argumentsJson: JSON.stringify({ name: 'calc', description: '计算', prompt: 'p' }),
      })
      ctx.emit({
        kind: 'subagent.started',
        agentSessionId: 'child-1',
        parentSessionId: ctx.sessionId,
        parentCallId: 'delegate-1',
        name: 'calc',
        label: '计算一个加法问题',
        depth: 1,
        mode: 'continuable',
      })
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: '已委托子代理' })
    },
  })
  const init = await engine.init()
  const session = await engine.createSession({ cwd: process.cwd() })
  const app = new DshTuiApp(engine, init, session, { version: '0.1.0', terminal: mt })
  app.start()
  app.tui.renderNow()
  await app.submitPrompt('委托子代理计算')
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

function screenPlain(app: DshTuiApp): string {
  app.tui.renderNow()
  return app.tui.getScreenLines().map((line) => stripTerminalSequences(line)).join('\n')
}

function drawerPanel(app: DshTuiApp): SidebarPanel {
  return (app as unknown as { drawer: { panel: SidebarPanel } }).drawer.panel
}

// MockEngine declares these two control methods as always rejecting; tests override them.
function stubAgentSend(engine: MockEngine, handler: (params: AgentSendParams) => Promise<AgentSendResult>): void {
  ;(engine as unknown as { agentSend: typeof handler }).agentSend = handler
}

function stubAgentInterrupt(
  engine: MockEngine,
  handler: (params: { sessionId: string; agentSessionId: string }) => Promise<AgentInterruptResult>,
): void {
  ;(engine as unknown as { agentInterrupt: typeof handler }).agentInterrupt = handler
}

async function openProcessOnSubagent(h: Harness): Promise<void> {
  h.mt.emitInput('\x1b[1;2C')
  await sleep(10)
  assert.equal(h.app.isSidebarOpen, true)
  h.mt.emitInput('\x1b[A')
  await sleep(10)
  const screen = screenPlain(h.app)
  assert.ok(screen.includes('Subagent · calc'), screen)
  assert.ok(screen.includes('i prompt'), `subagent node must be focused: ${screen}`)
}

test('subagent prompt and interrupt RPC failures show failure toasts in the drawer', async () => {
  const h = await createHarness()
  try {
    let sent = 0
    stubAgentSend(h.engine, async () => {
      sent += 1
      throw new ProtocolError('SUBAGENT_NOT_CONTINUABLE', 'Subagent calc cannot receive messages')
    })
    let interrupted = 0
    stubAgentInterrupt(h.engine, async () => {
      interrupted += 1
      throw new ProtocolError('SUBAGENT_CONTROL_UNAVAILABLE', 'The DSH subagent control service is unavailable')
    })
    await openProcessOnSubagent(h)

    h.mt.emitInput('i')
    await sleep(10)
    for (const ch of '你好') h.mt.emitInput(ch)
    h.mt.emitInput('\r')
    await waitFor(() => screenPlain(h.app).includes('Send failed:'), 1500, 'prompt failure toast')
    const promptScreen = screenPlain(h.app)
    assert.ok(promptScreen.includes('Send failed: Subagent'), promptScreen)
    assert.ok(promptScreen.includes('…'), 'long failure toast truncates inside the drawer footer')
    assert.ok(!promptScreen.includes('Sent to calc'))
    assert.equal(sent, 1)

    h.mt.emitInput('x')
    await sleep(10)
    h.mt.emitInput('x')
    await waitFor(() => screenPlain(h.app).includes('Interrupt failed:'), 1500, 'interrupt failure toast')
    const interruptScreen = screenPlain(h.app)
    assert.ok(interruptScreen.includes('Interrupt failed: The DSH'), interruptScreen)
    assert.ok(!interruptScreen.includes('Interrupt requested for calc'))
    assert.equal(interrupted, 1)
  } finally {
    await h.close()
  }
})

test('Shift+Left closing the drawer drops a stale prompt draft; Enter after reopening does not send', async () => {
  const h = await createHarness()
  try {
    const sent: AgentSendParams[] = []
    stubAgentSend(h.engine, async (params) => {
      sent.push(params)
      return { messageId: `m-${sent.length}` }
    })
    await openProcessOnSubagent(h)
    h.mt.emitInput('i')
    await sleep(10)
    for (const ch of 'stale draft') h.mt.emitInput(ch)
    await sleep(10)
    assert.ok(screenPlain(h.app).includes('Prompt calc › stale draft'))

    h.mt.emitInput('\x1b[1;2D')
    await sleep(20)
    assert.equal(h.app.isSidebarOpen, false, 'Shift+Left closes the drawer')

    h.mt.emitInput('\x1b[1;2C')
    await sleep(20)
    assert.equal(h.app.isSidebarOpen, true, 'Shift+Right reopens the drawer')
    h.app.tui.renderNow()
    if (!screenPlain(h.app).includes('i prompt')) {
      h.mt.emitInput('\x1b[A')
      await sleep(10)
    }
    h.mt.emitInput('\r')
    await sleep(30)
    assert.equal(sent.length, 0, 'Enter after reopening must not send the dropped draft')
    assert.ok(!screenPlain(h.app).includes('Prompt calc ›'))

    h.mt.emitInput('i')
    await sleep(10)
    assert.ok(screenPlain(h.app).includes('Prompt calc › ▏'), 'fresh editor starts empty')
    h.mt.emitInput('h')
    h.mt.emitInput('i')
    h.mt.emitInput('\r')
    await waitFor(() => sent.length === 1, 1000, 'fresh prompt sent')
    assert.equal(sent[0]?.text, 'hi')
  } finally {
    await h.close()
  }
})

test('an approval card that steals focus clears an active subagent modal', async () => {
  const h = await createHarness()
  try {
    const sent: AgentSendParams[] = []
    stubAgentSend(h.engine, async (params) => {
      sent.push(params)
      return { messageId: 'm-1' }
    })
    await openProcessOnSubagent(h)
    h.mt.emitInput('i')
    await sleep(10)
    for (const ch of 'draft') h.mt.emitInput(ch)
    await sleep(10)

    h.app.handleEvent({ kind: 'approval.requested', requestId: 'req-1', toolName: 'bash' })
    h.app.tui.renderNow()
    assert.equal(h.app.isDrawerFocused, false)
    assert.equal(drawerPanel(h.app).capturesEscape(), false, 'focus loss drops the hidden prompt editor')

    h.mt.emitInput('\x1b')
    await sleep(20)
    assert.equal(h.app.hasActiveCard(), false, 'Esc closes the approval card first')
    assert.equal(h.app.isDrawerFocused, true, 'focus returns to the drawer')
    assert.equal(h.app.isSidebarOpen, true)

    h.mt.emitInput('\r')
    await sleep(30)
    assert.equal(sent.length, 0, 'Enter after focus returns must not send the dropped draft')
  } finally {
    await h.close()
  }
})
