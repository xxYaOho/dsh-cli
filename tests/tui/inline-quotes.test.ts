import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { MockEngine, type MockEngineOptions, type MockTurnDriver } from '../../dist/protocol/mock-engine.js'
import { parsePromptMapBlocks } from '../../dist/protocol/prompt-maps.js'
import { parseQuoteMapBlock } from '../../dist/protocol/quote-refs.js'
import type { HistoryTurn, TurnSendParams } from '../../dist/protocol/types.js'
import { DshTuiApp } from '../../dist/tui/app.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(
  condition: () => boolean,
  timeoutMs = 3000,
  label = 'condition',
): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await sleep(10)
  }
}

interface HarnessOptions {
  cols?: number
  rows?: number
  locale?: 'en' | 'zh'
  clipboard?: () => string
  driver?: MockTurnDriver
  engineOptions?: MockEngineOptions
  resume?: { sessionId: string; maxRecentTurns?: number }
  presetFiles?: string[]
  homeDir?: string
}

async function createHarness(options: HarnessOptions = {}) {
  const mt = new MemoryTerminal(options.cols ?? 120, options.rows ?? 30, false)
  const cwd = options.homeDir ?? process.cwd()
  const engine = new MockEngine({
    initialStatus: { cwd, branch: 'main' },
    ...(options.engineOptions ?? {}),
    ...(options.driver ? { onTurn: options.driver } : {}),
  })
  const init = await engine.init()
  const session = options.resume
    ? await engine.resumeSession(options.resume)
    : await engine.createSession({ cwd })
  const app = new DshTuiApp(engine, init, session, {
    version: '0.1.0',
    terminal: mt,
    ...(options.locale ? { locale: options.locale } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.presetFiles ? { presetFiles: options.presetFiles } : {}),
    readClipboard: options.clipboard ?? (() => ''),
    writeClipboard: () => true,
  })
  app.start()
  app.tui.renderNow()
  await sleep(20)
  app.tui.renderNow()
  mt.consumeWrites()
  return { mt, engine, app }
}

function editorPlain(app: DshTuiApp, width = 80): string[] {
  return app.editor.render(width).map((line) => stripTerminalSequences(line))
}

function transcriptPlain(app: DshTuiApp, width = 80): string {
  return app.transcript.render(width).map((line) => stripTerminalSequences(line)).join('\n')
}

function assertWidths(lines: readonly string[], width: number, label: string): void {
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= width, `${label} overflow at ${width}: ${stripTerminalSequences(line)}`)
  }
}

async function createQuote(
  h: Awaited<ReturnType<typeof createHarness>>,
  setClipboard: (text: string) => void,
  quoteText: string,
  comment: string,
): Promise<void> {
  setClipboard(quoteText)
  h.mt.emitInput('\x0c')
  assert.equal(h.app.isQuoteModeActive, true)
  h.app.editor.setText(comment)
  h.mt.emitInput('\r')
  await sleep(10)
  assert.equal(h.app.isQuoteModeActive, false)
}

test('inline quotes: creation shows [quote-N] preview and comment input, sends quote-map, and Ctrl+O expands original/source', async () => {
  const longQuote =
    'LONG_QUOTE_HEAD_START 这是一段很长的引用原文，用来验证编辑器只显示一行截断预览而不会撑高输入区，并且在对话流中默认折叠，按 Ctrl+O 展开完整原文与来源行。TAIL_SHOULD_BE_HIDDEN_IN_COLLAPSED'
  let clip = ''
  const driver: MockTurnDriver = async (ctx) => {
    ctx.emit({
      kind: 'text.delta',
      turnId: ctx.turnId,
      channel: 'assistant',
      text: `${longQuote}\nSECOND_LINE_MARKER`,
    })
  }
  const h = await createHarness({ clipboard: () => clip, driver })
  try {
    await h.app.submitPrompt('生成引用来源')
    await waitFor(() => !h.app.isRunning && h.engine.sentTurns.length === 1, 3000, 'first turn')

    clip = longQuote
    h.mt.emitInput('\x0c')
    assert.equal(h.app.isQuoteModeActive, true)
    const box = editorPlain(h.app, 80)
    assert.ok(box.some((line) => line.includes('Quote #1')), box.join('\n'))
    assert.ok(box.some((line) => line.includes('LONG_QUOTE_HEAD_START')), box.join('\n'))

    h.app.editor.setText('我的评论')
    h.mt.emitInput('\r')
    await sleep(10)
    assert.equal(h.app.isQuoteModeActive, false)
    assert.equal(h.app.editor.getText(), '[quote-1]\n我的评论')
    assert.deepEqual(h.app.editor.getCursor(), { line: 1, col: 4 })

    for (const width of [10, 12, 20, 32, 40, 80]) {
      assertWidths(h.app.editor.render(width), width, 'editor')
    }
    const rendered = editorPlain(h.app, 80).join('\n')
    assert.ok(rendered.includes('[quote-1]'), rendered)
    assert.ok(rendered.includes('LONG_QUOTE_HEAD_START'), rendered)
    assert.ok(!rendered.includes('TAIL_SHOULD_BE_HIDDEN_IN_COLLAPSED'), 'preview truncates on one line')
    assert.ok(rendered.includes('我的评论'))

    // Ctrl+O expands draft quote originals and source line while the editor keeps the one-line preview.
    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    const draftExpanded = transcriptPlain(h.app, 120)
    assert.ok(draftExpanded.includes('Draft quote originals:'), draftExpanded)
    assert.ok(draftExpanded.includes('TAIL_SHOULD_BE_HIDDEN_IN_COLLAPSED'), draftExpanded)
    assert.ok(draftExpanded.includes('session line '), draftExpanded)
    for (const width of [20, 40, 80]) {
      assertWidths(h.app.transcript.render(width), width, 'draft expanded transcript')
    }
    assert.ok(editorPlain(h.app, 80).join('\n').includes('我的评论'))
    assert.ok(!editorPlain(h.app, 80).join('\n').includes('TAIL_SHOULD_BE_HIDDEN_IN_COLLAPSED'))
    const draftToggleHint = h.app.hintBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(draftToggleHint.includes('Quote originals expanded · Ctrl+O collapse'), draftToggleHint)
    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    const draftCollapsedHint = h.app.hintBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(draftCollapsedHint.includes('Quote originals collapsed · Ctrl+O expand'), draftCollapsedHint)

    // Wait past the Quote Mode double-Enter guard, then send.
    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 2 && !h.app.isRunning, 3000, 'quote turn sent')
    const sent = h.engine.sentTurns[1] as TurnSendParams
    const parsed = parseQuoteMapBlock(sent.text)
    assert.equal(parsed.text, '[quote-1]\n我的评论')
    assert.equal(parsed.entries.length, 1)
    const entry = parsed.entries[0]!
    assert.equal(entry.index, 1)
    assert.equal(entry.source, 'session')
    assert.ok(entry.sourceLine !== undefined && entry.sourceLine >= 1)
    assert.equal(entry.text, longQuote)
    assert.ok(sent.text.includes('[quote-map]'))
    assert.ok(sent.text.includes('> LONG_QUOTE_HEAD_START'))
    assert.equal(h.app.editor.getText(), '')

    const collapsed = transcriptPlain(h.app, 80)
    assert.ok(collapsed.includes('[quote-1]'), collapsed)
    assert.ok(collapsed.includes('我的评论'), collapsed)
    assert.ok(!collapsed.includes('[quote-map]'), 'mapping block must stay out of the transcript')
    assert.ok(collapsed.includes('1 quote original collapsed · Ctrl+O expand'), collapsed)
    const collapsedLines = h.app.transcript.render(80).map((line) => stripTerminalSequences(line))
    assert.ok(
      collapsedLines.some((line) => line.startsWith('  [quote-1]') && line.includes('…')),
      'collapsed quote footer shows a single truncated preview line',
    )
    for (const width of [12, 20, 32, 40, 80]) {
      assertWidths(h.app.transcript.render(width), width, 'collapsed transcript')
    }

    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    const expanded = transcriptPlain(h.app, 80)
    assert.ok(expanded.includes(`session line ${entry.sourceLine}`), expanded)
    assert.ok(expanded.includes('TAIL_SHOULD_BE_HIDDEN_IN_COLLAPSED'), 'expanded shows full original')
    assert.ok(expanded.includes('Ctrl+O collapse quote originals'), expanded)
    for (const width of [12, 20, 32, 40, 80]) {
      assertWidths(h.app.transcript.render(width), width, 'expanded transcript')
    }

    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    const collapsedAgain = transcriptPlain(h.app, 80)
    assert.ok(collapsedAgain.includes('1 quote original collapsed · Ctrl+O expand'))
  } finally {
    await h.app.dispose()
  }
})

test('inline quotes: multiple blocks keep per-quote comments, atomic edit/undo, and never reuse ids', async () => {
  let clip = ''
  const h = await createHarness({ clipboard: () => clip })
  try {
    await createQuote(h, (text) => (clip = text), '第一段引用原文 ALPHA tail', '评论一')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一')
    assert.deepEqual(h.app.editor.getCursor(), { line: 1, col: 3 })

    await createQuote(h, (text) => (clip = text), '第二段引用原文 BETA tail', '评论二')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一\n\n[quote-2]\n评论二')
    assert.deepEqual(h.app.editor.getCursor(), { line: 4, col: 3 })
    const rendered = editorPlain(h.app, 80).join('\n')
    assert.ok(rendered.includes('[quote-1]') && rendered.includes('第一段引用原文'), rendered)
    assert.ok(rendered.includes('[quote-2]') && rendered.includes('第二段引用原文'), rendered)

    // Cursor auto-positioned at the new comment; typing extends that quote's comment.
    h.app.editor.handleInput('补充')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一\n\n[quote-2]\n评论二补充')

    // Atomic token movement.
    h.app.editor.setCursorPosition(3, 9)
    h.app.editor.handleInput('\x1b[D')
    assert.equal(h.app.editor.getCursor().col, 0, 'left arrow crosses [quote-2] atomically')
    h.app.editor.handleInput('\x1b[C')
    assert.equal(h.app.editor.getCursor().col, 9, 'right arrow crosses [quote-2] atomically')

    // Backspace at token end deletes the whole placeholder row; undo restores it.
    h.app.editor.handleInput('\x7f')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一\n\n评论二补充')
    const afterDelete2 = editorPlain(h.app, 80).join('\n')
    assert.ok(afterDelete2.includes('第一段引用原文') && !afterDelete2.includes('第二段引用原文'), afterDelete2)
    h.app.editor.handleInput('\x1f')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一\n\n[quote-2]\n评论二补充')
    assert.ok(editorPlain(h.app, 80).join('\n').includes('第二段引用原文'))

    // Forward delete at token start deletes the whole placeholder; undo restores it.
    h.app.editor.setCursorPosition(3, 0)
    h.app.editor.handleInput('\x1b[3~')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一\n\n评论二补充')
    h.app.editor.handleInput('\x1f')
    assert.ok(h.app.editor.getText().includes('[quote-2]'))

    // Backspace at the start of a comment line removes the header line, not merge text.
    h.app.editor.setCursorPosition(4, 0)
    h.app.editor.handleInput('\x7f')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一\n\n评论二补充')
    h.app.editor.handleInput('\x1f')
    assert.ok(h.app.editor.getText().includes('[quote-2]'))

    // Deleting quote-1 never recycles its number.
    h.app.editor.setCursorPosition(0, 9)
    h.app.editor.handleInput('\x7f')
    assert.equal(h.app.editor.getText(), '评论一\n\n[quote-2]\n评论二补充')
    const afterDelete1 = editorPlain(h.app, 80).join('\n')
    assert.ok(!afterDelete1.includes('第一段引用原文') && afterDelete1.includes('第二段引用原文'), afterDelete1)

    await createQuote(h, (text) => (clip = text), '第三段引用原文 GAMMA', '评论三')
    const draft = h.app.editor.getText()
    assert.ok(draft.includes('[quote-2]'), draft)
    assert.ok(draft.includes('[quote-3]\n评论三'), draft)
    assert.ok(!draft.includes('[quote-1]'), draft)
    const finalRender = editorPlain(h.app, 80).join('\n')
    assert.ok(finalRender.includes('第二段引用原文') && finalRender.includes('第三段引用原文 GAMMA'), finalRender)
    assert.ok(!finalRender.includes('第一段引用原文'), finalRender)
  } finally {
    await h.app.dispose()
  }
})

test('inline quotes: Ctrl+P snippet picker inserts an inline quote with snippet source mapping', async () => {
  const driver: MockTurnDriver = async (ctx) => {
    ctx.emit({
      kind: 'text.delta',
      turnId: ctx.turnId,
      channel: 'assistant',
      text: '第一段助手回复\n\nSNIPPET_SOURCE 第二段助手回复可用于引用',
    })
  }
  const h = await createHarness({ driver, clipboard: () => '' })
  try {
    await h.app.submitPrompt('生成段落')
    await waitFor(() => !h.app.isRunning && h.engine.sentTurns.length === 1, 2000, 'paragraph turn')
    h.mt.emitInput('\x0c')
    assert.equal(h.app.isQuoteModeActive, true)
    const initialHint = h.app.hintBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(initialHint.includes('Copy text first'), initialHint)

    h.mt.emitInput('\x10')
    const pickedHint = h.app.hintBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(pickedHint.includes('Snippet picked (1/'), pickedHint)
    assert.ok(editorPlain(h.app, 80).some((line) => line.includes('SNIPPET_SOURCE')), editorPlain(h.app, 80).join('\n'))

    h.app.editor.setText('段落评论')
    h.mt.emitInput('\r')
    await sleep(10)
    assert.equal(h.app.editor.getText(), '[quote-1]\n段落评论')
    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 2 && !h.app.isRunning, 2000, 'snippet quote sent')
    const sent = h.engine.sentTurns[1] as TurnSendParams
    const parsed = parseQuoteMapBlock(sent.text)
    assert.equal(parsed.entries.length, 1)
    assert.equal(parsed.entries[0]?.source, 'snippet')
    assert.ok((parsed.entries[0]?.sourceLine ?? 0) >= 1)
    assert.ok(parsed.entries[0]?.text.includes('SNIPPET_SOURCE'))
    assert.ok(sent.text.includes('[quote-1] source: snippet line '))
  } finally {
    await h.app.dispose()
  }
})

test('inline quotes: history recall, quote-mode draft restore, /new numbering reset and resume catalog', async () => {
  let clip = ''
  const h = await createHarness({ clipboard: () => clip })
  try {
    await createQuote(h, (text) => (clip = text), 'HISTORY_QUOTE_SOURCE 一段历史引用', '历史评论')
    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1 && !h.app.isRunning, 2000, 'quote sent')
    assert.equal(h.engine.sentTurns[0]?.text.includes('[quote-map]'), true)

    // History recall restores the inline block and resolves its preview from the session catalog.
    h.mt.emitInput('\x1b[A')
    assert.equal(h.app.editor.getText(), '[quote-1]\n历史评论')
    const recalled = editorPlain(h.app, 80).join('\n')
    assert.ok(recalled.includes('[quote-1]') && recalled.includes('HISTORY_QUOTE_SOURCE'), recalled)
    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 2 && !h.app.isRunning, 2000, 'recalled sent')
    const recalledSent = h.engine.sentTurns[1] as TurnSendParams
    assert.ok(recalledSent.text.includes('[quote-map]'))
    assert.ok(recalledSent.text.includes('> HISTORY_QUOTE_SOURCE 一段历史引用'))

    await h.app.submitPrompt('/new')
    await createQuote(h, (text) => (clip = text), 'NEW_SESSION_QUOTE', '新评论')
    assert.equal(h.app.editor.getText(), '[quote-1]\n新评论')
  } finally {
    await h.app.dispose()
  }

  const historyTurns: HistoryTurn[] = [
    {
      turnId: '1',
      userText:
        '[quote-1]\n旧评论\n\n[quote-map]\n[quote-1] source: session line 3\n> 被省略轮的原文\n[/quote-map]',
      assistantText: 'A1',
      tools: [],
      quotes: [{ index: 1, text: '被省略轮的原文', source: 'session', sourceLine: 3 }],
    },
    { turnId: '2', userText: '普通问题', assistantText: 'A2', tools: [] },
  ]
  let resumedClip = ''
  const resumed = await createHarness({
    resume: { sessionId: 'resume-quotes', maxRecentTurns: 1 },
    engineOptions: { initialHistory: { 'resume-quotes': historyTurns } },
    clipboard: () => resumedClip,
  })
  try {
    assert.ok(!transcriptPlain(resumed.app).includes('[quote-map]'))
    await createQuote(resumed, (text) => (resumedClip = text), 'RESUMED_NEW_QUOTE', '恢复评论')
    assert.ok(resumed.app.editor.getText().startsWith('[quote-2]'), resumed.app.editor.getText())
    assert.ok(resumed.app.editor.getText().includes('恢复评论'))

    // Referencing an omitted-turn quote resolves its original text and source line.
    resumed.app.editor.setText('[quote-1]\n引用旧引用')
    await sleep(360)
    resumed.mt.emitInput('\r')
    await waitFor(() => resumed.engine.sentTurns.length === 1 && !resumed.app.isRunning, 2000, 'resumed sent')
    const sent = resumed.engine.sentTurns[0] as TurnSendParams
    assert.ok(sent.text.includes('[quote-map]'), sent.text)
    assert.ok(sent.text.includes('[quote-1] source: session line 3'), sent.text)
    assert.ok(sent.text.includes('> 被省略轮的原文'), sent.text)
  } finally {
    await resumed.app.dispose()
  }
})

test('inline quotes: coexist with image placeholders, independent numbering, and Ctrl+O expansion', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-inline-quote-img-'))
  const shot = path.join(root, 'shot one.png')
  fs.writeFileSync(shot, PNG)
  let clip = ''
  const h = await createHarness({
    clipboard: () => clip,
    homeDir: root,
    driver: async () => {},
  })
  try {
    const escapedShot = shot.replace(/ /g, '\\ ')
    h.app.editor.handleInput(`\x1b[200~看 ${escapedShot}\x1b[201~`)
    assert.equal(h.app.editor.getText(), '看 [image-1]')

    await createQuote(h, (text) => (clip = text), 'IMAGE_SIDE_QUOTE 图片旁的引用', '图片评论')
    assert.equal(h.app.editor.getText(), '看 [image-1]\n\n[quote-1]\n图片评论')
    await createQuote(h, (text) => (clip = text), 'SECOND_QUOTE 第二条', '第二评论')
    assert.ok(h.app.editor.getText().includes('[quote-2]\n第二评论'))

    for (const width of [20, 40, 80]) {
      assertWidths(h.app.editor.render(width), width, 'mixed editor')
    }

    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1 && !h.app.isRunning, 3000, 'mixed sent')
    const sent = h.engine.sentTurns[0] as TurnSendParams
    const parsed = parsePromptMapBlocks(sent.text)
    assert.equal(parsed.images.length, 1)
    assert.equal(parsed.images[0]?.index, 1)
    assert.equal(parsed.images[0]?.path, shot)
    assert.deepEqual(parsed.quotes.map((quote) => quote.index), [1, 2])
    assert.deepEqual(sent.images, [{ index: 1, path: shot }])
    assert.ok(sent.text.includes('[image-map]'))
    assert.ok(sent.text.includes('[quote-map]'))
    assert.ok(parsed.text.includes('[image-1]'))
    assert.ok(parsed.text.includes('[quote-1]\n图片评论'))

    const collapsed = transcriptPlain(h.app, 80)
    assert.ok(collapsed.includes('1 张图片路径已收起 · Ctrl+O 展开'), collapsed)
    assert.ok(collapsed.includes('2 quote originals collapsed · Ctrl+O expand'), collapsed)
    assert.ok(!collapsed.includes('[quote-map]') && !collapsed.includes('[image-map]'))

    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    const expanded = transcriptPlain(h.app, 200)
    assert.ok(expanded.includes(`[image-1] ${shot}`), expanded)
    assert.ok(expanded.includes('IMAGE_SIDE_QUOTE 图片旁的引用'), expanded)
    assert.ok(expanded.includes('SECOND_QUOTE 第二条'), expanded)
    assert.ok(expanded.includes('clipboard'), expanded)
    for (const width of [20, 40, 80]) {
      assertWidths(h.app.transcript.render(width), width, 'mixed transcript')
    }
  } finally {
    await h.app.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('inline quotes: coexist with shell-looking drafts, autocomplete, quote-mode restore, and approval card', async () => {
  let clip = 'shell quote source'
  const h = await createHarness({
    clipboard: () => clip,
    presetFiles: ['src/index.ts', 'src/components/editor.ts'],
    driver: async (ctx) => {
      await ctx.requestApproval({ toolName: 'bash', reason: 'need permission' }).catch(() => {})
    },
  })
  try {
    // Create an inline quote in the composer.
    h.mt.emitInput('\x0c')
    assert.equal(h.app.isQuoteModeActive, true)
    h.app.editor.setText('shell comment')
    h.mt.emitInput('\r')
    await sleep(10)
    assert.equal(h.app.editor.getText(), '[quote-1]\nshell comment')

    // A valid quote block makes a leading ! line a normal prompt and keeps Quote Mode available.
    const mixed = `! echo shell-draft\n\n${h.app.editor.getText()}`
    h.app.editor.setText(mixed)
    assert.equal(h.app.editor.isShellInputMode(), false)
    assert.equal(editorPlain(h.app, 80)[0]?.startsWith('╭─ Shell '), false)
    assert.ok(editorPlain(h.app, 80).some((line) => line.includes('[quote-1]') && line.includes('shell quote source')))

    // Quote Mode cancel restores an existing inline-quote draft and cursor.
    h.app.editor.setCursorPosition(3, 4)
    clip = 'second quote source'
    h.mt.emitInput('\x0c')
    assert.equal(h.app.isQuoteModeActive, true)
    h.mt.emitInput('\x1b')
    assert.equal(h.app.isQuoteModeActive, false)
    assert.equal(h.app.editor.getText(), mixed)
    assert.deepEqual(h.app.editor.getCursor(), { line: 3, col: 4 })

    // Autocomplete works after a quote block and applies without sending or dropping the quote.
    await sleep(360)
    h.app.editor.setCursorPosition(3, 13)
    h.app.editor.handleInput('\x1b\r')
    h.app.editor.handleInput('请看 @src/ed')
    await sleep(40)
    assert.equal(h.app.editor.isShowingAutocomplete(), true)
    h.mt.emitInput('\r')
    await sleep(20)
    assert.equal(h.engine.sentTurns.length, 0)
    assert.equal(
      h.app.editor.getText(),
      '! echo shell-draft\n\n[quote-1]\nshell comment\n请看 @src/components/editor.ts ',
    )
    assert.ok(h.app.editor.getText().includes('! echo shell-draft'))

    // Approval card owns the screen; Ctrl+L is ignored and the inline quote draft survives.
    await h.app.submitPrompt('trigger approval')
    await waitFor(() => h.app.getActiveCardKind() === 'approval', 2000, 'approval card')
    assert.equal(h.app.isQuoteModeActive, false)
    const beforeCard = h.app.editor.getText()
    h.mt.emitInput('\x0c')
    assert.equal(h.app.isQuoteModeActive, false, 'Ctrl+L is ignored while an approval card is active')
    assert.equal(h.app.editor.getText(), beforeCard)
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning && !h.app.hasActiveCard(), 2000, 'card cancelled')
    assert.equal(h.app.editor.getText(), beforeCard)
  } finally {
    await h.app.dispose()
  }
})

test('inline quotes: sidebar is Process-only, leaves the composer draft untouched, and cannot send or edit quotes', async () => {
  const tail = Array.from({ length: 30 }, (_, i) => `后续行 ${i} filler text`).join('\n')
  const driver: MockTurnDriver = async (ctx) => {
    ctx.emit({
      kind: 'text.delta',
      turnId: ctx.turnId,
      channel: 'assistant',
      text: `PROCESS_ONLY_SOURCE 引用来源定位\n${tail}`,
    })
  }
  let clip = ''
  const h = await createHarness({ cols: 80, rows: 20, clipboard: () => clip, driver })
  try {
    await h.app.submitPrompt('生成长回复')
    await waitFor(() => !h.app.isRunning && h.engine.sentTurns.length === 1, 3000, 'long turn')
    h.app.tui.renderNow()

    await createQuote(h, (text) => (clip = text), 'PROCESS_ONLY_SOURCE 引用来源定位', '侧栏评论')
    const draft = h.app.editor.getText()
    assert.equal(draft, '[quote-1]\n侧栏评论')

    h.mt.emitInput('\x1b[1;2C')
    assert.equal(h.app.isSidebarOpen, true)
    h.app.tui.renderNow()
    const panel = (
      h.app as unknown as { drawer: { panel: { render(width: number): readonly string[] } } }
    ).drawer.panel
    const drawerLines = panel.render(30).map((line) => stripTerminalSequences(line))
    const drawerText = drawerLines.join('\n')
    assert.ok(drawerText.includes('Proc') && drawerText.includes('Esc 关闭'), drawerText)
    assert.equal(drawerText.includes('Quotes'), false, 'Quotes tab and count badge are gone')
    assert.ok(!drawerText.includes('侧栏评论'), 'sidebar does not list inline quotes')
    assert.ok(
      !drawerText.includes('send select') && !drawerText.includes('send all'),
      'quote send actions are gone',
    )

    // Removed quote keys and list keys in the Process drawer must not alter the draft or send anything.
    for (const key of ['[', ']', '1', '2', 'g', ' ', 'd', 'x', 'u', 'a', '\r']) {
      h.mt.emitInput(key)
      await sleep(5)
    }
    assert.equal(h.app.isSidebarOpen, true)
    assert.equal(h.app.editor.getText(), draft)
    assert.equal(h.engine.sentTurns.length, 1, 'drawer keys never submit the quote draft')

    // Esc returns focus to the composer with the inline draft intact.
    h.mt.emitInput('\x1b')
    assert.equal(h.app.isSidebarOpen, false)
    assert.equal(h.app.editor.getText(), draft)
    assert.equal(h.app.tui.getFocusedComponent(), h.app.editor)

    // The draft is still the only source of truth and sends its quote-map once.
    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 2 && !h.app.isRunning, 2000, 'quote sent')
    const sent = h.engine.sentTurns[1] as TurnSendParams
    const parsed = parseQuoteMapBlock(sent.text)
    assert.equal(parsed.text, draft)
    assert.deepEqual(parsed.entries.map((entry) => entry.index), [1])
    assert.equal(h.app.editor.getText(), '')
  } finally {
    await h.app.dispose()
  }
})

test('inline quotes: cross-line deletes never glue placeholders and only valid blocks emit quote-map', async () => {
  let clip = ''
  const h = await createHarness({ clipboard: () => clip, driver: async () => {} })
  try {
    await createQuote(h, (text) => (clip = text), 'CROSS_DELETE_Q1 原文一', '评论一')
    assert.ok(editorPlain(h.app, 80).join('\n').includes('CROSS_DELETE_Q1 原文一'))

    // Typing or pasting on the placeholder row is ignored instead of corrupting the token.
    h.app.editor.setCursorPosition(0, 9)
    h.app.editor.handleInput('X')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一')
    h.app.editor.handleInput('\x1b[200~粘贴\x1b[201~')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一')
    h.app.editor.handleInput('\x1b\r')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一')

    // Forward Delete at the end of the quote placeholder row unlinks it and keeps the comment.
    h.app.editor.setCursorPosition(0, 9)
    h.app.editor.handleInput('\x1b[3~')
    assert.equal(h.app.editor.getText(), '评论一')
    assert.ok(!editorPlain(h.app, 80).join('\n').includes('CROSS_DELETE_Q1 原文一'))
    h.app.editor.handleInput('\x1f')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一')
    assert.ok(editorPlain(h.app, 80).join('\n').includes('CROSS_DELETE_Q1 原文一'))

    await createQuote(h, (text) => (clip = text), 'CROSS_DELETE_Q2 原文二', '评论二')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一\n\n[quote-2]\n评论二')

    // Forward Delete on the blank separator before a header unlinks the header instead of joining it.
    h.app.editor.setCursorPosition(2, 0)
    h.app.editor.handleInput('\x1b[3~')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一\n\n评论二')
    const afterSeparatorDelete = editorPlain(h.app, 80).join('\n')
    assert.ok(afterSeparatorDelete.includes('CROSS_DELETE_Q1 原文一') && !afterSeparatorDelete.includes('CROSS_DELETE_Q2 原文二'), afterSeparatorDelete)
    h.app.editor.handleInput('\x1f')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一\n\n[quote-2]\n评论二')
    assert.ok(editorPlain(h.app, 80).join('\n').includes('CROSS_DELETE_Q2 原文二'))

    // Removing the blank separator, then Backspace at the header start, unlinks it rather than gluing C1[quote-2].
    h.app.editor.setCursorPosition(2, 0)
    h.app.editor.handleInput('\x7f')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一\n[quote-2]\n评论二')
    h.app.editor.setCursorPosition(2, 0)
    h.app.editor.handleInput('\x7f')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一\n评论二')
    const afterHeaderDelete = editorPlain(h.app, 80).join('\n')
    assert.ok(afterHeaderDelete.includes('CROSS_DELETE_Q1 原文一') && !afterHeaderDelete.includes('CROSS_DELETE_Q2 原文二'), afterHeaderDelete)
    h.app.editor.handleInput('\x1f')
    assert.equal(h.app.editor.getText(), '[quote-1]\n评论一\n[quote-2]\n评论二')
    assert.ok(editorPlain(h.app, 80).join('\n').includes('CROSS_DELETE_Q2 原文二'))

    // Backspace at the start of a header whose previous line is ordinary text also unlinks it.
    h.app.editor.setCursorPosition(2, 0)
    h.app.editor.handleInput('\x7f')
    assert.ok(!h.app.editor.getText().includes('[quote-2]'))
    assert.ok(!editorPlain(h.app, 80).join('\n').includes('CROSS_DELETE_Q2 原文二'))

    // A glued token in prose is not a valid block: no quote-map entry is injected for it.
    h.app.editor.setText('C1[quote-2] 粘连文本')
    assert.ok(!editorPlain(h.app, 80).join('\n').includes('CROSS_DELETE_Q2 原文二'))
    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1 && !h.app.isRunning, 2000, 'glued send')
    const glued = h.engine.sentTurns[0] as TurnSendParams
    assert.equal(glued.text, 'C1[quote-2] 粘连文本')
    assert.ok(!glued.text.includes('[quote-map]'))

    // A valid inline quote block still resolves its catalog entry.
    h.app.editor.setText('[quote-2]\n合法评论')
    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 2 && !h.app.isRunning, 2000, 'valid send')
    const valid = h.engine.sentTurns[1] as TurnSendParams
    const parsed = parseQuoteMapBlock(valid.text)
    assert.equal(parsed.text, '[quote-2]\n合法评论')
    assert.deepEqual(parsed.entries.map((entry) => entry.index), [2])
    assert.ok(valid.text.includes('> CROSS_DELETE_Q2 原文二'))
  } finally {
    await h.app.dispose()
  }
})

test('inline quotes: leading ! draft with a valid quote block stays a prompt in UI, Esc, and submit', async () => {
  let clip = ''
  const h = await createHarness({ clipboard: () => clip, driver: async () => {} })
  try {
    await createQuote(h, (text) => (clip = text), 'SHELL_MIX_SOURCE 混合引用', '评论A')
    const mixedDraft = `! ls\n${h.app.editor.getText()}`
    h.app.editor.setText(mixedDraft)
    assert.equal(h.app.editor.isShellInputMode(), false)
    const lines = editorPlain(h.app, 80)
    assert.equal(lines[0]?.startsWith('╭─ Shell '), false, 'mixed draft renders as a normal prompt composer')
    assert.ok(lines.some((line) => line.includes('[quote-1]') && line.includes('SHELL_MIX_SOURCE')))

    // A valid quote block makes the draft a prompt, so Ctrl+L captures another quote instead of being blocked.
    clip = 'SHELL_MIX_SECOND 第二段混合引用'
    h.mt.emitInput('\x0c')
    assert.equal(h.app.isQuoteModeActive, true, 'valid quote block keeps Quote Mode available on a ! line')
    h.app.editor.setText('评论B')
    h.mt.emitInput('\r')
    await sleep(10)
    const twoQuoteDraft = `! ls\n[quote-1]\n评论A\n\n[quote-2]\n评论B`
    assert.equal(h.app.editor.getText(), twoQuoteDraft)
    assert.ok(editorPlain(h.app, 80).join('\n').includes('SHELL_MIX_SECOND'))

    // Esc must not clear the draft as a shell draft.
    h.mt.emitInput('\x1b')
    assert.equal(h.app.editor.getText(), twoQuoteDraft)

    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1 && !h.app.isRunning, 2000, 'mixed draft sent as prompt')
    assert.equal(h.engine.sentTurns.length, 1, 'mixed quote draft must not run as a local shell command')
    const sent = h.engine.sentTurns[0] as TurnSendParams
    const parsed = parseQuoteMapBlock(sent.text)
    assert.equal(parsed.text, twoQuoteDraft)
    assert.deepEqual(parsed.entries.map((entry) => entry.index), [1, 2])
    assert.ok(sent.text.includes('> SHELL_MIX_SOURCE 混合引用'))
    assert.ok(sent.text.includes('> SHELL_MIX_SECOND 第二段混合引用'))
    const transcript = transcriptPlain(h.app)
    assert.ok(!transcript.includes('zsh:') && !transcript.includes('退出码'), transcript)

    // A pure shell draft still uses the Shell frame and executes locally.
    h.app.editor.setText('! echo shell-still-works')
    assert.equal(h.app.editor.isShellInputMode(), true)
    assert.ok(editorPlain(h.app, 80)[0]?.startsWith('╭─ Shell '))
  } finally {
    await h.app.dispose()
  }
})

test('inline quotes: /resume clears old quote drafts so numbering never remaps to the new session', async () => {
  let clip = ''
  const h = await createHarness({
    clipboard: () => clip,
    driver: async () => {},
    engineOptions: {
      initialHistory: {
        'session-b': [
          {
            turnId: '1',
            userText:
              '[quote-1]\n新会话评论\n\n[quote-map]\n[quote-1] source: clipboard\n> NEW_SESSION_QUOTE_TEXT\n[/quote-map]',
            assistantText: 'B1',
            tools: [],
            quotes: [{ index: 1, text: 'NEW_SESSION_QUOTE_TEXT', source: 'clipboard' }],
          },
        ],
      },
    },
  })
  try {
    await createQuote(h, (text) => (clip = text), 'OLD_SESSION_QUOTE_TEXT', '旧会话评论')
    assert.equal(h.app.editor.getText(), '[quote-1]\n旧会话评论')
    assert.ok(editorPlain(h.app, 80).join('\n').includes('OLD_SESSION_QUOTE_TEXT'))

    await sleep(360)
    await h.app.submitPrompt('/resume session-b')
    await waitFor(() => h.app.sessionId === 'session-b', 1000, 'resume session-b')
    assert.equal(h.app.editor.getText(), '', '/resume clears the old quote draft')
    assert.ok(!editorPlain(h.app, 80).join('\n').includes('NEW_SESSION_QUOTE_TEXT'), 'draft preview must not remap')
    assert.ok(!editorPlain(h.app, 80).join('\n').includes('旧会话评论'))
    assert.ok(transcriptPlain(h.app).includes('新会话评论'), 'resumed history still renders')

    // New quote numbering continues from the resumed catalog (quote-1 exists in session B).
    await createQuote(h, (text) => (clip = text), 'NEW_AFTER_RESUME', '新会话新评论')
    assert.ok(h.app.editor.getText().startsWith('[quote-2]'), h.app.editor.getText())
    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1 && !h.app.isRunning, 2000, 'post-resume sent')
    const sent = h.engine.sentTurns[0] as TurnSendParams
    assert.ok(sent.text.includes('[quote-2] source: clipboard'))
    assert.ok(sent.text.includes('> NEW_AFTER_RESUME'))
    assert.ok(!sent.text.includes('OLD_SESSION_QUOTE_TEXT'))
  } finally {
    await h.app.dispose()
  }
})

test('inline quotes: Ctrl+O draft originals collapse and re-expand without accumulating views', async () => {
  let clip = ''
  const h = await createHarness({ clipboard: () => clip, driver: async () => {} })
  try {
    await createQuote(h, (text) => (clip = text), 'DRAFT_VIEW_SOURCE 草稿原文', '草稿评论')
    const countViews = () =>
      transcriptPlain(h.app, 120).split('Draft quote originals:').length - 1
    assert.equal(countViews(), 0)

    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    assert.equal(countViews(), 1)
    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    assert.equal(countViews(), 0, 'collapse removes the draft originals view')
    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    assert.equal(countViews(), 1, 're-expand re-adds exactly one view')
    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    assert.equal(countViews(), 0)
    h.mt.emitInput('\x0f')
    h.app.tui.renderNow()
    assert.equal(countViews(), 1)

    // Removing the draft quote while expanded removes its originals view.
    h.app.editor.setCursorPosition(0, 9)
    h.app.editor.handleInput('\x7f')
    h.app.tui.renderNow()
    assert.equal(countViews(), 0)
    // Undo restores the quote and the expanded view once.
    h.app.editor.handleInput('\x1f')
    h.app.tui.renderNow()
    assert.equal(countViews(), 1)

    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1 && !h.app.isRunning, 2000, 'sent')
    h.app.tui.renderNow()
    assert.equal(countViews(), 0, 'sending clears the draft originals view')
  } finally {
    await h.app.dispose()
  }
})

test('inline quotes: localized copy follows zh/en for mode hint, transcript footer, and source labels', async () => {
  const zh = await createHarness({
    locale: 'zh',
    clipboard: () => '中文引用源',
    driver: async () => {},
  })
  try {
    const before = stripTerminalSequences(zh.app.editor.render(80)[0] ?? '')
    assert.equal(before.includes('Shell'), false)
    zh.mt.emitInput('\x0c')
    const hint = zh.app.hintBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(hint.includes('Quote 模式') && hint.includes('[quote-1]'), hint)
    zh.app.editor.setText('中文评论')
    zh.mt.emitInput('\r')
    await sleep(360)
    zh.mt.emitInput('\r')
    await waitFor(() => zh.engine.sentTurns.length === 1 && !zh.app.isRunning, 2000, 'zh sent')
    const collapsed = transcriptPlain(zh.app, 80)
    assert.ok(collapsed.includes('1 条引用原文已收起 · Ctrl+O 展开'), collapsed)
    zh.mt.emitInput('\x0f')
    zh.app.tui.renderNow()
    const expanded = transcriptPlain(zh.app, 80)
    assert.ok(expanded.includes('剪贴板'), expanded)
    assert.ok(expanded.includes('Ctrl+O 收起引用原文'), expanded)
  } finally {
    await zh.app.dispose()
  }

  const zhMode = await createHarness({
    locale: 'zh',
    clipboard: () => '中文引用源',
    driver: async () => {},
  })
  try {
    zhMode.mt.emitInput('\x0c')
    const box = editorPlain(zhMode.app, 80)
    assert.ok(box.some((line) => line.includes('Enter 插入输入框')), box.join('\n'))
    assert.ok(box.some((line) => line.includes('· 剪贴板')), box.join('\n'))
  } finally {
    await zhMode.app.dispose()
  }

  const en = await createHarness({
    locale: 'en',
    clipboard: () => 'english quote source',
    driver: async () => {},
  })
  try {
    en.mt.emitInput('\x0c')
    const hint = en.app.hintBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(hint.includes('Quote mode') && hint.includes('[quote-1]'), hint)
  } finally {
    await en.app.dispose()
  }
})

test('inline quotes: failed send keeps numbering stable and the next quote continues', async () => {
  let clip = ''
  const h = await createHarness({ clipboard: () => clip })
  try {
    const originalSend = h.engine.sendTurn.bind(h.engine)
    let failed = false
    h.engine.sendTurn = async (params: TurnSendParams) => {
      if (!failed) {
        failed = true
        throw new Error('simulated quote send failure')
      }
      return originalSend(params)
    }
    await createQuote(h, (text) => (clip = text), 'FAILED_QUOTE_SOURCE', '失败评论')
    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => transcriptPlain(h.app).includes('simulated quote send failure'), 2000, 'failure visible')
    assert.equal(h.engine.sentTurns.length, 0)
    const afterFailure = transcriptPlain(h.app)
    assert.ok(afterFailure.includes('[quote-1]'), afterFailure)
    assert.ok(afterFailure.includes('1 quote original collapsed · Ctrl+O expand'), afterFailure)
    assert.ok(!afterFailure.includes('[quote-map]'), afterFailure)

    await createQuote(h, (text) => (clip = text), 'SECOND_AFTER_FAIL', '成功评论')
    assert.ok(h.app.editor.getText().startsWith('[quote-2]'), h.app.editor.getText())
    await sleep(360)
    h.mt.emitInput('\r')
    await waitFor(() => h.engine.sentTurns.length === 1 && !h.app.isRunning, 2000, 'second sent')
    const sent = h.engine.sentTurns[0] as TurnSendParams
    const parsed = parseQuoteMapBlock(sent.text)
    assert.equal(parsed.entries.length, 1)
    assert.equal(parsed.entries[0]?.index, 2)
    assert.equal(parsed.entries[0]?.text, 'SECOND_AFTER_FAIL')
  } finally {
    await h.app.dispose()
  }
})
