import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { MockEngine, type MockTurnDriver } from '../../dist/protocol/mock-engine.js'
import type { HistoryTurn } from '../../dist/protocol/types.js'
import type { UiLocale } from '../../dist/protocol/locale.js'
import { ProtocolError } from '../../dist/protocol/types.js'
import { DshTuiApp } from '../../dist/tui/app.js'
import { foldHistory } from '../../dist/bridge/session-adapter.js'
import { stripShellContextBlocks } from '../../dist/protocol/shell-context.js'
import {
  formatShellContextBlock,
  type ShellCommandRecord,
} from '../../dist/tui/local-shell.js'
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

async function createHarness(opts: {
  cwd?: string
  locale?: UiLocale
  driver?: MockTurnDriver
  shellTimeoutMs?: number
  engineOptions?: ConstructorParameters<typeof MockEngine>[0]
  resumeTurns?: HistoryTurn[]
  presetFiles?: string[]
  readClipboard?: () => string
} = {}) {
  const cwd = opts.cwd ?? process.cwd()
  const mt = new MemoryTerminal(120, 32, false)
  const engine = new MockEngine({
    initialStatus: { cwd, branch: 'main' },
    ...(opts.driver ? { onTurn: opts.driver } : {}),
    ...(opts.engineOptions ?? {}),
  })
  const init = await engine.init()
  const created = await engine.createSession({ cwd })
  const session = opts.resumeTurns
    ? {
        ...created,
        history: {
          totalTurns: opts.resumeTurns.length,
          omittedTurns: 0,
          turns: opts.resumeTurns,
        },
      }
    : created
  const app = new DshTuiApp(engine, init, session, {
    version: '0.1.0',
    terminal: mt,
    locale: opts.locale ?? 'en',
    shell: '/bin/sh',
    shellEnv: { ...process.env, SHELL: '/bin/sh' },
    ...(opts.shellTimeoutMs !== undefined ? { shellTimeoutMs: opts.shellTimeoutMs } : {}),
    ...(opts.presetFiles !== undefined ? { presetFiles: opts.presetFiles } : {}),
    ...(opts.readClipboard !== undefined ? { readClipboard: opts.readClipboard } : {}),
  })
  app.start()
  app.tui.renderNow()
  await sleep(15)
  return { mt, engine, app, cwd }
}

function transcriptPlain(app: DshTuiApp, width = 140): string {
  return app.transcript
    .render(width)
    .map((line) => stripTerminalSequences(line))
    .join('\n')
}

function screenPlain(app: DshTuiApp): string {
  app.tui.renderNow()
  return app.tui
    .getScreenLines()
    .map((line) => stripTerminalSequences(line))
    .join('\n')
}

function hintPlain(app: DshTuiApp): string {
  app.tui.renderNow()
  return app.hintBar
    .render(120)
    .map((line) => stripTerminalSequences(line))
    .join('\n')
}

async function waitForTranscript(app: DshTuiApp, needle: string, timeoutMs = 4000): Promise<void> {
  await waitFor(() => transcriptPlain(app).includes(needle), timeoutMs, `transcript to include ${needle}`)
}

function editorPlain(app: DshTuiApp, width = 80): string[] {
  return app.editor.render(width).map((line) => stripTerminalSequences(line))
}

function hasShellFrame(app: DshTuiApp, width = 80): boolean {
  const lines = editorPlain(app, width)
  return (
    lines[0] !== undefined &&
    lines[0].startsWith('╭─ Shell ') &&
    lines.at(-1)?.startsWith('╰') === true &&
    lines.some((line) => line.startsWith('│') && line.endsWith('│'))
  )
}

test('bang shell: executes locally in session cwd, never sends a model turn, and shows exit status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-bang-cwd-'))
  const h = await createHarness({ cwd: dir, locale: 'en' })
  try {
    await h.app.submitPrompt('! pwd && printf "hello-out\\n"')
    await waitForTranscript(h.app, 'exit 0')
    const text = transcriptPlain(h.app)
    assert.ok(text.includes('! pwd && printf "hello-out\\n"'))
    assert.ok(text.includes('✓'))
    assert.ok(text.includes(dir))
    assert.ok(text.includes('hello-out'))
    assert.ok(text.includes('exit 0'))
    assert.equal(h.engine.sentTurns.length, 0)
    assert.equal(h.app.isRunning, false)
  } finally {
    await h.app.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('bang shell: non-zero exit is clearly marked failed with the exit code and stderr output', async () => {
  const h = await createHarness({ locale: 'en' })
  try {
    await h.app.submitPrompt('! printf "boom\\n" >&2; exit 7')
    await waitForTranscript(h.app, 'failed')
    const plain = transcriptPlain(h.app)
    assert.ok(plain.includes('✗'))
    assert.ok(plain.includes('failed'))
    assert.ok(plain.includes('exit 7'))
    assert.ok(plain.includes('boom'))
    const failureLine = h.app.transcript
      .render(140)
      .find((line) => stripTerminalSequences(line).includes('✗'))
    assert.ok(failureLine, 'failure header line missing')
    assert.ok(failureLine.includes('\x1b[38;5;1m'), 'failure header must use the error color')
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: long output folds to the tail, /shell opens full output, and q closes it', async () => {
  const h = await createHarness({ locale: 'en' })
  try {
    await h.app.submitPrompt('! i=1; while [ $i -le 20 ]; do echo "row-$i"; i=$((i+1)); done')
    await waitForTranscript(h.app, 'exit 0')
    const plain = transcriptPlain(h.app)
    assert.ok(plain.includes('row-20'))
    assert.ok(plain.includes('row-13'))
    assert.ok(!plain.includes('row-12'))
    assert.ok(!plain.includes('row-1\n'))
    assert.ok(plain.includes('12 earlier lines folded · /shell 1 to view full output'))

    await h.app.submitPrompt('/shell')
    const screen = screenPlain(h.app)
    assert.ok(screen.includes('Local shell output #1'))
    assert.ok(screen.includes('row-1'))
    assert.ok(screen.includes('row-20'))
    assert.ok(screen.includes('of 20'))

    h.mt.emitInput('q')
    assert.equal(screenPlain(h.app).includes('Local shell output #1'), false)
    await h.app.submitPrompt('/shell #1')
    assert.ok(screenPlain(h.app).includes('Local shell output #1'))
    h.mt.emitInput('\x1b')
    assert.equal(screenPlain(h.app).includes('Local shell output #1'), false)
    await h.app.submitPrompt('/shell 99')
    assert.ok(transcriptPlain(h.app).includes('Local shell command #99 not found'))
    h.mt.emitInput('x')
    assert.equal(h.app.editor.getText(), 'x')
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: localized copy follows zh/en for hints, blocks and /shell empty state', async () => {
  const zh = await createHarness({ locale: 'zh' })
  try {
    await zh.app.submitPrompt('/shell')
    assert.ok(transcriptPlain(zh.app).includes('还没有本地 Shell 命令记录'))
    await zh.app.submitPrompt('/shell extra')
    assert.ok(transcriptPlain(zh.app).includes('用法：/shell'))
    await zh.app.submitPrompt('!')
    assert.ok(hintPlain(zh.app).includes('用法：! <命令>'))
    await zh.app.submitPrompt('! true')
    await waitForTranscript(zh.app, '退出码 0')
    const zhText = transcriptPlain(zh.app)
    assert.ok(zhText.includes('（无输出）'))
    assert.ok(!zhText.includes('exit 0'))
  } finally {
    await zh.app.dispose()
  }

  const en = await createHarness({ locale: 'en' })
  try {
    await en.app.submitPrompt('!')
    assert.ok(hintPlain(en.app).includes('Usage: ! <command>'))
    await en.app.submitPrompt('! true')
    await waitForTranscript(en.app, 'exit 0')
    const enText = transcriptPlain(en.app)
    assert.ok(enText.includes('(no output)'))
    assert.ok(!enText.includes('退出码 0'))
  } finally {
    await en.app.dispose()
  }
})

test('bang shell: runs during a streaming turn, does not disturb queueing, and injects context into the next steer', async () => {
  let releaseFirst!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let turnCount = 0
  const h = await createHarness({
    locale: 'en',
    driver: async (ctx) => {
      turnCount += 1
      if (turnCount === 1) {
        ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'streaming-start' })
        await gate
        ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: ' stream-end' })
        return
      }
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'queued done' })
    },
  })
  try {
    await h.app.submitPrompt('start turn')
    assert.equal(h.app.isRunning, true)
    await h.app.submitPrompt('queued message')
    assert.equal(h.app.queuedCount, 1)

    await h.app.submitPrompt('! printf "local-during-stream\\n"')
    await waitForTranscript(h.app, 'local-during-stream')
    await waitForTranscript(h.app, 'exit 0')
    assert.equal(h.app.isRunning, true)
    assert.equal(h.engine.sentTurns.length, 1)
    assert.equal(h.app.queuedCount, 1)

    h.app.editor.setText('steer now')
    h.mt.emitInput('\x1b[13;5u')
    await waitFor(() => h.engine.sentTurns.length === 2, 1500, 'steer sent')
    const steer = h.engine.sentTurns[1]
    assert.equal(steer?.mode, 'steer')
    assert.ok(steer?.text.startsWith('<local-shell-output id="1">'), steer?.text)
    assert.ok(steer?.text.includes('command: printf "local-during-stream\\n"'))
    assert.ok(steer?.text.includes('local-during-stream'))
    assert.ok(steer?.text.endsWith('\n\nsteer now'))
    assert.equal(h.app.queuedCount, 1)
    assert.ok(!transcriptPlain(h.app).includes('<local-shell-output'), 'raw context tags stay out of the transcript')

    releaseFirst()
    await waitFor(() => !h.app.isRunning && h.app.queuedCount === 0, 3000, 'turn and queue settle')
    assert.equal(h.engine.sentTurns.length, 3)
    assert.equal(h.engine.sentTurns[2]?.text, 'queued message')
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('bang shell: Ctrl+Enter and Ctrl+S on a ! command while running run locally instead of steering', async () => {
  let releaseFirst!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const h = await createHarness({
    locale: 'en',
    driver: async (ctx) => {
      await gate
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'done' })
    },
  })
  try {
    await h.app.submitPrompt('long turn')
    assert.equal(h.app.isRunning, true)
    h.app.editor.setText('! echo via-insert')
    h.mt.emitInput('\x1b[13;5u')
    await waitForTranscript(h.app, 'via-insert')
    await waitForTranscript(h.app, 'exit 0')
    assert.equal(h.engine.sentTurns.length, 1)
    assert.equal(h.app.isRunning, true)
    assert.equal(h.app.editor.getText(), '')

    h.app.editor.setText('! echo via-ctrl-s')
    h.mt.emitInput('\x1b[115;5u')
    await waitForTranscript(h.app, 'via-ctrl-s')
    assert.equal(h.engine.sentTurns.length, 1)
    assert.equal(h.app.isRunning, true)
    assert.equal(h.app.editor.getText(), '')
    releaseFirst()
    await waitFor(() => !h.app.isRunning, 3000, 'turn finished')
  } finally {
    releaseFirst()
    await h.app.dispose()
  }
})

test('bang shell: Esc interrupts the active shell first, then a second Esc cancels the model turn', async () => {
  const h = await createHarness({
    locale: 'en',
    driver: async (ctx) => {
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve(), { once: true })
      })
    },
  })
  let cancelCalls = 0
  const originalCancel = h.engine.cancelTurn.bind(h.engine)
  h.engine.cancelTurn = async (params) => {
    cancelCalls += 1
    return originalCancel(params)
  }
  try {
    await h.app.submitPrompt('long running turn')
    assert.equal(h.app.isRunning, true)
    await h.app.submitPrompt('! sleep 5')
    await waitForTranscript(h.app, '! sleep 5')
    await waitForTranscript(h.app, 'running')

    h.mt.emitInput('\x1b')
    await waitForTranscript(h.app, 'interrupted')
    assert.equal(h.app.isRunning, true, 'first Esc stops only the local shell command')
    assert.equal(cancelCalls, 0)
    assert.ok(hintPlain(h.app).includes('Local shell command interrupted'))

    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning, 3000, 'model turn cancelled by second Esc')
    assert.equal(cancelCalls, 1)
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: Ctrl+C interrupts an active shell command without arming exit or cancelling a turn', async () => {
  const h = await createHarness({ locale: 'en' })
  try {
    await h.app.submitPrompt('! sleep 5')
    await waitForTranscript(h.app, '! sleep 5')
    await waitForTranscript(h.app, 'running')
    h.mt.emitInput('\x03')
    await waitForTranscript(h.app, 'interrupted')
    assert.ok(!transcriptPlain(h.app).includes('再按一次'))
    await h.app.submitPrompt('! echo alive-after-cancel')
    await waitForTranscript(h.app, 'alive-after-cancel')
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: commands run one at a time in a local queue and Esc clears queued commands', async () => {
  const h = await createHarness({ locale: 'en' })
  try {
    await h.app.submitPrompt('! sleep 0.25; echo first-done')
    await h.app.submitPrompt('! echo second-done')
    assert.ok(hintPlain(h.app).includes('Shell queued (1)'))
    await waitForTranscript(h.app, 'second-done', 5000)
    await waitForTranscript(h.app, 'exit 0')
    const text = transcriptPlain(h.app)
    assert.ok(text.includes('first-done'))
    assert.ok(text.indexOf('first-done') < text.indexOf('second-done'))
  } finally {
    await h.app.dispose()
  }

  const h2 = await createHarness({ locale: 'en' })
  try {
    await h2.app.submitPrompt('! sleep 5')
    await waitForTranscript(h2.app, '! sleep 5')
    await h2.app.submitPrompt('! echo never-run')
    assert.ok(hintPlain(h2.app).includes('Shell queued (1)'))
    h2.mt.emitInput('\x1b')
    await waitForTranscript(h2.app, 'interrupted')
    await sleep(150)
    assert.ok(!transcriptPlain(h2.app).includes('never-run'))
  } finally {
    await h2.app.dispose()
  }
})

test('bang shell: completed commands enter the next model message as tagged context; cancelled ones and new sessions do not', async () => {
  const h = await createHarness({
    locale: 'en',
    driver: async (ctx) => {
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'ok' })
    },
  })
  try {
    await h.app.submitPrompt('! printf "ctx-data\\n"')
    await waitForTranscript(h.app, 'exit 0')
    await h.app.submitPrompt('use shell output')
    await waitFor(() => h.engine.sentTurns.length === 1, 1500, 'first prompt sent')
    const first = h.engine.sentTurns[0]?.text ?? ''
    assert.ok(first.startsWith('<local-shell-output id="1">'), first)
    assert.ok(first.includes('command: printf "ctx-data\\n"'))
    assert.ok(first.includes('status: completed'))
    assert.ok(first.includes('exit_code: 0'))
    assert.ok(first.includes('ctx-data'))
    assert.ok(first.endsWith('\n\nuse shell output'))
    assert.ok(transcriptPlain(h.app).includes('use shell output'))
    assert.ok(!transcriptPlain(h.app).includes('<local-shell-output'))
    await waitFor(() => !h.app.isRunning, 2000, 'first turn settled')

    await h.app.submitPrompt('! sleep 5')
    await waitForTranscript(h.app, '! sleep 5')
    h.mt.emitInput('\x1b')
    await waitForTranscript(h.app, 'interrupted')
    await h.app.submitPrompt('after cancel')
    await waitFor(() => h.engine.sentTurns.length === 2, 1500, 'second prompt sent')
    assert.equal(h.engine.sentTurns[1]?.text, 'after cancel')
    await waitFor(() => !h.app.isRunning, 2000, 'second turn settled')

    await h.app.submitPrompt('! echo pending-old; echo pending-done')
    await waitFor(
      () => {
        const text = transcriptPlain(h.app)
        return text.includes('pending-done') && !text.includes(' · running')
      },
      3000,
      'pending shell command settled',
    )
    await h.app.submitPrompt('/new')
    await h.app.submitPrompt('fresh session prompt')
    await waitFor(() => h.engine.sentTurns.length === 3, 1500, 'third prompt sent')
    assert.equal(h.engine.sentTurns[2]?.text, 'fresh session prompt')
    await h.app.submitPrompt('/shell 1')
    const screen = screenPlain(h.app)
    assert.ok(screen.includes('Local shell output #1'))
    assert.ok(screen.includes('ctx-data'))
    h.mt.emitInput('q')
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: session switch preserves record ids, blocks in-flight ! commands, and never leaks old context', async () => {
  const h = await createHarness({
    locale: 'en',
    driver: async (ctx) => {
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'ok' })
    },
  })
  try {
    await h.app.submitPrompt('! echo first-session')
    await waitFor(
      () => {
        const text = transcriptPlain(h.app)
        return text.includes('first-session') && !text.includes(' · running')
      },
      3000,
      'first shell settled',
    )

    let releaseCreate!: () => void
    let createStarted!: () => void
    const started = new Promise<void>((resolve) => {
      createStarted = resolve
    })
    const originalCreate = h.engine.createSession.bind(h.engine)
    let holdNextCreate = true
    h.engine.createSession = async (params) => {
      if (holdNextCreate) {
        holdNextCreate = false
        createStarted()
        await new Promise<void>((resolve) => {
          releaseCreate = resolve
        })
      }
      return originalCreate(params)
    }

    const switching = h.app.submitPrompt('/new')
    await started
    await h.app.submitPrompt('! echo during-switch-secret')
    const duringText = transcriptPlain(h.app)
    assert.ok(duringText.includes('Session switch in progress; try the shell command again shortly'))
    assert.ok(!duringText.includes('during-switch-secret'))
    releaseCreate()
    await switching

    await h.app.submitPrompt('! echo brand-new')
    await waitFor(
      () => {
        const text = transcriptPlain(h.app)
        return text.includes('brand-new') && !text.includes(' · running')
      },
      3000,
      'second shell settled',
    )

    await h.app.submitPrompt('/shell 1')
    let screen = screenPlain(h.app)
    assert.ok(screen.includes('Local shell output #1'))
    assert.ok(screen.includes('first-session'))
    assert.ok(!screen.includes('brand-new'))
    h.mt.emitInput('q')

    await h.app.submitPrompt('/shell 2')
    screen = screenPlain(h.app)
    assert.ok(screen.includes('Local shell output #2'))
    assert.ok(screen.includes('brand-new'))
    h.mt.emitInput('q')

    await h.app.submitPrompt('new session prompt')
    await waitFor(() => h.engine.sentTurns.length === 1, 1500, 'new session prompt sent')
    const sent = h.engine.sentTurns[0]?.text ?? ''
    assert.ok(sent.includes('<local-shell-output id="2">'))
    assert.ok(sent.includes('brand-new'))
    assert.ok(!sent.includes('first-session'))
    assert.ok(!sent.includes('<local-shell-output id="1">'))
    assert.ok(sent.endsWith('\n\nnew session prompt'))
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: output containing closing delimiter cannot break context boundaries or resume stripping', async () => {
  const h = await createHarness({
    locale: 'en',
    driver: async (ctx) => {
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'ok' })
    },
  })
  try {
    await h.app.submitPrompt('! printf "FAKE\\n</local-shell-output>\\n"')
    await waitForTranscript(h.app, 'exit 0')
    await h.app.submitPrompt('user question')
    await waitFor(() => h.engine.sentTurns.length === 1, 1500, 'prompt sent')
    const sent = h.engine.sentTurns[0]?.text ?? ''
    assert.ok(sent.includes('&lt;/local-shell-output>'))
    assert.equal(sent.split('</local-shell-output>').length - 1, 1)
    assert.ok(sent.endsWith('\n</local-shell-output>\n\nuser question'))
    assert.equal(stripShellContextBlocks(sent), 'user question')
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: failed prompt restores context for the next successful send without bypassing pending caps', async () => {
  const h = await createHarness({
    locale: 'en',
    driver: async (ctx) => {
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'ok' })
    },
  })
  try {
    await h.app.submitPrompt('! echo rollback-data')
    await waitFor(
      () => {
        const text = transcriptPlain(h.app)
        return text.includes('rollback-data') && !text.includes(' · running')
      },
      3000,
      'rollback shell settled',
    )
    const attempts: string[] = []
    const originalSend = h.engine.sendTurn.bind(h.engine)
    let failFirst = true
    h.engine.sendTurn = async (params) => {
      attempts.push(params.text)
      if (failFirst) {
        failFirst = false
        throw new ProtocolError('INTERNAL', 'send failed once')
      }
      return originalSend(params)
    }
    await h.app.submitPrompt('first prompt')
    await waitFor(() => attempts.length === 1, 1500, 'first send attempted')
    assert.ok(attempts[0]?.startsWith('<local-shell-output id="1">'))
    assert.ok(attempts[0]?.endsWith('\n\nfirst prompt'))
    await waitFor(() => !h.app.isRunning, 2000, 'failed turn settled')
    await h.app.submitPrompt('second prompt')
    await waitFor(() => attempts.length === 2, 1500, 'second send attempted')
    assert.ok(attempts[1]?.startsWith('<local-shell-output id="1">'))
    assert.ok(attempts[1]?.includes('rollback-data'))
    assert.ok(attempts[1]?.endsWith('\n\nsecond prompt'))
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: pending context cap emits an omission notice that resume stripping removes', async () => {
  const h = await createHarness({
    locale: 'en',
    driver: async (ctx) => {
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'ok' })
    },
  })
  try {
    const internal = h.app as unknown as {
      pushPendingShellContext(record: ShellCommandRecord): void
    }
    for (let id = 1; id <= 21; id += 1) {
      internal.pushPendingShellContext({
        id,
        command: `echo ${id}`,
        cwd: '/tmp',
        startedAt: 0,
        timeoutMs: 120_000,
        output: `out-${id}\n`,
        outputTruncated: false,
        revision: 1,
        status: 'success',
        exitCode: 0,
        signal: null,
        durationMs: 1,
        timedOut: false,
        cancelled: false,
      })
    }
    await h.app.submitPrompt('after 21')
    await waitFor(() => h.engine.sentTurns.length === 1, 1500, 'prompt sent')
    const sent = h.engine.sentTurns[0]?.text ?? ''
    assert.ok(sent.startsWith('[1 earlier local shell outputs omitted]\n\n<local-shell-output id="2">'))
    assert.equal(sent.split('<local-shell-output id="').length - 1, 20)
    assert.ok(sent.endsWith('\n</local-shell-output>\n\nafter 21'))
    assert.equal(stripShellContextBlocks(sent), 'after 21')
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: dispose SIGKILLs a TERM-ignoring process group and waits for exit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-bang-dispose-'))
  const pidFile = path.join(dir, 'pids')
  const h = await createHarness({ locale: 'en' })
  try {
    await h.app.submitPrompt(`! trap '' TERM; sleep 30 & echo $$ $! > "${pidFile}"; wait`)
    await waitFor(
      () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).length === 2,
      3000,
      'pid file written',
    )
    const pids = fs
      .readFileSync(pidFile, 'utf8')
      .trim()
      .split(/\s+/)
      .map((part) => Number.parseInt(part, 10))
    assert.ok((pids[0] ?? 0) > 0 && (pids[1] ?? 0) > 0)
    const startedAt = Date.now()
    await h.app.dispose()
    assert.ok(Date.now() - startedAt < 1200, 'dispose must skip the graceful TERM wait')
    for (const pid of pids) {
      await waitFor(
        () => {
          try {
            process.kill(pid!, 0)
            return false
          } catch (err) {
            return (err as NodeJS.ErrnoException).code === 'ESRCH'
          }
        },
        500,
        `process ${pid} reaped`,
      )
    }
  } finally {
    await h.app.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('bang shell: disconnect clears pending shell context', async () => {
  const h = await createHarness({ locale: 'en' })
  try {
    await h.app.submitPrompt('! echo pending-before-disconnect')
    await waitFor(
      () => {
        const text = transcriptPlain(h.app)
        return text.includes('pending-before-disconnect') && !text.includes(' · running')
      },
      3000,
      'shell settled',
    )
    const internal = h.app as unknown as {
      pendingShellContext: unknown[]
      droppedShellContextCount: number
    }
    assert.equal(internal.pendingShellContext.length, 1)
    h.engine.simulateDisconnect({ reason: 'test disconnect' })
    assert.equal(internal.pendingShellContext.length, 0)
    assert.equal(internal.droppedShellContextCount, 0)
    assert.ok(transcriptPlain(h.app).includes('Backend connection lost'))
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: /shell viewer closes on Ctrl+L, Shift+Right and Esc priority without breaking existing overlays', async () => {
  const h = await createHarness({ locale: 'en', readClipboard: () => 'viewer quote text' })
  try {
    await h.app.submitPrompt('! echo viewer-priority')
    await waitForTranscript(h.app, 'exit 0')
    await h.app.submitPrompt('/shell')
    assert.ok(screenPlain(h.app).includes('Local shell output #1'))
    h.mt.emitInput('\x0c')
    assert.equal(screenPlain(h.app).includes('Local shell output #1'), false)
    assert.equal(h.app.editor.getText(), '[quote-1]\n', 'Ctrl+L inserts an inline quote directly after closing the viewer')

    await h.app.submitPrompt('/shell')
    h.mt.emitInput('\x1b[1;2C')
    assert.equal(screenPlain(h.app).includes('Local shell output #1'), false)
    assert.equal(h.app.isSidebarOpen, true)
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isSidebarOpen, 1500, 'drawer closed')
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: active approval card keeps card/turn priority over a running shell for Esc and Ctrl+C', async () => {
  const h = await createHarness({
    locale: 'en',
    driver: async (ctx) => {
      await ctx.requestApproval({ toolName: 'bash', reason: 'need permission' }).catch(() => {})
    },
  })
  try {
    await h.app.submitPrompt('! sleep 5')
    await waitForTranscript(h.app, ' · running')

    await h.app.submitPrompt('trigger approval via esc')
    await waitFor(() => h.app.getActiveCardKind() === 'approval', 2000, 'approval card')
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning && !h.app.hasActiveCard(), 2000, 'card and turn cancelled by Esc')
    assert.ok(transcriptPlain(h.app).includes('! sleep 5 · running'))
    assert.ok(!transcriptPlain(h.app).includes('interrupted'))

    await h.app.submitPrompt('trigger approval via ctrl+c')
    await waitFor(() => h.app.getActiveCardKind() === 'approval', 2000, 'second approval card')
    h.mt.emitInput('\x03')
    await waitFor(() => !h.app.isRunning && !h.app.hasActiveCard(), 2000, 'card and turn cancelled by Ctrl+C')
    assert.ok(transcriptPlain(h.app).includes('! sleep 5 · running'))
    assert.ok(!transcriptPlain(h.app).includes('interrupted'))

    h.mt.emitInput('\x1b')
    await waitForTranscript(h.app, 'interrupted')
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: timeout kills the command group and is surfaced in the block and next-message context', async () => {
  const h = await createHarness({ locale: 'en', shellTimeoutMs: 150 })
  try {
    await h.app.submitPrompt('! sleep 5')
    await waitForTranscript(h.app, 'timed out after 150ms', 3000)
    const plain = transcriptPlain(h.app)
    assert.ok(plain.includes('✗'))
    assert.ok(plain.includes('! sleep 5'))
    assert.equal(h.app.isRunning, false)
    await h.app.submitPrompt('what happened')
    await waitFor(() => h.engine.sentTurns.length === 1, 1500, 'timeout prompt sent')
    const sent = h.engine.sentTurns[0]?.text ?? ''
    assert.ok(sent.includes('<local-shell-output id="1">'))
    assert.ok(sent.includes('status: timed out after 150ms'))
    assert.ok(sent.endsWith('\n\nwhat happened'))
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: an active approval card blocks direct ! submission without touching the editor flow', async () => {
  const h = await createHarness({
    locale: 'en',
    driver: async (ctx) => {
      await ctx.requestApproval({ toolName: 'bash', reason: 'need permission' }).catch(() => {})
    },
  })
  try {
    await h.app.submitPrompt('trigger approval')
    await waitFor(() => h.app.getActiveCardKind() === 'approval', 2000, 'approval card')
    await h.app.submitPrompt('! echo blocked-by-card')
    assert.ok(transcriptPlain(h.app).includes('Resolve the active approval or questionnaire card first'))
    assert.ok(!transcriptPlain(h.app).includes('blocked-by-card'))
    assert.equal(h.engine.sentTurns.length, 1)
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning && !h.app.hasActiveCard(), 2000, 'card cancelled')
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: /new, /clear and /mode are blocked while a local shell command is running', async () => {
  const h = await createHarness({ locale: 'en' })
  try {
    const initialSession = h.app.sessionId
    await h.app.submitPrompt('! sleep 5')
    await waitForTranscript(h.app, 'running')
    for (const command of ['/new', '/clear', '/mode standard']) {
      await h.app.submitPrompt(command)
    }
    const text = transcriptPlain(h.app)
    assert.equal(
      text.split('A shell command is running · press Esc to interrupt it first').length - 1,
      3,
    )
    assert.equal(h.app.sessionId, initialSession)
    h.mt.emitInput('\x1b')
    await waitForTranscript(h.app, 'interrupted')
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: foldHistory removes steer shell context before appendResumeHistory renders resumed history', async () => {
  const record: ShellCommandRecord = {
    id: 1,
    command: 'echo x',
    cwd: '/tmp',
    startedAt: 0,
    timeoutMs: 120_000,
    output: 'x\n',
    outputTruncated: false,
    revision: 1,
    status: 'success',
    exitCode: 0,
    signal: null,
    durationMs: 1,
    timedOut: false,
    cancelled: false,
  }
  const block = formatShellContextBlock([record])
  const folded = foldHistory(
    [
      { type: 'turn/start', data: { turn: 1 } },
      {
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'initial prompt' }] },
      },
      {
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `${block}\n\nsteer now` }] },
      },
      {
        type: 'assistant/message',
        data: { turn: 1, message: { content: [{ type: 'text', text: 'answer' }] } },
      },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ] as Parameters<typeof foldHistory>[0],
    20,
  )
  assert.equal(folded.turns[0]?.userText, 'initial prompt\n\nsteer now')
  assert.equal(folded.turns[0]?.userText.includes('<local-shell-output'), false)

  const h = await createHarness({ locale: 'en', resumeTurns: folded.turns })
  try {
    const text = transcriptPlain(h.app)
    assert.ok(text.includes('initial prompt'))
    assert.ok(text.includes('steer now'))
    assert.ok(text.includes('answer'))
    assert.ok(!text.includes('<local-shell-output'))
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: keys during the shell cleanup window are consumed, clear the local queue, and never cancel the model turn or arm exit', async () => {
  let releaseTurn!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseTurn = resolve
  })
  const h = await createHarness({
    locale: 'en',
    driver: async (ctx) => {
      await gate
      ctx.emit({ kind: 'text.delta', turnId: ctx.turnId, channel: 'assistant', text: 'done' })
    },
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-bang-cleanup-'))
  const internal = h.app as unknown as { activeShell: unknown }
  try {
    await h.app.submitPrompt('model turn waiting')
    assert.equal(h.app.isRunning, true)

    const ready1 = path.join(dir, 'ready1')
    await h.app.submitPrompt(
      `! sh -c 'trap "" TERM; touch "${ready1}"; while :; do sleep 0.1; done' & while [ ! -f "${ready1}" ]; do sleep 0.01; done; echo LEADER_DONE_1; exit 0`,
    )
    await waitForTranscript(h.app, 'LEADER_DONE_1')
    await sleep(60)
    assert.ok(internal.activeShell, 'expected shell cleanup window after leader exit')
    await h.app.submitPrompt('! echo QUEUED_ESC_NEVER')
    assert.ok(hintPlain(h.app).includes('Shell queued (1)'))

    h.mt.emitInput('\x1b')
    assert.ok(h.app.isRunning, 'Esc in cleanup window must not cancel the model turn')
    assert.ok(!transcriptPlain(h.app).includes('本轮已取消'))
    assert.ok(hintPlain(h.app).includes('Local command is finishing cleanup'))
    await waitFor(() => !internal.activeShell, 2500, 'first cleanup window settled')
    assert.ok(!transcriptPlain(h.app).includes('QUEUED_ESC_NEVER'))
    assert.ok(!transcriptPlain(h.app).includes('interrupted'))
    assert.equal(h.app.isRunning, true)

    const ready2 = path.join(dir, 'ready2')
    await h.app.submitPrompt(
      `! sh -c 'trap "" TERM; touch "${ready2}"; while :; do sleep 0.1; done' & while [ ! -f "${ready2}" ]; do sleep 0.01; done; echo LEADER_DONE_2; exit 0`,
    )
    await waitForTranscript(h.app, 'LEADER_DONE_2')
    await sleep(60)
    assert.ok(internal.activeShell, 'expected second shell cleanup window')
    await h.app.submitPrompt('! echo QUEUED_CTRL_C_NEVER')
    assert.ok(hintPlain(h.app).includes('Shell queued (1)'))

    h.mt.emitInput('\x03')
    assert.ok(h.app.isRunning, 'Ctrl+C in cleanup window must not cancel the model turn')
    assert.ok(!transcriptPlain(h.app).includes('本轮已取消'))
    const cleanupHint = hintPlain(h.app)
    assert.ok(cleanupHint.includes('Local command is finishing cleanup'))
    assert.ok(!cleanupHint.includes('Ctrl+C'))
    await waitFor(() => !internal.activeShell, 2500, 'second cleanup window settled')
    assert.ok(!transcriptPlain(h.app).includes('QUEUED_CTRL_C_NEVER'))
    assert.equal(h.app.isRunning, true)

    releaseTurn()
    await waitFor(() => !h.app.isRunning, 3000, 'model turn finished')
  } finally {
    releaseTurn()
    await h.app.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('shell input frame: leading ! toggles the frame and submitting or deleting the prefix restores the normal editor', async () => {
  const h = await createHarness({ locale: 'en' })
  try {
    h.mt.emitInput('!')
    assert.equal(h.app.editor.getText(), '!')
    assert.equal(h.app.editor.isShellInputMode(), true)
    assert.equal(hasShellFrame(h.app), true)

    h.mt.emitInput('\x7f')
    assert.equal(h.app.editor.getText(), '')
    assert.equal(hasShellFrame(h.app), false)

    for (const ch of '!echo frame-ok') h.mt.emitInput(ch)
    assert.equal(h.app.editor.getText(), '!echo frame-ok')
    assert.equal(hasShellFrame(h.app), true)
    h.mt.emitInput('\r')
    await waitForTranscript(h.app, 'exit 0')
    assert.ok(transcriptPlain(h.app).includes('frame-ok'))
    assert.equal(h.app.editor.getText(), '')
    assert.equal(hasShellFrame(h.app), false)
    assert.equal(h.engine.sentTurns.length, 0)

    h.app.editor.setText('  !echo ws')
    assert.equal(hasShellFrame(h.app), true)
    h.app.editor.handleInput('\x01')
    h.app.editor.handleInput('\x1b[C')
    h.app.editor.handleInput('\x1b[C')
    h.app.editor.handleInput('\x1b[3~')
    assert.equal(h.app.editor.getText(), '  echo ws')
    assert.equal(hasShellFrame(h.app), false)

    h.app.editor.setText('!')
    h.mt.emitInput('\r')
    assert.ok(hintPlain(h.app).includes('Usage: ! <command>'))
    assert.equal(h.app.editor.getText(), '')
    assert.equal(hasShellFrame(h.app), false)
    assert.equal(h.engine.sentTurns.length, 0)
  } finally {
    await h.app.dispose()
  }
})

test('shell input frame: Esc closes completion below the frame first, then clears the draft without cancelling a running turn', async () => {
  let cancelCalls = 0
  const h = await createHarness({
    locale: 'en',
    presetFiles: ['src/index.ts', 'README.md'],
    driver: async (ctx) => {
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve(), { once: true })
      })
    },
  })
  const originalCancel = h.engine.cancelTurn.bind(h.engine)
  h.engine.cancelTurn = async (params) => {
    cancelCalls += 1
    return originalCancel(params)
  }
  try {
    await h.app.submitPrompt('long running turn')
    assert.equal(h.app.isRunning, true)
    for (const ch of '! cat @src') h.app.editor.handleInput(ch)
    await waitFor(() => h.app.editor.isShowingAutocomplete(), 1500, 'completion menu')
    const menuFrame = editorPlain(h.app)
    const bottomIdx = menuFrame.findIndex((line) => line.startsWith('╰'))
    assert.ok(bottomIdx >= 0, menuFrame.join('\n'))
    assert.ok(
      menuFrame.slice(bottomIdx + 1).some((line) => line.includes('src/index.ts')),
      menuFrame.join('\n'),
    )

    h.mt.emitInput('\x1b')
    assert.equal(h.app.editor.isShowingAutocomplete(), false)
    assert.equal(h.app.editor.getText(), '! cat @src', 'first Esc closes only the completion menu')
    assert.equal(hasShellFrame(h.app), true)

    h.mt.emitInput('\x1b')
    assert.equal(h.app.editor.getText(), '', 'second Esc clears the shell draft')
    assert.equal(hasShellFrame(h.app), false)
    assert.equal(h.app.isRunning, true, 'clearing the shell draft must not cancel the model turn')
    assert.equal(cancelCalls, 0)

    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning, 3000, 'turn cancelled by next Esc')
    assert.equal(cancelCalls, 1)
  } finally {
    await h.app.dispose()
  }
})

test('shell input frame: Esc interrupts an active shell command before clearing a shell draft', async () => {
  const h = await createHarness({ locale: 'en' })
  try {
    await h.app.submitPrompt('! sleep 5')
    await waitForTranscript(h.app, 'running')
    h.app.editor.setText('! echo draft-kept')
    h.mt.emitInput('\x1b')
    await waitForTranscript(h.app, 'interrupted')
    assert.equal(h.app.editor.getText(), '! echo draft-kept')
    assert.equal(hasShellFrame(h.app), true)
    h.mt.emitInput('\x1b')
    assert.equal(h.app.editor.getText(), '')
    assert.equal(hasShellFrame(h.app), false)
  } finally {
    await h.app.dispose()
  }
})

test('shell input frame: Ctrl+L is blocked on a ! draft and inserts inline quote after removing !', async () => {
  const zh = await createHarness({ locale: 'zh', readClipboard: () => 'quoted text' })
  try {
    zh.app.editor.setText('! echo draft-before-quote')
    assert.equal(hasShellFrame(zh.app), true)

    zh.mt.emitInput('\x0c')
    assert.equal(zh.app.editor.getText(), '! echo draft-before-quote')
    assert.equal(hasShellFrame(zh.app), true, 'shell frame stays intact after blocked Ctrl+L')
    const zhHint = zh.app.hintBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(zhHint.includes('Shell 命令不支持引用，请先发送或去掉 ! 前缀'), zhHint)
    assert.equal(zh.engine.sentTurns.length, 0)

    // Removing ! clears the shell hint and makes the same draft eligible for direct quote insertion.
    zh.app.editor.setText('echo draft-before-quote')
    const clearedHint = zh.app.hintBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
    assert.equal(clearedHint.includes('Shell 命令不支持引用'), false, clearedHint)
    zh.mt.emitInput('\x0c')
    assert.equal(zh.app.editor.getText(), 'echo draft-before-quote\n\n[quote-1]\n')
    assert.equal(zh.app.hintBar.getHint(), null, 'successful insertion adds no persistent hint')
    zh.app.editor.handleInput('! note')
    assert.equal(zh.app.editor.getText(), 'echo draft-before-quote\n\n[quote-1]\n! note')

    // The inline quote block makes the draft a prompt even after a leading ! line is added.
    zh.app.editor.setText(`! echo shell-draft\n\n${zh.app.editor.getText()}`)
    assert.equal(hasShellFrame(zh.app), false)
    assert.equal(zh.engine.sentTurns.length, 0)
  } finally {
    await zh.app.dispose()
  }

  const en = await createHarness({ locale: 'en', readClipboard: () => 'quoted text' })
  try {
    en.app.editor.setText('! echo draft-before-quote')
    en.mt.emitInput('\x0c')
    assert.equal(en.app.editor.getText(), '! echo draft-before-quote')
    assert.equal(hasShellFrame(en.app), true)
    const enHint = en.app.hintBar.render(120).map((line) => stripTerminalSequences(line)).join('\n')
    assert.ok(enHint.includes('Shell commands do not support quotes'), enHint)
  } finally {
    await en.app.dispose()
  }
})

test('shell input frame: image placeholders stay atomic inside the frame and history recall toggles back to it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-shell-frame-img-'))
  const shot = path.join(dir, 'shot one.png')
  fs.writeFileSync(
    shot,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    ),
  )
  const h = await createHarness({ locale: 'en', cwd: dir })
  try {
    h.app.editor.handleInput(`\x1b[200~! cat ${shot.replace(/ /g, '\\ ')}\x1b[201~`)
    assert.equal(h.app.editor.getText(), '! cat [image-1]')
    assert.equal(hasShellFrame(h.app), true)
    const frame = editorPlain(h.app)
    assert.ok(frame.some((line) => line.includes('! cat [image-1]')), frame.join('\n'))
    assert.ok(!frame.join('\n').includes(shot))

    h.app.editor.handleInput('\x1b[D')
    assert.equal(h.app.editor.getCursor().col, '! cat '.length)
    h.app.editor.handleInput('\x1b[C')
    assert.equal(h.app.editor.getCursor().col, '! cat [image-1]'.length)
    h.app.editor.handleInput('\x7f')
    assert.equal(h.app.editor.getText(), '! cat ')
    h.app.editor.handleInput('\x1f')
    assert.equal(h.app.editor.getText(), '! cat [image-1]')
    assert.ok(editorPlain(h.app).some((line) => line.includes('! cat [image-1]')))
    h.mt.emitInput('\x1b')
    assert.equal(h.app.editor.getText(), '')
    assert.equal(hasShellFrame(h.app), false)

    h.app.editor.setText('! echo history-one')
    h.mt.emitInput('\r')
    await waitForTranscript(h.app, 'exit 0')
    assert.ok(transcriptPlain(h.app).includes('history-one'))
    assert.equal(h.app.editor.getText(), '')
    assert.equal(hasShellFrame(h.app), false)

    h.app.editor.handleInput('\x1b[A')
    assert.equal(h.app.editor.getText(), '! echo history-one')
    assert.equal(h.app.editor.isShellInputMode(), true)
    assert.equal(hasShellFrame(h.app), true)
    h.mt.emitInput('\x1b')
    assert.equal(h.app.editor.getText(), '')

    await h.app.submitPrompt('plain history prompt')
    await waitFor(() => h.engine.sentTurns.length === 1 && !h.app.isRunning, 2000, 'plain turn done')
    h.app.editor.handleInput('\x1b[A')
    assert.equal(h.app.editor.getText(), 'plain history prompt')
    assert.equal(hasShellFrame(h.app), false)
    h.app.editor.handleInput('\x1b[A')
    assert.equal(h.app.editor.getText(), '! echo history-one')
    assert.equal(hasShellFrame(h.app), true)
  } finally {
    await h.app.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('shell input frame: an active approval card owns Esc while preserving the framed draft', async () => {
  let releaseApproval!: () => void
  const approvalGate = new Promise<void>((resolve) => {
    releaseApproval = resolve
  })
  const h = await createHarness({
    locale: 'en',
    driver: async (ctx) => {
      await approvalGate
      await ctx.requestApproval({ toolName: 'bash', reason: 'need permission' }).catch(() => {})
    },
  })
  try {
    await h.app.submitPrompt('trigger approval with draft')
    h.app.editor.setText('! echo draft-during-card')
    assert.equal(hasShellFrame(h.app), true)
    releaseApproval()
    await waitFor(() => h.app.getActiveCardKind() === 'approval', 2000, 'approval card')
    assert.notEqual(h.app.tui.getFocusedComponent(), h.app.editor, 'approval card steals input focus')
    assert.equal(h.app.editor.getText(), '! echo draft-during-card')
    const cardEditor = editorPlain(h.app)
    assert.equal(cardEditor.length, 1, 'card band collapses the editor to one row')
    assert.ok(cardEditor[0]?.startsWith('╭─ Shell '), cardEditor[0])

    h.mt.emitInput('x')
    assert.equal(h.app.editor.getText(), '! echo draft-during-card', 'card owns keys while active')
    h.mt.emitInput('\x1b')
    await waitFor(() => !h.app.isRunning && !h.app.hasActiveCard(), 2000, 'card cancelled')
    assert.equal(h.app.editor.getText(), '! echo draft-during-card', 'Esc cancels the card, not the draft')
    assert.equal(h.app.tui.getFocusedComponent(), h.app.editor)
    assert.equal(hasShellFrame(h.app), true)
  } finally {
    releaseApproval()
    await h.app.dispose()
  }
})

test('shell input frame: terminal color scheme reports drive the editor frame palette and keep a plain bottom border', async () => {
  const h = await createHarness({ locale: 'en' })
  try {
    h.app.editor.setText('! echo colors')
    assert.equal(editorPlain(h.app).at(-1), `╰${'─'.repeat(78)}╯`)
    assert.ok(!editorPlain(h.app).some((line) => line.includes('Enter run command') || line.includes('Esc cancel')))

    h.mt.emitInput('\x1b[?997;1n')
    h.app.tui.renderNow()
    assert.ok(h.app.editor.render(80)[0]?.includes('38;2;255;46;136'), 'dark report selects dark border token')
    h.mt.emitInput('\x1b[?997;2n')
    h.app.tui.renderNow()
    const lightTop = h.app.editor.render(80)[0] ?? ''
    assert.ok(lightTop.includes('38;2;201;24;110'), 'light report selects the light border token')
    assert.ok(!lightTop.includes('38;2;255;46;136'), 'dark border token is not painted after a light report')
    h.mt.emitInput('\x1b[?997;1n')
    h.app.tui.renderNow()
    assert.ok(h.app.editor.render(80)[0]?.includes('38;2;255;46;136'), 'dark report switches back')
  } finally {
    await h.app.dispose()
  }
})

test('bang shell: resumed history strips injected shell context blocks from displayed user messages', async () => {
  const block = [
    '<local-shell-output id="1">',
    'command: echo hi',
    'cwd: /tmp',
    'status: completed',
    'exit_code: 0',
    'duration_ms: 2',
    'output:',
    'hi',
    '</local-shell-output>',
  ].join('\n')
  const h = await createHarness({
    locale: 'en',
    resumeTurns: [
      {
        turnId: 't1',
        userText: `${block}\n\nresume question`,
        thinkingText: '',
        assistantText: 'resumed answer',
        tools: [],
      },
    ],
  })
  try {
    const text = transcriptPlain(h.app)
    assert.ok(text.includes('resume question'))
    assert.ok(text.includes('resumed answer'))
    assert.ok(!text.includes('<local-shell-output'))
  } finally {
    await h.app.dispose()
  }
})
