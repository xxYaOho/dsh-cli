import assert from 'node:assert/strict'
import test from 'node:test'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import { DshTuiApp } from '../../dist/tui/app.js'
import {
  OSC_7501_MAX_MSG_DECODED_BYTES,
  OSC_7501_MAX_SEQ_BYTES,
  OSC_7501_MAX_TITLE_DECODED_BYTES,
  OSC_7577_MAX_SEQ_BYTES,
  OSC_7577_TOKEN_ENV,
  TERMINAL_STATUS_APP,
  TerminalProtocolReporter,
  encodeOsc7501,
  encodeOsc7577Clear,
  encodeOsc7577Report,
  sanitizeOscText,
  stripOsc7577Token,
} from '../../dist/tui/terminal-protocols.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

function extractOscSequences(raw: string, code: '7501' | '7577'): string[] {
  const re = new RegExp(`\\x1b\\]${code};([^\\x1b\\x07]*)\\x1b\\\\`, 'g')
  const out: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(raw)) !== null) {
    out.push(match[1] ?? '')
  }
  return out
}

function parseOscPairs(body: string): Record<string, string> {
  const pairs: Record<string, string> = {}
  for (const part of body.split(':')) {
    const idx = part.indexOf('=')
    if (idx > 0) {
      pairs[part.slice(0, idx)] = part.slice(idx + 1)
    }
  }
  return pairs
}

test('encodeOsc7501 encodes app=pi, base64 single-line msg/title, and respects limits', () => {
  const seq = encodeOsc7501({
    state: 'blocked',
    kind: 'permission',
    app: TERMINAL_STATUS_APP,
    title: 'Line 1\nLine 2\u0007',
    msg: 'Approve\tcommand\r\nrm -rf /tmp/foo\u001b[31m',
  })
  assert.ok(seq !== null)
  assert.equal(seq.startsWith('\x1b]7501;'), true)
  assert.equal(seq.endsWith('\x1b\\'), true)
  assert.ok(Buffer.byteLength(seq, 'utf8') <= OSC_7501_MAX_SEQ_BYTES)

  const [body] = extractOscSequences(seq, '7501')
  assert.ok(body)
  const kv = parseOscPairs(body)
  assert.equal(kv.state, 'blocked')
  assert.equal(kv.kind, 'permission')
  assert.equal(kv.app, 'pi')
  assert.equal(Buffer.from(kv.title!, 'base64').toString('utf8'), 'Line 1 Line 2')
  assert.equal(Buffer.from(kv.msg!, 'base64').toString('utf8'), 'Approve command rm -rf /tmp/foo[31m')

  // Invalid id must return null rather than falling back to root record
  assert.equal(encodeOsc7501({ state: 'working', id: 'bad id with spaces' }), null)

  // Kind is omitted unless state is blocked; progress only for working/blocked
  const doneSeq = encodeOsc7501({
    state: 'done',
    kind: 'permission',
    progress: 50,
    app: TERMINAL_STATUS_APP,
  })
  assert.equal(doneSeq, '\x1b]7501;state=done:app=pi\x1b\\')

  // Long UTF-8 title and msg are safely truncated within byte bounds
  const longText = '中'.repeat(1000)
  const longSeq = encodeOsc7501({
    state: 'working',
    app: TERMINAL_STATUS_APP,
    title: longText,
    msg: longText,
  })
  assert.ok(longSeq !== null)
  assert.ok(Buffer.byteLength(longSeq, 'utf8') <= OSC_7501_MAX_SEQ_BYTES)
  const [longBody] = extractOscSequences(longSeq, '7501')
  const longKv = parseOscPairs(longBody!)
  assert.ok(Buffer.from(longKv.title!, 'base64').length <= OSC_7501_MAX_TITLE_DECODED_BYTES)
  assert.ok(Buffer.from(longKv.msg!, 'base64').length <= OSC_7501_MAX_MSG_DECODED_BYTES)
  assert.equal(sanitizeOscText('a\u0000\u007f\u009fb', 32), 'ab')
})

test('encodeOsc7577 matches official OSC 7577 spec test vectors', () => {
  const token = 'dummy-token-replace-me'

  // Vector 1: Neovim report
  const nvim = encodeOsc7577Report({
    token,
    pid: 74877,
    time: 1795543200,
    argv: ['nvim', '-S', '/home/user/.local/state/nvim/sessions/8f2c1d.vim'],
  })
  assert.equal(
    nvim,
    '\x1b]7577;pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b\x1b\\',
  )

  // Vector 2: Clear report
  const clear = encodeOsc7577Clear({
    token,
    pid: 74877,
    time: 1795543200,
  })
  assert.equal(
    clear,
    '\x1b]7577;pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93\x1b\\',
  )

  // Vector 3: lazygit with cwd
  const lazygit = encodeOsc7577Report({
    token,
    pid: 74877,
    time: 1795543200,
    argv: ['lazygit'],
    cwd: '/home/user/src/project',
  })
  assert.equal(
    lazygit,
    '\x1b]7577;pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1\x1b\\',
  )
})

test('encodeOsc7577 rejects relative program, relative cwd, control chars, and oversize payload', () => {
  const token = 'dummy-token-replace-me'
  assert.equal(encodeOsc7577Report({ token, pid: 100, time: 1795543200, argv: ['./run.sh'] }), null)
  assert.equal(encodeOsc7577Report({ token, pid: 100, time: 1795543200, argv: ['-dsc'] }), null)
  assert.equal(
    encodeOsc7577Report({ token, pid: 100, time: 1795543200, argv: ['dsc'], cwd: 'relative/dir' }),
    null,
  )
  assert.equal(
    encodeOsc7577Report({ token, pid: 100, time: 1795543200, argv: ['dsc', 'bad\narg'] }),
    null,
  )
  const huge = encodeOsc7577Report({
    token,
    pid: 100,
    time: 1795543200,
    argv: ['dsc', '--resume', 'x'.repeat(OSC_7577_MAX_SEQ_BYTES)],
  })
  assert.equal(huge, null)
})

test('stripOsc7577Token removes token without mutating input', () => {
  const original: NodeJS.ProcessEnv = { PATH: '/usr/bin', [OSC_7577_TOKEN_ENV]: 'secret-token' }
  const stripped = stripOsc7577Token(original)
  assert.equal(original[OSC_7577_TOKEN_ENV], 'secret-token')
  assert.equal(OSC_7577_TOKEN_ENV in stripped, false)
  assert.equal(stripped.PATH, '/usr/bin')
})

test('TerminalProtocolReporter deduplicates reports, maintains monotonic time, and clears on oversize', () => {
  const writes: string[] = []
  let clock = 1795543200
  const reporter = new TerminalProtocolReporter({
    write: (s) => writes.push(s),
    env: { [OSC_7577_TOKEN_ENV]: 'dummy-token-replace-me' },
    pid: 4242,
    nowSeconds: () => clock,
  })

  reporter.reportStatus({ state: 'idle' })
  reporter.reportStatus({ state: 'idle' })
  assert.equal(writes.length, 1)

  reporter.reportResume('sess-1', '/tmp/proj')
  reporter.reportResume('sess-1', '/tmp/proj')
  assert.equal(writes.length, 2)

  // Clock steps backwards; time must not regress
  clock = 1795543100
  reporter.reportResume('sess-2', '/tmp/proj')
  assert.equal(writes.length, 3)
  const [body2] = extractOscSequences(writes[2]!, '7577')
  assert.equal(parseOscPairs(body2!).time, '1795543200')

  // Oversize resume clears previous record instead of leaving stale resume
  reporter.reportResume('x'.repeat(3000), '/tmp/proj')
  assert.equal(writes.length, 4)
  const [bodyClear] = extractOscSequences(writes[3]!, '7577')
  assert.equal(parseOscPairs(bodyClear!).clear, '1')
})

test('DshTuiApp emits OSC 7501 lifecycle states and OSC 7577 resume/clear on start, turn, approval, and dispose', async () => {
  const mt = new MemoryTerminal(100, 30, false)
  const engine = new MockEngine({
    initialStatus: { cwd: '/tmp/dsc-demo', branch: 'main' },
  })
  const init = await engine.init()
  const session = await engine.createSession({ cwd: '/tmp/dsc-demo' })

  const app = new DshTuiApp(engine, init, session, {
    version: '0.1.0',
    terminal: mt,
    env: { [OSC_7577_TOKEN_ENV]: 'test-token-1234567890abcdef' },
  })

  app.start()
  const startRaw = mt.consumeWrites()
  const start7501 = extractOscSequences(startRaw, '7501').map(parseOscPairs)
  const start7577 = extractOscSequences(startRaw, '7577').map(parseOscPairs)

  assert.ok(start7501.some((r) => r.state === 'idle' && r.app === 'pi'))
  assert.equal(start7577.length, 1)
  const decodedArgv = start7577[0]!.argv!.split(',').map((b) => Buffer.from(b, 'base64').toString('utf8'))
  assert.deepEqual(decodedArgv, ['dsc', '--resume', session.sessionId])
  assert.equal(Buffer.from(start7577[0]!.cwd!, 'base64').toString('utf8'), '/tmp/dsc-demo')

  // Simulate turn lifecycle: working -> blocked(permission) -> done
  app.handleEvent({ kind: 'turn.started', sessionId: session.sessionId, turnId: 't1' })
  app.handleEvent({
    kind: 'approval.requested',
    requestId: 'req-1',
    toolName: 'bash',
    displayReason: 'Run git status',
  })
  app.handleEvent({ kind: 'text.delta', turnId: 't1', channel: 'assistant', text: 'All checks passed.' })
  app.handleEvent({ kind: 'turn.finished', turnId: 't1', reason: 'completed' })

  const turnRaw = mt.consumeWrites()
  const turn7501 = extractOscSequences(turnRaw, '7501').map(parseOscPairs)
  assert.equal(turn7501.length, 3)
  assert.equal(turn7501[0]!.state, 'working')
  assert.equal(turn7501[0]!.app, 'pi')
  assert.equal(turn7501[1]!.state, 'blocked')
  assert.equal(turn7501[1]!.kind, 'permission')
  assert.equal(turn7501[1]!.app, 'pi')
  assert.equal(Buffer.from(turn7501[1]!.msg!, 'base64').toString('utf8'), 'Run git status')
  assert.equal(turn7501[2]!.state, 'done')
  assert.equal(turn7501[2]!.app, 'pi')
  assert.equal(Buffer.from(turn7501[2]!.msg!, 'base64').toString('utf8'), 'All checks passed.')

  // Graceful dispose sends both 7501 clear and 7577 clear=1
  await app.dispose()
  const disposeRaw = mt.consumeWrites()
  const dispose7501 = extractOscSequences(disposeRaw, '7501').map(parseOscPairs)
  const dispose7577 = extractOscSequences(disposeRaw, '7577').map(parseOscPairs)
  assert.ok(dispose7501.some((r) => r.state === 'clear'))
  assert.ok(dispose7577.some((r) => r.clear === '1'))
})
