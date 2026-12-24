import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ProcessTerminal, Text } from '@earendil-works/pi-tui'
import type { Terminal } from '@earendil-works/pi-tui'
import { DshAltScreenTui } from '../../dist/tui/alt-screen-tui.js'
import { writeSystemClipboard, type ClipboardExecFn } from '../../dist/tui/clipboard.js'
import { StreamCoalescer } from '../../dist/tui/stream-coalescer.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const ALT_SCREEN_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, 'dist/tui/alt-screen-tui.js')).href

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

function makeTui(terminal: Terminal, options?: ConstructorParameters<typeof DshAltScreenTui>[3]): DshAltScreenTui {
  return new DshAltScreenTui(terminal, false, undefined, {
    mouse: true,
    copyOnSelect: false,
    ...options,
  })
}

test('DshAltScreenTui: suspend/resume shares AltScreen with zero 1049h/1049l and zero 2J, then redraws', () => {
  const mt = new MemoryTerminal(80, 24, false)
  const tui = makeTui(mt)
  try {
    tui.addChild(new Text('shared alt screen line'))
    tui.start()
    tui.renderNow(true)
    assert.equal(countOccurrences(mt.peekWrites(), '\x1b[?1049h'), 1)
    assert.ok(mt.peekWrites().includes('shared alt screen line'))

    const runningExitListeners = process.listenerCount('exit')
    mt.consumeWrites()
    tui.suspendForSubscreen()

    const suspendOut = mt.consumeWrites()
    assert.equal(countOccurrences(suspendOut, '\x1b[?1049l'), 0)
    assert.equal(countOccurrences(suspendOut, '\x1b[?1049h'), 0)
    assert.equal(process.listenerCount('exit'), runningExitListeners, 'subscreen exit handler installed, parent removed')

    mt.write('subscreen own output')
    mt.consumeWrites()

    tui.resumeFromSubscreen()
    const resumeOut = mt.consumeWrites()
    assert.equal(countOccurrences(resumeOut, '\x1b[?1049l'), 0)
    assert.equal(countOccurrences(resumeOut, '\x1b[?1049h'), 0)
    assert.equal(countOccurrences(resumeOut, '\x1b[2J'), 0)
    assert.ok(resumeOut.includes('\x1b[?2026h') && resumeOut.includes('\x1b[?2026l'))
    assert.ok(resumeOut.includes('\x1b[2K'), 'full redraw overwrites every row via EL 2')
    assert.ok(resumeOut.includes('shared alt screen line'), 'content redrawn on resume')
    assert.equal(process.listenerCount('exit'), runningExitListeners)

    tui.renderNow()
    assert.ok(mt.consumeWrites().includes('\x1b[?2026l'), 'post-resume renderNow still draws frames')

    tui.stop({ preserveScreen: true })
    const stopOut = mt.consumeWrites()
    assert.equal(countOccurrences(stopOut, '\x1b[?1049l'), 1)
    assert.equal(stopOut.includes('shared alt screen line'), false, 'preserveScreen stop does not dump transcript')
    assert.equal(process.listenerCount('exit'), runningExitListeners - 1)
  } finally {
    tui.stop({ preserveScreen: true })
  }
})

test('DshAltScreenTui: subscreenExitHandler uses terminal.restoreOnExit and is removed on resume', () => {
  const mt = new MemoryTerminal(80, 24, true)
  const calls: Array<{ before: string; after: string }> = []
  mt.restoreOnExit = (before: string, after: string) => {
    calls.push({ before, after })
  }
  const tui = makeTui(mt)
  try {
    tui.start()
    tui.renderNow(true)
    const beforeSuspend = new Set(process.listeners('exit'))
    tui.suspendForSubscreen()
    const subscreenHandlers = process.listeners('exit').filter((fn) => !beforeSuspend.has(fn))
    assert.equal(subscreenHandlers.length, 1, 'suspend registers exactly one subscreen exit handler')

    tui.resumeFromSubscreen()
    assert.equal(process.listeners('exit').includes(subscreenHandlers[0]!), false, 'resume removes subscreen exit handler')
    assert.equal(calls.length, 0)
  } finally {
    tui.stop({ preserveScreen: true })
  }
})

test('DshAltScreenTui: subscreen exit cleanup sequence and forceExitAltScreen fallback and restoreOnExit paths', () => {
  // Path 1: restoreOnExit present -> invoked with full before/after, and invoked for subscreen exit handler
  const mt = new MemoryTerminal(80, 24, true)
  const calls: Array<{ before: string; after: string }> = []
  mt.restoreOnExit = (before: string, after: string) => {
    calls.push({ before, after })
  }
  const tui = makeTui(mt)
  try {
    tui.start()
    tui.renderNow(true)
    const listenersBeforeSuspend = new Set(process.listeners('exit'))
    tui.suspendForSubscreen()
    const added = process.listeners('exit').filter((fn) => !listenersBeforeSuspend.has(fn))
    assert.equal(added.length, 1)
    assert.equal(mt.stopped, true)

    added[0]?.(0)
    assert.equal(calls.length, 1)
    const { before, after } = calls[0]!
    for (const seq of ['\x1b[?2026l', '\x1b[?1000l', '\x1b[?1002l', '\x1b[?1003l', '\x1b[?1004l', '\x1b[?1006l', '\x1b[?7h', '\x1b[?25h']) {
      assert.ok(before.includes(seq), `before includes ${JSON.stringify(seq)}`)
    }
    assert.ok(after.includes('\x1b[?1049l') && after.includes('\x1b[?25h'))

    tui.forceExitAltScreen()
    assert.equal(calls.length, 2, 'forceExitAltScreen also runs full exit restore')
    assert.equal(process.listeners('exit').includes(added[0]!), false, 'forceExitAltScreen removes subscreen exit listener')
  } finally {
    tui.stop({ preserveScreen: true })
  }

  // Path 2: restoreOnExit absent -> writes complete fallback sequence (incl. 2004l/<u/>4;0m) to terminal.write
  const mt2 = new MemoryTerminal(80, 24, true)
  const writes: string[] = []
  const bareTerminal = {
    columns: 80,
    rows: 24,
    kittyProtocolActive: false,
    start: (onInput: (data: string) => void, onResize: () => void) => mt2.start(onInput, onResize),
    stop: () => mt2.stop(),
    drainInput: async () => {},
    write: (data: string) => { writes.push(data) },
    moveBy: (n: number) => mt2.moveBy(n),
    hideCursor: () => mt2.hideCursor(),
    showCursor: () => mt2.showCursor(),
    clearLine: () => mt2.clearLine(),
    clearFromCursor: () => mt2.clearFromCursor(),
    clearScreen: () => mt2.clearScreen(),
    setTitle: (t: string) => mt2.setTitle(t),
    setProgress: (a: boolean) => mt2.setProgress(a),
    setProgramStatus: () => {},
  } satisfies Terminal
  const tui2 = makeTui(bareTerminal)
  try {
    tui2.start()
    tui2.suspendForSubscreen()
    tui2.resumeFromSubscreen()
    const listenersAfterResume = process.listeners('exit')
    tui2.suspendForSubscreen()
    const newListeners = process.listeners('exit').filter((fn) => !listenersAfterResume.includes(fn))
    assert.equal(newListeners.length, 1)
    writes.length = 0
    newListeners[0]!(0)
    const fallbackOut = writes.join('')
    for (const seq of [
      '\x1b[?2026l', '\x1b[?1000l', '\x1b[?1004l', '\x1b[?1006l', '\x1b[?7h', '\x1b[?25h',
      '\x1b[?2004l', '\x1b[<u', '\x1b[>4;0m', '\x1b[?1049l',
    ]) {
      assert.ok(fallbackOut.includes(seq), `fallback includes ${JSON.stringify(seq)}`)
    }

    writes.length = 0
    tui2.forceExitAltScreen()
    assert.ok(writes.join('').includes('\x1b[?1049l'))
    assert.ok(writes.join('').includes('\x1b[?2004l'))
  } finally {
    tui2.stop({ preserveScreen: true })
  }
})

test('DshAltScreenTui: real child process process.exit(0) while suspended flushes restoreOnExit synchronously to stdout', () => {
  const script = [
    `import { ProcessTerminal } from '@earendil-works/pi-tui'`,
    `import { DshAltScreenTui } from ${JSON.stringify(ALT_SCREEN_MODULE_URL)}`,
    `const term = new ProcessTerminal()`,
    `const tui = new DshAltScreenTui(term, false, undefined, { mouse: true })`,
    `tui.addChild(new (await import('@earendil-works/pi-tui')).Text('child content'))`,
    `tui.start()`,
    `tui.renderNow(true)`,
    `tui.suspendForSubscreen()`,
    `setTimeout(() => process.exit(0), 30)`,
  ].join('\n')
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, `child stderr: ${result.stderr}`)
  const out = result.stdout
  assert.equal(countOccurrences(out, '\x1b[?1049h'), 1, 'entered alt screen once and never re-entered or exited during suspend')
  assert.equal(countOccurrences(out, '\x1b[?1049l'), 1, '1049l emitted exactly once by exit cleanup handler')

  const lastSyncEnd = out.lastIndexOf('\x1b[?2026l')
  assert.ok(lastSyncEnd > 0)
  const exitChunk = out.slice(lastSyncEnd)
  for (const seq of ['\x1b[?1004l', '\x1b[?1000l', '\x1b[?7h', '\x1b[?25h', '\x1b[?2004l', '\x1b[?1049l']) {
    assert.ok(exitChunk.includes(seq), `exit chunk includes ${JSON.stringify(seq)}`)
  }
  assert.ok(exitChunk.endsWith('\x1b[?1049l\x1b[?25h'))
})

test('DshAltScreenTui: onBeforeRender fires synchronously on renderNow only, not on doRender loop', async () => {
  const mt = new MemoryTerminal(80, 24, false)
  let calls = 0
  const tui = makeTui(mt, { onBeforeRender: () => { calls += 1 } })
  try {
    tui.addChild(new Text('frame body'))
    tui.start()
    calls = 0
    await sleep(40)
    assert.equal(calls, 0, 'background doRender via timer must not trigger onBeforeRender')

    tui.renderNow()
    assert.equal(calls, 1)
    tui.renderNow(true)
    assert.equal(calls, 2)

    tui.onBeforeRender = () => { calls += 10 }
    tui.renderNow()
    assert.equal(calls, 12, 'public onBeforeRender property is mutable')
  } finally {
    tui.stop({ preserveScreen: true })
  }
})

test('DshAltScreenTui: readActiveSelectionText returns plain selected text or null safely', () => {
  const mt = new MemoryTerminal(80, 24, false)
  const tui = makeTui(mt)
  try {
    tui.addChild(new Text('\x1b[31mHello\x1b[0m world selection test', 0, 0))
    tui.start()
    tui.renderNow(true)
    assert.equal(tui.hasActiveSelection(), false)
    assert.equal(tui.readActiveSelectionText(), null)

    mt.emitInput('\x1b[<0;1;1M')
    mt.emitInput('\x1b[<32;6;1M')
    assert.equal(tui.hasActiveSelection(), true)
    const selected = tui.readActiveSelectionText()
    assert.equal(typeof selected, 'string')
    assert.equal(selected, 'Hello')

    mt.emitInput('\x1b[<0;6;1m')
    assert.equal(tui.readActiveSelectionText(), 'Hello')

    tui.resetTextSelection()
    assert.equal(tui.readActiveSelectionText(), null)

    ;(tui as unknown as Record<string, unknown>).getActiveSelectionText = undefined
    assert.doesNotThrow(() => tui.readActiveSelectionText())
    assert.equal(tui.readActiveSelectionText(), null)
  } finally {
    tui.stop({ preserveScreen: true })
  }
})

test('StreamCoalescer: merges pushes within default 40ms into one flush, ignores empty deltas', async () => {
  const flushed: string[] = []
  const coalescer = new StreamCoalescer((chunk) => flushed.push(chunk))
  try {
    coalescer.push('')
    coalescer.push('a')
    await sleep(15)
    coalescer.push('')
    coalescer.push('b')
    await sleep(15)
    assert.deepEqual(flushed, [], 'window not elapsed yet')
    await sleep(40)
    assert.deepEqual(flushed, ['ab'])
  } finally {
    coalescer.dispose()
  }
})

test('StreamCoalescer: flushNow flushes synchronously, cancels timer, and is a no-op when empty', async () => {
  const flushed: string[] = []
  const coalescer = new StreamCoalescer((chunk) => flushed.push(chunk), 5_000)
  coalescer.push('foo')
  coalescer.push('bar')
  coalescer.flushNow()
  assert.deepEqual(flushed, ['foobar'])
  coalescer.flushNow()
  assert.deepEqual(flushed, ['foobar'])
  await sleep(20)
  assert.deepEqual(flushed, ['foobar'])
  coalescer.dispose()
})

test('StreamCoalescer: clear drops pending content and dispose prevents further delivery', async () => {
  const flushed: string[] = []
  const coalescer = new StreamCoalescer((chunk) => flushed.push(chunk), 30)
  coalescer.push('discard-me')
  coalescer.clear()
  await sleep(60)
  assert.deepEqual(flushed, [])

  coalescer.push('keep')
  await sleep(60)
  assert.deepEqual(flushed, ['keep'])

  coalescer.push('drop-too')
  coalescer.dispose()
  coalescer.push('after-dispose')
  coalescer.flushNow()
  await sleep(50)
  assert.deepEqual(flushed, ['keep'])
})

test('StreamCoalescer: timers are unref-ed so process exit never hangs', () => {
  const originalSetTimeout = globalThis.setTimeout
  let unrefCalled = false
  globalThis.setTimeout = ((callback: () => void, ms?: number, ...args: unknown[]) => {
    const timer = originalSetTimeout(callback as (...a: unknown[]) => void, ms, ...args)
    const origUnref = timer.unref.bind(timer)
    timer.unref = () => {
      unrefCalled = true
      return origUnref()
    }
    return timer
  }) as typeof setTimeout
  const coalescer = new StreamCoalescer(() => {}, 10_000)
  try {
    coalescer.push('x')
    assert.equal(unrefCalled, true)
  } finally {
    globalThis.setTimeout = originalSetTimeout
    coalescer.dispose()
  }
})

function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { configurable: true, value: platform })
  try {
    return fn()
  } finally {
    Object.defineProperty(process, 'platform', original)
  }
}

test('writeSystemClipboard: empty text returns false without invoking executor', () => {
  const calls: string[] = []
  const exec: ClipboardExecFn = (cmd) => { calls.push(cmd); return true }
  assert.equal(writeSystemClipboard('', exec), false)
  assert.deepEqual(calls, [])
})

test('writeSystemClipboard: macOS runs pbcopy with text on stdin', () => {
  const calls: Array<{ cmd: string; args: readonly string[]; input: string }> = []
  const exec: ClipboardExecFn = (cmd, args, input) => {
    calls.push({ cmd, args: [...args], input })
    return true
  }
  withPlatform('darwin', () => {
    assert.equal(writeSystemClipboard('你好 clipboard\nsecond line', exec), true)
  })
  assert.deepEqual(calls, [{ cmd: 'pbcopy', args: [], input: '你好 clipboard\nsecond line' }])
})

test('writeSystemClipboard: Linux tries wl-copy then xclip then xsel and returns false on total failure', () => {
  withPlatform('linux', () => {
    const fmt = (cmd: string, args: readonly string[], input: string) => `${[cmd, ...args].join(' ')} :: ${input}`
    const first: string[] = []
    assert.equal(writeSystemClipboard('text', (cmd, args, input) => {
      first.push(fmt(cmd, args, input))
      return cmd === 'wl-copy'
    }), true)
    assert.deepEqual(first, ['wl-copy :: text'])

    const fallback: string[] = []
    assert.equal(writeSystemClipboard('abc', (cmd, args, input) => {
      fallback.push(fmt(cmd, args, input))
      return cmd === 'xclip'
    }), true)
    assert.deepEqual(fallback, [
      'wl-copy :: abc',
      'xclip -selection clipboard :: abc',
    ])

    const last: string[] = []
    assert.equal(writeSystemClipboard('xyz', (cmd, args) => {
      last.push([cmd, ...args].join(' '))
      return cmd === 'xsel'
    }), true)
    assert.deepEqual(last, [
      'wl-copy',
      'xclip -selection clipboard',
      'xsel --clipboard --input',
    ])

    const allFail: string[] = []
    assert.equal(writeSystemClipboard('nope', (cmd) => { allFail.push(cmd); return false }), false)
    assert.deepEqual(allFail, ['wl-copy', 'xclip', 'xsel'])

    assert.equal(writeSystemClipboard('throw', () => { throw new Error('boom') }), false)
  })
})
