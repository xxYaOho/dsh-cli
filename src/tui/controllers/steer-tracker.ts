import type { HistoryMessage } from '../clipboard.js'
import type { SteerMessageStatus, UserMessageBlock } from '../renderers.js'
import { createTuiCopy } from '../tui-copy.js'
import type { UiLocale } from '../../protocol/locale.js'
import type { SessionScopedController } from './session-controller.js'

export interface SteerRecord {
  state: SteerMessageStatus
  historyEntry: HistoryMessage
  historyIndex: number
  messageId: string
  block?: UserMessageBlock
}

const STEER_TRANSITIONS: Record<SteerMessageStatus, readonly SteerMessageStatus[]> = {
  submitting: ['pending', 'received', 'requeued', 'claimed', 'discarded', 'failed'],
  pending: ['received', 'requeued', 'claimed', 'discarded', 'failed'],
  received: ['requeued', 'claimed', 'discarded'],
  requeued: ['received', 'claimed', 'discarded'],
  failed: ['received', 'requeued', 'claimed', 'discarded'],
  claimed: [],
  discarded: [],
}

export const ACTIVE_STEER_STATES: readonly SteerMessageStatus[] = ['submitting', 'pending', 'received', 'requeued']

export interface SteerTrackerHost {
  locale: UiLocale
  getSessionHistory(): HistoryMessage[]
  setHint(text: string | null): void
  scheduleRender(): void
}

export class SteerTracker implements SessionScopedController {
  readonly records: SteerRecord[] = []
  readonly recordsByMessageId = new Map<string, SteerRecord>()
  private readonly host: SteerTrackerHost
  private readonly t: ReturnType<typeof createTuiCopy>

  constructor(host: SteerTrackerHost) {
    this.host = host
    this.t = createTuiCopy(host.locale)
  }

  createRecord(text: string, messageId: string): SteerRecord {
    const historyEntry: HistoryMessage = { role: 'user', text }
    const record: SteerRecord = {
      state: 'submitting',
      historyEntry,
      historyIndex: this.host.getSessionHistory().length,
      messageId,
    }
    this.records.push(record)
    this.recordsByMessageId.set(messageId, record)
    this.host.getSessionHistory().push(historyEntry)
    return record
  }

  updateHint(preferred: SteerMessageStatus): void {
    const active = this.records.filter((record) => ACTIVE_STEER_STATES.includes(record.state))
    if (active.some((record) => record.state === 'submitting' || record.state === 'pending')) {
      this.host.setHint(this.t('app.steerHintActive'))
    } else if (active.some((record) => record.state === 'requeued')) {
      this.host.setHint(this.t('steer.requeued'))
    } else if (active.some((record) => record.state === 'received')) {
      this.host.setHint(this.t('steer.received'))
    } else if (preferred === 'claimed') {
      this.host.setHint(this.t('steer.claimed'))
    } else if (preferred === 'discarded') {
      this.host.setHint(this.t('steer.discarded'))
    } else if (preferred === 'failed') {
      this.host.setHint(null)
    }
  }

  setState(record: SteerRecord, state: SteerMessageStatus): boolean {
    if (!STEER_TRANSITIONS[record.state].includes(state)) return false
    record.state = state
    record.block?.setSteerStatus(state)
    const sessionHistory = this.host.getSessionHistory()
    if (state === 'discarded' || state === 'failed') {
      const index = sessionHistory.indexOf(record.historyEntry)
      if (index !== -1) sessionHistory.splice(index, 1)
    } else if (!sessionHistory.includes(record.historyEntry)) {
      sessionHistory.splice(Math.min(record.historyIndex, sessionHistory.length), 0, record.historyEntry)
    }
    this.updateHint(state)
    this.host.scheduleRender()
    return true
  }

  applyLifecycle(messageId: string, state: 'received' | 'requeued' | 'claimed' | 'discarded'): void {
    const record = this.recordsByMessageId.get(messageId)
    if (record === undefined) return
    this.setState(record, state)
  }

  discardPending(): void {
    for (const record of this.records) {
      if (ACTIVE_STEER_STATES.includes(record.state)) this.setState(record, 'discarded')
    }
  }

  resetForSession(): void {
    this.records.length = 0
    this.recordsByMessageId.clear()
  }
}
