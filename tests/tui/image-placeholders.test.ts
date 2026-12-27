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
    assert.ok(collapsed.includes('2 张图片路径已收起 · Ctrl+O 展开'), collapsed)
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
    assert.ok(expanded.includes('Ctrl+O 收起图片路径'), expanded)
    assert.ok(!expanded.includes('图片路径已收起'), expanded)
    for (const width of [20, 32, 40, 80, 120]) {
      const lines = h.app.transcript.render(width)
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `expanded overflow at ${width}: ${stripTerminalSequences(line)}`)
      }
    }

    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    const collapsedAgain = transcriptPlain(h.app)
    assert.ok(collapsedAgain.includes('2 张图片路径已收起 · Ctrl+O 展开'))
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
    assert.ok(collapsed.includes('1 张图片路径已收起 · Ctrl+O 展开'), collapsed)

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
  const h = await createHarness({ root: fixture.root, engineOptions: { providers } })
  try {
    const rawDraft = `看看 ${fixture.shot} 这里`
    await h.app.submitPrompt(rawDraft)
    assert.equal(h.engine.sentTurns.length, 0)
    const blocked = transcriptPlain(h.app)
    assert.ok(blocked.includes('text-only/plain'), blocked)
    assert.ok(blocked.includes('不支持图片输入'), blocked)
    assert.ok(blocked.includes('settings.json'), blocked)
    assert.ok(blocked.includes('--default-input text,image'), blocked)
    assert.equal(h.app.editor.getText(), rawDraft, 'draft must be restored after blocking')
    assert.ok(!blocked.includes('[image-1]'), 'blocked submission must not consume an image number')

    await h.engine.setModel({ sessionId: h.app.sessionId, provider: 'vision', model: 'seer' })
    await sleep(10)
    await h.app.submitPrompt(rawDraft)
    const sent = h.engine.sentTurns[0] as TurnSendParams
    assert.deepEqual(sent.images, [{ index: 1, path: fixture.shot }])
    assert.ok(sent.text.startsWith('看看 [image-1] 这里'))
    assert.ok(transcriptPlain(h.app).includes('看看 [image-1] 这里'))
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
