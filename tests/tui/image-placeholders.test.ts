import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { MockEngine, type MockEngineOptions, type MockTurnDriver } from '../../dist/protocol/mock-engine.js'
import type { HistoryTurn, ProviderCatalogEntry, TurnSendParams } from '../../dist/protocol/types.js'
import { DshTuiApp } from '../../dist/tui/app.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(condition: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await sleep(10)
  }
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-image-placeholders-'))
  const shot = path.join(root, 'shot one.png')
  const second = path.join(root, 'second.png')
  fs.writeFileSync(shot, PNG)
  fs.writeFileSync(second, PNG)
  return { root, shot, second }
}

interface HarnessOptions {
  root: string
  cols?: number
  rows?: number
  locale?: 'en' | 'zh'
  engineOptions?: MockEngineOptions
  resume?: { sessionId: string; maxRecentTurns?: number }
}

async function createHarness(options: HarnessOptions) {
  const mt = new MemoryTerminal(options.cols ?? 160, options.rows ?? 32, false)
  const engine = new MockEngine({
    initialStatus: { cwd: options.root, branch: 'main' },
    onTurn: async () => {},
    ...(options.engineOptions ?? {}),
  })
  const init = await engine.init()
  const session = options.resume !== undefined
    ? await engine.resumeSession(options.resume)
    : await engine.createSession({ cwd: options.root })
  const app = new DshTuiApp(engine, init, session, {
    version: '0.1.0',
    terminal: mt,
    locale: options.locale ?? 'en',
    homeDir: options.root,
    readClipboard: () => '',
    writeClipboard: () => true,
  })
  app.start()
  app.tui.renderNow()
  await sleep(15)
  return { mt, engine, app }
}

function transcriptPlain(app: DshTuiApp, width = 160): string {
  return app.transcript.render(width).map((line) => stripTerminalSequences(line)).join('\n')
}

test('pasted multi-image paths render placeholders, collapse paths by default, and expand with Ctrl+O', async () => {
  const fixture = makeFixture()
  const h = await createHarness({ root: fixture.root })
  try {
    const escapedShot = fixture.shot.replace(/ /g, '\\ ')
    await h.app.submitPrompt(`截图在 ${escapedShot}，这里的红框内需要调整为 XXX。${fixture.second} 是 XXX`)
    assert.equal(h.engine.sentTurns.length, 1)
    const sent = h.engine.sentTurns[0] as TurnSendParams
    assert.equal(
      sent.text,
      [
        '截图在 [image-1]，这里的红框内需要调整为 XXX。[image-2] 是 XXX',
        '',
        '[image-map]',
        `[image-1] attached: ${fixture.shot}`,
        `[image-2] attached: ${fixture.second}`,
        '[/image-map]',
      ].join('\n'),
    )
    assert.deepEqual(sent.images, [
      { index: 1, path: fixture.shot },
      { index: 2, path: fixture.second },
    ])

    const collapsed = transcriptPlain(h.app)
    assert.ok(collapsed.includes('[image-1]'), collapsed)
    assert.ok(collapsed.includes('[image-2]'), collapsed)
    assert.ok(collapsed.includes('2 image paths collapsed · Ctrl+O expand'), collapsed)
    assert.ok(!collapsed.includes(fixture.shot), 'collapsed transcript must hide original path')
    assert.ok(!collapsed.includes(fixture.second), 'collapsed transcript must hide original path')
    assert.ok(!collapsed.includes('[image-map]'), 'mapping block must stay out of the transcript')

    for (const width of [20, 32, 40, 80, 120]) {
      const lines = h.app.transcript.render(width)
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `collapsed overflow at ${width}: ${stripTerminalSequences(line)}`)
      }
    }

    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    const expanded = transcriptPlain(h.app)
    assert.ok(expanded.includes(`[image-1] ${fixture.shot}`), expanded)
    assert.ok(expanded.includes(`[image-2] ${fixture.second}`), expanded)
    assert.ok(expanded.includes('Ctrl+O collapse image paths'), expanded)
    assert.ok(!expanded.includes('collapsed'), expanded)
    for (const width of [20, 32, 40, 80, 120]) {
      const lines = h.app.transcript.render(width)
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `expanded overflow at ${width}: ${stripTerminalSequences(line)}`)
      }
    }

    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    const collapsedAgain = transcriptPlain(h.app)
    assert.ok(collapsedAgain.includes('2 image paths collapsed · Ctrl+O expand'))
    assert.ok(!collapsedAgain.includes(fixture.shot))

    await h.app.submitPrompt('普通消息没有映射块')
    const plainSent = h.engine.sentTurns[1] as TurnSendParams
    assert.equal(plainSent.text, '普通消息没有映射块')
    assert.equal(Object.hasOwn(plainSent, 'images'), false)
  } finally {
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('later messages referencing [image-N] carry referenced mappings and new images continue numbering', async () => {
  const fixture = makeFixture()
  const h = await createHarness({ root: fixture.root })
  try {
    await h.app.submitPrompt(`先看 ${fixture.shot}`)
    await h.app.submitPrompt('截图在 [image-1]，红框内需要调整')
    const reference = h.engine.sentTurns[1] as TurnSendParams
    assert.equal(
      reference.text,
      [
        '截图在 [image-1]，红框内需要调整',
        '',
        '[image-map]',
        `[image-1] referenced: ${fixture.shot}`,
        '[/image-map]',
      ].join('\n'),
    )
    assert.equal(Object.hasOwn(reference, 'images'), false)

    await h.app.submitPrompt(`${fixture.shot} 和 [image-1] 再对比`)
    const mixed = h.engine.sentTurns[2] as TurnSendParams
    assert.equal(
      mixed.text,
      [
        '[image-2] 和 [image-1] 再对比',
        '',
        '[image-map]',
        `[image-2] attached: ${fixture.shot}`,
        `[image-1] referenced: ${fixture.shot}`,
        '[/image-map]',
      ].join('\n'),
    )
    assert.deepEqual(mixed.images, [{ index: 2, path: fixture.shot }])
    assert.ok(transcriptPlain(h.app).includes('[image-2] 和 [image-1] 再对比'))
  } finally {
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('resume restores session-wide numbering from omitted turns and keeps placeholders collapsed', async () => {
  const fixture = makeFixture()
  const turns: HistoryTurn[] = [
    {
      turnId: '1',
      userText: '旧图 [image-1]',
      assistantText: 'A1',
      tools: [],
      images: [{ index: 1, path: fixture.shot }],
    },
    {
      turnId: '2',
      userText: '新图 [image-2]',
      assistantText: 'A2',
      tools: [],
      images: [{ index: 2, path: fixture.second }],
    },
  ]
  const h = await createHarness({
    root: fixture.root,
    resume: { sessionId: 'resume-images', maxRecentTurns: 1 },
    engineOptions: { initialHistory: { 'resume-images': turns } },
  })
  try {
    const collapsed = transcriptPlain(h.app)
    assert.ok(collapsed.includes('[image-2]'), collapsed)
    assert.ok(!collapsed.includes(fixture.second), 'resumed path must stay collapsed')
    assert.ok(collapsed.includes('1 image path collapsed · Ctrl+O expand'), collapsed)

    await h.app.submitPrompt(`看 [image-1] 和 ${fixture.second}`)
    const sent = h.engine.sentTurns[0] as TurnSendParams
    assert.equal(
      sent.text,
      [
        '看 [image-1] 和 [image-3]',
        '',
        '[image-map]',
        `[image-1] referenced: ${fixture.shot}`,
        `[image-3] attached: ${fixture.second}`,
        '[/image-map]',
      ].join('\n'),
    )
    assert.deepEqual(sent.images, [{ index: 3, path: fixture.second }])
  } finally {
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('stream retry and failed send keep placeholders stable and never reuse image numbers', async () => {
  const fixture = makeFixture()
  let releaseTurn!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseTurn = resolve
  })
  let turnId = ''
  let turnCount = 0
  const driver: MockTurnDriver = async (ctx) => {
    turnCount += 1
    if (turnCount === 1) {
      turnId = ctx.turnId
      await gate
    }
  }
  const h = await createHarness({
    root: fixture.root,
    engineOptions: { onTurn: driver },
  })
  try {
    await h.app.submitPrompt(`第一张 ${fixture.shot}`)
    await waitFor(() => turnId !== '', 2000, 'turn started')
    h.engine.emit({ kind: 'turn.stream-reset', turnId })
    h.app.tui.renderNow()
    const duringRetry = transcriptPlain(h.app)
    assert.ok(duringRetry.includes('[image-1]'))
    assert.ok(!duringRetry.includes(fixture.shot))
    assert.ok(!duringRetry.includes('[image-map]'))
    releaseTurn()
    await waitFor(() => !h.app.isRunning, 2000, 'first turn settles')

    const originalSend = h.engine.sendTurn.bind(h.engine)
    let failed = false
    h.engine.sendTurn = async (params: TurnSendParams) => {
      if (!failed) {
        failed = true
        throw new Error('simulated send failure')
      }
      return originalSend(params)
    }
    await h.app.submitPrompt(`第二张 ${fixture.second}`)
    await waitFor(() => transcriptPlain(h.app).includes('simulated send failure'), 2000, 'send failure visible')
    const afterFailure = transcriptPlain(h.app)
    assert.ok(afterFailure.includes('[image-2]'), afterFailure)
    assert.ok(!afterFailure.includes(fixture.second))

    await h.app.submitPrompt(`第三张 ${fixture.shot}`)
    const last = h.engine.sentTurns.at(-1) as TurnSendParams
    assert.equal(
      last.text,
      [
        '第三张 [image-3]',
        '',
        '[image-map]',
        `[image-3] attached: ${fixture.shot}`,
        '[/image-map]',
      ].join('\n'),
    )
    assert.deepEqual(last.images, [{ index: 3, path: fixture.shot }])
    const finalPlain = transcriptPlain(h.app)
    assert.ok(finalPlain.includes('[image-1]'))
    assert.ok(finalPlain.includes('[image-2]'))
    assert.ok(finalPlain.includes('[image-3]'))
  } finally {
    releaseTurn()
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('text-only model blocks image paths with guidance and preserves draft until an image-capable model is selected', async () => {
  const fixture = makeFixture()
  const providers: ProviderCatalogEntry[] = [
    {
      id: 'text-only',
      displayName: 'Text Only',
      models: [{ id: 'plain', name: 'Plain', inputModalities: ['text'] }],
    },
    {
      id: 'vision',
      displayName: 'Vision',
      models: [{ id: 'seer', name: 'Seer', inputModalities: ['text', 'image'] }],
    },
  ]
  const h = await createHarness({ root: fixture.root, locale: 'zh', engineOptions: { providers } })
  try {
    const rawDraft = `看看 ${fixture.shot} 这里`
    await h.app.submitPrompt(rawDraft)
    assert.equal(h.engine.sentTurns.length, 0)
    const blocked = transcriptPlain(h.app)
    assert.ok(blocked.includes('text-only/plain'), blocked)
    assert.ok(blocked.includes('不支持图片输入'), blocked)
    assert.ok(blocked.includes('settings.json'), blocked)
    assert.ok(blocked.includes('--default-input text,image'), blocked)
    assert.equal(h.app.editor.getText(), '看看 [image-1] 这里', 'blocked draft is restored with the live placeholder')
    assert.ok(!blocked.includes('[image-1]'), 'blocked submission must not consume an image number')

    const modelSwitch = await h.engine.setModel({ sessionId: h.app.sessionId, provider: 'vision', model: 'seer' })
    h.engine.emit({ kind: 'status.updated', status: modelSwitch.status })
    await sleep(10)
    h.app.editor.handleInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1, 2000, 'draft submitted after model switch')
    const sent = h.engine.sentTurns[0] as TurnSendParams
    assert.deepEqual(sent.images, [{ index: 1, path: fixture.shot }])
    assert.ok(sent.text.startsWith('看看 [image-1] 这里'))
    assert.ok(transcriptPlain(h.app).includes('看看 [image-1] 这里'))
  } finally {
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('pasting image paths into the editor rewrites them to placeholders immediately and sends identical numbers', async () => {
  const fixture = makeFixture()
  const h = await createHarness({ root: fixture.root })
  try {
    const escapedShot = fixture.shot.replace(/ /g, '\\ ')
    const escapedSecond = fixture.second.replace(/ /g, '\\ ')
    h.app.editor.handleInput(`\x1b[200~先看 ${escapedShot} 再看 ${escapedSecond}\x1b[201~`)
    const draftText = '先看 [image-1] 再看 [image-2]'
    assert.equal(h.app.editor.getText(), draftText)
    assert.deepEqual(h.app.editor.getCursor(), { line: 0, col: draftText.length })
    for (const width of [20, 40, 80]) {
      const rendered = h.app.editor.render(width).map((line) => stripTerminalSequences(line)).join('\n')
      assert.ok(!rendered.includes('shot one'), 'editor render must not show raw image path')
      if (width === 80) {
        assert.ok(rendered.includes('[image-1]'), rendered)
        assert.ok(rendered.includes('[image-2]'), rendered)
      }
      for (const line of h.app.editor.render(width)) {
        assert.ok(visibleWidth(line) <= width, `editor overflow at width ${width}`)
      }
    }

    h.app.editor.handleInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1, 2000, 'live image draft submitted')
    const sent = h.engine.sentTurns[0] as TurnSendParams
    assert.equal(
      sent.text,
      [
        draftText,
        '',
        '[image-map]',
        `[image-1] attached: ${fixture.shot}`,
        `[image-2] attached: ${fixture.second}`,
        '[/image-map]',
      ].join('\n'),
    )
    assert.deepEqual(sent.images, [
      { index: 1, path: fixture.shot },
      { index: 2, path: fixture.second },
    ])
    assert.equal(h.app.editor.getText(), '')
    const transcript = transcriptPlain(h.app)
    assert.ok(transcript.includes(draftText))
    assert.ok(transcript.includes('2 image paths collapsed · Ctrl+O expand'))
    assert.ok(!transcript.includes(fixture.shot))
  } finally {
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('editor placeholders behave as single tokens for arrows, backspace, forward delete, and undo', async () => {
  const fixture = makeFixture()
  const escapedShot = fixture.shot.replace(/ /g, '\\ ')
  const h = await createHarness({ root: fixture.root })
  try {
    h.app.editor.handleInput(`\x1b[200~${escapedShot}\x1b[201~`)
    assert.equal(h.app.editor.getText(), '[image-1]')

    h.app.editor.handleInput('\x1b[D')
    assert.equal(h.app.editor.getCursor().col, 0, 'left arrow crosses the whole placeholder')
    h.app.editor.handleInput('\x1b[C')
    assert.equal(h.app.editor.getCursor().col, 9, 'right arrow crosses the whole placeholder')

    h.app.editor.handleInput('\x7f')
    assert.equal(h.app.editor.getText(), '', 'backspace removes the whole placeholder')
    h.app.editor.handleInput('\x1f')
    assert.equal(h.app.editor.getText(), '[image-1]', 'undo restores the placeholder, not the raw path')

    h.app.editor.handleInput('\x01')
    assert.equal(h.app.editor.getCursor().col, 0)
    h.app.editor.handleInput('\x1b[3~')
    assert.equal(h.app.editor.getText(), '', 'forward delete removes the whole placeholder')
    h.app.editor.handleInput('\x1f')
    assert.equal(h.app.editor.getText(), '[image-1]')

    h.app.editor.handleInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1, 2000, 'undone placeholder submits')
    const sent = h.engine.sentTurns[0] as TurnSendParams
    assert.deepEqual(sent.images, [{ index: 1, path: fixture.shot }])
    assert.equal(
      sent.text,
      ['[image-1]', '', '[image-map]', `[image-1] attached: ${fixture.shot}`, '[/image-map]'].join('\n'),
    )
  } finally {
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('undoing a paste removes the placeholder without revealing the raw path again', async () => {
  const fixture = makeFixture()
  const escapedShot = fixture.shot.replace(/ /g, '\\ ')
  const h = await createHarness({ root: fixture.root })
  try {
    h.app.editor.handleInput(`\x1b[200~${escapedShot}\x1b[201~`)
    assert.equal(h.app.editor.getText(), '[image-1]')
    h.app.editor.handleInput('\x1f')
    assert.equal(h.app.editor.getText(), '')
    const rendered = h.app.editor.render(80).map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(!rendered.includes(fixture.shot) && !rendered.includes('shot one'))
  } finally {
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('history recall and unavailable quote capture keep placeholders consistent with session numbering', async () => {
  const fixture = makeFixture()
  const escapedShot = fixture.shot.replace(/ /g, '\\ ')
  const h = await createHarness({ root: fixture.root })
  try {
    h.app.editor.handleInput(`\x1b[200~截图 ${escapedShot}\x1b[201~`)
    assert.equal(h.app.editor.getText(), '截图 [image-1]')
    h.app.editor.handleInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1 && !h.app.isRunning, 2000, 'first turn done')
    assert.equal(h.app.editor.getText(), '')

    h.app.editor.handleInput('\x1b[A')
    assert.equal(h.app.editor.getText(), '截图 [image-1]', 'history recall displays the submitted placeholder')
    h.app.editor.handleInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 2 && !h.app.isRunning, 2000, 'recalled image message sent')
    const recalled = h.engine.sentTurns[1] as TurnSendParams
    assert.equal(
      recalled.text,
      ['截图 [image-1]', '', '[image-map]', `[image-1] referenced: ${fixture.shot}`, '[/image-map]'].join('\n'),
    )
    assert.equal(Object.hasOwn(recalled, 'images'), false)

    h.app.editor.handleInput(`\x1b[200~再看 ${fixture.second}\x1b[201~`)
    assert.equal(h.app.editor.getText(), '再看 [image-2]')
    h.mt.emitInput('\x0c')
    assert.equal(h.app.editor.getText(), '再看 [image-2]', 'unavailable quote capture leaves the placeholder draft intact')
    const quoteHint = h.app.hintBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(quoteHint.includes('Copy text first'), quoteHint)
    h.app.editor.handleInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 3 && !h.app.isRunning, 2000, 'restored draft sent')
    const restored = h.engine.sentTurns[2] as TurnSendParams
    assert.deepEqual(restored.images, [{ index: 2, path: fixture.second }])
    assert.ok(restored.text.startsWith('再看 [image-2]\n\n[image-map]\n[image-2] attached: '), restored.text)
  } finally {
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('Ctrl+O exposes draft image paths while the editor keeps placeholders', async () => {
  const fixture = makeFixture()
  const escapedShot = fixture.shot.replace(/ /g, '\\ ')
  const h = await createHarness({ root: fixture.root, locale: 'zh' })
  try {
    h.app.editor.handleInput(`\x1b[200~${escapedShot}\x1b[201~`)
    assert.equal(h.app.editor.getText(), '[image-1]')
    assert.ok(!transcriptPlain(h.app).includes(fixture.shot))
    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    const expanded = transcriptPlain(h.app)
    assert.ok(expanded.includes(`草稿图片原始路径: [image-1] ${fixture.shot}`), expanded)
    assert.equal(h.app.editor.getText(), '[image-1]')
    for (const width of [20, 40, 80]) {
      for (const line of h.app.transcript.render(width)) {
        assert.ok(visibleWidth(line) <= width, `transcript overflow at width ${width}`)
      }
    }
  } finally {
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('queued live-pasted images keep placeholders in the editor and send in submission order', async () => {
  const fixture = makeFixture()
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let count = 0
  const driver: MockTurnDriver = async () => {
    count += 1
    if (count === 1) await firstGate
  }
  const escapedShot = fixture.shot.replace(/ /g, '\\ ')
  const h = await createHarness({ root: fixture.root, engineOptions: { onTurn: driver } })
  try {
    h.app.editor.handleInput('\x1b[200~开始\x1b[201~')
    h.app.editor.handleInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1 && h.app.isRunning, 2000, 'first turn running')

    h.app.editor.handleInput(`\x1b[200~队列一 ${escapedShot}\x1b[201~`)
    assert.equal(h.app.editor.getText(), '队列一 [image-1]')
    h.app.editor.handleInput('\r')
    await waitFor(() => h.app.queuedCount === 1, 1000, 'first queued image')
    assert.equal(h.app.editor.getText(), '')

    h.app.editor.handleInput(`\x1b[200~队列二 ${fixture.second}\x1b[201~`)
    assert.equal(h.app.editor.getText(), '队列二 [image-2]')
    h.app.editor.handleInput('\r')
    await waitFor(() => h.app.queuedCount === 2, 1000, 'second queued image')
    assert.equal(h.app.editor.getText(), '')

    releaseFirst()
    await waitFor(() => h.engine.sentTurns.length === 3 && !h.app.isRunning, 3000, 'queued image turns sent')
    const second = h.engine.sentTurns[1] as TurnSendParams
    const third = h.engine.sentTurns[2] as TurnSendParams
    assert.ok(second.text.startsWith('队列一 [image-1]\n\n[image-map]\n[image-1] attached: '), second.text)
    assert.deepEqual(second.images, [{ index: 1, path: fixture.shot }])
    assert.ok(third.text.startsWith('队列二 [image-2]\n\n[image-map]\n[image-2] attached: '), third.text)
    assert.deepEqual(third.images, [{ index: 2, path: fixture.second }])
  } finally {
    releaseFirst()
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('live pasted placeholder on a text-only model is blocked and keeps its number after switching models', async () => {
  const fixture = makeFixture()
  const providers: ProviderCatalogEntry[] = [
    { id: 'text-only', displayName: 'Text Only', models: [{ id: 'plain', name: 'Plain', inputModalities: ['text'] }] },
    { id: 'vision', displayName: 'Vision', models: [{ id: 'seer', name: 'Seer', inputModalities: ['text', 'image'] }] },
  ]
  const escapedShot = fixture.shot.replace(/ /g, '\\ ')
  const h = await createHarness({ root: fixture.root, locale: 'zh', engineOptions: { providers } })
  try {
    h.app.editor.handleInput(`\x1b[200~看看 ${escapedShot}\x1b[201~`)
    assert.equal(h.app.editor.getText(), '看看 [image-1]')
    h.app.editor.handleInput('\r')
    await waitFor(() => transcriptPlain(h.app).includes('不支持图片输入'), 2000, 'blocked notice')
    assert.equal(h.engine.sentTurns.length, 0)
    assert.equal(h.app.editor.getText(), '看看 [image-1]', 'blocked draft keeps the placeholder')
    assert.ok(!h.app.editor.getText().includes(fixture.shot))

    const modelSwitch = await h.engine.setModel({ sessionId: h.app.sessionId, provider: 'vision', model: 'seer' })
    h.engine.emit({ kind: 'status.updated', status: modelSwitch.status })
    await sleep(10)
    h.app.editor.handleInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1, 2000, 'draft sent on image-capable model')
    const sent = h.engine.sentTurns[0] as TurnSendParams
    assert.deepEqual(sent.images, [{ index: 1, path: fixture.shot }])
    assert.ok(sent.text.startsWith('看看 [image-1]\n\n[image-map]\n[image-1] attached: '), sent.text)
  } finally {
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('live rewrite keeps the cursor before trailing text when pasting at the line start', async () => {
  const fixture = makeFixture()
  const escapedShot = fixture.shot.replace(/ /g, '\\ ')
  const h = await createHarness({ root: fixture.root })
  try {
    h.app.editor.setText('尾部')
    h.app.editor.handleInput('\x01')
    h.app.editor.handleInput(`\x1b[200~${escapedShot}\x1b[201~`)
    assert.equal(h.app.editor.getText(), '[image-1]尾部')
    assert.equal(h.app.editor.getCursor().col, 9, 'cursor sits after the placeholder and before trailing text')
    h.app.editor.handleInput('前缀')
    assert.equal(h.app.editor.getText(), '[image-1]前缀尾部')
  } finally {
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('new session resets image numbering while queued follow-ups keep submission order', async () => {
  const fixture = makeFixture()
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let count = 0
  const driver: MockTurnDriver = async () => {
    count += 1
    if (count === 1) await firstGate
  }
  const h = await createHarness({
    root: fixture.root,
    engineOptions: { onTurn: driver },
  })
  try {
    await h.app.submitPrompt(`第一张 ${fixture.shot}`)
    await h.app.submitPrompt(`排队第二张 ${fixture.second}`)
    assert.equal(h.app.queuedCount, 1)
    releaseFirst()
    await waitFor(() => h.engine.sentTurns.length === 2 && !h.app.isRunning, 2000, 'queued image turn')
    const queued = h.engine.sentTurns[1] as TurnSendParams
    assert.equal(
      queued.text,
      [
        '排队第二张 [image-2]',
        '',
        '[image-map]',
        `[image-2] attached: ${fixture.second}`,
        '[/image-map]',
      ].join('\n'),
    )
    assert.deepEqual(queued.images, [{ index: 2, path: fixture.second }])

    await h.app.submitPrompt('/new')
    await h.app.submitPrompt(`新会话图片 ${fixture.shot}`)
    const fresh = h.engine.sentTurns.at(-1) as TurnSendParams
    assert.equal(
      fresh.text,
      [
        '新会话图片 [image-1]',
        '',
        '[image-map]',
        `[image-1] attached: ${fixture.shot}`,
        '[/image-map]',
      ].join('\n'),
    )
    assert.deepEqual(fresh.images, [{ index: 1, path: fixture.shot }])
  } finally {
    releaseFirst()
    await h.app.dispose()
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})
