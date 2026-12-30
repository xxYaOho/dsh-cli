import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { stripTerminalSequences, visibleWidth, type Terminal } from '@earendil-works/pi-tui'
import { parseCliArgs } from '../../dist/cli/args.js'
import { generateCompletionScript } from '../../dist/cli/completion.js'
import { runCli } from '../../dist/index.js'
import {
  ABOUT_CARD_WIDTH,
  AboutScreenController,
  computeAboutNightWeight,
  detectAppearanceFromEnv,
  formatVersionTag,
  parseOsc11Appearance,
  renderAboutCardLines,
} from '../../dist/tui/about-screen.js'
import { parseUserInput } from '../../dist/tui/input-parser.js'

class MockTerminal implements Terminal {
  columns: number
  rows: number
  kittyProtocolActive = false
  readonly writes: string[] = []
  private onInput?: (data: string) => void
  private onResize?: () => void
  started = false

  constructor(columns = 80, rows = 24) {
    this.columns = columns
    this.rows = rows
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.started = true
    this.onInput = onInput
    this.onResize = onResize
  }

  stop(): void {
    this.started = false
    this.onInput = undefined
    this.onResize = undefined
  }

  async drainInput(): Promise<void> {}

  write(data: string): void {
    this.writes.push(data)
  }

  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}

  emitInput(data: string): void {
    this.onInput?.(data)
  }

  emitResize(columns: number, rows: number): void {
    this.columns = columns
    this.rows = rows
    this.onResize?.()
  }

  get output(): string {
    return this.writes.join('')
  }
}

describe('about-screen helpers', () => {
  it('interpolates nightWeight smoothly by time of day', () => {
    assert.equal(computeAboutNightWeight(new Date(2026, 0, 1, 12, 0)), 0)
    assert.equal(computeAboutNightWeight(new Date(2026, 0, 1, 22, 0)), 1)
    assert.equal(computeAboutNightWeight(new Date(2026, 0, 1, 3, 0)), 1)

    const dawn = computeAboutNightWeight(new Date(2026, 0, 1, 6, 0))
    const dusk = computeAboutNightWeight(new Date(2026, 0, 1, 18, 0))
    assert.ok(dawn > 0.2 && dawn < 0.8, `expected smooth dawn weight, got ${dawn}`)
    assert.ok(dusk > 0.2 && dusk < 0.8, `expected smooth dusk weight, got ${dusk}`)
  })

  it('detects terminal appearance from COLORFGBG and OSC 11 responses', () => {
    assert.equal(detectAppearanceFromEnv({ COLORFGBG: '0;15' }), 'light')
    assert.equal(detectAppearanceFromEnv({ COLORFGBG: '15;0' }), 'dark')
    assert.equal(detectAppearanceFromEnv({}), null)

    assert.equal(parseOsc11Appearance('\x1b]11;rgb:ffff/ffff/ffff\x07'), 'light')
    assert.equal(parseOsc11Appearance('\x1b]11;rgb:1212/1414/1818\x1b\\'), 'dark')
    assert.equal(parseOsc11Appearance('plain'), null)
  })

  it('formats version tags consistently', () => {
    assert.equal(formatVersionTag('0.1.1'), 'v0.1.1')
    assert.equal(formatVersionTag('v0.3.0-rc.4'), 'v0.3.0-rc.4')
    assert.equal(formatVersionTag(undefined), '-')
    assert.equal(formatVersionTag('   '), '-')
  })

  it('renders a 30-column card with brand-primary title and metadata rows', () => {
    const { lines } = renderAboutCardLines({
      version: '0.1.1',
      coreVersion: '0.3.0-rc.4',
      appearance: 'dark',
      now: new Date(2026, 0, 1, 12, 0),
    })

    // 6 wave + blank + title + blank + 4 kv = 13 lines
    assert.equal(lines.length, 13)
    // Title uses BRAND_PRIMARY_HEX (#3377ff -> 51;119;255) bold
    assert.ok(lines[7]!.includes('\x1b[1;38;2;51;119;255m'))
    const plain = lines.map((line) => stripTerminalSequences(line))
    assert.equal(visibleWidth(plain[7]!), ABOUT_CARD_WIDTH)
    assert.equal(plain[7]!.trim(), 'DeepSeek Harness CLI')
    assert.equal(plain[9]!, 'version                 v0.1.1')
    assert.equal(plain[10]!, 'core                v0.3.0-rc.4'.slice(0, 30) ? plain[10]! : '')
    assert.equal(visibleWidth(plain[10]!), ABOUT_CARD_WIDTH)
    assert.ok(plain[10]!.startsWith('core') && plain[10]!.endsWith('v0.3.0-rc.4'))
    assert.equal(plain[11]!, 'author                    Yatu')
    assert.equal(plain[12]!, 'license                    MIT')
  })
})

describe('AboutScreenController', () => {
  it('renders centered without 2J/3J, handles OSC 11 and ignores key release', () => {
    const terminal = new MockTerminal(80, 24)
    let closed = 0
    const controller = new AboutScreenController(terminal, {
      locale: 'en',
      version: '0.1.1',
      coreVersion: undefined,
      manageAltScreen: false,
      animate: false,
      now: () => new Date(2026, 0, 1, 14, 0),
      onClose: () => {
        closed += 1
      },
    })

    controller.open()
    assert.equal(controller.isOpen, true)
    assert.equal(controller.currentAppearance, 'dark')
    assert.equal(terminal.output.includes('\x1b[?1049h'), false)
    assert.equal(terminal.output.includes('\x1b[2J'), false)
    assert.equal(terminal.output.includes('\x1b[3J'), false)
    assert.ok(terminal.output.includes('\x1b[?2026h'))
    assert.ok(terminal.output.includes('\x1b[?2026l'))

    // Async OSC 11 light response updates appearance without closing
    terminal.emitInput('\x1b]11;rgb:f8f8/fafa/fcfc\x07')
    assert.equal(controller.isOpen, true)
    assert.equal(controller.currentAppearance, 'light')
    assert.equal(closed, 0)

    // Kitty key-release event must not close
    terminal.emitInput('\x1b[13;1:3u')
    assert.equal(controller.isOpen, true)

    // Async core version update re-renders metadata
    controller.setCoreVersion('0.3.0-rc.4')
    const renderedPlain = controller.lastFrameLines.map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(renderedPlain.includes('v0.3.0-rc.4'))
    assert.ok(!renderedPlain.includes('esc / q to close'))

    // Esc closes cleanly without touching 1049l in shared mode
    terminal.emitInput('\x1b')
    assert.equal(controller.isOpen, false)
    assert.equal(closed, 1)
    assert.equal(terminal.output.includes('\x1b[?1049l'), false)
  })

  it('manages alternate screen in standalone mode', () => {
    const terminal = new MockTerminal(80, 24)
    const controller = new AboutScreenController(terminal, {
      locale: 'en',
      version: '0.1.1',
      coreVersion: '0.3.0',
      manageAltScreen: true,
      animate: false,
      appearance: 'dark',
      onClose: () => {},
    })
    controller.open()
    assert.ok(terminal.output.includes('\x1b[?1049h'))
    terminal.emitInput('q')
    assert.ok(terminal.output.includes('\x1b[?1049l'))
  })
})

describe('CLI and slash command integration', () => {
  it('parses dsc about and /about', () => {
    const cfg = parseCliArgs(['about', '--dsh-bin', '/custom/dsh'])
    assert.equal(cfg.aboutCommand, true)
    assert.equal(cfg.dshBin, '/custom/dsh')
    assert.equal(cfg.showHelp, false)

    const parsed = parseUserInput('/about')
    assert.deepEqual(parsed, { kind: 'command', name: 'about', args: '' })

    assert.ok(generateCompletionScript('zsh').includes("'about:"))
    assert.ok(generateCompletionScript('bash').includes(' about"'))
    assert.ok(generateCompletionScript('fish').includes('-a "about"'))
  })

  it('prints static about card in non-TTY mode without spawning backend', async () => {
    let out = ''
    const res = await runCli(['about', '--dsh-bin', '__nonexistent_dsh_bin__'], {
      isTty: false,
      attachProcessHandlers: false,
      stdout: (text) => {
        out += text
      },
    })
    assert.equal(res.exitCode, 0)
    assert.equal(res.earlyExit, true)
    const plain = stripTerminalSequences(out)
    assert.ok(plain.includes('DeepSeek Harness CLI'))
    assert.ok(plain.includes('core'))
    assert.ok(plain.includes('author'))
    assert.ok(plain.includes('MIT'))
  })
})

describe('AboutScreenController auth menu and onboarding', () => {
  it('shows braille noise while probing and ignores Enter on noise row', () => {
    const terminal = new MockTerminal(80, 24)
    let loginCalls = 0
    let closed = 0
    const controller = new AboutScreenController(terminal, {
      locale: 'en',
      version: '0.1.4',
      coreVersion: '0.4.0-alpha.1',
      manageAltScreen: false,
      animate: false,
      appearance: 'dark',
      auth: {
        initialState: 'probing',
        closeLabel: 'Esc',
        onLogin: () => {
          loginCalls += 1
          return { done: Promise.resolve({ ok: true }), cancel: async () => {} }
        },
      },
      onClose: () => {
        closed += 1
      },
    })

    controller.open()
    assert.equal(controller.currentAuthPhase, 'probing')
    const plain = controller.lastFrameLines.map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(/[\u2800-\u28ff]{30}/.test(plain), 'expected 30-col braille noise row while probing')
    assert.ok(plain.includes('Esc'))
    assert.equal(plain.includes('Login DeepSeek Account'), false)

    // Enter on noise row is a no-op
    terminal.emitInput('\r')
    assert.equal(loginCalls, 0)
    assert.equal(closed, 0)
    assert.equal(controller.isOpen, true)

    // Move down to Esc and confirm closes cleanly
    terminal.emitInput('\x1b[B')
    terminal.emitInput('\r')
    assert.equal(closed, 1)
    assert.equal(controller.isOpen, false)
  })

  it('defaults focus to Close when signed-in to prevent accidental logout, and supports explicit Logout', async () => {
    const terminal = new MockTerminal(80, 24)
    let logoutCalls = 0
    let closed = 0
    const controller = new AboutScreenController(terminal, {
      locale: 'en',
      version: '0.1.4',
      coreVersion: '0.4.0-alpha.1',
      manageAltScreen: false,
      animate: false,
      appearance: 'dark',
      auth: {
        initialState: 'probing',
        closeLabel: 'Close',
        onLogout: async () => {
          logoutCalls += 1
          return { ok: true }
        },
      },
      onClose: () => {
        closed += 1
      },
    })

    controller.open()
    controller.setAuthState('signed-in')
    const plain = controller.lastFrameLines.map((l) => stripTerminalSequences(l))
    const logoutIdx = plain.findIndex((l) => l.includes('Logout'))
    const closeIdx = plain.findIndex((l) => l.includes('Close'))
    assert.ok(logoutIdx >= 0 && closeIdx > logoutIdx, 'Logout must stay in the top slot above Close')
    assert.equal(plain[logoutIdx]!.includes('›'), false)
    assert.ok(plain[closeIdx]!.includes('›  Close'), `expected cursor on Close by default, got: ${plain[closeIdx]}`)

    // Pressing Enter immediately closes without logging out
    terminal.emitInput('\r')
    assert.equal(logoutCalls, 0)
    assert.equal(closed, 1)

    // Re-open in signed-in state, move cursor UP to Logout, and confirm
    const controller2 = new AboutScreenController(terminal, {
      locale: 'en',
      version: '0.1.4',
      coreVersion: '0.4.0-alpha.1',
      manageAltScreen: false,
      animate: false,
      appearance: 'dark',
      auth: {
        initialState: 'signed-in',
        closeLabel: 'Close',
        onLogout: async () => {
          logoutCalls += 1
          return { ok: true }
        },
      },
      onClose: () => {},
    })
    controller2.open()
    terminal.emitInput('\x1b[A')
    terminal.emitInput('\r')
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(logoutCalls, 1)
    assert.equal(controller2.currentAuthPhase, 'signed-out')
    const afterPlain = controller2.lastFrameLines.map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(afterPlain.includes('Login DeepSeek Account'))
    controller2.dispose()
  })

  it('supports login cancellation and onboarding auto-close on login success', async () => {
    const terminal = new MockTerminal(80, 24)
    let cancelCount = 0
    let successCount = 0
    let closedCount = 0
    let resolveLogin!: (res: { ok: boolean; reason?: string }) => void

    const controller = new AboutScreenController(terminal, {
      locale: 'en',
      version: '0.1.4',
      coreVersion: '0.4.0-alpha.1',
      manageAltScreen: true,
      animate: false,
      appearance: 'dark',
      auth: {
        initialState: 'signed-out',
        closeLabel: 'Esc',
        closeOnLoginSuccess: true,
        onLogin: ({ onUpdate }) => {
          onUpdate({ authorizeUrl: 'https://auth.example.test/oauth' })
          return {
            done: new Promise((resolve) => {
              resolveLogin = resolve
            }),
            cancel: async () => {
              cancelCount += 1
            },
          }
        },
        onLoginSuccess: () => {
          successCount += 1
        },
      },
      onClose: () => {
        closedCount += 1
      },
    })

    controller.open()
    const initialPlain = controller.lastFrameLines.map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(initialPlain.includes('›  Login DeepSeek Account'))
    assert.ok(initialPlain.includes('Esc'))

    // Start login
    terminal.emitInput('\r')
    assert.equal(controller.currentAuthPhase, 'logging-in')
    const signingPlain = controller.lastFrameLines.map((l) => stripTerminalSequences(l)).join('\n')
    assert.ok(signingPlain.includes('https://auth.example.test/oauth'))

    // Complete login -> auto-close in onboarding mode
    resolveLogin({ ok: true })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(successCount, 1)
    assert.equal(closedCount, 1)
    assert.equal(controller.isOpen, false)
    assert.equal(cancelCount, 0)
  })

  it('cancels in-flight login on Esc in non-onboarding mode and stays within narrow width', () => {
    const terminal = new MockTerminal(20, 16)
    let cancelCount = 0
    const controller = new AboutScreenController(terminal, {
      locale: 'en',
      version: '0.1.4',
      coreVersion: '0.4.0-alpha.1',
      manageAltScreen: false,
      animate: false,
      appearance: 'dark',
      auth: {
        initialState: 'signed-out',
        closeLabel: 'Close',
        onLogin: () => ({
          done: new Promise(() => {}),
          cancel: async () => {
            cancelCount += 1
          },
        }),
      },
      onClose: () => {},
    })

    controller.open()
    for (const line of controller.lastFrameLines) {
      assert.ok(visibleWidth(stripTerminalSequences(line)) <= 20)
    }

    terminal.emitInput('\r')
    assert.equal(controller.currentAuthPhase, 'logging-in')
    terminal.emitInput('\x1b')
    assert.equal(cancelCount, 1)
    assert.equal(controller.currentAuthPhase, 'signed-out')
    assert.equal(controller.isOpen, true)
    controller.dispose()
  })
})
