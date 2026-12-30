import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import type {
  McpServerStatus,
  ProviderCatalogEntry,
  StatusSnapshot,
} from '../../dist/protocol/types.js'
import { AboutScreenController, createAboutAuthAdapter } from '../../dist/tui/about-screen.js'
import { DshTuiApp } from '../../dist/tui/app.js'
import { DshAutocompleteProvider, DshEditor } from '../../dist/tui/autocomplete.js'
import { getBuiltinDescriptions } from '../../dist/tui/input-parser.js'
import {
  ShellCommandBlock,
  ShellOutputViewer,
  formatShellBlockLines,
  formatShellContextBlock,
  formatShellMeta,
  type ShellCommandRecord,
} from '../../dist/tui/local-shell.js'
import {
  ApprovalCard,
  QuestionCard,
  showEffortSelector,
  showModeSelector,
  showModelSelector,
  showPermissionSelector,
  showResumeSelector,
  showWorktreeSelector,
} from '../../dist/tui/overlays.js'
import { DshOnboardingApp } from '../../dist/tui/onboarding.js'
import {
  LiveActivityBar,
  ProcessRowView,
  TranscriptContainer,
  createTurnSummaryView,
  formatThinkingRow,
  formatToolRowLines,
  formatTurnSummaryLine,
  renderScrollToEndIndicator,
} from '../../dist/tui/renderers.js'
import { TurnProcessStore } from '../../dist/tui/process-store.js'
import { SidebarPanel } from '../../dist/tui/sidebar.js'
import { HintBar, McpStatusView, StatusBar, StatusDetailView } from '../../dist/tui/status-bar.js'
import { editorTheme } from '../../dist/tui/theme.js'
import { TUI_COPY, createTuiCopy } from '../../dist/tui/tui-copy.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const HAN_RE = /\p{Script=Han}/u
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

function plain(lines: readonly string[]): string {
  return lines.map((l) => stripTerminalSequences(l)).join('\n')
}

function assertNoHan(label: string, text: string): void {
  assert.ok(!HAN_RE.test(text), `${label} must contain zero CJK product copy:\n${text}`)
}

function fakeTui(columns = 120) {
  return {
    terminal: { columns, rows: 40 },
    showOverlay: () => ({ hide() {} }),
  } as never
}

function baseStatus(cwd: string): StatusSnapshot {
  return {
    provider: 'mock-provider',
    model: 'mock-pro',
    effort: 'medium',
    routeSource: 'test',
    permission: 'workspace-write',
    planMode: false,
    cwd,
    branch: 'main',
  }
}

function makeShellRecord(overrides: Partial<ShellCommandRecord> = {}): ShellCommandRecord {
  return {
    id: 1,
    command: 'printf hello',
    cwd: '/tmp/project',
    startedAt: Date.now() - 120,
    timeoutMs: 120_000,
    output: 'hello\nworld\n',
    outputTruncated: false,
    revision: 2,
    status: 'success',
    exitCode: 0,
    signal: null,
    durationMs: 120,
    timedOut: false,
    cancelled: false,
    ...overrides,
  }
}

test('M3-i18n: tui-copy English table itself contains zero CJK characters', () => {
  assertNoHan('TUI_COPY.en', JSON.stringify(TUI_COPY.en))
  const t = createTuiCopy('en')
  assert.equal(t('app.turnCancelled'), 'Turn cancelled')
  assert.equal(t('app.modeSwitchedDivider', { name: 'Chat', id: 'chat', sessionId: 's-1' }), 'Switched mode: Chat (chat) · created session s-1')
})

test('M3-i18n: main DshTuiApp screen in English renders zero CJK across commands, cards, overlays, hints and /about', async () => {
  const mt = new MemoryTerminal(140, 40, false)
  const engine = new MockEngine({
    initialStatus: { cwd: process.cwd(), branch: 'main' },
    onTurn: async (ctx) => {
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'assistant reply' })
    },
  })
  const init = await engine.init()
  const created = await engine.createSession({ cwd: process.cwd() })
  const app = new DshTuiApp(engine, init, created, {
    version: '0.1.0',
    terminal: mt,
    locale: 'en',
    presetFiles: ['README.md'],
    readClipboard: () => '',
    writeClipboard: () => true,
  })
  app.start()

  const assertMainClean = (label: string): void => {
    app.tui.renderNow()
    assertNoHan(`${label} screen`, plain(app.tui.getScreenLines()))
    assertNoHan(`${label} transcript`, plain(app.transcript.render(140)))
    assertNoHan(`${label} hintBar`, plain(app.hintBar.render(120)))
    assertNoHan(`${label} statusBar`, plain(app.statusBar.render(120)))
    const overlay = (app as unknown as { activeOverlay: { list: { render(w: number): readonly string[] } } | null }).activeOverlay
    if (overlay) assertNoHan(`${label} activeOverlay`, plain(overlay.list.render(120)))
  }

  try {
    assertMainClean('startup')

    // Local shell run + viewer + /shell notices.
    await app.submitPrompt('! printf local-shell-en')
    await sleep(80)
    await app.submitPrompt('/shell')
    assertMainClean('/shell viewer')
    app.tui.renderNow()
    hAssertViewerClean(app)
    mt.emitInput('\x1b')

    // Approval card with bilingual reason: English copy and English displayReason selected.
    engine.emit({
      kind: 'approval.requested',
      requestId: 'ap-en-1',
      toolName: 'bash',
      reason: 'Run the shell command?',
    })
    assertMainClean('approval card')
    const cardSlot = (app as unknown as { cardSlot: { render(w: number): readonly string[] } }).cardSlot
    assert.ok(plain(cardSlot.render(120)).includes('Run the shell command?'))
    mt.emitInput('\x1b')
    await sleep(10)

    // Question card.
    engine.emit({
      kind: 'question.requested',
      requestId: 'q-en-1',
      questions: [{ id: 'q1', question: 'Pick one option?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
    })
    assertMainClean('question card')
    mt.emitInput('\x1b')
    await sleep(10)

    // Built-in overlays (all use app.locale).
    for (const cmd of ['/models', '/effort', '/mode', '/permission', '/worktree', '/resume']) {
      await app.submitPrompt(cmd)
      await sleep(10)
      assertMainClean(cmd)
      const overlay = (app as unknown as { activeOverlay: unknown }).activeOverlay
      assert.ok(overlay, `${cmd} opens an overlay`)
      mt.emitInput('\x1b')
      assert.equal((app as unknown as { activeOverlay: unknown }).activeOverlay, null, `${cmd} overlay closes on Esc`)
    }

    // Status, MCP and compact views.
    await app.submitPrompt('/status')
    await app.submitPrompt('/mcp')
    await app.submitPrompt('/compact')
    assertMainClean('/status /mcp /compact')

    // Switch mode to chat: divider and /plan unsupported notice map builtin mode names to English.
    await app.submitPrompt('/mode chat')
    await app.submitPrompt('/plan')
    await app.submitPrompt('/mode bogus-mode')
    assertMainClean('mode switch & plan unsupported notices')
    const transcript = plain(app.transcript.render(140))
    assert.ok(transcript.includes('Switched mode: Chat (chat)'), transcript)
    assert.ok(transcript.includes('Chat (chat) does not support Plan mode'), transcript)

    // Cancelled turn notice in English.
    app.handleEvent({ kind: 'turn.finished', turnId: 't-cancel-en', reason: 'cancelled' })
    assertMainClean('turn cancelled notice')

    // /about opened from app uses app.locale (not options.locale) even if env locale changes later.
    const beforeAboutLen = mt.peekWrites().length
    await app.submitPrompt('/about')
    await sleep(40)
    const aboutOut = stripTerminalSequences(mt.peekWrites().slice(beforeAboutLen))
    assert.ok(aboutOut.length > 0, 'about screen rendered output')
    assert.ok(aboutOut.includes('Close'), aboutOut)
    assertNoHan('app /about subscreen output', aboutOut)
  } finally {
    await app.dispose()
  }
})

function hAssertViewerClean(app: DshTuiApp): void {
  const viewer = (app as unknown as { localShell: { hasViewer: boolean } }).localShell.hasViewer
  assert.equal(viewer, true)
}

test('M3-i18n: /about explicitly passes app.locale even when options.locale was omitted and env later becomes zh', async () => {
  const savedEnv = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, LC_MESSAGES: process.env.LC_MESSAGES }
  const restore = () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  try {
    process.env.LANG = 'C'
    delete process.env.LC_ALL
    delete process.env.LC_MESSAGES

    const mt = new MemoryTerminal(120, 36, false)
    const engine = new MockEngine()
    const init = await engine.init()
    const created = await engine.createSession({ cwd: process.cwd() })
    const app = new DshTuiApp(engine, init, created, {
      version: '0.1.0',
      terminal: mt,
      readClipboard: () => '',
      writeClipboard: () => true,
    })
    assert.equal((app as unknown as { locale: string }).locale, 'en')

    process.env.LANG = 'zh_CN.UTF-8'
    const beforeLen = mt.peekWrites().length
    try {
      await app.submitPrompt('/about')
      await sleep(40)
      const aboutOut = stripTerminalSequences(mt.peekWrites().slice(beforeLen))
      assert.ok(aboutOut.includes('Login DeepSeek Account') || aboutOut.includes('Close'), aboutOut)
      assertNoHan('/about with omitted options.locale', aboutOut)
    } finally {
      await app.dispose()
    }
  } finally {
    restore()
  }
})

test('M3-i18n: /about standalone and onboarding render English with zero CJK', async () => {
  const engine = new MockEngine()
  const terminal = new MemoryTerminal(100, 32)
  const auth = createAboutAuthAdapter({ getEngine: () => engine, locale: 'en' })
  const about = new AboutScreenController(terminal, {
    version: '0.1.8',
    coreVersion: '0.4.0',
    locale: 'en',
    animate: false,
    appearance: 'dark',
    manageAltScreen: false,
    auth,
    onClose: () => {},
  })
  about.open()
  await sleep(30)
  about.setAuthState('signed-in')
  const aboutText = stripTerminalSequences(terminal.peekWrites())
  assert.ok(aboutText.includes('Logout') || aboutText.includes('Close'), aboutText)
  assertNoHan('AboutScreenController en', aboutText)
  about.dispose()

  const onbTerminal = new MemoryTerminal(110, 32)
  const onb = new DshOnboardingApp({
    engine,
    terminal: onbTerminal,
    locale: 'en',
    openUrl: async () => true,
  })
  try {
    await onb.start()
    await sleep(20)
    const homeText = stripTerminalSequences(onbTerminal.peekWrites())
    assert.ok(homeText.includes('dsc First-run Setup'), homeText)
    assertNoHan('onboarding home en', homeText)
  } finally {
    await onb.dispose()
  }
})

test('M3-i18n: overlays, status views, renderers, status-bar, sidebar, local-shell and autocomplete English negative CJK checks', async () => {
  const engine = new MockEngine()
  const init = await engine.init()
  const status = baseStatus('/tmp/project')

  // Real-shape RuntimeInitResult modes (backend Chinese names/descriptions) mapped by /mode selector.
  assert.ok(init.modes?.some((m) => HAN_RE.test(m.name)), 'MockEngine init carries real Chinese builtin mode names')
  const modeSel = showModeSelector(fakeTui(), init.modes ?? [], 'standard', () => {}, undefined, 'en')
  try {
    const text = plain(modeSel.list.render(120))
    assertNoHan('showModeSelector real RuntimeInitResult en', text)
    assert.ok(text.includes('Standard') && text.includes('Chat') && text.includes('PTC') && text.includes('Minimal'), text)
  } finally {
    modeSel.close()
  }

  const ctrlList = [
    showModelSelector(fakeTui(), init, status, () => {}, undefined, 'en', {}),
    showModeSelector(fakeTui(), init.modes ?? [], 'standard', () => {}, undefined, 'en'),
    showPermissionSelector(fakeTui(), init.permissions, status.permission, () => {}, undefined, 'en'),
    showWorktreeSelector(fakeTui(), { isGitRepo: true, currentPath: status.cwd, items: [{ path: '/tmp/wt-a', branch: 'feat/a', active: true, managed: false }] }, () => {}, undefined, 'en'),
    showResumeSelector(fakeTui(), [{ id: 's-1', title: 'Session title' }], () => {}, undefined, 'en'),
  ]
  try {
    for (const ctrl of ctrlList) assertNoHan('selector overlay en', plain(ctrl.list.render(120)))
  } finally {
    for (const ctrl of ctrlList) ctrl.close()
  }
  const effortSel = showEffortSelector(fakeTui(), init.providers[0]?.models[0]?.reasoning?.efforts ?? [], 'medium', () => {}, undefined, 'en')
  try {
    assertNoHan('effort selector en', plain(effortSel.list.render(120)))
  } finally {
    effortSel.close()
  }

  const approval = new ApprovalCard(
    { requestId: 'a1', toolName: 'write', displayReason: { en: 'Overwrite target file?', zh: '覆盖目标文件？' } },
    { onRespond: () => {} },
    { locale: 'en' },
  )
  assertNoHan('ApprovalCard en', plain(approval.render(100)))
  assert.ok(!plain(approval.render(100)).includes('覆盖目标文件'))
  const question = new QuestionCard(
    'q1',
    [{ id: 'q', question: 'Continue with plan?', options: [{ label: 'Yes' }, { label: 'No' }] }],
    { onSubmit: () => {}, onCancel: () => {} },
    { locale: 'en' },
  )
  assertNoHan('QuestionCard en', plain(question.render(100)))

  // StatusDetailView / McpStatusView.
  assertNoHan('StatusDetailView en', plain(new StatusDetailView({ ...status, planPending: true }, init, 'en').render(120)))
  assertNoHan('StatusDetailView queued en', plain(new StatusDetailView({ ...status, planMode: true, planPending: true }, init, 'en').render(120)))
  const mcpServers: McpServerStatus[] = [
    { name: 'mcp-one', status: 'connected', toolCount: 3 },
    { name: 'mcp-two', status: 'failed', toolCount: 0, lastError: 'connection refused' },
  ]
  assertNoHan('McpStatusView populated en', plain(new McpStatusView(mcpServers, 'en').render(120)))
  assertNoHan('McpStatusView empty en', plain(new McpStatusView([], 'en').render(120)))

  // renderers + TranscriptContainer + UserMessageBlock steer states + LiveActivityBar.
  const store = new TurnProcessStore()
  store.startTurn('turn-1', 'run read')
  store.appendThinkingDelta('checking files')
  store.recordToolStarted({ callId: 'c1', name: 'read', argumentsJson: '{"path":"a.ts"}' })
  store.recordToolFinished({ callId: 'c1', name: 'read', ok: true, summary: 'read ok' })
  store.appendAssistantDelta('finished')
  store.finishTurn('completed')
  const turn = store.turns[0]!
  assertNoHan('formatTurnSummaryLine en', formatTurnSummaryLine(turn, 'en'))
  assertNoHan('createTurnSummaryView en', plain(createTurnSummaryView(turn, 'en').render(100)))
  assertNoHan('renderScrollToEndIndicator en', renderScrollToEndIndicator('en'))
  assertNoHan('formatThinkingRow en', formatThinkingRow(true, undefined, 'planning') + formatThinkingRow(false, 1200, 'planning'))
  assertNoHan(
    'formatToolRowLines en',
    formatToolRowLines({ callId: 'c1', name: 'edit', argumentsJson: '{"path":"src/a.ts"}', finished: true, ok: true, summary: 'updated' }).join('\n'),
  )

  const transcript = new TranscriptContainer('en')
  const block = transcript.appendUserMessage(
    'user prompt with [image-1] and [quote-1]',
    [{ index: 1, path: '/tmp/pic.png' }],
    [{ index: 1, text: 'quoted excerpt text', source: 'session', sourceLine: 4 }],
  )
  for (const state of ['submitting', 'pending', 'received', 'requeued', 'claimed', 'discarded', 'failed'] as const) {
    // Exercise allowed transitions by setting directly through public status setter on a fresh block.
    const fresh = transcript.appendUserMessage('steer text')
    fresh.setSteerStatus(state)
  }
  block.setSteerStatus('pending')
  transcript.setImagePathsExpanded(true)
  transcript.setQuotePathsExpanded(true)
  assertNoHan('TranscriptContainer expanded en', plain(transcript.render(120)))
  transcript.setImagePathsExpanded(false)
  transcript.setQuotePathsExpanded(false)
  assertNoHan('TranscriptContainer collapsed en', plain(transcript.render(120)))

  const bar = new LiveActivityBar()
  bar.thinkingDelta('thinking through the request')
  bar.toolStarted('t1', 'bash', '{"command":"ls"}')
  bar.advanceTick()
  assertNoHan('LiveActivityBar active en', plain(bar.render(120)))
  bar.toolFinished('t1')
  bar.setRunning(false)
  bar.clear()

  // status-bar.
  const sb = new StatusBar(status, { homeDir: '/home/tester' })
  assertNoHan('StatusBar en', plain(sb.render(100)))
  const hb = new HintBar()
  hb.setHint('Turn cancelled')
  assertNoHan('HintBar en', plain(hb.render(80)))

  // sidebar: zoom details include the '(not recorded)' placeholder branch.
  const sbStore = new TurnProcessStore()
  sbStore.startTurn('turn-sb', 'inspect')
  sbStore.recordToolStarted({ callId: 't-empty', name: 'bash', argumentsJson: '' })
  sbStore.recordToolFinished({ callId: 't-empty', name: 'bash', ok: true, summary: 'done' })
  sbStore.appendAssistantDelta('reply')
  sbStore.finishTurn('completed')
  const panel = new SidebarPanel({
    locale: 'en',
    getTurns: () => sbStore.turns,
    isRunning: () => false,
    getRows: () => 40,
    getCols: () => 120,
    requestRender: () => {},
    onRequestClose: () => {},
    onToggleZoom: () => {},
  })
  panel.open()
  panel.setZoomed(true)
  panel.handleInput('\x1b[A')
  panel.handleInput(' ')
  const sidebarZoomText = plain(panel.render(120))
  assert.ok(sidebarZoomText.includes('(not recorded)'), sidebarZoomText)
  assertNoHan('SidebarPanel zoom en', sidebarZoomText)
  panel.closeState()

  // local-shell: blocks, meta, context and viewer.
  for (const record of [
    makeShellRecord(),
    makeShellRecord({ status: 'running', exitCode: null, durationMs: 0 }),
    makeShellRecord({ status: 'failed', exitCode: 2 }),
    makeShellRecord({ status: 'timed-out', timedOut: true }),
    makeShellRecord({ status: 'spawn-failed', spawnError: 'ENOENT' }),
    makeShellRecord({ status: 'cancelled', cancelled: true }),
  ]) {
    assertNoHan('ShellCommandBlock en', plain(new ShellCommandBlock(record, 'en').render(100)))
    assertNoHan('formatShellMeta en', formatShellMeta(record, 'en'))
    assertNoHan('formatShellBlockLines en', formatShellBlockLines(record, 'en').join('\n'))
  }
  assertNoHan('formatShellContextBlock en', formatShellContextBlock([makeShellRecord()], 2))
  const viewer = new ShellOutputViewer(makeShellRecord(), {
    locale: 'en',
    getRows: () => 30,
    onClose: () => {},
    requestRender: () => {},
  })
  assertNoHan('ShellOutputViewer en', plain(viewer.render(100)))

  // autocomplete: builtin descriptions and provider slash suggestions.
  const descs = getBuiltinDescriptions('en')
  assertNoHan('getBuiltinDescriptions en', Object.values(descs).join('\n'))
  const provider = new DshAutocompleteProvider({
    cwd: process.cwd(),
    skills: [{ name: 'go-spec', description: 'Plan specs' }],
    locale: 'en',
  })
  const sug = await provider.getSuggestions(['/'], 0, 1, { signal: new AbortController().signal })
  assert.ok(sug && sug.items.length > 0, 'slash suggestions returned')
  assertNoHan('autocomplete suggestions en', JSON.stringify(sug.items))
})

test('M3-i18n: image-blocked notice and Ctrl+O image path hints render English in the app', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-m3-img-i18n-'))
  const shot = path.join(dir, 'shot.png')
  fs.writeFileSync(shot, PNG)
  const mt = new MemoryTerminal(130, 34, false)
  const providers: ProviderCatalogEntry[] = [
    { id: 'text-only', displayName: 'Text Only', models: [{ id: 'plain', name: 'Plain', inputModalities: ['text'] }] },
  ]
  const engine = new MockEngine({ providers, initialStatus: { cwd: dir, branch: 'main' } })
  const init = await engine.init()
  const created = await engine.createSession({ cwd: dir })
  const app = new DshTuiApp(engine, init, created, {
    version: '0.1.0',
    terminal: mt,
    locale: 'en',
    homeDir: dir,
    readClipboard: () => '',
    writeClipboard: () => true,
  })
  app.start()
  try {
    await app.submitPrompt(`screenshot at ${shot}`)
    const blockedText = plain(app.transcript.render(140))
    assert.ok(blockedText.includes('does not support image input'), blockedText)
    assertNoHan('image blocked notice en', blockedText)
    assertNoHan('image blocked hint en', plain(app.hintBar.render(120)))

    // Ctrl+O toggles image original paths hints (image catalog now non-empty).
    const before = app.hintBar.getHint()
    app.editor.setText('keep [image-1]')
    // Use controller directly for deterministic expansion checks.
    const imageController = (app as unknown as { imageController: { toggleImagePaths(): void; isImagePathsExpanded: boolean } }).imageController
    imageController.toggleImagePaths()
    assert.equal(imageController.isImagePathsExpanded, true)
    assert.ok(app.hintBar.getHint()?.includes('Image original paths expanded'), app.hintBar.getHint() ?? '')
    assertNoHan('image paths expanded hint en', plain(app.hintBar.render(120)))
    imageController.toggleImagePaths()
    assert.equal(imageController.isImagePathsExpanded, false)
    assert.ok(app.hintBar.getHint()?.includes('Image original paths collapsed'), app.hintBar.getHint() ?? '')
    assert.notEqual(before, app.hintBar.getHint())
  } finally {
    await app.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('M3-i18n: app.resetSessionRuntimeState delegates resetForSession to all 4 controllers uniformly', async () => {
  const mt = new MemoryTerminal(120, 32, false)
  const engine = new MockEngine()
  const init = await engine.init()
  const created = await engine.createSession({ cwd: process.cwd() })
  const app = new DshTuiApp(engine, init, created, {
    version: '0.1.0',
    terminal: mt,
    locale: 'en',
    readClipboard: () => '',
    writeClipboard: () => true,
  })
  try {
    const internals = app as unknown as {
      imageController: { resetForSession(): void }
      quoteController: { resetForSession(): void }
      steerTracker: { resetForSession(): void }
      localShell: { resetForSession(): void }
      resetSessionRuntimeState(): void
    }
    const counts = [0, 0, 0, 0]
    const targets = [
      internals.imageController,
      internals.quoteController,
      internals.steerTracker,
      internals.localShell,
    ]
    targets.forEach((target, index) => {
      const orig = target.resetForSession.bind(target)
      target.resetForSession = () => {
        counts[index]! += 1
        orig()
      }
    })
    internals.resetSessionRuntimeState()
    assert.deepEqual(counts, [1, 1, 1, 1])
  } finally {
    await app.dispose()
  }
})
