/**
 * Unified process lifecycle coordinator for every CLI runtime mode.
 *
 * Owns the signal listeners (SIGINT/SIGTERM/SIGHUP), fatal handlers
 * (uncaughtException/unhandledRejection), idempotent close-all teardown, and
 * synchronous emergency exit path so each mode cannot drift in ordering or
 * leak process listeners across repeated runs.
 */

import fs from 'node:fs'
import type { UiLocale } from '../protocol/locale.js'
import { createCliCopy, type CliCopyKey } from './cli-copy.js'

export type LifecycleMode = 'chat' | 'setting' | 'auth' | 'about'
export type LifecycleFatalOrigin = 'uncaughtException' | 'unhandledRejection'

export interface LifecycleHandlers {
  /** Called on the first signal after listeners have been detached. */
  readonly onSignal?: (signal: NodeJS.Signals) => void
  /** Optional mode hook invoked after fatal reporting and before emergency exit. */
  readonly onFatal?: (err: unknown, origin: LifecycleFatalOrigin) => void
  /** Synchronous teardown run by emergencyExit before process exit. */
  readonly syncTeardown: () => void
}

export interface ManagedLifecycleOptions {
  readonly mode?: LifecycleMode
  readonly locale?: UiLocale
  /** Register process signal/fatal listeners on attach (default: true). */
  readonly attachProcessHandlers?: boolean
  /** Fatal report sink (defaults to synchronous stderr write). */
  readonly writeFatal?: (text: string) => void
  /** Exit hook (defaults to process.exit). */
  readonly exit?: (code: number) => never
}

const MODE_FATAL_KEY: Record<LifecycleMode, CliCopyKey> = {
  chat: 'fatal.error',
  setting: 'fatal.settingError',
  auth: 'fatal.authError',
  about: 'fatal.aboutError',
}

function writeFatalStderr(text: string): void {
  try {
    fs.writeSync(2, text)
  } catch {
    try {
      process.stderr.write(text)
    } catch {
      // stderr may be gone with the terminal
    }
  }
}

export class ManagedLifecycle {
  readonly mode: LifecycleMode
  private readonly locale: UiLocale
  private readonly attachProcessHandlers: boolean
  private readonly writeFatal: (text: string) => void
  private readonly exitImpl: (code: number) => never
  private handlers: LifecycleHandlers | null = null
  private listenersAttached = false
  private closePromise: Promise<void> | null = null
  private fatalReported = false
  private exiting = false

  constructor(options: ManagedLifecycleOptions = {}) {
    this.mode = options.mode ?? 'chat'
    this.locale = options.locale ?? 'en'
    this.attachProcessHandlers = options.attachProcessHandlers ?? true
    this.writeFatal = options.writeFatal ?? writeFatalStderr
    this.exitImpl = options.exit ?? ((code: number) => process.exit(code))
  }

  get attached(): boolean {
    return this.listenersAttached
  }

  get closing(): boolean {
    return this.closePromise !== null
  }

  get fatalHandled(): boolean {
    return this.fatalReported
  }

  private readonly onSignal = (signal: NodeJS.Signals): void => {
    if (!this.listenersAttached) return
    const handlers = this.handlers
    this.detach()
    try {
      handlers?.onSignal?.(signal)
    } catch (err) {
      this.handleFatal(err, 'uncaughtException')
    }
  }

  private readonly onUncaughtException = (err: unknown): void => {
    this.handleFatal(err, 'uncaughtException')
  }

  private readonly onUnhandledRejection = (reason: unknown): void => {
    this.handleFatal(reason, 'unhandledRejection')
  }

  attach(handlers: LifecycleHandlers): void {
    if (this.listenersAttached) this.detach()
    this.handlers = handlers
    if (!this.attachProcessHandlers) return
    process.on('SIGINT', this.onSignal)
    process.on('SIGTERM', this.onSignal)
    process.on('SIGHUP', this.onSignal)
    process.on('uncaughtException', this.onUncaughtException)
    process.on('unhandledRejection', this.onUnhandledRejection)
    this.listenersAttached = true
  }

  detach(): void {
    if (!this.listenersAttached) return
    process.off('SIGINT', this.onSignal)
    process.off('SIGTERM', this.onSignal)
    process.off('SIGHUP', this.onSignal)
    process.off('uncaughtException', this.onUncaughtException)
    process.off('unhandledRejection', this.onUnhandledRejection)
    this.listenersAttached = false
  }

  closeAll(asyncTeardown: () => Promise<void>): Promise<void> {
    if (this.closePromise) return this.closePromise
    let resolveClose!: () => void
    let rejectClose!: (err: unknown) => void
    const promise = new Promise<void>((resolve, reject) => {
      resolveClose = resolve
      rejectClose = reject
    })
    this.closePromise = promise
    this.detach()
    try {
      Promise.resolve(asyncTeardown()).then(() => resolveClose(), (err) => rejectClose(err))
    } catch (err) {
      rejectClose(err)
    }
    return promise
  }

  emergencyExit(code: number): never {
    if (this.exiting) return this.exitImpl(code)
    this.exiting = true
    this.detach()
    try {
      this.handlers?.syncTeardown()
    } catch {
      // Best-effort synchronous teardown before exiting.
    }
    return this.exitImpl(code)
  }

  private handleFatal(err: unknown, origin: LifecycleFatalOrigin): void {
    if (this.fatalReported) return
    this.fatalReported = true
    const handlers = this.handlers
    this.detach()
    const copy = createCliCopy(this.locale)
    const message = err instanceof Error ? err.stack ?? err.message : String(err)
    this.writeFatal(`\n${copy(MODE_FATAL_KEY[this.mode], { message })}\n`)
    try {
      handlers?.onFatal?.(err, origin)
    } catch {
      // Mode-specific hook must never block emergency teardown.
    }
    this.emergencyExit(1)
  }
}

export function createManagedLifecycle(options: ManagedLifecycleOptions = {}): ManagedLifecycle {
  return new ManagedLifecycle(options)
}
