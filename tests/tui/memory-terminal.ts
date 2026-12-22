import type { ProgramStatus, Terminal } from '@earendil-works/pi-tui'

export class MemoryTerminal implements Terminal {
  columns: number
  rows: number
  kittyProtocolActive: boolean
  readonly writes: string[] = []
  started = false
  stopped = false
  lastProgramStatus: ProgramStatus | null = null
  onInput: ((data: string) => void) | null = null
  onResize: (() => void) | null = null

  constructor(columns = 80, rows = 24, kittyProtocolActive = false) {
    this.columns = columns
    this.rows = rows
    this.kittyProtocolActive = kittyProtocolActive
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.started = true
    this.stopped = false
    this.onInput = onInput
    this.onResize = onResize
  }

  stop(): void {
    this.stopped = true
  }

  restoreOnExit(before: string, after: string): void {
    this.write(`${before}${after}`)
  }

  async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {}

  write(data: string): void {
    if (data.length > 0) this.writes.push(data)
  }

  moveBy(lines: number): void {
    if (lines > 0) this.write(`\x1b[${lines}B`)
    else if (lines < 0) this.write(`\x1b[${-lines}A`)
  }

  hideCursor(): void {
    this.write('\x1b[?25l')
  }

  showCursor(): void {
    this.write('\x1b[?25h')
  }

  clearLine(): void {
    this.write('\x1b[2K')
  }

  clearFromCursor(): void {
    this.write('\x1b[J')
  }

  clearScreen(): void {
    this.write('\x1b[2J\x1b[H')
  }

  setTitle(title: string): void {
    this.write(`\x1b]0;${title}\x07`)
  }

  setProgress(active: boolean): void {
    if (active) this.write('\x1b]9;4;3\x07')
    else this.write('\x1b]9;4;0\x07')
  }

  setProgramStatus(status: ProgramStatus): void {
    this.lastProgramStatus = status
  }

  emitInput(data: string): void {
    this.onInput?.(data)
  }

  resize(columns: number, rows: number): void {
    this.columns = columns
    this.rows = rows
    this.onResize?.()
  }

  consumeWrites(): string {
    const out = this.writes.join('')
    this.writes.length = 0
    return out
  }

  peekWrites(): string {
    return this.writes.join('')
  }
}
