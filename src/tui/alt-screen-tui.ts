import { TuiAltScreen } from '@earendil-works/pi-tui'
import type { Terminal, TuiAltScreenOptions, TuiStopOptions } from '@earendil-works/pi-tui'

export interface DshAltScreenTuiOptions extends TuiAltScreenOptions {
  onBeforeRender?: () => void
}

const ENTER_ALT_SCREEN = '\x1b[?1049h'
const EXIT_ALT_SCREEN = '\x1b[?1049l'
const CLEAR_SCREEN = '\x1b[2J'

const EXIT_RESTORE_PREFIX = [
  '\x1b[?2026l',
  '\x1b[?1006l',
  '\x1b[?1004l',
  '\x1b[?1003l',
  '\x1b[?1002l',
  '\x1b[?1000l',
  '\x1b[?7h',
  '\x1b[?25h',
].join('')
const EXIT_RESTORE_SUFFIX = `${EXIT_ALT_SCREEN}\x1b[?25h`
const EXIT_RESTORE_FALLBACK_TERMINAL_RESETS = '\x1b[?2004l\x1b[<u\x1b[>4;0m'

function stripSuspendHandoff(data: string): string {
  return data.replaceAll(EXIT_ALT_SCREEN, '').replaceAll(ENTER_ALT_SCREEN, '')
}

function stripClearScreen(data: string): string {
  return data.replaceAll(CLEAR_SCREEN, '')
}

function stripResumeHandoff(data: string): string {
  return stripClearScreen(stripSuspendHandoff(data))
}

export class DshAltScreenTui extends TuiAltScreen {
  onBeforeRender?: () => void

  private readonly subscreenExitHandler = (): void => {
    this.runExitRestore()
  }

  constructor(
    terminal: Terminal,
    showHardwareCursor?: boolean,
    logDirectory?: string,
    options?: DshAltScreenTuiOptions,
  ) {
    super(terminal, showHardwareCursor, logDirectory, options)
    this.onBeforeRender = options?.onBeforeRender
  }

  override renderNow(force = false): void {
    this.onBeforeRender?.()
    super.renderNow(force)
  }

  override stop(options?: TuiStopOptions): void {
    process.off('exit', this.subscreenExitHandler)
    super.stop(options)
  }

  startWithoutClear(): void {
    this.withWriteFilter(() => {
      super.start()
      this.renderNow()
    }, stripClearScreen)
  }

  suspendForSubscreen(): void {
    process.off('exit', this.subscreenExitHandler)
    this.withWriteFilter(() => {
      super.stop({ preserveScreen: true })
    }, stripSuspendHandoff)
    process.on('exit', this.subscreenExitHandler)
  }

  resumeFromSubscreen(): void {
    process.off('exit', this.subscreenExitHandler)
    this.withWriteFilter(() => {
      super.start()
      this.renderNow()
    }, stripResumeHandoff)
  }

  forceExitAltScreen(): void {
    process.off('exit', this.subscreenExitHandler)
    this.runExitRestore()
  }

  readActiveSelectionText(): string | null {
    try {
      const reader = (this as unknown as { getActiveSelectionText?: () => string | undefined }).getActiveSelectionText
      if (typeof reader !== 'function') return null
      const text = reader.call(this)
      return typeof text === 'string' && text.length > 0 ? text : null
    } catch {
      return null
    }
  }

  private runExitRestore(): void {
    try {
      if (typeof this.terminal.restoreOnExit === 'function') {
        this.terminal.restoreOnExit(EXIT_RESTORE_PREFIX, EXIT_RESTORE_SUFFIX)
      } else {
        this.terminal.write(`${EXIT_RESTORE_PREFIX}${EXIT_RESTORE_FALLBACK_TERMINAL_RESETS}${EXIT_RESTORE_SUFFIX}`)
      }
    } catch {
      // Never throw from exit or emergency-restore paths.
    }
  }

  private withWriteFilter(run: () => void, filter: (data: string) => string): void {
    const terminal = this.terminal
    const hadOwnWrite = Object.prototype.hasOwnProperty.call(terminal, 'write')
    const ownDescriptor = hadOwnWrite ? Object.getOwnPropertyDescriptor(terminal, 'write') : undefined
    const writeThrough = terminal.write.bind(terminal)
    terminal.write = (data: string) => {
      const filtered = filter(data)
      if (filtered.length > 0) writeThrough(filtered)
    }
    try {
      run()
    } finally {
      if (hadOwnWrite && ownDescriptor) {
        Object.defineProperty(terminal, 'write', ownDescriptor)
      } else {
        Reflect.deleteProperty(terminal, 'write')
      }
    }
  }
}
