import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  NdjsonSocketClient,
  NdjsonSocketServer,
  createPrivateSocketPath,
} from '../../dist/protocol/ndjson.js'
import { createSocketClientEngine } from '../../dist/protocol/socket-engine.js'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import {
  BRIDGE_METHODS,
  CLIENT_RPC_SPECS,
  ProtocolError,
  type BridgeEvent,
  type BridgeHandlerMap,
  type BridgeMethod,
  type BridgeMethodMap,
  type RuntimeInitResult,
  type StatusSnapshot,
} from '../../dist/protocol/types.js'

const sampleStatus: StatusSnapshot = {
  provider: 'deepseek-official',
  model: 'deepseek-chat',
  effort: 'medium',
  routeSource: 'default',
  permission: 'workspace-write',
  planMode: false,
  cwd: '/tmp/proj',
  branch: 'main',
}

const initResult: RuntimeInitResult = {
  dshVersion: '0.4.0-rc.1',
  routeSource: 'default',
  providers: [],
  permissions: [{ name: 'workspace-write' }],
  skills: [],
  mcpServers: [],
  capabilities: { autoReview: true, worktree: true, mcp: true, planMode: true, compaction: true },
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function createBaseHandlers(calledMethods: BridgeMethod[] = []): BridgeHandlerMap {
  const record = <M extends BridgeMethod>(
    method: M,
    handler: (
      params: BridgeMethodMap[M]['params'],
    ) => Promise<BridgeMethodMap[M]['result']> | BridgeMethodMap[M]['result'],
  ) => (params: BridgeMethodMap[M]['params']): Promise<BridgeMethodMap[M]['result']> | BridgeMethodMap[M]['result'] => {
    calledMethods.push(method)
    return handler(params)
  }

  return {
    'runtime.init': record('runtime.init', () => initResult),
    'runtime.shutdown': record('runtime.shutdown', () => ({ ok: true })),
    'session.create': record('session.create', () => ({ sessionId: 's1', status: sampleStatus })),
    'session.list': record('session.list', () => ({ sessions: [{ id: 's1', title: 'Hello' }] })),
    'session.resume': record('session.resume', () => ({
      sessionId: 's1',
      status: sampleStatus,
      history: { totalTurns: 1, omittedTurns: 0, turns: [] },
    })),
    'session.compact': record('session.compact', () => ({ compacted: true, summarySeq: 12, shadowedTokenCount: 500 })),
    'turn.send': record('turn.send', () => ({ accepted: true, messageId: 'm-1' })),
    'turn.cancel': record('turn.cancel', () => ({ cancelled: true })),
    'agent.send': record('agent.send', () => ({ messageId: 'm-1' })),
    'agent.interrupt': record('agent.interrupt', () => ({ accepted: true })),
    'approval.respond': record('approval.respond', () => ({ ok: true })),
    'question.respond': record('question.respond', () => ({ ok: true })),
    'config.setModel': record('config.setModel', () => ({
      status: sampleStatus,
      efforts: [{ id: 'low', name: 'Low' }],
      defaultEffort: 'low',
    })),
    'config.previewModelEfforts': record('config.previewModelEfforts', () => ({ efforts: { p: { m: 'low' } } })),
    'config.setEffort': record('config.setEffort', () => ({ status: { ...sampleStatus, effort: 'high' } })),
    'config.setPermission': record('config.setPermission', () => ({ status: { ...sampleStatus, permission: 'auto' } })),
    'config.setPlanMode': record('config.setPlanMode', () => ({
      result: 'committed',
      status: { ...sampleStatus, planMode: true },
    })),
    'worktree.list': record('worktree.list', () => ({ isGitRepo: true, currentPath: '/tmp/proj', items: [] })),
    'worktree.action': record('worktree.action', () => ({
      path: '/tmp/proj/.agents/worktrees/feat',
      branch: 'feat',
      status: sampleStatus,
    })),
    'mcp.status': record('mcp.status', () => ({ servers: [{ name: 'demo', status: 'connected', toolCount: 2 }] })),
    'credentials.describe': record('credentials.describe', () => ({
      items: {
        DEEPSEEK_API_KEY: {
          ref: 'DEEPSEEK_API_KEY',
          configured: true,
          source: 'file',
          writable: true,
          masked: 'sk-12…89',
        },
      },
    })),
    'credentials.set': record('credentials.set', () => ({
      info: {
        ref: 'DEEPSEEK_API_KEY',
        configured: true,
        source: 'file',
        writable: true,
        masked: 'sk-12…89',
      },
    })),
    'account.state': record('account.state', () => ({ status: 'signed-out', attempt: null, webServerReady: true })),
    'account.signIn': record('account.signIn', () => ({
      status: 'signed-out',
      attempt: { id: 'att-1', phase: 'waiting-browser', authorizeUrl: 'https://example.com/auth' },
      webServerReady: true,
    })),
    'account.cancelSignIn': record('account.cancelSignIn', () => ({
      status: 'signed-out',
      attempt: { id: 'att-1', phase: 'cancelled' },
      webServerReady: true,
    })),
    'account.signOut': record('account.signOut', () => ({
      status: 'signed-out',
      attempt: null,
      webServerReady: false,
    })),
    'provider.discoverModels': record('provider.discoverModels', () => ({
      models: [{ id: 'm1', name: 'Model 1' }],
    })),
    'runtime.refreshProviders': record('runtime.refreshProviders', () => ({ providers: [] })),
    'runtime.applyAuxiliary': record('runtime.applyAuxiliary', (params) => ({
      applied: params.rows.map((row) => row.id),
      missing: [],
    })),
  }
}

test('createSocketClientEngine covers all 29 Bridge RPC methods and event dispatch over Unix Socket', async () => {
  const runDir = createPrivateSocketPath('dsh-eng-')
  const server = new NdjsonSocketServer(runDir.socketPath)
  const calledMethods: BridgeMethod[] = []

  server.onRequestMap(createBaseHandlers(calledMethods))

  const client = new NdjsonSocketClient(runDir.socketPath)
  const engine = createSocketClientEngine(client)

  try {
    await server.listen()
    await client.connect()
    const events: BridgeEvent[] = []
    engine.onEvent((ev) => events.push(ev))

    const init = await engine.init({ timeoutMs: 5000, routeSource: 'default' })
    assert.equal(init.dshVersion, '0.4.0-rc.1')
    const created = await engine.createSession({ cwd: '/tmp/proj' })
    assert.equal(created.sessionId, 's1')
    assert.equal(created.status.model, 'deepseek-chat')
    assert.equal((await engine.listSessions()).sessions.length, 1)
    assert.equal((await engine.resumeSession({ sessionId: 's1' })).sessionId, 's1')
    assert.equal((await engine.compactSession({ sessionId: 's1' })).compacted, true)
    assert.equal((await engine.sendTurn({ sessionId: 's1', text: 'hi', files: [], mode: 'followup' })).accepted, true)
    assert.equal((await engine.cancelTurn({ sessionId: 's1' })).cancelled, true)
    assert.equal((await engine.respondApproval({ requestId: 'a1', outcome: 'allowed-once' })).ok, true)
    assert.equal(
      (await engine.respondQuestion({ requestId: 'q1', answer: { answers: [{ id: '1', selected: ['Yes'] }] } })).ok,
      true,
    )
    assert.equal((await engine.setModel({ sessionId: 's1', provider: 'p', model: 'm' })).efforts.length, 1)
    assert.deepEqual(
      (await engine.previewModelEfforts({
        sessionId: 's1',
        targets: [{ provider: 'p', model: 'm', supported: ['low', 'high'] }],
      })).efforts,
      { p: { m: 'low' } },
    )
    assert.equal((await engine.setEffort({ sessionId: 's1', effort: 'high' })).status.effort, 'high')
    assert.equal((await engine.setPermission({ sessionId: 's1', preset: 'auto' })).status.permission, 'auto')
    assert.equal((await engine.setPlanMode({ sessionId: 's1', active: true })).result, 'committed')
    assert.deepEqual(
      await engine.agentSend({ sessionId: 's1', agentSessionId: 'c1', text: 'hi', delivery: 'steer' }),
      { messageId: 'm-1' },
    )
    assert.deepEqual(await engine.agentInterrupt({ sessionId: 's1', agentSessionId: 'c1' }), { accepted: true })
    assert.equal((await engine.listWorktrees({ sessionId: 's1' })).isGitRepo, true)
    assert.equal((await engine.runWorktreeAction({ sessionId: 's1', action: 'create', name: 'feat' })).branch, 'feat')
    assert.equal((await engine.getMcpStatus()).servers[0]?.status, 'connected')
    assert.equal((await engine.describeCredentials({ refs: ['DEEPSEEK_API_KEY'] })).items.DEEPSEEK_API_KEY?.configured, true)
    assert.equal((await engine.setCredential({ ref: 'DEEPSEEK_API_KEY', value: 'sk-1234567890' })).info.source, 'file')
    assert.equal((await engine.accountState({ includeDetails: true, locale: 'zh' })).status, 'signed-out')
    assert.equal((await engine.accountSignIn({ locale: 'en' })).attempt?.id, 'att-1')
    assert.equal((await engine.accountCancelSignIn({ attemptId: 'att-1' })).attempt?.phase, 'cancelled')
    assert.equal((await engine.accountSignOut({ locale: 'zh' })).status, 'signed-out')
    assert.equal((await engine.discoverModels({ api: 'openai-completions', baseURL: 'https://api.example.com/v1' })).models[0]?.id, 'm1')
    assert.deepEqual((await engine.refreshProviders()).providers, [])
    const auxApplied = await engine.applyAuxiliary({
      rows: [{ id: 'auxiliary-model-session-title', config: { model: 'primary' } }],
    })
    assert.deepEqual(auxApplied, { applied: ['auxiliary-model-session-title'], missing: [] })
    assert.equal((await engine.shutdown()).ok, true)

    assert.deepEqual([...calledMethods].sort(), [...BRIDGE_METHODS].sort())
    const specWires = Object.values(CLIENT_RPC_SPECS).map((spec) => spec.wire)
    assert.equal(Object.keys(CLIENT_RPC_SPECS).length, 29)
    assert.deepEqual([...specWires].sort(), [...BRIDGE_METHODS].sort())

    server.emitEvent({ kind: 'status.updated', status: sampleStatus })
    server.emitEvent({ kind: 'account.updated', state: { status: 'signed-out', attempt: null, webServerReady: true } })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(events.length, 2)
    assert.equal(events[0]?.kind, 'status.updated')
    assert.equal(events[1]?.kind, 'account.updated')
  } finally {
    engine.close()
    await server.close()
    fs.rmSync(runDir.dir, { recursive: true, force: true })
  }
})

test('socket engine applies runtime.init timeoutMs + 2000ms grace and falls back to client default timeout', async () => {
  const runDir = createPrivateSocketPath('dsh-rpc-t-')
  const server = new NdjsonSocketServer(runDir.socketPath)
  const handlers: BridgeHandlerMap = {
    ...createBaseHandlers(),
    'runtime.init': async (params) => {
      await delay(200)
      return { ...initResult, routeSource: params.routeSource ?? initResult.routeSource }
    },
  }
  server.onRequestMap(handlers)
  const client = new NdjsonSocketClient(runDir.socketPath, { defaultTimeoutMs: 80 })
  const engine = createSocketClientEngine(client)

  try {
    await server.listen()
    await client.connect()
    const init = await engine.init({ timeoutMs: 50, routeSource: 'grace' })
    assert.equal(init.routeSource, 'grace')
    await assert.rejects(
      () => engine.init({ routeSource: 'default-timeout' }),
      (err: unknown) =>
        err instanceof ProtocolError &&
        err.code === 'REQUEST_TIMEOUT' &&
        /timed out after 80ms/.test(err.message),
    )
  } finally {
    engine.close()
    await server.close()
    fs.rmSync(runDir.dir, { recursive: true, force: true })
  }
})

test('MockEngine.applyAuxiliary echoes applied rows and appliedConfigs', async () => {
  const engine = new MockEngine()
  const rows = [
    { id: 'auxiliary-model-session-title', config: { model: { provider: 'p', model: 'm' } } },
    { id: 'auxiliary-model-timeline-report', config: { model: 'primary' as const } },
  ]
  assert.deepEqual(await engine.applyAuxiliary({ rows }), {
    applied: rows.map((row) => row.id),
    missing: [],
    appliedConfigs: Object.fromEntries(rows.map((row) => [row.id, row.config])),
  })
  engine.close()
})
