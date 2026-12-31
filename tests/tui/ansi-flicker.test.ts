import assert from 'node:assert/strict'
import test from 'node:test'
import {
  stripTerminalSequences,
  Text,
  visibleWidth,
} from '@earendil-works/pi-tui'
import headless from '@xterm/headless'
import type { Terminal as XTermInstance } from '@xterm/headless'

const XTerm = headless.Terminal
import { MockEngine, type MockTurnDriver } from '../../dist/protocol/mock-engine.js'
import type {
  HistoryTurn,
  SessionResumeResult,
  StatusSnapshot,
} from '../../dist/protocol/types.js'
import { DshTuiApp, type DshTuiAppOptions } from '../../dist/tui/app.js'
import { StatusDetailView } from '../../dist/tui/status-bar.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await sleep(10)
  }
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

function makeHistoryTurns(n: number): HistoryTurn[] {
  return Array.from({ length: n }, (_, i) => ({
    turnId: `hist-turn-${i}`,
    userText: `历史问题第 ${i} 条`,
    thinkingText: `思考过程第 ${i} 步`,
    assistantText: `历史回答第 ${i} 条\n\n第二行说明文字与 English 混排内容\n\n- 列表项 a\n- 列表项 b`,
    tools: [{ callId: `hc-${i}`, name: 'read', ok: true, summary: `读取文件 ${i}.ts` }],
  }))
}

const FIXTURE_CWD = '/workspace/demo-repo'

function baseStatus(cwd: string): StatusSnapshot {
  return {
    provider: 'mock-provider',
    model: 'mock-pro',
    effort: 'medium',
    routeSource: 'mock',
    permission: 'workspace-write',
    planMode: false,
    cwd,
    branch: 'main',
  }
}

interface Harness {
  mt: MemoryTerminal
  xt: XTermInstance
  engine: MockEngine
  app: DshTuiApp
  flush: () => Promise<string>
  ansiAll: () => string
  startupAnsi: () => string
  clearRuntimeAnsi: () => void
  close: () => Promise<void>
}

async function createHarness(opts: {
  cols: number
  rows: number
  driver?: MockTurnDriver
  initialSession?: SessionResumeResult
  engineOptions?: ConstructorParameters<typeof MockEngine>[0]
  appOptions?: Partial<DshTuiAppOptions>
}): Promise<Harness> {
  const { cols, rows } = opts
  const mt = new MemoryTerminal(cols, rows, false)
  const xt = new XTerm({ cols, rows, scrollback: 50000, allowProposedApi: true })
  const engine = new MockEngine({
    initialStatus: { cwd: FIXTURE_CWD, branch: 'main' },
    ...(opts.engineOptions ?? {}),
    ...(opts.driver ? { onTurn: opts.driver } : {}),
  })
  const init = await engine.init()
  const created = await engine.createSession({ cwd: FIXTURE_CWD })
  const session = opts.initialSession ? { ...opts.initialSession, sessionId: created.sessionId } : created

  const app = new DshTuiApp(engine, init, session, {
    version: '0.1.0',
    terminal: mt,
    presetFiles: ['src/index.ts', 'src/tui/app.ts', 'README.md'],
    ...opts.appOptions,
    locale: opts.appOptions?.locale ?? 'en',
  })

  const captured: string[] = []
  const takeChunk = (): string => {
    const s = mt.consumeWrites()
    if (s) captured.push(s)
    return s
  }
  const flush = async (): Promise<string> => {
    const s = takeChunk()
    if (s) await new Promise<void>((res) => xt.write(s, res))
    return s
  }
  const ansiAll = (): string => captured.join('') + mt.peekWrites()

  app.start()
  app.tui.renderNow()
  await flush()
  await sleep(25)
  app.tui.renderNow()
  await flush()
  const startupOutput = captured.join('')
  captured.length = 0
  return {
    mt,
    xt,
    engine,
    app,
    flush,
    ansiAll,
    startupAnsi: () => startupOutput,
    clearRuntimeAnsi: () => {
      captured.length = 0
      mt.consumeWrites()
    },
    close: async () => {
      await app.dispose()
      xt.dispose()
    },
  }
}

function assertNoClear(h: Harness, label: string): void {
  const all = h.ansiAll()
  const c2j = countOccurrences(all, '\x1b[2J')
  const c3j = countOccurrences(all, '\x1b[3J')
  const decH = countOccurrences(all, '\x1b[?2026h')
  const decL = countOccurrences(all, '\x1b[?2026l')
  assert.equal(c2j, 0, `${label}: expected clear2J=0, got ${c2j}`)
  assert.equal(c3j, 0, `${label}: expected clear3J=0, got ${c3j}`)
  assert.ok(decH > 0, `${label}: expected DEC 2026 frames`)
  assert.equal(decH, decL, `${label}: DEC 2026 begin/end mismatch (${decH} vs ${decL})`)
}

function assertScreenWidths(app: DshTuiApp, width: number, label: string): void {
  for (const l of app.tui.render(width)) {
    assert.ok(
      visibleWidth(l) <= width,
      `${label}: line width ${visibleWidth(l)} > ${width} :: ${stripTerminalSequences(l)}`,
    )
  }
}

function transcriptPlain(app: DshTuiApp, width = 120): string {
  return app.transcript.render(width).map((l) => stripTerminalSequences(l)).join('\n')
}

function statusBarPlain(app: DshTuiApp): string {
  return app.statusBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
}

function statusBarBadgeRowPlain(app: DshTuiApp): string {
  const row = app.statusBar.render(120)[0]
  return row ? stripTerminalSequences(row) : ''
}

function hintBarPlain(app: DshTuiApp): string {
  return app.hintBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
}

function drawerScreenPlain(app: DshTuiApp): string {
  return app.tui.getScreenLines().map((line) => stripTerminalSequences(line)).join('\n')
}

function collectDrawerScreens(app: DshTuiApp, mt: MemoryTerminal, key: string, pages = 12): string {
  const screens: string[] = []
  for (let i = 0; i <= pages; i++) {
    app.tui.renderNow()
    screens.push(drawerScreenPlain(app))
    mt.emitInput(key)
  }
  return screens.join('\n')
}

function sessionHistoryMessages(app: DshTuiApp): Array<{ role: string; text: string }> {
  return (app as unknown as { sessionHistory: Array<{ role: string; text: string }> }).sessionHistory
    .map((message) => ({ ...message }))
}

function processTurnCount(app: DshTuiApp): number {
  return (app as unknown as { processStore: { turns: readonly unknown[] } }).processStore.turns.length
}

function deferredSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function screenPlainFromTui(app: DshTuiApp): string[] {
  return app.tui.getScreenLines().map((line) => stripTerminalSequences(line))
}

function rowClearPositions(ansi: string): number[] {
  return [...ansi.matchAll(/\x1b\[(\d+);1H\x1b\[2K/g)].map((m) => Number(m[1]))
}

function screenRowOfText(xt: XTermInstance, needle: string): number {
  const base = xt.buffer.active.baseY
  for (let r = 0; r < xt.buffer.active.length; r++) {
    const line = xt.buffer.active.getLine(r)
    if (!line) continue
    const yInScreen = r - base
    if (yInScreen >= 0 && yInScreen < xt.rows && line.translateToString(true).includes(needle)) {
      return yInScreen
    }
  }
  return -1
}

test('ANSI 1: 100x30 with 200+ history lines, 60 tok/s stream, tool collapse, baseY monotonic, cursor anchor', async () => {
  const turns = makeHistoryTurns(40)
  const initialSession: SessionResumeResult = {
    sessionId: 'long-session',
    status: baseStatus(FIXTURE_CWD),
    history: { totalTurns: turns.length, omittedTurns: 0, turns },
  }

  const driver: MockTurnDriver = async (ctx) => {
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'thinking', text: '正在规划流式输出结构……' })
    ctx.emit({ kind: 'tool.started', turnId: ctx.turnId, callId: 'tc-1', name: 'edit', argumentsJson: '{"path":"src/a.ts"' })
    ctx.emit({ kind: 'tool.call.delta', turnId: ctx.turnId, callId: 'tc-1', name: 'edit', argumentsDelta: ',"line":42}' })
    for (let i = 0; i < 90; i++) {
      if (ctx.signal.aborted) return
      ctx.emit({
        kind: 'text.delta',
        turnId: ctx.turnId,
        channel: 'assistant',
        text: `tok${i} 流式中文与 English 混排 **加粗** 文本内容 `,
      })
      await sleep(1000 / 60)
    }
    ctx.emit({
      kind: 'tool.finished',
      turnId: ctx.turnId,
      callId: 'tc-1',
      name: 'edit',
      ok: true,
      summary: 'Updated src/a.ts',
      diffs: [{ path: 'src/a.ts', oldText: 'const a = 1', newText: 'const a = 2' }],
    })
  }

  const h = await createHarness({ cols: 100, rows: 30, driver, initialSession })
  try {
    const initialLines = h.app.tui.render(100).length
    assert.ok(initialLines > 200, `expected >200 history lines before stream, got ${initialLines}`)
    assert.equal(countOccurrences(h.startupAnsi(), '\x1b[?1049h'), 1, 'startup enters AltScreen exactly once')
    assert.equal(countOccurrences(h.startupAnsi(), '\x1b[2J'), 0, 'startup paints full rows via EL2 without ED2 clear2J')
    const baseY0 = h.xt.buffer.active.baseY
    assert.equal(baseY0, 0, 'AltScreen uses application-owned scrollback (xterm baseY stays 0)')
    const baseYSamples: number[] = [baseY0]

    await h.app.submitPrompt('开始 60 tokens/s 流式压测')
    assert.equal(h.app.isRunning, true)

    for (let i = 0; i < 4; i++) {
      await sleep(380)
      await h.flush()
      baseYSamples.push(h.xt.buffer.active.baseY)
      assertNoClear(h, `during stream sample ${i}`)
      assertScreenWidths(h.app, 100, `stream sample ${i}`)
    }

    await waitFor(() => !h.app.isRunning, 5000, 'stream turn finished')
    await sleep(40)
    await h.flush()
    baseYSamples.push(h.xt.buffer.active.baseY)

    for (let i = 1; i < baseYSamples.length; i++) {
      assert.equal(baseYSamples[i], 0, `AltScreen never scrolls native terminal scrollback: ${baseYSamples.join(',')}`)
    }
    assertNoClear(h, 'final 100x30')

    const screenText = h.xt.buffer.active
      ? Array.from({ length: h.xt.rows }, (_, r) => h.xt.buffer.active.getLine(r)?.translateToString(true) ?? '').join('\n')
      : ''
    assert.ok(screenText.includes('tok89'), 'latest streamed token rendered in viewport')
    assert.ok(transcriptPlain(h.app, 120).includes('开始 60 tokens/s 流式压测'), 'latest user prompt retained in transcript')
    assert.equal(h.app.scrollView.isFollowingEnd, true, 'following end during bottom-pinned stream')

    h.app.editor.setText('hello 光标锚点')
    h.app.tui.renderNow()
    await h.flush()
    const edRow = screenRowOfText(h.xt, 'hello 光标锚点')
    assert.ok(edRow >= 0, 'editor text visible on screen')
    assert.equal(h.xt.buffer.active.cursorY, edRow, 'hardware cursor Y matches editor cursor line')

    console.log('ANSI_METRIC_100x30=' + JSON.stringify({
      clear2J: countOccurrences(h.ansiAll(), '\x1b[2J'),
      clear3J: countOccurrences(h.ansiAll(), '\x1b[3J'),
      dec2026Begin: countOccurrences(h.ansiAll(), '\x1b[?2026h'),
      dec2026End: countOccurrences(h.ansiAll(), '\x1b[?2026l'),
      baseYStart: baseY0,
      baseYEnd: baseYSamples[baseYSamples.length - 1],
      historyLinesBefore: initialLines,
    }))
  } finally {
    await h.close()
  }
})

test('ANSI 2: 80x24 stacked: streaming+tool+autocomplete, question/approval mutual exclusion, bottom-left overlays', async () => {
  const cardDriver: MockTurnDriver = async (ctx) => {
    ctx.emit({ kind: 'tool.started', turnId: ctx.turnId, callId: 't-q', name: 'bash', argumentsJson: '{"command":"ls"}' })
    await ctx.requestQuestion([
      { id: 'q1', question: '选择第一项方案？', options: [{ label: '方案A' }, { label: '方案B' }] },
      { id: 'q2', question: '选择第二项配置？', options: [{ label: '配置1' }, { label: '配置2' }] },
      { id: 'q3', question: '确认继续吗？', options: [{ label: '继续' }, { label: '暂停' }] },
    ])
    ctx.emit({ kind: 'tool.finished', turnId: ctx.turnId, callId: 't-q', name: 'bash', ok: true, summary: 'question step done' })
    await ctx.requestApproval({ toolName: 'write', reason: '覆盖写入 src/demo.ts' })
    for (let i = 0; i < 20; i++) {
      if (ctx.signal.aborted) return
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: `审批后流式 ${i} ` })
      await sleep(15)
    }
  }

  const h = await createHarness({ cols: 80, rows: 24 })
  try {
    for (let i = 0; i < 200; i++) h.app.transcript.appendStaticLines([`HIST_LINE_${i} 固定历史内容`])
    h.app.tui.renderNow()
    await h.flush()

    const slowTurn: MockTurnDriver = async (ctx) => {
      ctx.emit({ kind: 'tool.started', turnId: ctx.turnId, callId: 's1', name: 'read', argumentsJson: '{"file":"x"}' })
      for (let i = 0; i < 40; i++) {
        if (ctx.signal.aborted) return
        ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: `流 ${i} 中文内容 ` })
        await sleep(20)
      }
      ctx.emit({ kind: 'tool.finished', turnId: ctx.turnId, callId: 's1', name: 'read', ok: true, summary: 'read ok' })
    }
    h.engine.setTurnDriver(slowTurn)
    void h.app.submitPrompt('叠加态流式测试')
    await waitFor(() => h.app.isRunning && h.app.toolBox.activeCount > 0, 2000, 'tool active')
    for (const ch of '请用 /go') h.mt.emitInput(ch)
    await waitFor(() => h.app.editor.isShowingAutocomplete(), 2000, 'autocomplete visible')
    await h.flush()
    assertScreenWidths(h.app, 80, 'stacked autocomplete')
    assertNoClear(h, '80x24 streaming + tool + autocomplete')

    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.editor.isShowingAutocomplete(), 1000, 'autocomplete closed by Esc')
    assert.equal(h.app.isRunning, true, 'Esc with open autocomplete closes menu only')
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning, 2000, 'second Esc cancels running turn')
    await h.flush()
    assertNoClear(h, '80x24 after Esc cancel')

    h.engine.setTurnDriver(slowTurn)
    void h.app.submitPrompt('带浮层流式测试')
    await waitFor(() => h.app.isRunning, 1000, 'running before overlay')
    await h.app.submitPrompt('/models')
    assert.equal(h.app.tui.hasOverlay(), true)
    h.app.tui.renderNow()
    await h.flush()
    assert.equal(h.app.getActiveOverlayBounds()?.col, 0, 'full-width overlay anchored at col=0 to mask editor borders')
    assert.equal(h.app.getActiveOverlayBounds()?.width, 80, 'full-width overlay spans full terminal width')
    await sleep(120)
    await h.flush()
    assertNoClear(h, '80x24 streaming with bottom-left overlay')
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.tui.hasOverlay(), 1000, 'overlay closed via Esc')
    assert.equal(h.app.isRunning, true)
    h.app.tui.renderNow()
    await h.flush()
    assertNoClear(h, '80x24 overlay closed while streaming')
    await waitFor(() => !h.app.isRunning, 2000, 'stream done')

    h.engine.setTurnDriver(cardDriver)
    await h.app.submitPrompt('触发问卷与审批卡片')
    await waitFor(() => h.app.getActiveCardKind() === 'question', 2000, 'question card shown')
    assert.equal(h.app.getBudget().mode, 'card')
    assert.equal(h.app.toolBox.render(80).length, 0, 'tool window hidden during question card')
    assert.ok(h.app.editor.render(80).length <= 1, 'editor compressed to 1 row during card')
    await h.flush()
    assertScreenWidths(h.app, 80, 'question card open')

    h.mt.emitInput('1')
    await sleep(15)
    h.mt.emitInput('1')
    await sleep(15)
    h.mt.emitInput('1')
    await waitFor(() => h.app.getActiveCardKind() === 'approval', 2000, 'approval card follows question')
    await h.flush()
    assertScreenWidths(h.app, 80, 'approval card open')

    h.mt.emitInput('1')
    await waitFor(() => !h.app.hasActiveCard() && !h.app.isRunning, 3000, 'turn completed after approval')
    await h.flush()
    assert.equal(h.app.tui.getFocusedComponent(), h.app.editor, 'focus returned to editor after cards')
    assertScreenWidths(h.app, 80, 'after cards closed')
    assertNoClear(h, '80x24 full stacked sequence')
    assert.equal(countOccurrences(h.ansiAll(), '\x1b[3J'), 0)

    console.log('ANSI_METRIC_80x24=' + JSON.stringify({
      clear2J: countOccurrences(h.ansiAll(), '\x1b[2J'),
      clear3J: countOccurrences(h.ansiAll(), '\x1b[3J'),
      dec2026Begin: countOccurrences(h.ansiAll(), '\x1b[?2026h'),
      dec2026End: countOccurrences(h.ansiAll(), '\x1b[?2026l'),
    }))
  } finally {
    await h.close()
  }
})

test('ANSI 3: small heights 80x12, 80x7 and tiny-degraded 80x6 maintain budget and zero clear', async () => {
  for (const rows of [12, 7, 6]) {
    const driver: MockTurnDriver = async (ctx) => {
      ctx.emit({ kind: 'tool.started', turnId: ctx.turnId, callId: `small-tool-${rows}`, name: 'bash', argumentsJson: '{"command":"echo"}' })
      for (let i = 0; i < 20; i++) {
        if (ctx.signal.aborted) return
        ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: `小终端流式片段 ${i} 中文测试 ` })
        await sleep(10)
      }
      await ctx.requestApproval({ toolName: 'bash', reason: `终端高度 ${rows} 行审批` })
      for (let i = 0; i < 15; i++) {
        if (ctx.signal.aborted) return
        ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: `后半段 ${i} ` })
        await sleep(10)
      }
    }

    const h = await createHarness({ cols: 80, rows, driver })
    try {
      for (let i = 0; i < 100; i++) h.app.transcript.appendStaticLines([`H_${i} 历史`])
      h.app.tui.renderNow()
      await h.flush()

      await h.app.submitPrompt(`高度 ${rows} 压测`)
      await waitFor(() => h.app.getActiveCardKind() === 'approval', 3000, `approval at rows=${rows}`)
      assert.equal(h.app.getBudget().totalMutableRows <= Math.max(1, rows - 1), true, `budget at rows=${rows}`)

      const mutableRows =
        h.app.toolBox.render(80).length +
        h.app.renderedCardRows(80) +
        h.app.statusBar.render(80).length +
        h.app.editor.render(80).length
      assert.ok(mutableRows <= Math.max(1, rows - 1), `actual mutable rows ${mutableRows} exceeds budget at rows=${rows}`)
      if (rows <= 6) {
        assert.equal(h.app.getBudget().mode, 'tiny')
        assert.equal(mutableRows, 1, 'tiny mode degrades to exactly 1 mutable row')
      }

      await h.flush()
      assertScreenWidths(h.app, 80, `rows=${rows} during card`)
      h.mt.emitInput('1')
      await waitFor(() => !h.app.isRunning, 3000, `turn done at rows=${rows}`)
      await h.flush()
      assertScreenWidths(h.app, 80, `rows=${rows} after finish`)
      assertNoClear(h, `80x${rows}`)

      console.log(`ANSI_METRIC_80x${rows}=` + JSON.stringify({
        clear2J: countOccurrences(h.ansiAll(), '\x1b[2J'),
        clear3J: countOccurrences(h.ansiAll(), '\x1b[3J'),
        dec2026Begin: countOccurrences(h.ansiAll(), '\x1b[?2026h'),
        dec2026End: countOccurrences(h.ansiAll(), '\x1b[?2026l'),
        mutableRowsAtCard: mutableRows,
      }))
    } finally {
      await h.close()
    }
  }
})

test('ANSI 4: AltScreen row diff ignores offscreen mutations and never clears 2J/3J at runtime', async () => {
  const h = await createHarness({ cols: 100, rows: 30 })
  try {
    for (let i = 0; i < 200; i++) h.app.transcript.appendStaticLines([`HIST_${i}`])
    const topProbe = new Text('VIEWPORT_TOP_LINE_ORIGINAL', 0, 0)
    h.app.transcript.children.splice(1, 0, topProbe)
    h.app.tui.renderNow()
    await h.flush()
    h.clearRuntimeAnsi()

    topProbe.setText('VIEWPORT_TOP_LINE_MUTATED')
    h.app.tui.renderNow()
    await h.flush()

    const ansi = h.ansiAll()
    assert.equal(rowClearPositions(ansi).length, 0, 'offscreen row mutation must not rewrite any visible screen row')
    assert.equal(countOccurrences(ansi, '\x1b[2J'), 0, 'offscreen mutation never triggers 2J')
    assert.equal(countOccurrences(ansi, '\x1b[3J'), 0, 'offscreen mutation never triggers 3J')

    h.app.hintBar.setHint('VISIBLE_BOTTOM_DOCK_ROW_CHANGED')
    h.app.tui.renderNow()
    await h.flush()
    const dockRows = rowClearPositions(h.ansiAll())
    assert.ok(dockRows.length > 0, 'bottom dock mutation rewrites changed bottom rows')
    assert.ok(dockRows.every((row) => row > 20), `bottom dock row writes stay below scroll region: ${dockRows.join(',')}`)
    assert.equal(countOccurrences(h.ansiAll(), '\x1b[2J'), 0)
    console.log('ANSI_METRIC_REVERSE=' + JSON.stringify({
      clear3J: countOccurrences(h.ansiAll(), '\x1b[3J'),
      dockRows,
    }))
  } finally {
    await h.close()
  }
})

test('State machine: MAJOR M-4 plan queued -> committed via /plan, Shift+Tab cycles 3 safe permissions', async () => {
  const slowDriver: MockTurnDriver = async (ctx) => {
    for (let i = 0; i < 30; i++) {
      if (ctx.signal.aborted) return
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: `plan test ${i} ` })
      await sleep(20)
    }
  }
  const h = await createHarness({ cols: 100, rows: 24, driver: slowDriver })
  try {
    // Plan badge hidden when off
    assert.ok(!statusBarBadgeRowPlain(h.app).includes('plan'))

    await h.app.submitPrompt('长轮次以排队 plan')
    assert.equal(h.app.isRunning, true)
    await h.app.submitPrompt('/plan')
    await waitFor(() => h.app.status.planPending === true, 2000, 'plan pending set via /plan command')
    await waitFor(() => statusBarBadgeRowPlain(h.app).includes('plan(queued)'), 1000, 'status bar shows plan(queued)')

    await waitFor(() => !h.app.isRunning, 3000, 'turn finished')
    await waitFor(
      () =>
        h.app.status.planPending === false &&
        !statusBarBadgeRowPlain(h.app).includes('queued') &&
        statusBarBadgeRowPlain(h.app).includes('plan'),
      2000,
      'status.updated refreshed plan to committed on',
    )
    assert.equal(h.app.status.planMode, true)

    // /plan toggles plan off and hides badge again
    await h.app.submitPrompt('/plan')
    await waitFor(() => h.app.status.planMode === false, 1000, '/plan toggles plan off')
    assert.ok(!statusBarBadgeRowPlain(h.app).includes('plan'))

    // Shift+Tab cycles workspace-write -> auto -> read-only -> workspace-write (never danger-full-access)
    assert.equal(h.app.status.permission, 'workspace-write')
    h.mt.emitInput('\x1b[Z')
    await waitFor(() => h.app.status.permission === 'auto', 1000, 'Shift+Tab -> auto')
    h.mt.emitInput('\x1b[Z')
    await waitFor(() => h.app.status.permission === 'read-only', 1000, 'Shift+Tab -> read-only')
    h.mt.emitInput('\x1b[Z')
    await waitFor(() => h.app.status.permission === 'workspace-write', 1000, 'Shift+Tab -> workspace-write')

    // From danger-full-access, Shift+Tab steps back safely to read-only
    await h.app.submitPrompt('/permission danger-full-access')
    assert.equal(h.app.status.permission, 'danger-full-access')
    h.mt.emitInput('\x1b[Z')
    await waitFor(() => h.app.status.permission === 'read-only', 1000, 'Shift+Tab steps down from danger')
  } finally {
    await h.close()
  }
})

test('State machine: Esc/Ctrl+C cancel running only, cancelling anti-reentry, idle double Ctrl+C exits', async () => {
  let cancelCalls = 0
  let exitRequests = 0
  const slowDriver: MockTurnDriver = async (ctx) => {
    while (!ctx.signal.aborted) {
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'chunk ' })
      await sleep(15)
    }
  }
  const h = await createHarness({
    cols: 80,
    rows: 24,
    driver: slowDriver,
    appOptions: { onRequestExit: () => { exitRequests++ }, locale: 'zh' },
  })
  const origCancel = h.engine.cancelTurn.bind(h.engine)
  h.engine.cancelTurn = async (params) => {
    cancelCalls++
    await sleep(40)
    return origCancel(params)
  }

  try {
    await h.app.submitPrompt('运行中取消测试')
    await waitFor(() => h.app.isRunning, 1000, 'running started')
    h.app.editor.setText('保留草稿')
    h.mt.emitInput('\x1b')
    h.mt.emitInput('\x1b')
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning && !h.app.isCancelling, 2000, 'turn cancelled')
    assert.equal(cancelCalls, 1, 'rapid Esc presses only issue one cancelTurn RPC (cancelling guard)')
    assert.equal(h.app.editor.getText(), '保留草稿', 'draft text preserved across cancel')

    h.mt.emitInput('\x03')
    await sleep(20)
    assert.ok(hintBarPlain(h.app).includes('再按一次'), 'first idle Ctrl+C shows exit hint in hint bar')
    assert.equal(exitRequests, 0)
    h.mt.emitInput('\x03')
    await waitFor(() => exitRequests === 1, 1000, 'second Ctrl+C triggers graceful exit')
    assert.equal(h.mt.stopped, true, 'TUI terminal stopped on exit')
  } finally {
    await h.close()
  }
})

test('State machine: running Ctrl+C never exits; Esc during pending approval/question closes cards and cancels', async () => {
  let exitRequests = 0
  const h = await createHarness({
    cols: 80,
    rows: 24,
    appOptions: { onRequestExit: () => { exitRequests++ } },
  })
  try {
    h.engine.setTurnDriver(async (ctx) => {
      for (let i = 0; i < 100; i++) {
        if (ctx.signal.aborted) return
        ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: `run ${i} ` })
        await sleep(15)
      }
    })
    await h.app.submitPrompt('第一次运行')
    await waitFor(() => h.app.isRunning, 1000)
    h.mt.emitInput('\x03')
    await waitFor(() => !h.app.isRunning, 2000, 'Ctrl+C cancels running turn')
    assert.equal(exitRequests, 0)
    assert.ok(!statusBarPlain(h.app).includes('再按一次'))

    h.engine.setTurnDriver(async (ctx) => {
      await ctx.requestApproval({ toolName: 'bash', reason: '需要权限' })
      for (let i = 0; i < 50 && !ctx.signal.aborted; i++) await sleep(20)
    })
    await h.app.submitPrompt('触发审批后等待 Esc')
    await waitFor(() => h.app.getActiveCardKind() === 'approval', 2000)
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning && !h.app.hasActiveCard(), 2000, 'Esc cancels approval & turn')
    assert.equal(h.app.tui.getFocusedComponent(), h.app.editor)
    assert.equal(h.app.editor.disableSubmit, false)

    h.engine.setTurnDriver(async (ctx) => {
      await ctx.requestQuestion([{ id: 'qq', question: '继续?', options: [{ label: '是' }, { label: '否' }] }])
      for (let i = 0; i < 50 && !ctx.signal.aborted; i++) await sleep(20)
    })
    await h.app.submitPrompt('触发问卷后等待 Esc')
    await waitFor(() => h.app.getActiveCardKind() === 'question', 2000)
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning && !h.app.hasActiveCard(), 2000, 'Esc cancels question & turn')
    assert.equal(h.app.tui.getFocusedComponent(), h.app.editor)
  } finally {
    await h.close()
  }
})

test('Session lifecycle: /new appends divider keeping scrollback; /clear calls createSession and resets banner', async () => {
  const h = await createHarness({ cols: 100, rows: 30, appOptions: { locale: 'zh' } })
  let createCalls = 0
  const origCreate = h.engine.createSession.bind(h.engine)
  h.engine.createSession = async (params) => {
    createCalls++
    return origCreate(params)
  }

  try {
    const originalBanner = h.app.transcript.children[0]
    const initialSessionId = h.app.sessionId

    await h.app.submitPrompt('/new')
    assert.equal(createCalls, 1)
    assert.notEqual(h.app.sessionId, initialSessionId)
    assert.equal(h.app.transcript.children[0], originalBanner, '/new keeps original banner and history in tree')
    assert.ok(transcriptPlain(h.app).includes('新会话'))
    await sleep(30)
    await h.flush()
    assertNoClear(h, '/new keeps scrollback without 2J/3J')

    h.engine.setTurnDriver(async (ctx) => {
      while (!ctx.signal.aborted) await sleep(20)
    })
    await h.app.submitPrompt('运行中')
    await waitFor(() => h.app.isRunning, 1000)
    await h.app.submitPrompt('/new')
    assert.equal(createCalls, 1, '/new while running must not create session')
    await h.app.submitPrompt('/clear')
    assert.equal(createCalls, 1, '/clear while running must not create session')
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning, 2000)

    await h.app.submitPrompt('/clear')
    assert.equal(createCalls, 2, '/clear creates a brand new session via engine.createSession')
    assert.notEqual(h.app.sessionId, initialSessionId)
    assert.equal(h.app.tui.getScreenLines().length, 30, 'AltScreen viewport keeps exactly terminal rows after /clear')
    assert.equal(h.app.transcript.children.length, 1, 'transcript reset with single fresh BannerHeader')
    assert.notEqual(h.app.transcript.children[0], originalBanner)
    assert.equal(h.app.tui.hasActiveSelection(), false, '/clear resets text selection')
    h.app.tui.renderNow()
    await h.flush()
    assertScreenWidths(h.app, 100, 'after /clear')
    assertNoClear(h, '/clear resets transcript via row diff without 2J/3J')
  } finally {
    await h.close()
  }
})

test('Commands & prefs: /resume truncation, /models & /effort overlays, /status /mcp, ephemeral guard', async () => {
  let savedPrefs = 0
  const h = await createHarness({
    cols: 100,
    rows: 30,
    engineOptions: { initialHistory: { 'resume-me': makeHistoryTurns(25) } },
    appOptions: { onSavePrefs: () => { savedPrefs++ }, locale: 'zh' },
  })
  try {
    await h.app.submitPrompt('/resume')
    assert.equal(h.app.tui.hasOverlay(), true)
    h.app.tui.renderNow()
    await h.flush()
    assert.ok((h.app.getActiveOverlayBounds()?.col ?? 99) <= 2)
    h.mt.emitInput('\x1b')
    assert.equal(h.app.tui.hasOverlay(), false)

    await h.app.submitPrompt('/resume resume-me')
    assert.equal(h.app.sessionId, 'resume-me')
    const t1 = transcriptPlain(h.app, 200)
    assert.ok(t1.includes('已省略更早 5 轮历史'), t1.slice(0, 500))
    assert.ok(t1.includes('历史问题第 24 条'))

    await h.app.submitPrompt('/effort')
    assert.equal(h.app.tui.hasOverlay(), true)
    h.mt.emitInput('\x1b[A')
    h.mt.emitInput('\r')
    await waitFor(() => h.app.status.effort === 'low', 1000, 'effort set via opaque option id')
    assert.equal(savedPrefs, 1)

    await h.app.submitPrompt('/models')
    h.mt.emitInput('\x1b[B')
    h.mt.emitInput('\r')
    await waitFor(() => h.app.status.model === 'mock-lite', 1000, 'model switched via bottom-left selector')

    await h.app.submitPrompt('/effort')
    assert.equal(h.app.tui.hasOverlay(), true)
    h.app.tui.renderNow()
    await h.flush()
    const screenText: string[] = []
    for (let r = h.xt.buffer.active.baseY; r < h.xt.buffer.active.baseY + 30; r++) {
      screenText.push(h.xt.buffer.active.getLine(r)?.translateToString(true) ?? '')
    }
    const effortScreen = screenText.join('\n')
    assert.ok(/不支持|does not support/.test(effortScreen), 'non-reasoning model shows unsupported effort message')
    h.mt.emitInput('\x1b')

    const beforeStatusBlocks = h.app.transcript.blockCount
    await h.app.submitPrompt('/status')
    assert.equal(h.app.isSidebarOpen, true, '/status opens sidebar on Status tab')
    await h.app.submitPrompt('/context')
    assert.equal(h.app.isSidebarOpen, true, '/context switches sidebar to Context tab')
    h.mt.emitInput('\x1b')
    assert.equal(h.app.isSidebarOpen, false, 'Esc closes sidebar')
    await h.app.submitPrompt('/mcp')
    assert.equal(h.app.transcript.blockCount, beforeStatusBlocks + 1)
    assert.ok(transcriptPlain(h.app, 200).includes('mock-mcp'))
  } finally {
    await h.close()
  }

  const hEph = await createHarness({
    cols: 80,
    rows: 24,
    appOptions: { ephemeral: true, onSavePrefs: () => { throw new Error('ephemeral must never save prefs') } },
  })
  try {
    await hEph.app.submitPrompt('/effort low')
    assert.equal(hEph.app.status.effort, 'low')
  } finally {
    await hEph.close()
  }
})

test('Model switching keeps sticky desired effort, clamps by target and isolates off', async () => {
  const level = (id: string) => ({ id, name: id })
  const providers = [
    {
      id: 'gw',
      displayName: 'GW',
      models: [
        { id: 'sonnet', name: 'Sonnet', reasoning: { efforts: [level('low'), level('medium'), level('high')] } },
        { id: 'other', name: 'Other', reasoning: { efforts: [level('low'), level('medium'), level('high')] } },
        { id: 'gapped', name: 'Gapped', reasoning: { efforts: [level('low'), level('medium'), level('xhigh')] } },
        {
          id: 'off-mixed',
          name: 'Off Mixed',
          reasoning: { efforts: [level('off'), level('low'), level('high')], defaultEffort: 'off' },
        },
        { id: 'low-only', name: 'Low Only', reasoning: { efforts: [level('low')] } },
      ],
    },
  ]
  const h = await createHarness({
    cols: 100,
    rows: 30,
    engineOptions: {
      providers,
      initialStatus: { provider: 'gw', model: 'sonnet', effort: 'high' },
    },
  })
  try {
    // Switching from the explicit alias sonnet.high through the /models selector inherits high.
    await h.app.submitPrompt('/models')
    h.mt.emitInput('\x1b[B')
    h.mt.emitInput('\r')
    await waitFor(() => h.app.status.model === 'other' && h.app.status.effort === 'high', 1000, 'inherits alias high')

    // Manual effort updates the global desired effort and stays sticky.
    await h.app.submitPrompt('/effort low')
    await waitFor(() => h.app.status.effort === 'low', 1000, 'manual low')
    await h.app.submitPrompt('/models gw/sonnet')
    await waitFor(() => h.app.status.model === 'sonnet' && h.app.status.effort === 'low', 1000, 'manual low sticky')

    // A model exposing off with catalog defaultEffort off does not turn desired low into off.
    await h.app.submitPrompt('/models gw/off-mixed')
    await waitFor(
      () => h.app.status.model === 'off-mixed' && h.app.status.effort === 'low',
      1000,
      'off does not infect desired effort',
    )
    await h.app.submitPrompt('/models gw/gapped')
    await waitFor(() => h.app.status.model === 'gapped' && h.app.status.effort === 'low', 1000, 'clamped low')

    // Manual medium stays sticky across models and is restored after a target clamps lower.
    await h.app.submitPrompt('/effort medium')
    await waitFor(() => h.app.status.effort === 'medium', 1000, 'manual medium')
    await h.app.submitPrompt('/models gw/other')
    await waitFor(() => h.app.status.model === 'other' && h.app.status.effort === 'medium', 1000, 'medium sticky')
    await h.app.submitPrompt('/models gw/low-only')
    await waitFor(() => h.app.status.model === 'low-only' && h.app.status.effort === 'low', 1000, 'clamped to low')
    await h.app.submitPrompt('/models gw/gapped')
    await waitFor(() => h.app.status.model === 'gapped' && h.app.status.effort === 'medium', 1000, 'desired restored')

    // Desired high clamps to medium on gapped (highest <= high) and stays high on supporting models.
    await h.app.submitPrompt('/models gw/other')
    await waitFor(() => h.app.status.model === 'other' && h.app.status.effort === 'medium', 1000, 'other medium')
    await h.app.submitPrompt('/effort high')
    await waitFor(() => h.app.status.effort === 'high', 1000, 'manual high')
    await h.app.submitPrompt('/models gw/gapped')
    await waitFor(() => h.app.status.model === 'gapped' && h.app.status.effort === 'medium', 1000, 'high clamps to medium')
    await h.app.submitPrompt('/models gw/off-mixed')
    await waitFor(() => h.app.status.model === 'off-mixed' && h.app.status.effort === 'high', 1000, 'desired high restored')

    // Manual off stays with the model that landed on it and does not spread.
    await h.app.submitPrompt('/effort off')
    await waitFor(() => h.app.status.effort === 'off', 1000, 'manual off')
    await h.app.submitPrompt('/models gw/other')
    await waitFor(() => h.app.status.model === 'other' && h.app.status.effort === 'low', 1000, 'off does not spread')
    await h.app.submitPrompt('/models gw/off-mixed')
    await waitFor(() => h.app.status.model === 'off-mixed' && h.app.status.effort === 'off', 1000, 'off restored on source')
    await h.app.submitPrompt('/models gw/sonnet')
    await waitFor(() => h.app.status.model === 'sonnet' && h.app.status.effort === 'low', 1000, 'off stays isolated')
  } finally {
    await h.close()
  }
})

test('Follow-up queue: running prompt queues locally and flushes via turn.send mode followup after turn ends', async () => {
  const h = await createHarness({
    cols: 80,
    rows: 24,
    driver: async (ctx) => {
      for (let i = 0; i < 15; i++) {
        if (ctx.signal.aborted) return
        ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: `q${i} ` })
        await sleep(15)
      }
    },
  })
  try {
    await h.app.submitPrompt('第一条')
    assert.equal(h.app.isRunning, true)
    await h.app.submitPrompt('第二条后续')
    assert.equal(h.app.queuedCount, 1)
    assert.equal(h.engine.sentTurns.length, 1, 'queued follow-up not sent concurrently to mock driver')

    await waitFor(() => h.engine.sentTurns.length === 2 && h.app.queuedCount === 0, 3000, 'queued turn dispatched')
    assert.equal(h.engine.sentTurns[1]?.text, '第二条后续')
    assert.equal(h.engine.sentTurns[1]?.mode, 'followup')
    await waitFor(() => !h.app.isRunning, 3000, 'second turn completed')
  } finally {
    await h.close()
  }
})

test('Disconnect: pending card closed, focus and idle restored, error and log path appended', async () => {
  const h = await createHarness({
    cols: 80,
    rows: 24,
    driver: async (ctx) => {
      await ctx.requestApproval({ toolName: 'bash' }).catch(() => {})
    },
  })
  try {
    await h.app.submitPrompt('等待断连')
    await waitFor(() => h.app.getActiveCardKind() === 'approval', 2000)
    h.engine.simulateDisconnect({ reason: 'bridge process exited', code: 137, signal: 'SIGKILL', logPath: '/tmp/dsh-backend.log' })
    assert.equal(h.app.hasActiveCard(), false)
    assert.equal(h.app.isRunning, false)
    assert.equal(h.app.tui.getFocusedComponent(), h.app.editor)
    await sleep(40)
    await h.flush()
    const text = transcriptPlain(h.app, 200)
    assert.ok(text.includes('bridge process exited'))
    assert.ok(text.includes('/tmp/dsh-backend.log'))
    assertScreenWidths(h.app, 80, 'after disconnect')
  } finally {
    await h.close()
  }
})

test('Benign RPC error containing "closed" does not trigger permanent disconnect', async () => {
  const h = await createHarness({ cols: 80, rows: 24, appOptions: { locale: 'zh' } })
  try {
    h.engine.getMcpStatus = async () => {
      throw new Error('MCP transport stream closed remotely')
    }
    await h.app.submitPrompt('/mcp')
    const text = transcriptPlain(h.app, 200)
    assert.ok(text.includes('操作失败: MCP transport stream closed remotely'))
    assert.ok(!text.includes('后端连接已断开'), 'domain error containing "closed" must not disconnect session')
  } finally {
    await h.close()
  }
})

test('Idle /pro autocomplete renders visible dropdown inside DshTuiApp, bottom-dock pins input, and /mode switches preset with new session', async () => {
  const h = await createHarness({ cols: 100, rows: 30, appOptions: { locale: 'zh' } })
  try {
    // Bottom-dock layout fills viewport height (30 rows) with a fixed two-row status bar at bottom
    const initialLines = screenPlainFromTui(h.app)
    assert.equal(initialLines.length, 30, 'ScrollView grow pins input dock to bottom of 30-row terminal')
    const statusLines = h.app.statusBar.render(100).map((line) => stripTerminalSequences(line))
    assert.equal(statusLines.length, 2, 'wide status bar stays fixed at two rows')
    assert.ok(statusLines[0]?.includes('workspace-write'), `status bar carries permission: ${statusLines[0]}`)
    assert.ok(statusLines[0]?.includes('mock-pro') && statusLines[0]?.includes('medium'), `status row 1 carries model/effort: ${statusLines[0]}`)
    assert.ok(statusLines[1]?.includes('main'), `status row 2 carries branch/location: ${statusLines[1]}`)
    assert.ok(!statusLines.join('\n').includes('cache hit --'), 'unreported cache hides instead of showing a placeholder')
    assert.ok(!statusLines.join('\n').includes('cache '), 'unreported cache hides the usage item')
    assert.ok(!statusLines.join('\n').includes('context'), 'context label removed from bottom bar')

    h.app.hintBar.setHint('再按一次 Ctrl+C 退出')
    const hintLine = stripTerminalSequences(h.app.hintBar.render(100)[0] ?? '')
    assert.ok(hintLine.includes('再按一次 Ctrl+C 退出'), hintLine)
    assert.ok(
      !h.app.statusBar.render(100).map((line) => stripTerminalSequences(line)).join('\n').includes('再按一次 Ctrl+C 退出'),
      'hint not in bottom bar',
    )
    h.app.hintBar.setHint(null)

    const narrowBar = h.app.statusBar.render(32)
    assert.ok(narrowBar.length <= 2, 'narrow status bar wraps at most two rows')
    for (const line of narrowBar) assert.ok(visibleWidth(line) <= 32, 'narrow status bar stays within width')
    const narrowPlain = narrowBar.map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(!narrowPlain.includes('context'), `narrow status bar has no context: ${narrowPlain}`)
    assert.ok(!narrowPlain.includes('ctrl+t'), `narrow status bar has no hints: ${narrowPlain}`)

    // Typing /pro while completely IDLE must render autocomplete suggestions (never clipped to 0 rows)
    for (const ch of '/pro') {
      h.mt.emitInput(ch)
      await sleep(15)
    }
    await waitFor(() => h.app.editor.isShowingAutocomplete(), 1500, 'idle /pro opens autocomplete')
    const editorLines = h.app.editor.render(100).map(stripTerminalSequences).join('\n')
    assert.ok(editorLines.includes('/permission'), `expected /permission suggestion in idle autocomplete:\n${editorLines}`)
    assert.equal(editorLines.includes('[cmd]'), false, `autocomplete should omit [cmd] prefix:\n${editorLines}`)
    h.mt.emitInput('\x1b')
    h.app.editor.setText('')
    await sleep(30)
    await h.flush()
    assertNoClear(h, 'idle autocomplete open/close with AltScreen ScrollView triggers 0 clears')

    // /mode overlay shows explicit new-session warning & /mode chat creates a new session
    const beforeId = h.app.sessionId
    await h.app.submitPrompt('/mode')
    assert.equal(h.app.tui.hasOverlay(), true)
    h.mt.emitInput('\x1b')

    await h.app.submitPrompt('/mode chat')
    assert.notEqual(h.app.sessionId, beforeId, '/mode creates a new session')
    assert.equal(h.app.status.mode, 'chat')
    assert.ok(statusBarPlain(h.app).includes('chat'))
    assert.ok(transcriptPlain(h.app, 100).includes('已创建新会话'))

    // /plan in chat mode prints friendly unsupported notice instead of erroring
    await h.app.submitPrompt('/plan')
    assert.ok(transcriptPlain(h.app, 100).includes('不支持 Plan 模式'))
    assert.equal(h.app.status.planMode, false)
  } finally {
    await h.close()
  }
})

test('process hint lives on the collapsed summary row and transient hints use the hint bar', async () => {
  const hold = deferredSignal()
  const driver: MockTurnDriver = async (ctx) => {
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'thinking', text: '先分析一下' })
    await sleep(10)
    ctx.emit({ kind: 'tool.started', turnId: ctx.turnId, callId: 'hint-read', name: 'read', argumentsJson: '{"path":"src/a.ts"}' })
    await hold.promise
    ctx.emit({ kind: 'tool.finished', turnId: ctx.turnId, callId: 'hint-read', name: 'read', ok: true, summary: 'ok' })
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: '完成' })
  }
  const h = await createHarness({ cols: 100, rows: 30, driver })
  try {
    assert.ok(!statusBarPlain(h.app).includes('ctrl+t'), 'blank session has no process hint in bottom bar')
    assert.ok(!statusBarPlain(h.app).includes('context'), 'bottom bar has no context')
    assert.equal(hintBarPlain(h.app).trim(), '', 'blank session hint bar stays empty')

    const running = h.app.submitPrompt('产生过程记录')
    await waitFor(() => transcriptPlain(h.app).includes('read · src/a.ts'), 2000, 'live tool row appears in process rail')
    assert.ok(!statusBarPlain(h.app).includes('ctrl+t'), 'process hint is not in bottom bar while running')
    assert.equal(h.app.statusBar.render(100).length, 2, 'status bar remains two fixed rows')
    hold.resolve()
    await running
    await waitFor(() => !h.app.isRunning, 2000, 'turn finished')
    await h.flush()
    const collapsed = transcriptPlain(h.app)
    assert.ok(collapsed.includes('⇧→ process'), 'completed summary row carries the drawer hint')
    assert.ok(!collapsed.includes('read · src/a.ts'), 'live tool row folds after completion')
    assert.ok(!statusBarPlain(h.app).includes('cache hit --'), 'unreported cache stays hidden in the bottom bar')

    await h.app.submitPrompt('/clear')
    await waitFor(() => !transcriptPlain(h.app).includes('⇧→ process'), 2000, 'summary clears after /clear')
    await h.flush()
    assertScreenWidths(h.app, 100, 'after /clear')
    assertNoClear(h, 'process hint lifecycle')
  } finally {
    await h.close()
  }
})

test('Process pipeline: one-line phase summary, high-signal edits/failures, detailed full-window drawer and zero-clear main screen', async () => {
  const driver: MockTurnDriver = async (ctx) => {
    const turnId = ctx.turnId
    ctx.emit({ kind: 'text.delta', turnId, channel: 'thinking', text: 'SECRET_THINKING_LINE\n## 深入排查' })
    ctx.emit({ kind: 'tool.started', turnId, callId: 'read-a', name: 'read', argumentsJson: '{"path":"src/a.ts"}' })
    ctx.emit({ kind: 'tool.finished', turnId, callId: 'read-a', name: 'read', ok: true, summary: 'read a' })
    ctx.emit({ kind: 'text.delta', turnId, channel: 'thinking', text: 'SECOND_SECRET_THINKING' })
    ctx.emit({ kind: 'tool.started', turnId, callId: 'read-b', name: 'read', argumentsJson: '{"path":"src/b.ts"}' })
    ctx.emit({ kind: 'tool.finished', turnId, callId: 'read-b', name: 'read', ok: true, summary: 'read b' })
    ctx.emit({ kind: 'tool.started', turnId, callId: 'grep-a', name: 'grep', argumentsJson: '{"pattern":"needle"}' })
    ctx.emit({ kind: 'tool.finished', turnId, callId: 'grep-a', name: 'grep', ok: true, summary: 'found' })
    ctx.emit({ kind: 'tool.started', turnId, callId: 'read-fail', name: 'read', argumentsJson: '{"path":"secret"}' })
    ctx.emit({
      kind: 'tool.finished',
      turnId,
      callId: 'read-fail',
      name: 'read',
      ok: false,
      summary: 'permission denied reading secret',
      error: 'EACCES',
    })
    ctx.emit({ kind: 'tool.started', turnId, callId: 'edit-fail', name: 'edit', argumentsJson: '{"path":"src/nope.ts"}' })
    ctx.emit({
      kind: 'tool.finished',
      turnId,
      callId: 'edit-fail',
      name: 'edit',
      ok: false,
      summary: 'edit failed',
      error: 'not allowed',
    })
    ctx.emit({ kind: 'tool.started', turnId, callId: 'edit-nodiff', name: 'edit', argumentsJson: '{"path":"src/same.ts"}' })
    ctx.emit({
      kind: 'tool.finished',
      turnId,
      callId: 'edit-nodiff',
      name: 'edit',
      ok: true,
      summary: 'Applied edit without diff',
    })
    ctx.emit({ kind: 'tool.started', turnId, callId: 'edit-ok', name: 'edit', argumentsJson: '{"path":"src/a.ts"}' })
    ctx.emit({
      kind: 'tool.finished',
      turnId,
      callId: 'edit-ok',
      name: 'edit',
      ok: true,
      summary: 'Updated src/a.ts',
      diffs: [{ path: 'src/a.ts', oldText: 'const a = 1', newText: 'const a = 2' }],
    })
    ctx.emit({ kind: 'tool.started', turnId, callId: 'bash-ok', name: 'bash', argumentsJson: '{"command":"echo ok"}' })
    ctx.emit({ kind: 'tool.finished', turnId, callId: 'bash-ok', name: 'bash', ok: true, summary: 'ok output' })
    ctx.emit({
      kind: 'tool.started',
      turnId,
      callId: 'skill-ok',
      name: 'skill',
      argumentsJson: '{"name":"yes-wiki","content":"<skill_content>RAW_SKILL_BODY</skill_content>"}',
    })
    ctx.emit({
      kind: 'tool.finished',
      turnId,
      callId: 'skill-ok',
      name: 'skill',
      ok: true,
      summary: '<skill_content>RAW_SKILL_BODY</skill_content>',
    })
    ctx.emit({ kind: 'text.delta', turnId, channel: 'assistant', text: '最终答复 ASSISTANT_FINAL' })
  }

  const h = await createHarness({ cols: 100, rows: 30, driver })
  try {
    await h.app.submitPrompt('完整回合回归')
    await waitFor(() => !h.app.isRunning, 3000, 'full process turn finished')
    await h.flush()

    const beforeInspector = transcriptPlain(h.app, 140)
    assert.ok(!beforeInspector.includes('SECRET_THINKING_LINE'), 'main screen must not print raw thinking')
    assert.ok(!beforeInspector.includes('SECOND_SECRET_THINKING'), 'every thinking segment stays out of the main screen')
    assert.match(
      beforeInspector,
      /▸ Worked (?:<1s|\d+s) · 9 steps · 1 edit · 2 failed\s+Click to expand · ⇧→ process/,
      beforeInspector,
    )
    assert.ok(!beforeInspector.includes('• Edited src/a.ts +1 -1'), 'live edit rows collapse into the summary')
    assert.ok(!beforeInspector.includes('const a = 2'), 'main summary keeps diff body out of the collapsed turn')
    assert.ok(!beforeInspector.includes('permission denied reading secret'), 'failure details stay in the full-window drawer after folding')
    assert.ok(!beforeInspector.includes('Applied edit without diff'), 'successful no-diff edits fold into the phase count')
    assert.ok(!beforeInspector.includes('ok output'), 'successful command stdout stays out of the collapsed turn')
    assert.ok(!beforeInspector.includes('RAW_SKILL_BODY'), 'raw skill content stays out of the main screen')
    assert.ok(beforeInspector.includes('最终答复 ASSISTANT_FINAL'))
    const mainLines = beforeInspector.split('\n')
    const summaryLine = mainLines.findIndex((line) => line.includes('▸ Worked'))
    assert.ok(summaryLine >= 0)
    assert.ok(mainLines[summaryLine + 1]?.trim() === '', 'collapsed process ends before the assistant breathing gap')
    assert.ok(mainLines[summaryLine + 2]?.includes('最终答复 ASSISTANT_FINAL'))

    h.mt.emitInput('\x1b[1;2C')
    await waitFor(() => h.app.isSidebarOpen, 1000, 'drawer open')
    h.mt.emitInput('f')
    await sleep(10)
    assert.equal(h.app.isDrawerZoomed, true, 'f switches to full-window mode')
    // Expand each process node individually via Space while walking up with k.
    for (let step = 0; step < 12; step += 1) {
      h.mt.emitInput(' ')
      h.mt.emitInput('k')
    }
    const inspector = collectDrawerScreens(h.app, h.mt, '\x1b[6~', 12)
    assert.ok(inspector.includes('SECRET_THINKING_LINE'), inspector)
    assert.ok(inspector.includes('SECOND_SECRET_THINKING'), inspector)
    assert.ok(inspector.includes('permission denied reading secret'), inspector)
    assert.ok(inspector.includes('skill · yes-wiki'), 'skill target is readable in the detailed timeline')
    assert.ok(inspector.includes('const a = 2'), 'expanded full-window view shows the full diff body')

    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isSidebarOpen, 1000, 'drawer closed')
    await h.flush()
    assertNoClear(h, 'full process pipeline and full-window drawer round trip')
  } finally {
    await h.close()
  }
})

test('Resume history folds multi-step turns into phase summaries without replaying raw tools or thinking', async () => {
  const turns: HistoryTurn[] = [{
    turnId: 'resume-phase-turn',
    userText: '恢复历史折叠',
    assistantText: '历史回答保留',
    tools: [],
    steps: [
      { kind: 'thinking', text: 'RESUME_SECRET_THINKING' },
      {
        kind: 'tool',
        tool: {
          callId: 'h-bash',
          name: 'bash',
          argumentsJson: '{"command":"pnpm test"}',
          ok: true,
          summary: 'RESUME_RAW_BASH_STDOUT',
        },
      },
      {
        kind: 'tool',
        tool: {
          callId: 'h-read',
          name: 'read',
          argumentsJson: '{"path":"src/a.ts"}',
          ok: true,
          summary: 'file',
        },
      },
      {
        kind: 'tool',
        tool: {
          callId: 'h-skill',
          name: 'skill',
          argumentsJson: '{"name":"yes-wiki"}',
          ok: true,
          summary: '<skill_content>RESUME_RAW_SKILL</skill_content>',
        },
      },
      {
        kind: 'tool',
        tool: {
          callId: 'h-edit',
          name: 'edit',
          argumentsJson: '{"path":"src/a.ts"}',
          ok: true,
          summary: 'edited',
          diffs: [{ path: 'src/a.ts', oldText: 'a', newText: 'b' }],
        },
      },
      {
        kind: 'tool',
        tool: {
          callId: 'h-fail',
          name: 'read',
          argumentsJson: '{"path":"secret.txt"}',
          ok: false,
          summary: 'permission denied',
          error: 'EACCES',
        },
      },
      { kind: 'assistant', text: '历史回答保留' },
    ],
  }]
  const initialSession: SessionResumeResult = {
    sessionId: 'resume-phase',
    status: baseStatus(FIXTURE_CWD),
    history: { totalTurns: 1, omittedTurns: 0, turns },
  }
  const h = await createHarness({ cols: 100, rows: 24, initialSession })
  try {
    await h.flush()
    h.mt.emitInput('x')
    await h.flush()
    const main = transcriptPlain(h.app, 140)
    assert.match(main, /▸ Worked · 5 steps · 1 edit · 1 failed\s+Click to expand · ⇧→ process/, main)
    assert.ok(main.includes('历史回答保留'), 'assistant history remains visible after its folded summary')
    assert.ok(!main.includes('• Edited src/a.ts +1 -1'), 'completed history rows stay folded')
    assert.ok(!main.includes('RESUME_SECRET_THINKING'))
    assert.ok(!main.includes('RESUME_RAW_BASH_STDOUT'))
    assert.ok(!main.includes('RESUME_RAW_SKILL'))
    const ansi = h.ansiAll()
    assert.equal(countOccurrences(ansi, '\x1b[2J'), 0, 'resume history must not clear the screen')
    assert.equal(countOccurrences(ansi, '\x1b[3J'), 0, 'resume history must not clear scrollback')
  } finally {
    await h.close()
  }
})

test('Reference-definition regression: 80x12 about overlay defers late Markdown without duplication or clearing', async () => {
  const continuation = deferredSignal()
  const finish = deferredSignal()
  const driver: MockTurnDriver = async (ctx) => {
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'PREFIX_REFERENCE 前缀稳定片段 ' })
    await continuation.promise
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: '[id]: https://example.com' })
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: ' 续文半句Z' })
    await finish.promise
  }
  const historyTurns = makeHistoryTurns(30).map((turn, index) => index === 29
    ? {
        ...turn,
        assistantText: `${turn.assistantText}\n\n引用段落 [long]\n\n[long]: https://example.com/reference/definition/with/a/long/path`,
      }
    : turn)
  const initialSession: SessionResumeResult = {
    sessionId: 'reference-history',
    status: baseStatus(FIXTURE_CWD),
    history: { totalTurns: historyTurns.length, omittedTurns: 0, turns: historyTurns },
  }

  const h = await createHarness({ cols: 80, rows: 12, driver, initialSession })
  try {
    await h.app.submitPrompt('80x12 引用定义回归')
    await waitFor(() => transcriptPlain(h.app, 100).includes('PREFIX_REFERENCE'), 2000, 'frozen prefix visible')
    h.app.editor.setText('保留草稿 M4')
    h.app.openAboutScreen()
    await waitFor(() => h.app.isAboutOpen, 1000, 'about open before background delta')

    continuation.resolve()
    await waitFor(
      () => sessionHistoryMessages(h.app).some((message) => message.role === 'assistant' && message.text.includes('续文半句Z')),
      2000,
      'background continuation reaches session history',
    )
    const assistant = sessionHistoryMessages(h.app).findLast((message) => message.role === 'assistant')
    assert.equal(
      assistant?.text,
      'PREFIX_REFERENCE 前缀稳定片段 [id]: https://example.com 续文半句Z',
      'session history keeps the unsplit continuous assistant turn text',
    )

    h.mt.emitInput('q')
    await waitFor(() => !h.app.isAboutOpen, 1000, 'about closed after reference delta')
    finish.resolve()
    await waitFor(() => !h.app.isRunning, 2000, 'reference regression turn finished')
    await h.flush()

    const main = transcriptPlain(h.app, 120)
    assert.equal(countOccurrences(main, 'PREFIX_REFERENCE'), 1, 'frozen prefix appears exactly once')
    assert.equal(countOccurrences(main, '续文半句Z'), 1, 'deferred continuation appears exactly once')
    assert.ok(main.includes('[id]: https://example.com'), 'late reference definition is replayed on main screen')
    assertNoClear(h, '80x12 reference definition during about overlay')
  } finally {
    continuation.resolve()
    finish.resolve()
    await h.close()
  }
})

test('Full-window drawer (f): frame sequence, live main turn, focus/draft restore, Ctrl+L exclusion and live resize', async () => {
  const background = deferredSignal()
  const finish = deferredSignal()
  const driver: MockTurnDriver = async (ctx) => {
    ctx.emit({ kind: 'tool.started', turnId: ctx.turnId, callId: 'iso-1', name: 'bash', argumentsJson: '{"command":"sleep 1"}' })
    await background.promise
    ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: '隔离背景续文' })
    await finish.promise
    ctx.emit({ kind: 'tool.finished', turnId: ctx.turnId, callId: 'iso-1', name: 'bash', ok: true, summary: 'done' })
  }

  const h = await createHarness({ cols: 80, rows: 12, driver })
  try {
    await h.app.submitPrompt('全屏抽屉回归')
    await waitFor(() => h.app.isRunning && h.app.toolBox.activeCount > 0, 2000, 'turn active')
    h.app.editor.setText('无损草稿 M4')
    h.app.tui.setFocus(h.app.editor)
    h.mt.emitInput('\x1b[1;2C')
    await waitFor(() => h.app.isSidebarOpen, 1000, 'drawer open')
    h.mt.emitInput('f')
    await sleep(10)
    assert.equal(h.app.isDrawerZoomed, true, 'f enters full-window mode')
    h.app.tui.renderNow()
    const zoomedPlain = drawerScreenPlain(h.app)
    assert.ok(zoomedPlain.includes('Process') && zoomedPlain.includes('nodes '), 'zoomed process header visible')
    await h.flush()

    background.resolve()
    await waitFor(
      () => sessionHistoryMessages(h.app).some((message) => message.text.includes('隔离背景续文')),
      2000,
      'background event updates memory state',
    )
    await h.flush()
    h.app.tui.renderNow()
    assert.ok(transcriptPlain(h.app, 100).includes('隔离背景续文'), 'main transcript keeps updating while the drawer is open')
    assert.equal(countOccurrences(transcriptPlain(h.app, 100), '隔离背景续文'), 1)

    h.mt.emitInput('\x0c')
    await sleep(20)
    assert.equal(h.app.isDrawerZoomed, true, 'Ctrl+L is ignored while the drawer is open')
    assert.equal(h.app.isSidebarOpen, true, 'drawer remains open')
    assert.equal(h.app.editor.getText(), '无损草稿 M4', 'quote insertion leaves the draft untouched while the drawer owns input')

    h.mt.resize(100, 14)
    await sleep(20)
    h.app.tui.renderNow()
    assert.equal(h.app.isDrawerZoomed, true, 'zoom survives dynamic resize')
    for (const line of h.app.tui.getScreenLines()) {
      assert.ok(visibleWidth(line) <= 100, `resized zoom line exceeds 100 columns: ${visibleWidth(line)}`)
    }
    assertScreenWidths(h.app, 100, 'resized full-window drawer')

    h.clearRuntimeAnsi()
    const beforeClose = h.ansiAll().length
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isSidebarOpen, 1000, 'drawer closed after resize')
    finish.resolve()
    await waitFor(() => !h.app.isRunning, 2000, 'turn finished')
    await h.flush()
    h.app.tui.renderNow()
    await h.flush()
    const closeWrites = h.ansiAll().slice(beforeClose)
    assert.equal(countOccurrences(closeWrites, '\x1b[?1049l'), 0, 'drawer close never exits AltScreen')
    assert.equal(countOccurrences(closeWrites, '\x1b[?1049h'), 0, 'drawer close never re-enters AltScreen')
    assert.equal(countOccurrences(closeWrites, '\x1b[2J'), 0, 'drawer close never clears 2J')
    assert.equal(h.mt.stopped, false, 'main TUI terminal never stops')
    assert.equal(h.app.editor.getText(), '无损草稿 M4', 'editor draft survives drawer round trip')
    assert.equal(h.app.tui.getFocusedComponent(), h.app.editor, 'editor focus is restored after drawer close')
    assertScreenWidths(h.app, 100, 'resumed main screen after drawer resize')
  } finally {
    background.resolve()
    finish.resolve()
    await h.close()
  }
})

test('Session lifecycle: /resume replaces the process store and /new, /clear, /mode clear it', async () => {
  const turnsA: HistoryTurn[] = [{
    turnId: 'a-turn',
    userText: '会话A问题',
    assistantText: '会话A回答',
    tools: [],
    steps: [
      { kind: 'thinking', text: 'A_SECRET_THINKING' },
      { kind: 'assistant', text: '会话A回答' },
    ],
  }]
  const turnsB: HistoryTurn[] = [{
    turnId: 'b-turn',
    userText: '会话B问题',
    assistantText: '会话B回答',
    tools: [],
    steps: [
      { kind: 'thinking', text: 'B_SECRET_THINKING' },
      { kind: 'assistant', text: '会话B回答' },
    ],
  }]
  const initialSession: SessionResumeResult = {
    sessionId: 'session-a',
    status: baseStatus(FIXTURE_CWD),
    history: { totalTurns: 1, omittedTurns: 0, turns: turnsA },
  }
  const h = await createHarness({
    cols: 80,
    rows: 24,
    initialSession,
    engineOptions: { initialHistory: { 'session-b': turnsB } },
  })
  try {
    assert.equal(processTurnCount(h.app), 1, 'initial resume seeds the process store')
    await h.app.submitPrompt('/resume session-b')
    assert.equal(h.app.sessionId, 'session-b')
    assert.equal(processTurnCount(h.app), 1, 'resume history replaces rather than appends')

    h.mt.emitInput('\x1b[1;2C')
    await waitFor(() => h.app.isSidebarOpen, 1000, 'drawer open after resume')
    h.mt.emitInput('f')
    await sleep(10)
    h.mt.emitInput('e')
    h.app.tui.renderNow()
    const inspector = drawerScreenPlain(h.app)
    assert.ok(inspector.includes('B_SECRET_THINKING'), inspector)
    assert.ok(!inspector.includes('A_SECRET_THINKING'), 'session A process nodes must be gone after switching to B')
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isSidebarOpen, 1000, 'drawer closed after resume check')

    await h.app.submitPrompt('/new')
    assert.equal(processTurnCount(h.app), 0, '/new clears the process store')
    await h.app.submitPrompt('/resume session-b')
    assert.ok(processTurnCount(h.app) > 0)
    await h.app.submitPrompt('/clear')
    assert.equal(processTurnCount(h.app), 0, '/clear clears the process store')
    await h.app.submitPrompt('/resume session-b')
    assert.ok(processTurnCount(h.app) > 0)
    await h.app.submitPrompt('/mode chat')
    assert.equal(processTurnCount(h.app), 0, '/mode clears the process store')
    await h.flush()
    assertScreenWidths(h.app, 80, 'session lifecycle process resets')
  } finally {
    await h.close()
  }
})

test('Kitty key release events do not trigger accidental exit, double zoom toggle, or instant drawer close', async () => {
  let exitRequests = 0
  const h = await createHarness({
    cols: 80,
    rows: 24,
    appOptions: { onRequestExit: () => { exitRequests++ }, locale: 'zh' },
  })
  try {
    // Single Ctrl+C press + Kitty key release must only show hint, never exit
    h.mt.emitInput('\x1b[99;5u')
    h.mt.emitInput('\x1b[99;5:3u')
    await sleep(30)
    assert.equal(exitRequests, 0, 'single Ctrl+C press+release must not exit')
    assert.ok(hintBarPlain(h.app).includes('再按一次'))

    // Ctrl+T is unbound: press + release must not open anything or crash
    h.mt.emitInput('\x1b[116;5u')
    h.mt.emitInput('\x1b[116;5:3u')
    await sleep(20)
    assert.equal(h.app.isSidebarOpen, false, 'Ctrl+T no longer opens a full-screen inspector')

    // Drawer open via Shift+Right, then f press + release toggles zoom exactly once
    h.mt.emitInput('\x1b[1;2C')
    await waitFor(() => h.app.isSidebarOpen, 1000, 'drawer open')
    h.mt.emitInput('f')
    h.mt.emitInput('\x1b[102;1:3u')
    await sleep(30)
    h.app.tui.renderNow()
    assert.equal(h.app.isDrawerZoomed, true, 'f release must not toggle zoom back')
    assert.equal(h.app.isSidebarOpen, true)

    // Esc closes the drawer cleanly
    h.mt.emitInput('\x1b')
    await sleep(30)
    assert.equal(h.app.isSidebarOpen, false)
  } finally {
    await h.close()
  }
})

test('bottom dock stays pinned to viewport last row across over-screen autocomplete, multiline input, approval card and /clear without clear2J/clear3J', async () => {
  const cols = 100
  const rows = 24
  const turns = makeHistoryTurns(30)
  const initialSession: SessionResumeResult = {
    sessionId: 'bottom-pin-session',
    status: baseStatus(FIXTURE_CWD),
    history: { totalTurns: turns.length, omittedTurns: 0, turns },
  }
  const h = await createHarness({
    cols,
    rows,
    initialSession,
    driver: async (ctx) => {
      await ctx.requestApproval({ toolName: 'bash', reason: '验证底栏在审批弹出与关闭后仍贴底' })
    },
  })

  const assertPinned = async (label: string) => {
    h.app.tui.renderNow()
    await h.flush()
    const screenLines = screenPlainFromTui(h.app)
    assert.equal(screenLines.length, rows, `${label}: AltScreen screen frame must have exactly ${rows} rows`)
    const statusLines = h.app.statusBar.render(cols).map((l) => stripTerminalSequences(l).trimEnd())
    const buf = h.xt.buffer.active
    const vpTop = buf.viewportY
    for (let i = 0; i < statusLines.length; i++) {
      const screenRow = rows - statusLines.length + i
      const screenText = (buf.getLine(vpTop + screenRow)?.translateToString(true) ?? '').trimEnd()
      assert.equal(
        screenText,
        statusLines[i],
        `${label}: statusBar row ${i} must sit exactly on viewport row ${screenRow} (rows - ${statusLines.length - i})`,
      )
      assert.equal((screenLines[screenRow] ?? '').trimEnd(), statusLines[i], `${label}: getScreenLines status row ${i}`)
    }
    assertNoClear(h, label)
    assertScreenWidths(h.app, cols, label)
  }

  try {
    assert.ok(h.app.tui.render(cols).length > rows, 'fixture starts with transcript exceeding one screen')
    await assertPinned('initial over-screen')

    for (const ch of '/pro') {
      h.mt.emitInput(ch)
      await sleep(15)
    }
    await waitFor(() => h.app.editor.isShowingAutocomplete(), 2000, 'autocomplete opened')
    await assertPinned('autocomplete open (high water grows)')

    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.editor.isShowingAutocomplete(), 1000, 'autocomplete closed')
    await sleep(30)
    await assertPinned('autocomplete closed (high water shrink refill)')

    h.app.editor.setText('多行输入第一行：检查底栏贴底\n第二行：中文与 English 混排内容\n第三行：继续撑高编辑器区域\n第四行：末尾文本内容')
    await sleep(30)
    await assertPinned('multiline input expanded')
    h.app.editor.setText('')
    await sleep(30)
    await assertPinned('multiline input cleared (shrink refill)')

    void h.app.submitPrompt('触发审批验证底栏贴底')
    await waitFor(() => h.app.getActiveCardKind() === 'approval', 2000, 'approval card shown')
    await sleep(30)
    await assertPinned('approval card open (card band, compact status bar)')

    h.mt.emitInput('1')
    await waitFor(() => !h.app.isRunning && h.app.getActiveCardKind() === null, 3000, 'approval closed and turn finished')
    await sleep(40)
    await assertPinned('approval card closed and turn finished (shrink refill)')

    // /clear truncates transcript via row-level diff inside AltScreen: no 2J/3J, bottom dock stays pinned.
    h.clearRuntimeAnsi()
    await h.app.submitPrompt('/clear')
    await sleep(30)
    h.app.tui.renderNow()
    await h.flush()
    assert.equal(h.app.tui.getScreenLines().length, rows, '/clear fills exactly one AltScreen viewport')
    const statusLast = (stripTerminalSequences(h.app.statusBar.render(cols).at(-1) ?? '')).trimEnd()
    const buf = h.xt.buffer.active
    const bottomText = (buf.getLine(buf.viewportY + rows - 1)?.translateToString(true) ?? '').trimEnd()
    assert.equal(bottomText, statusLast, 'after /clear status bar bottom row sits on viewport last row')
    assertNoClear(h, '/clear row-diff reset without full clear')
  } finally {
    await h.close()
  }
})


test('AltScreen wave-only 80ms ticks never rewrite upper ScrollView rows and keep DEC 2026 paired', async () => {
  const hold = deferredSignal()
  const driver: MockTurnDriver = async (ctx) => {
    ctx.emit({ kind: 'tool.started', turnId: ctx.turnId, callId: 'wave-only', name: 'bash', argumentsJson: '{"command":"sleep 5"}' })
    await hold.promise
  }
  const h = await createHarness({
    cols: 100,
    rows: 30,
    driver,
    initialSession: {
      sessionId: 'wave-session',
      status: baseStatus(FIXTURE_CWD),
      history: { totalTurns: 20, omittedTurns: 0, turns: makeHistoryTurns(20) },
    },
  })
  try {
    await h.app.submitPrompt('浪花零闪烁压测')
    await waitFor(() => h.app.toolBox.activeCount > 0, 2000, 'wave activity active')
    await sleep(100)
    h.app.tui.renderNow()
    await h.flush()
    h.clearRuntimeAnsi()

    await sleep(230)
    await h.flush()

    const ansi = h.ansiAll()
    const bottomRows =
      h.app.toolBox.render(100).length +
      h.app.renderedCardRows(100) +
      h.app.hintBar.render(100).length +
      h.app.editor.render(100).length +
      h.app.statusBar.render(100).length
    const lastScrollRegionRow = 30 - bottomRows
    const rewritten = rowClearPositions(ansi)
    assert.ok(rewritten.length > 0, 'wave ticks produced at least one bottom-dock row update')
    assert.ok(
      rewritten.every((row) => row > lastScrollRegionRow && row <= 30),
      `wave-only frames must only touch bottom dock rows (>${lastScrollRegionRow}), got: ${rewritten.join(',')}`,
    )
    assertNoClear(h, 'wave-only 80ms ticks')
  } finally {
    hold.resolve()
    await h.close()
  }
})

test('AltScreen stream order & barriers: A -> thinking T -> B lands as A -> process P -> B with no coalescer leakage', async () => {
  const h = await createHarness({ cols: 100, rows: 30 })
  try {
    h.app.handleEvent({ kind: 'turn.started', sessionId: h.app.sessionId, turnId: 'order-turn' })
    h.app.handleEvent({ kind: 'text.delta', turnId: 'order-turn', channel: 'assistant', text: 'ORDER_SEGMENT_A' })
    h.app.handleEvent({ kind: 'text.delta', turnId: 'order-turn', channel: 'thinking', text: 'ORDER_THINKING_T' })
    h.app.handleEvent({ kind: 'text.delta', turnId: 'order-turn', channel: 'assistant', text: 'ORDER_SEGMENT_B' })
    h.app.handleEvent({ kind: 'turn.finished', turnId: 'order-turn', reason: 'completed' })

    const plain = transcriptPlain(h.app, 160)
    const idxA = plain.indexOf('ORDER_SEGMENT_A')
    const idxB = plain.indexOf('ORDER_SEGMENT_B')
    const idxP = plain.indexOf('▸', idxA)
    assert.ok(idxA >= 0 && idxB >= 0, plain)
    assert.ok(idxP > idxA, `process phase block P must follow A:\n${plain}`)
    assert.ok(idxB > idxP, `assistant B must follow process block P (idxA=${idxA}, idxP=${idxP}, idxB=${idxB}):\n${plain}`)
    assert.ok(!plain.includes('ORDER_SEGMENT_AORDER_SEGMENT_B'), 'A and B must not merge across intervening process block')
    assert.ok(!plain.includes('ORDER_THINKING_T'), 'thinking stays folded on main screen')
  } finally {
    await h.close()
  }
})

test('AltScreen local cancel, send failure and running /status /mode flush pending deltas before terminal writes and never rebuild late blocks', async () => {
  const h = await createHarness({ cols: 100, rows: 30, appOptions: { locale: 'zh' } })
  try {
    // 1) requestCancelTurn local fallback (!res.cancelled) flushes buffered delta before closing segment
    h.app.handleEvent({ kind: 'turn.started', sessionId: h.app.sessionId, turnId: 'local-cancel-turn' })
    h.app.handleEvent({ kind: 'text.delta', turnId: 'local-cancel-turn', channel: 'assistant', text: 'CANCEL_BUFFERED_PREFIX' })
    h.engine.cancelTurn = async () => ({ cancelled: false })
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning && !h.app.isCancelling, 1000, 'local cancel fallback completed')
    assert.ok(transcriptPlain(h.app, 160).includes('CANCEL_BUFFERED_PREFIX'))
    const blocksAfterCancel = h.app.transcript.blockCount
    await sleep(60)
    assert.equal(countOccurrences(transcriptPlain(h.app, 160), 'CANCEL_BUFFERED_PREFIX'), 1)
    assert.equal(h.app.transcript.blockCount, blocksAfterCancel, 'no late coalescer timer rebuilds a Markdown block after cancel')

    // 2) dispatchTurn sendTurn failure flushes partial assistant delta before the RPC failure line
    h.engine.sendTurn = async () => {
      h.app.handleEvent({ kind: 'text.delta', turnId: 'send-fail-turn', channel: 'assistant', text: 'SEND_FAIL_PARTIAL' })
      throw new Error('SEND_FAIL_BOOM')
    }
    await h.app.submitPrompt('触发发送失败')
    const failPlain = transcriptPlain(h.app, 200)
    const partialIdx = failPlain.indexOf('SEND_FAIL_PARTIAL')
    const errIdx = failPlain.indexOf('操作失败: SEND_FAIL_BOOM')
    assert.ok(partialIdx >= 0 && errIdx > partialIdx, `partial text must precede send failure notice:\n${failPlain.slice(-1200)}`)
    const blocksAfterFail = h.app.transcript.blockCount
    await sleep(60)
    assert.equal(countOccurrences(transcriptPlain(h.app, 200), 'SEND_FAIL_PARTIAL'), 1)
    assert.equal(h.app.transcript.blockCount, blocksAfterFail)

    // 3) running /status and /mode notices flush pending assistant text before opening sidebar / appending notice
    h.app.handleEvent({ kind: 'turn.started', sessionId: h.app.sessionId, turnId: 'running-cmd-turn' })
    h.app.handleEvent({ kind: 'text.delta', turnId: 'running-cmd-turn', channel: 'assistant', text: 'RUN_CMD_BUFFERED_TEXT' })
    await h.app.submitPrompt('/status')
    assert.equal(h.app.isSidebarOpen, true, '/status opens sidebar while running')
    h.mt.emitInput('\x1b')
    await h.app.submitPrompt('/mode chat')
    const children = h.app.transcript.children
    const deltaChildIdx = children.findIndex((child) =>
      child.render(200).some((line) => stripTerminalSequences(line).includes('RUN_CMD_BUFFERED_TEXT')),
    )
    const noticeIdx = transcriptPlain(h.app, 200).indexOf('运行中不可切换模式')
    assert.ok(deltaChildIdx >= 0, 'buffered delta landed in transcript')
    assert.ok(noticeIdx > transcriptPlain(h.app, 200).indexOf('RUN_CMD_BUFFERED_TEXT'), '/mode running notice must follow flushed text')
    h.app.handleEvent({ kind: 'turn.finished', turnId: 'running-cmd-turn', reason: 'completed' })
    await sleep(60)
    assert.equal(countOccurrences(transcriptPlain(h.app, 200), 'RUN_CMD_BUFFERED_TEXT'), 1)
  } finally {
    await h.close()
  }
})

test('StreamCoalescer in DshTuiApp flushes on ~40ms cadence (not 16ms render loop) and renderNow() flushes synchronously', async () => {
  const h = await createHarness({ cols: 100, rows: 24 })
  try {
    const flushTimes: number[] = []
    const originalAppend = h.app.transcript.appendAssistantMarkdown.bind(h.app.transcript)
    h.app.transcript.appendAssistantMarkdown = ((initialText?: string) => {
      const md = originalAppend(initialText ?? '')
      const origSetText = md.setText.bind(md)
      md.setText = (text: string) => {
        flushTimes.push(performance.now())
        origSetText(text)
      }
      return md
    }) as typeof h.app.transcript.appendAssistantMarkdown

    h.app.handleEvent({ kind: 'turn.started', sessionId: h.app.sessionId, turnId: 'throttle-turn' })
    const start = performance.now()
    for (let i = 0; i < 27; i++) {
      h.app.handleEvent({
        kind: 'text.delta',
        turnId: 'throttle-turn',
        channel: 'assistant',
        text: `chunk${i} `,
      })
      const target = start + (i + 1) * 5
      await sleep(Math.max(0, target - performance.now()))
    }

    const loopMs = performance.now() - start
    assert.ok(flushTimes.length >= 1, `expected coalescer flushes during ${Math.round(loopMs)}ms window`)
    assert.ok(flushTimes[0]! - start >= 35, `first flush must not precede ~40ms window: ${flushTimes[0]! - start}ms`)
    assert.ok(
      flushTimes.length < loopMs / 20 && flushTimes.length <= Math.ceil(loopMs / 35),
      `expected ~40ms cadence rather than 16ms loop for ${Math.round(loopMs)}ms window, got ${flushTimes.length} at ${flushTimes.map((t) => Math.round(t - start)).join(',')}`,
    )

    h.app.tui.renderNow()
    const fullExpected = Array.from({ length: 27 }, (_, i) => `chunk${i}`).join(' ')
    const normalizeWs = (value: string) => value.replace(/\s+/g, ' ').trim()
    assert.ok(
      normalizeWs(transcriptPlain(h.app, 200)).includes(fullExpected),
      'all 27 streamed chunks land in exact order after flush',
    )

    const flushesBeforeTail = flushTimes.length
    h.app.handleEvent({ kind: 'text.delta', turnId: 'throttle-turn', channel: 'assistant', text: 'SYNCHRONOUS_TAIL_TOKEN' })
    assert.ok(!transcriptPlain(h.app, 200).includes('SYNCHRONOUS_TAIL_TOKEN'), 'fresh delta stays buffered before renderNow')
    h.app.tui.renderNow()
    assert.ok(transcriptPlain(h.app, 200).includes('SYNCHRONOUS_TAIL_TOKEN'), 'renderNow() synchronously flushes pending delta via onBeforeRender')
    assert.equal(flushTimes.length, flushesBeforeTail + 1, 'renderNow barrier flushes pending stream exactly once')

    h.app.handleEvent({ kind: 'turn.finished', turnId: 'throttle-turn', reason: 'completed' })
  } finally {
    await h.close()
  }
})

test('AltScreen over-screen scrollBy(-10) pins bottom dock and background stream does not steal scrollTop; indicator shows', async () => {
  const h = await createHarness({
    cols: 100,
    rows: 24,
    initialSession: {
      sessionId: 'scroll-pin-session',
      status: baseStatus(FIXTURE_CWD),
      history: { totalTurns: 25, omittedTurns: 0, turns: makeHistoryTurns(25) },
    },
  })
  try {
    h.app.tui.renderNow()
    await h.flush()
    const maxTop = h.app.scrollView.scrollTop
    assert.ok(maxTop > 20, `fixture must exceed one screen, scrollTop=${maxTop}`)
    h.app.scrollView.scrollBy(-10)
    h.app.tui.renderNow()
    const readingTop = h.app.scrollView.scrollTop
    assert.equal(readingTop, maxTop - 10)
    assert.equal(h.app.scrollView.isFollowingEnd, false)
    assert.equal(countOccurrences(h.ansiAll(), '\x1b[2J'), 0)

    h.app.handleEvent({ kind: 'turn.started', sessionId: h.app.sessionId, turnId: 'scroll-stream-turn' })
    for (let i = 0; i < 5; i++) {
      h.app.handleEvent({ kind: 'text.delta', turnId: 'scroll-stream-turn', channel: 'assistant', text: `后台流式续写 ${i} ` })
      await sleep(45)
      h.app.tui.renderNow()
      await h.flush()
    }
    assert.equal(h.app.scrollView.scrollTop, readingTop, 'background stream must not pull scrolled-up viewport back to bottom')

    const screenText = screenPlainFromTui(h.app).join('\n')
    assert.ok(screenText.includes('To latest'), `scroll-to-end indicator visible while scrolled away:\n${screenText}`)
    const statusLast = (stripTerminalSequences(h.app.statusBar.render(100).at(-1) ?? '')).trimEnd()
    assert.equal((screenPlainFromTui(h.app).at(-1) ?? '').trimEnd(), statusLast, 'status bar bottom row still pinned while scrolled')
    assertNoClear(h, 'scrolled-up background streaming')

    h.app.scrollView.scrollToEnd()
    h.app.tui.renderNow()
    assert.ok(!screenPlainFromTui(h.app).join('\n').includes('To latest'), 'indicator disappears once back at bottom')
    h.app.handleEvent({ kind: 'turn.finished', turnId: 'scroll-stream-turn', reason: 'completed' })
  } finally {
    await h.close()
  }
})

test('AltScreen main <-> drawer / full-window zoom round trip has zero 1049h/1049l/2J and dispose() exits cleanly without dumping', async () => {
  const h = await createHarness({ cols: 100, rows: 24 })
  try {
    h.app.transcript.appendStaticLines(['DISPOSE_NO_DUMP_UNIQUE_MARKER'])
    h.app.tui.renderNow()
    await h.flush()
    h.clearRuntimeAnsi()

    h.mt.emitInput('\x1b[1;2C')
    await waitFor(() => h.app.isSidebarOpen, 1000, 'drawer opened')
    await sleep(25)
    h.mt.emitInput('f')
    await sleep(25)
    assert.equal(h.app.isDrawerZoomed, true, 'zoom toggled')
    h.mt.emitInput('\x1b[1;2D')
    await waitFor(() => !h.app.isSidebarOpen, 1000, 'drawer closed from zoom')
    await sleep(25)
    h.app.tui.renderNow()
    await h.flush()

    const roundTrip = h.ansiAll()
    assert.equal(countOccurrences(roundTrip, '\x1b[?1049l'), 0, 'subscreen round trip must never emit 1049l')
    assert.equal(countOccurrences(roundTrip, '\x1b[?1049h'), 0, 'subscreen round trip must never emit 1049h')
    assert.equal(countOccurrences(roundTrip, '\x1b[2J'), 0, 'subscreen round trip must never emit 2J')
    assert.equal(countOccurrences(roundTrip, '\x1b[3J'), 0, 'subscreen round trip must never emit 3J')
    assert.equal(countOccurrences(roundTrip, '\x1b[?2026h'), countOccurrences(roundTrip, '\x1b[?2026l'))
    assert.equal(h.app.tui.getScreenLines().length, 24)
    assert.ok(screenPlainFromTui(h.app).join('\n').includes('DISPOSE_NO_DUMP_UNIQUE_MARKER'))

    await h.flush()
    h.clearRuntimeAnsi()
    await h.app.dispose()
    const exitOut = h.ansiAll()
    assert.ok(exitOut.includes('\x1b[?1049l'), 'dispose emits 1049l to leave AltScreen')
    assert.ok(exitOut.includes('\x1b[?25h'), 'dispose restores cursor visibility')
    assert.ok(!exitOut.includes('DISPOSE_NO_DUMP_UNIQUE_MARKER'), 'preserveScreen dispose never dumps transcript to main screen')
    assert.equal(h.mt.stopped, true)
  } finally {
    await h.close()
  }
})

test('prefs save failure surfaces visible notice instead of silent catch (MINOR)', async () => {
  const h = await createHarness({
    cols: 100,
    rows: 30,
    appOptions: {
      locale: 'zh',
      onSavePrefs: async () => {
        throw new Error('disk full simulate')
      },
    },
  })
  try {
    await h.app.submitPrompt('/effort low')
    assert.equal(h.app.status.effort, 'low')
    await waitFor(() => transcriptPlain(h.app, 200).includes('保存偏好失败'), 1000, 'prefs save failure notice')
    const plain = transcriptPlain(h.app, 200)
    assert.ok(plain.includes('disk full simulate'), plain)
    assert.equal(h.app.isRunning, false)
  } finally {
    await h.close()
  }
})

test('prefs save synchronous throw also surfaces save-failure notice (gate NON-BLOCKING polish)', async () => {
  const h = await createHarness({
    cols: 100,
    rows: 30,
    appOptions: {
      locale: 'zh',
      onSavePrefs: () => {
        throw new Error('sync disk read-only')
      },
    },
  })
  try {
    await h.app.submitPrompt('/effort low')
    await waitFor(() => transcriptPlain(h.app, 200).includes('保存偏好失败'), 1000, 'sync prefs failure notice')
    const plain = transcriptPlain(h.app, 200)
    assert.ok(plain.includes('sync disk read-only'), plain)
  } finally {
    await h.close()
  }
})
