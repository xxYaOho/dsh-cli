import { detectTerminalLocale } from '../protocol/locale.js'
import { ProtocolError } from '../protocol/types.js'
import type {
  AccountAttemptSnapshot,
  AccountCancelSignInParams,
  AccountSignInParams,
  AccountSignInPhase,
  AccountSignOutParams,
  AccountStateParams,
  AccountStateResult,
  BridgeEvent,
} from '../protocol/types.js'
import { abortableDelay, mapBridgeError } from './bridge-utils.js'
import type {
  DshAccountClientMetadata,
  DshAccountView,
  DshContext,
  DshDeepSeekAccount,
  DshWebServer,
} from './dsh-types.js'
import { getOptionalService } from './dsh-types.js'

const TERMINAL_ACCOUNT_PHASES: ReadonlySet<AccountSignInPhase> = new Set([
  'succeeded',
  'cancelled',
  'expired',
  'failed',
])

function isTerminalAccountPhase(phase: AccountSignInPhase): boolean {
  return TERMINAL_ACCOUNT_PHASES.has(phase)
}

export function buildAccountClientMeta(
  dshVersion: string,
  locale: 'zh' | 'en' = detectTerminalLocale(),
): DshAccountClientMetadata {
  return {
    version: dshVersion,
    locale: locale === 'zh' ? 'zh-CN' : 'en-US',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  }
}

function mapAccountAttempt(attempt: DshAccountView['attempt']): AccountAttemptSnapshot | null {
  if (attempt === null) return null
  return {
    id: attempt.id,
    phase: attempt.phase,
    ...(attempt.authorizeUrl === undefined ? {} : { authorizeUrl: attempt.authorizeUrl }),
    ...(attempt.expiresAt === undefined ? {} : { expiresAt: attempt.expiresAt }),
    ...(attempt.errorCode === undefined ? {} : { errorCode: attempt.errorCode }),
  }
}

function mapAccountState(view: DshAccountView, webServerReady: boolean): AccountStateResult {
  return {
    status: view.status,
    attempt: mapAccountAttempt(view.attempt),
    webServerReady,
  }
}

async function settleAccountDetail<T>(
  task: () => Promise<T | null>,
  timeoutMs: number,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([
      Promise.resolve().then(task).catch(() => null),
      timeout,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export interface AccountAdapterDeps {
  readonly emit: (event: BridgeEvent) => void
  readonly dshVersion: string
  readonly logoutGraceMs?: number
  readonly accountDetailsTimeoutMs?: number
}

export interface AccountAdapter {
  accountState(params?: AccountStateParams): Promise<AccountStateResult>
  accountSignIn(params?: AccountSignInParams): Promise<AccountStateResult>
  accountCancelSignIn(params: AccountCancelSignInParams): Promise<AccountStateResult>
  accountSignOut(params?: AccountSignOutParams): Promise<AccountStateResult>
  dispose(): void
}

export function createAccountAdapter(ctx: DshContext, deps: AccountAdapterDeps): AccountAdapter {
  const lifecycle = new AbortController()
  let accountWatchController: AbortController | null = null

  const accountService = (): DshDeepSeekAccount | undefined =>
    ctx.get !== undefined ? getOptionalService<DshDeepSeekAccount>(ctx, 'deepseekAccount') : ctx.deepseekAccount
  const webServerService = (): DshWebServer | undefined =>
    ctx.get !== undefined ? getOptionalService<DshWebServer>(ctx, 'webServer') : ctx.webServer
  const requireAccountService = (): DshDeepSeekAccount => {
    const account = accountService()
    if (account === undefined) {
      throw new ProtocolError('ACCOUNT_UNAVAILABLE', 'deepseekAccount service is not available')
    }
    return account
  }

  const accountState = async (params: AccountStateParams = {}): Promise<AccountStateResult> => {
    const account = requireAccountService()
    let initial: DshAccountView
    try {
      initial = await account.getState()
    } catch (error) {
      throw mapBridgeError(error, 'ACCOUNT_STATE_FAILED')
    }
    const result: AccountStateResult = {
      ...mapAccountState(initial, webServerService() !== undefined),
    }
    if (params.includeDetails === true && initial.status === 'credential-stored') {
      const meta = buildAccountClientMeta(deps.dshVersion, params.locale)
      const timeoutMs = deps.accountDetailsTimeoutMs ?? 3_000
      const [profile, balance] = await Promise.all([
        settleAccountDetail(() => account.getProfile(meta), timeoutMs),
        settleAccountDetail(() => account.getBalance(meta), timeoutMs),
      ])
      let latest = initial
      try {
        latest = await account.getState()
      } catch {
        // Keep the pre-detail local snapshot if the follow-up read fails.
      }
      result.status = latest.status
      result.attempt = mapAccountAttempt(latest.attempt)
      if (latest.status === 'credential-stored') {
        if (profile?.status === 'ready') {
          result.profile = {
            id: profile.value.id ?? null,
            name: profile.value.name ?? null,
            contact: profile.value.contact ?? null,
          }
        }
        if (balance?.status === 'ready') {
          result.balance = {
            wallets: balance.value.map((wallet) => ({ currency: wallet.currency, balance: wallet.balance })),
            bonusWallets: balance.bonusWallets.map((wallet) => ({ currency: wallet.currency, balance: wallet.balance })),
          }
        }
      }
    }
    return result
  }

  const accountSignIn = async (params: AccountSignInParams = {}): Promise<AccountStateResult> => {
    const account = requireAccountService()
    const webServer = webServerService()
    if (webServer === undefined) {
      throw new ProtocolError('WEBSERVER_UNAVAILABLE', 'webServer service is not available')
    }
    let origin: string
    try {
      origin = webServer.getOrigin()
    } catch {
      throw new ProtocolError('WEBSERVER_UNAVAILABLE', 'webServer origin is not ready')
    }

    accountWatchController?.abort()
    const controller = new AbortController()
    accountWatchController = controller
    const signal = AbortSignal.any([controller.signal, lifecycle.signal])
    const meta = buildAccountClientMeta(deps.dshVersion, params.locale)

    let targetAttemptId: string | undefined
    let terminalReached = false
    const buffered: DshAccountView[] = []

    const handleView = (view: DshAccountView): void => {
      if (signal.aborted) return
      if (targetAttemptId === undefined) {
        buffered.push(view)
        return
      }
      const attempt = view.attempt
      if (attempt === null || attempt.id !== targetAttemptId) return
      deps.emit({ kind: 'account.updated', state: mapAccountState(view, webServerService() !== undefined) })
      if (isTerminalAccountPhase(attempt.phase)) {
        terminalReached = true
        controller.abort()
      }
    }

    const watchRun = (async () => {
      try {
        for await (const update of account.watch(signal)) {
          if (signal.aborted) break
          handleView(update.state)
          if (terminalReached) break
        }
      } catch {
        // Aborted by a newer attempt, terminal state, or bridge disposal.
      } finally {
        if (accountWatchController === controller) accountWatchController = null
      }
    })()

    let started: DshAccountView
    try {
      started = await account.startSignIn(meta, origin, 'web')
    } catch (error) {
      controller.abort()
      await watchRun
      throw mapBridgeError(error, 'ACCOUNT_SIGN_IN_FAILED')
    }

    targetAttemptId = started.attempt?.id
    for (const view of buffered.splice(0)) {
      handleView(view)
      if (terminalReached) break
    }
    if (!terminalReached && started.attempt !== null && isTerminalAccountPhase(started.attempt.phase)) {
      controller.abort()
    }
    return mapAccountState(started, webServerService() !== undefined)
  }

  const accountCancelSignIn = async (params: AccountCancelSignInParams): Promise<AccountStateResult> => {
    const account = requireAccountService()
    if (typeof params.attemptId !== 'string' || params.attemptId.length === 0) {
      throw new ProtocolError('INVALID_ATTEMPT_ID', 'attemptId must be a non-empty string')
    }
    try {
      const view = await account.cancelSignIn(params.attemptId)
      return mapAccountState(view, webServerService() !== undefined)
    } catch (error) {
      throw mapBridgeError(error, 'ACCOUNT_CANCEL_FAILED')
    }
  }

  const accountSignOut = async (params: AccountSignOutParams = {}): Promise<AccountStateResult> => {
    const account = requireAccountService()
    try {
      await account.signOut(buildAccountClientMeta(deps.dshVersion, params.locale))
    } catch (error) {
      throw mapBridgeError(error, 'ACCOUNT_SIGN_OUT_FAILED')
    }
    await abortableDelay(deps.logoutGraceMs ?? 800, lifecycle.signal)
    try {
      const latest = await account.getState()
      return mapAccountState(latest, webServerService() !== undefined)
    } catch (error) {
      throw mapBridgeError(error, 'ACCOUNT_STATE_FAILED')
    }
  }

  return {
    accountState,
    accountSignIn,
    accountCancelSignIn,
    accountSignOut,
    dispose() {
      lifecycle.abort()
      accountWatchController?.abort()
      accountWatchController = null
    },
  }
}
