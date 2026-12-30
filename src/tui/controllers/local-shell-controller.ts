import type { OverlayHandle } from '@earendil-works/pi-tui'
import type { Component } from '@earendil-works/pi-tui'
import type { UiLocale } from '../../protocol/locale.js'
import {
  MAX_PENDING_SHELL_CONTEXT,
  MAX_SHELL_RECORDS,
  ShellCommandBlock,
  ShellOutputViewer,
  formatShellContextBlock,
  getShellCopy,
  resolveLocalShellTimeoutMs,
  runLocalShellCommand,
  type LocalShellHandle,
  type ShellCommandRecord,
  type ShellCommandStatus,
} from '../local-shell.js'
import type { SessionScopedController } from './session-controller.js'

export interface LocalShellControllerHost {
  locale: UiLocale
  shellEnv: NodeJS.ProcessEnv
  shell?: string
  shellTimeoutMs?: number
  getCwd(): string
  isSessionSwitching(): boolean
  isDisconnected(): boolean
  isDisposed(): boolean
  isAboutActive(): boolean
  hasActiveCard(): boolean
  getRows(): number
  showViewerOverlay(viewer: ShellOutputViewer): OverlayHandle
  setFocusToRestoreTarget(): void
  closeActiveOverlay(): void
  closeDrawerIfOpen(): void
  flushPendingAssistantStream(): void
  closeAutocomplete(): void
  appendTranscriptView(view: Component): void
  appendTranscriptNotice(text: string): void
  addEditorHistory(text: string): void
  setHint(text: string | null): void
  scheduleRender(): void
  requestViewerRender(): void
}

export class LocalShellController implements SessionScopedController {
  private nextShellId = 1
  readonly shellRecords: ShellCommandRecord[] = []
  readonly shellQueue: string[] = []
  activeShell: { record: ShellCommandRecord; handle: LocalShellHandle } | null = null
  readonly pendingShellContext: ShellCommandRecord[] = []
  droppedShellContextCount = 0
  private shellViewer: { viewer: ShellOutputViewer; handle: OverlayHandle } | null = null
  private readonly host: LocalShellControllerHost

  constructor(host: LocalShellControllerHost) {
    this.host = host
  }

  get hasViewer(): boolean {
    return this.shellViewer !== null
  }

  get running(): boolean {
    return this.activeShell !== null
  }

  handleSubmittedShell(rawCommand: string): void {
    const t = getShellCopy(this.host.locale)
    const command = rawCommand.trim()
    if (!command) {
      this.host.setHint(t('usageHint'))
      this.host.scheduleRender()
      return
    }
    if (this.host.hasActiveCard()) {
      this.host.appendTranscriptNotice(t('cardBlockedHint'))
      return
    }
    if (this.host.isSessionSwitching()) {
      this.host.appendTranscriptNotice(t('sessionSwitchingHint'))
      return
    }
    this.host.addEditorHistory(`! ${command}`)
    if (this.activeShell) {
      this.shellQueue.push(command)
      this.host.setHint(t('queuedHint', { count: this.shellQueue.length }))
      this.host.scheduleRender()
      return
    }
    this.startShellCommand(command)
  }

  runViewerCommand(args: string): void {
    const t = getShellCopy(this.host.locale)
    const arg = args.trim().toLowerCase()
    let record: ShellCommandRecord | undefined
    if (arg === '' || arg === 'last') {
      record = this.shellRecords[this.shellRecords.length - 1]
    } else {
      const match = /^#?(\d+)$/.exec(arg)
      if (!match?.[1]) {
        this.host.appendTranscriptNotice(t('viewerUsage'))
        return
      }
      const id = Number.parseInt(match[1], 10)
      record = this.shellRecords.find((item) => item.id === id)
      if (!record) {
        this.host.appendTranscriptNotice(t('viewerNotFound', { id }))
        return
      }
    }
    if (!record) {
      this.host.appendTranscriptNotice(t('viewerEmpty'))
      return
    }
    this.openViewer(record)
  }

  private startShellCommand(command: string): void {
    if (this.host.isSessionSwitching()) return
    const t = getShellCopy(this.host.locale)
    const cwd = this.host.getCwd() || process.cwd()
    const timeoutMs = resolveLocalShellTimeoutMs(this.host.shellEnv, this.host.shellTimeoutMs)
    const record: ShellCommandRecord = {
      id: this.nextShellId,
      command,
      cwd,
      startedAt: Date.now(),
      timeoutMs,
      output: '',
      outputTruncated: false,
      revision: 0,
      status: 'running',
      exitCode: null,
      signal: null,
      durationMs: 0,
      timedOut: false,
      cancelled: false,
    }
    this.nextShellId += 1
    this.shellRecords.push(record)
    if (this.shellRecords.length > MAX_SHELL_RECORDS) {
      this.shellRecords.splice(0, this.shellRecords.length - MAX_SHELL_RECORDS)
    }
    const view = new ShellCommandBlock(record, this.host.locale)
    this.host.appendTranscriptView(view)
    const handle = runLocalShellCommand({
      command,
      cwd,
      env: this.host.shellEnv,
      timeoutMs,
      ...(this.host.shell !== undefined ? { shell: this.host.shell } : {}),
      onOutput: (snapshot) => {
        if (this.host.isDisposed()) return
        record.output = snapshot.output
        record.outputTruncated = snapshot.outputTruncated
        record.revision += 1
        this.host.scheduleRender()
      },
    })
    this.activeShell = { record, handle }
    this.host.setHint(t('runningHint'))
    this.host.scheduleRender()
    void handle.promise.then((result) => {
      record.output = result.output
      record.outputTruncated = result.outputTruncated
      record.exitCode = result.exitCode
      record.signal = result.signal
      record.durationMs = result.durationMs
      record.timedOut = result.timedOut
      record.cancelled = result.cancelled
      if (result.spawnError !== undefined) record.spawnError = result.spawnError
      const status: ShellCommandStatus = result.cancelled
        ? 'cancelled'
        : result.timedOut
          ? 'timed-out'
          : result.spawnError !== undefined
            ? 'spawn-failed'
            : result.exitCode === 0
              ? 'success'
              : 'failed'
      record.status = status
      record.revision += 1
      if (this.activeShell?.handle === handle) this.activeShell = null
      if (this.host.isDisposed()) return
      if (status !== 'cancelled' && !this.host.isDisconnected()) {
        this.pushPendingShellContext(record)
      }
      if (this.shellQueue.length > 0) {
        const next = this.shellQueue.shift()
        if (next !== undefined) {
          this.startShellCommand(next)
          if (this.shellQueue.length > 0) {
            this.host.setHint(t('queuedHint', { count: this.shellQueue.length }))
          }
        }
      } else if (status !== 'cancelled') {
        this.host.setHint(null)
      }
      this.host.scheduleRender()
    })
  }

  cancelActiveShellCommand(): boolean {
    const active = this.activeShell
    if (!active) return false
    const t = getShellCopy(this.host.locale)
    if (!active.handle.cancel()) {
      this.shellQueue.length = 0
      this.host.setHint(t('cleaningUpHint'))
      this.host.scheduleRender()
      return true
    }
    this.shellQueue.length = 0
    this.host.setHint(t('interruptedHint'))
    this.host.scheduleRender()
    return true
  }

  clearPendingContext(): void {
    this.pendingShellContext.length = 0
    this.droppedShellContextCount = 0
  }

  clearSessionState(): void {
    this.clearPendingContext()
    this.shellQueue.length = 0
    if (this.activeShell) {
      const active = this.activeShell
      this.activeShell = null
      active.handle.kill()
    }
  }

  resetForSession(): void {
    this.closeViewer()
    this.clearSessionState()
  }

  detachActiveShellForExit(): LocalShellHandle | null {
    const handle = this.activeShell?.handle ?? null
    this.activeShell = null
    this.shellQueue.length = 0
    this.clearPendingContext()
    this.closeViewer()
    return handle
  }

  pushPendingShellContext(record: ShellCommandRecord): void {
    this.pendingShellContext.push(record)
    while (this.pendingShellContext.length > MAX_PENDING_SHELL_CONTEXT) {
      this.pendingShellContext.shift()
      this.droppedShellContextCount += 1
    }
  }

  takeShellContext(): {
    block: string
    records: ShellCommandRecord[]
    dropped: number
  } {
    if (this.pendingShellContext.length === 0 && this.droppedShellContextCount === 0) {
      return { block: '', records: [], dropped: 0 }
    }
    const records = this.pendingShellContext.splice(0)
    const dropped = this.droppedShellContextCount
    this.droppedShellContextCount = 0
    return { block: formatShellContextBlock(records, dropped), records, dropped }
  }

  restoreShellContext(context: {
    records: ShellCommandRecord[]
    dropped: number
  }): void {
    if (context.records.length === 0 && context.dropped === 0) return
    this.pendingShellContext.unshift(...context.records)
    this.droppedShellContextCount += context.dropped
    while (this.pendingShellContext.length > MAX_PENDING_SHELL_CONTEXT) {
      this.pendingShellContext.shift()
      this.droppedShellContextCount += 1
    }
  }

  openViewer(record: ShellCommandRecord): void {
    if (this.host.isDisposed() || this.host.isAboutActive()) return
    if (this.shellViewer) this.closeViewer()
    this.host.closeActiveOverlay()
    this.host.closeDrawerIfOpen()
    this.host.flushPendingAssistantStream()
    this.host.closeAutocomplete()
    const viewer = new ShellOutputViewer(record, {
      locale: this.host.locale,
      getRows: () => this.host.getRows(),
      onClose: () => this.closeViewer(),
      requestRender: () => {
        if (!this.host.isDisposed()) this.host.requestViewerRender()
      },
    })
    const handle = this.host.showViewerOverlay(viewer)
    handle.focus()
    this.shellViewer = { viewer, handle }
    this.host.scheduleRender()
  }

  closeViewer(): void {
    const viewer = this.shellViewer
    if (!viewer) return
    this.shellViewer = null
    viewer.handle.hide()
    this.host.setFocusToRestoreTarget()
    this.host.scheduleRender()
  }
}
