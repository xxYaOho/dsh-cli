import { openUrlInBrowser } from '../cli/browser-open.js'
import type { AccountAttemptSnapshot, AccountStateResult, ClientEngine } from '../protocol/types.js'

function isTerminalAccountPhase(phase: AccountAttemptSnapshot['phase']): boolean {
  return phase === 'succeeded' || phase === 'cancelled' || phase === 'expired' || phase === 'failed'
}

export interface AccountSignInFlowHandle {
  readonly done: Promise<AccountStateResult>
  cancel: () => Promise<AccountStateResult | null>
  dispose: () => void
}

/**
 * Subscribe to account.updated BEFORE calling accountSignIn, buffer pre-return events,
 * then reconcile strictly by the returned attempt.id (ignoring stale terminal events
 * from a previous attempt and converging immediately on an already-terminal snapshot).
 */
export function startAccountSignInFlow(
  engine: ClientEngine,
  options: {
    openUrl?: (url: string) => Promise<boolean>
    locale?: 'zh' | 'en'
    onUpdate?: (state: AccountStateResult) => void
  } = {},
): AccountSignInFlowHandle {
  const openUrl = options.openUrl ?? openUrlInBrowser
  let targetAttemptId: string | null = null
  const preReturnBuffer: AccountStateResult[] = []
  let lastRenderKey = ''
  let openedUrl: string | null = null
  let settled = false
  let disposed = false
  let unsubscribed = false
  let cancelRequested = false
  let resolveDone!: (state: AccountStateResult) => void
  let rejectDone!: (err: unknown) => void
  let markReturned!: () => void
  const returnedSignal = new Promise<void>((resolve) => {
    markReturned = resolve
  })

  const done = new Promise<AccountStateResult>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  void done.catch(() => {})

  const unsubscribe = engine.onEvent((event) => {
    if (event.kind !== 'account.updated') return
    const state = event.state
    if (disposed || settled) return
    if (targetAttemptId === null) {
      preReturnBuffer.push(state)
      return
    }
    applyState(state)
  })

  function cleanupSubscription(): void {
    if (unsubscribed) return
    unsubscribed = true
    unsubscribe()
  }

  function applyState(state: AccountStateResult): void {
    const attempt = state.attempt
    if (!attempt || attempt.id !== targetAttemptId || settled || disposed) return
    const renderKey = `${attempt.id}:${attempt.phase}:${attempt.authorizeUrl ?? ''}:${attempt.errorCode ?? ''}:${state.status}`
    if (renderKey !== lastRenderKey) {
      lastRenderKey = renderKey
      if (attempt.authorizeUrl && openedUrl !== attempt.authorizeUrl) {
        openedUrl = attempt.authorizeUrl
        void Promise.resolve(openUrl(attempt.authorizeUrl)).catch(() => false)
      }
      options.onUpdate?.(state)
    }
    if (isTerminalAccountPhase(attempt.phase)) {
      settled = true
      cleanupSubscription()
      resolveDone(state)
    }
  }

  void (async () => {
    let returned: AccountStateResult
    try {
      returned = await engine.accountSignIn(options.locale ? { locale: options.locale } : {})
    } catch (err) {
      settled = true
      disposed = true
      cleanupSubscription()
      markReturned()
      rejectDone(err)
      return
    }
    markReturned()
    if (disposed || settled) return
    targetAttemptId = returned.attempt?.id ?? null
    if (targetAttemptId === null) {
      settled = true
      cleanupSubscription()
      resolveDone(returned)
      return
    }
    for (const buffered of preReturnBuffer.splice(0)) {
      if (settled) break
      if (buffered.attempt?.id === targetAttemptId) applyState(buffered)
    }
    if (!settled) applyState(returned)
  })()

  async function cancelRpc(): Promise<AccountStateResult | null> {
    if (!targetAttemptId || settled) return null
    try {
      return await engine.accountCancelSignIn({ attemptId: targetAttemptId })
    } catch {
      return null
    }
  }

  return {
    done,
    async cancel() {
      cancelRequested = true
      if (!targetAttemptId) {
        void returnedSignal.then(() => {
          if (cancelRequested && !settled && targetAttemptId) void cancelRpc()
        })
        return null
      }
      if (settled) return null
      return cancelRpc()
    },
    dispose() {
      if (disposed) return
      disposed = true
      cleanupSubscription()
    },
  }
}
