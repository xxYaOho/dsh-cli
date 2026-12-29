/**
 * High-level ClientEngine adapter over NdjsonSocketClient.
 * Exposes all 29 typed Bridge RPCs, event subscriptions, and disconnect handling.
 */

import type { NdjsonSocketClient } from './ndjson.js'
import type {
  AccountCancelSignInParams,
  AccountSignInParams,
  AccountSignOutParams,
  AccountStateParams,
  ApprovalRespondParams,
  BridgeEvent,
  ClientEngine,
  ConfigPreviewModelEffortsParams,
  ConfigSetEffortParams,
  ConfigSetModelParams,
  ConfigSetPermissionParams,
  ConfigSetPlanModeParams,
  CredentialsDescribeParams,
  CredentialsSetParams,
  DisconnectInfo,
  McpStatusParams,
  ProviderDiscoverModelsParams,
  QuestionRespondParams,
  RuntimeApplyAuxiliaryParams,
  RuntimeInitParams,
  SessionCompactParams,
  SessionCreateParams,
  SessionResumeParams,
  AgentInterruptParams,
  AgentSendParams,
  TurnCancelParams,
  TurnSendParams,
  WorktreeActionParams,
  WorktreeListParams,
} from './types.js'

export function createSocketClientEngine(client: NdjsonSocketClient): ClientEngine {
  client.onProtocolError((err) => {
    client.notifyExternalDisconnect({
      reason: `Protocol error (${err.code}): ${err.message}`,
    })
  })

  return {
    init(params: RuntimeInitParams = {}) {
      const timeoutMs = params.timeoutMs && params.timeoutMs > 0 ? params.timeoutMs + 2000 : undefined
      return client.request('runtime.init', params, timeoutMs ? { timeoutMs } : undefined)
    },
    shutdown() {
      return client.request('runtime.shutdown', {}, { timeoutMs: 10_000 })
    },
    createSession(params: SessionCreateParams) {
      return client.request('session.create', params)
    },
    listSessions() {
      return client.request('session.list', {})
    },
    resumeSession(params: SessionResumeParams) {
      return client.request('session.resume', params)
    },
    compactSession(params: SessionCompactParams) {
      return client.request('session.compact', params, { timeoutMs: 45_000 })
    },
    sendTurn(params: TurnSendParams) {
      return client.request('turn.send', params)
    },
    cancelTurn(params: TurnCancelParams) {
      return client.request('turn.cancel', params, { timeoutMs: 15_000 })
    },
    agentSend(params: AgentSendParams) {
      return client.request('agent.send', params, { timeoutMs: 15_000 })
    },
    agentInterrupt(params: AgentInterruptParams) {
      return client.request('agent.interrupt', params, { timeoutMs: 15_000 })
    },
    respondApproval(params: ApprovalRespondParams) {
      return client.request('approval.respond', params)
    },
    respondQuestion(params: QuestionRespondParams) {
      return client.request('question.respond', params)
    },
    setModel(params: ConfigSetModelParams) {
      return client.request('config.setModel', params)
    },
    previewModelEfforts(params: ConfigPreviewModelEffortsParams) {
      return client.request('config.previewModelEfforts', params)
    },
    setEffort(params: ConfigSetEffortParams) {
      return client.request('config.setEffort', params)
    },
    setPermission(params: ConfigSetPermissionParams) {
      return client.request('config.setPermission', params)
    },
    setPlanMode(params: ConfigSetPlanModeParams) {
      return client.request('config.setPlanMode', params)
    },
    listWorktrees(params: WorktreeListParams) {
      return client.request('worktree.list', params)
    },
    runWorktreeAction(params: WorktreeActionParams) {
      return client.request('worktree.action', params, { timeoutMs: 30_000 })
    },
    getMcpStatus(params: McpStatusParams = {}) {
      return client.request('mcp.status', params, { timeoutMs: 20_000 })
    },
    describeCredentials(params: CredentialsDescribeParams) {
      return client.request('credentials.describe', params, { timeoutMs: 10_000 })
    },
    setCredential(params: CredentialsSetParams) {
      return client.request('credentials.set', params, { timeoutMs: 10_000 })
    },
    accountState(params: AccountStateParams = {}) {
      return client.request('account.state', params, { timeoutMs: 15_000 })
    },
    accountSignIn(params: AccountSignInParams = {}) {
      return client.request('account.signIn', params, { timeoutMs: 15_000 })
    },
    accountCancelSignIn(params: AccountCancelSignInParams) {
      return client.request('account.cancelSignIn', params, { timeoutMs: 15_000 })
    },
    accountSignOut(params: AccountSignOutParams = {}) {
      return client.request('account.signOut', params, { timeoutMs: 15_000 })
    },
    discoverModels(params: ProviderDiscoverModelsParams) {
      return client.request('provider.discoverModels', params, { timeoutMs: 15_000 })
    },
    refreshProviders() {
      return client.request('runtime.refreshProviders', {}, { timeoutMs: 15_000 })
    },
    applyAuxiliary(params: RuntimeApplyAuxiliaryParams) {
      return client.request('runtime.applyAuxiliary', params)
    },
    onEvent(listener: (event: BridgeEvent, seq: number) => void) {
      return client.onEvent(listener)
    },
    onDisconnect(listener: (info: DisconnectInfo) => void) {
      return client.onDisconnect(listener)
    },
    close() {
      client.close()
    },
  }
}
