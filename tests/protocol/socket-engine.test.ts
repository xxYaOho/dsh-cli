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
  type BridgeEvent,
  type BridgeMethod,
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

test('createSocketClientEngine covers all 29 Bridge RPC methods and event dispatch over Unix Socket', async () => {
  const runDir = createPrivateSocketPath('dsh-eng-')
  const server = new NdjsonSocketServer(runDir.socketPath)
  const calledMethods: BridgeMethod[] = []

  server.onRequest(async (method, params) => {
    calledMethods.push(method)
    switch (method) {
      case 'runtime.init':
        return {
          dshVersion: '0.3.0-rc.2',
          routeSource: 'default',
          providers: [],
          permissions: [{ name: 'workspace-write' }],
          skills: [],
          mcpServers: [],
          capabilities: { autoReview: true, worktree: true, mcp: true, planMode: true, compaction: true },
        } as never
      case 'runtime.shutdown':
        return { ok: true } as never
      case 'session.create':
        return { sessionId: 's1', status: sampleStatus } as never
      case 'session.list':
        return { sessions: [{ id: 's1', title: 'Hello' }] } as never
      case 'session.resume':
        return {
          sessionId: 's1',
          status: sampleStatus,
          history: { totalTurns: 1, omittedTurns: 0, turns: [] },
        } as never
      case 'session.compact':
        return { compacted: true, summarySeq: 12, shadowedTokenCount: 500 } as never
      case 'turn.send':
        return { accepted: true } as never
      case 'turn.cancel':
        return { cancelled: true } as never
      case 'agent.send':
        return { messageId: 'm-1' } as never
      case 'agent.interrupt':
        return { accepted: true } as never
      case 'approval.respond':
        return { ok: true } as never
      case 'question.respond':
        return { ok: true } as never
      case 'config.setModel':
        return { status: sampleStatus, efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' } as never
      case 'config.previewModelEfforts':
        return { efforts: { p: { m: 'low' } } } as never
      case 'config.setEffort':
        return { status: { ...sampleStatus, effort: 'high' } } as never
      case 'config.setPermission':
        return { status: { ...sampleStatus, permission: 'auto' } } as never
      case 'config.setPlanMode':
        return { result: 'committed', status: { ...sampleStatus, planMode: true } } as never
      case 'worktree.list':
        return { isGitRepo: true, currentPath: '/tmp/proj', items: [] } as never
      case 'worktree.action':
        return { path: '/tmp/proj/.agents/worktrees/feat', branch: 'feat', status: sampleStatus } as never
      case 'mcp.status':
        return { servers: [{ name: 'demo', status: 'connected', toolCount: 2 }] } as never
      case 'credentials.describe':
        return {
          items: {
            DEEPSEEK_API_KEY: { ref: 'DEEPSEEK_API_KEY', configured: true, source: 'file', writable: true, masked: 'sk-12…89' },
          },
        } as never
      case 'credentials.set':
        return {
          info: { ref: 'DEEPSEEK_API_KEY', configured: true, source: 'file', writable: true, masked: 'sk-12…89' },
        } as never
      case 'account.state':
        return { status: 'signed-out', attempt: null, webServerReady: true } as never
      case 'account.signIn':
        return {
          status: 'signed-out',
          attempt: { id: 'att-1', phase: 'waiting-browser', authorizeUrl: 'https://example.com/auth' },
          webServerReady: true,
        } as never
      case 'account.cancelSignIn':
        return { status: 'signed-out', attempt: { id: 'att-1', phase: 'cancelled' }, webServerReady: true } as never
      case 'account.signOut':
        return { status: 'signed-out', attempt: null, webServerReady: false } as never
      case 'provider.discoverModels':
        return { models: [{ id: 'm1', name: 'Model 1' }] } as never
      case 'runtime.refreshProviders':
        return { providers: [] } as never
      case 'runtime.applyAuxiliary':
        return {
          applied: (params as { rows: Array<{ id: string }> }).rows.map((row) => row.id),
          missing: [],
        } as never
      default: {
        const exhaustive: never = method
        throw new Error(`Unexpected method: ${String(exhaustive)}`)
      }
    }
  })

  const client = new NdjsonSocketClient(runDir.socketPath)
  const engine = createSocketClientEngine(client)

  try {
    await server.listen()
    await client.connect()
    const events: BridgeEvent[] = []
    engine.onEvent((ev) => events.push(ev))

    const init = await engine.init({ timeoutMs: 5000, routeSource: 'default' })
    assert.equal(init.dshVersion, '0.3.0-rc.2')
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
