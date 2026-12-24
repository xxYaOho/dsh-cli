export class StreamCoalescer {
  private readonly onFlush: (chunk: string) => void
  private readonly intervalMs: number
  private buffer = ''
  private timer: ReturnType<typeof setTimeout> | undefined
  private disposed = false

  constructor(onFlush: (chunk: string) => void, intervalMs = 40) {
    this.onFlush = onFlush
    this.intervalMs = intervalMs
  }

  push(delta: string): void {
    if (this.disposed || delta.length === 0) return
    this.buffer += delta
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.flushNow()
      }, this.intervalMs)
      this.timer.unref?.()
    }
  }

  flushNow(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.buffer.length === 0) return
    const chunk = this.buffer
    this.buffer = ''
    this.onFlush(chunk)
  }

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.buffer = ''
  }

  dispose(): void {
    this.disposed = true
    this.clear()
  }
}
