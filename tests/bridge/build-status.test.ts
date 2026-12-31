import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DEFAULT_GIT_STATUS_CACHE_TTL_MS } from '../../dist/bridge/catalog-adapter.js'
import { createControlAdapter } from '../../dist/bridge/control-adapter.js'
import { createSessionAdapter } from '../../dist/bridge/session-adapter.js'
import type { BridgeEvent, StatusSnapshot } from '../../dist/protocol/types.js'
import type { DshAgent, DshContext, DshSession } from '../../dist/bridge/dsh-types.js'

const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

interface GitFixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly plain: string
  readonly logPath: string
  withShim<T>(fn: () => Promise<T>): Promise<T>
  clearLog(): void
  spawns(): string[]
  cleanup(): void
}

function createGitFixture(): GitFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-build-status-'))
  const repo = path.join(root, 'repo')
  const worktree = path.join(root, 'wt')
  const plain = path.join(root, 'plain')
  const shimDir = path.join(root, 'shim')
  const logPath = path.join(root, 'git.log')
  fs.mkdirSync(repo)
  fs.mkdirSync(plain)
  fs.mkdirSync(shimDir)
  const git = (args: string[], cwd = repo): void => {
    execFileSync(REAL_GIT, args, { cwd, stdio: 'pipe' })
  }
  git(['init', '-q', '-b', 'main'])
  git(['config', 'user.name', 'dsc-test'])
  git(['config', 'user.email', 'dsc-test@example.invalid'])
  fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n')
  git(['add', '-A'])
  git(['commit', '-q', '-m', 'fixture'])
  git(['worktree', 'add', '-q', '-b', 'feat', worktree])
  const shimPath = path.join(shimDir, 'git')
  fs.writeFileSync(
    shimPath,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellQuote(logPath)}\nexec ${shellQuote(REAL_GIT)} "$@"\n`,
    { mode: 0o755 },
  )
  fs.chmodSync(shimPath, 0o755)
  return {
    root,
    repo,
    worktree,
    plain,
    logPath,
    async withShim<T>(fn: () => Promise<T>): Promise<T> {
      const previous = process.env.PATH
      process.env.PATH = `${shimDir}${path.delimiter}${previous ?? ''}`
      try {
        return await fn()
      } finally {
        if (previous === undefined) delete process.env.PATH
        else process.env.PATH = previous
      }
    },
    clearLog() {
      fs.writeFileSync(logPath, '')
    },
    spawns() {
      if (!fs.existsSync(logPath)) return []
      return fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line !== '')
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

interface HarnessOptions {
  readonly initialCwd: string
  readonly services?: Record<string, unknown>
  readonly statusGitCacheTtlMs?: number
}

function createControlHarness(options: HarnessOptions) {
  const events: BridgeEvent[] = []
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  let cwd = options.initialCwd
  const session: DshSession = { id: 's1' }
  const selection = { provider: 'p', model: 'm' }
  const agent = {
    id: 's1',
    ctx: {},
    session,
    status: 'idle',
    model: {
      current: () => selection,
      select: () => {},
    },
    followup: () => {},
    steer: () => {},
    cancel: () => {},
    whenIdle: async () => {},
  } as unknown as DshAgent
  const active = { sessionId: 's1', session, agent }
  const services = new Map<string, unknown>(Object.entries(options.services ?? {}))
  const ctx = {
    on(event: string, listener: (...args: unknown[]) => void) {
      let set = listeners.get(event)
      if (set === undefined) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
      }
    },
    get: (name: string) => services.get(name),
    agentDefaultModel: { currentSelection: () => undefined },
    workingDirectory: {
      get: () => cwd,
      ensure: async () => cwd,
      set: async (_agent: DshAgent, next: string) => {
        cwd = next
      },
    },
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (provider: string, model: string) => ({ provider, id: model, name: model }),
    },
    skills: { list: async () => [] },
    credentials: {},
  } as unknown as DshContext
  const sessions = {
    active: () => active,
    requireActive: (sessionId: string) => {
      if (sessionId !== active.sessionId) throw new Error('session inactive')
      return active
    },
    getCacheHitPercent: () => undefined,
  } as never
  const control = createControlAdapter(ctx, {
    sessions,
    emit: (event) => events.push(event),
    routeSource: 'test',
    dshVersion: '0.4.0',
    ...(options.statusGitCacheTtlMs === undefined ? {} : { statusGitCacheTtlMs: options.statusGitCacheTtlMs }),
  })
  return {
    control,
    agent,
    session,
    events,
    setCwd(next: string) {
      cwd = next
    },
    emitSessionEvent(sessionId: string, event: unknown) {
      for (const listener of listeners.get('session/event') ?? []) listener({ id: sessionId }, event)
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('buildStatus spawns exactly one git rev-parse probe and reports the main branch', async () => {
  const fixture = createGitFixture()
  try {
    await fixture.withShim(async () => {
      const h = createControlHarness({ initialCwd: fixture.repo })
      fixture.clearLog()
      try {
        const status = await h.control.buildStatus(h.agent, h.session)
        const calls = fixture.spawns()
        assert.equal(calls.length, 1)
        assert.match(
          calls[0] ?? '',
          /-C .*rev-parse --abbrev-ref HEAD --show-toplevel --git-dir --git-common-dir$/,
        )
        assert.equal(status.cwd, fixture.repo)
        assert.equal(status.branch, 'main')
        assert.equal(status.worktreePath, undefined)
      } finally {
        h.control.dispose()
      }
    })
  } finally {
    fixture.cleanup()
  }
})

test('buildStatus single-flights concurrent probes and reuses the 2s cache across step events', async () => {
  const fixture = createGitFixture()
  try {
    await fixture.withShim(async () => {
      assert.equal(DEFAULT_GIT_STATUS_CACHE_TTL_MS, 2_000)
      const h = createControlHarness({ initialCwd: fixture.repo })
      fixture.clearLog()
      try {
        const statuses = await Promise.all([
          h.control.buildStatus(h.agent, h.session),
          h.control.buildStatus(h.agent, h.session),
          h.control.buildStatus(h.agent, h.session),
        ])
        assert.deepEqual(statuses.map((status) => status.branch), ['main', 'main', 'main'])
        assert.equal(fixture.spawns().length, 1, 'concurrent probes share one git spawn')

        await h.control.buildStatus(h.agent, h.session)
        await h.control.buildStatus(h.agent, h.session)
        assert.equal(fixture.spawns().length, 1, 'consecutive probes inside TTL spawn no extra git')

        h.emitSessionEvent('s1', { type: 'step/start', data: { turn: 1, step: 1 } })
        h.emitSessionEvent('s1', { type: 'step/end', data: { turn: 1, step: 1 } })
        await waitFor(() => h.events.filter((event) => event.kind === 'status.updated').length >= 1)
        assert.equal(fixture.spawns().length, 1, 'step/start + step/end within TTL spawn no extra git')
      } finally {
        h.control.dispose()
      }
    })
  } finally {
    fixture.cleanup()
  }
})

test('buildStatus refreshes on fresh:true, cwd changes, linked worktrees, detached HEAD, and non-git dirs', async () => {
  const fixture = createGitFixture()
  try {
    await fixture.withShim(async () => {
      const h = createControlHarness({ initialCwd: fixture.repo })
      fixture.clearLog()
      try {
        await h.control.buildStatus(h.agent, h.session)
        assert.equal(fixture.spawns().length, 1)

        await h.control.buildStatus(h.agent, h.session, { fresh: true })
        assert.equal(fixture.spawns().length, 2, 'fresh:true forces an immediate re-probe')

        h.setCwd(fixture.worktree)
        const worktreeStatus = await h.control.buildStatus(h.agent, h.session)
        assert.equal(fixture.spawns().length, 3, 'a different cwd probes immediately')
        assert.equal(worktreeStatus.branch, 'feat')
        assert.equal(worktreeStatus.worktreePath, fs.realpathSync(fixture.worktree))

        await h.control.buildStatus(h.agent, h.session)
        assert.equal(fixture.spawns().length, 3, 'the new cwd is cached')

        execFileSync(REAL_GIT, ['checkout', '-q', '--detach'], { cwd: fixture.worktree, stdio: 'pipe' })
        const detached = await h.control.buildStatus(h.agent, h.session, { fresh: true })
        assert.equal(detached.branch, undefined, 'detached HEAD degrades branch safely')
        assert.equal(detached.worktreePath, fs.realpathSync(fixture.worktree), 'linked worktree detection still works')

        h.setCwd(fixture.plain)
        const plain = await h.control.buildStatus(h.agent, h.session)
        assert.equal(plain.cwd, fixture.plain)
        assert.equal(plain.branch, undefined)
        assert.equal(plain.worktreePath, undefined)
      } finally {
        h.control.dispose()
      }
    })
  } finally {
    fixture.cleanup()
  }
})

test('buildStatus cache expires after its TTL', async () => {
  const fixture = createGitFixture()
  try {
    await fixture.withShim(async () => {
      const h = createControlHarness({ initialCwd: fixture.repo, statusGitCacheTtlMs: 40 })
      fixture.clearLog()
      try {
        await h.control.buildStatus(h.agent, h.session)
        await h.control.buildStatus(h.agent, h.session)
        assert.equal(fixture.spawns().length, 1)
        await new Promise((resolve) => setTimeout(resolve, 80))
        await h.control.buildStatus(h.agent, h.session)
        assert.equal(fixture.spawns().length, 2, 'expired cache re-probes immediately')
      } finally {
        h.control.dispose()
      }
    })
  } finally {
    fixture.cleanup()
  }
})

test('worktree.action forces a fresh buildStatus probe and emits refreshed status', async () => {
  const fixture = createGitFixture()
  try {
    await fixture.withShim(async () => {
      const actions: unknown[] = []
      const worktrees = {
        async create(_agent: DshAgent, request: unknown) {
          actions.push(request)
          return { path: fixture.repo, branch: 'main' }
        },
        async enter() {
          return { path: fixture.repo, branch: 'main' }
        },
        async exit() {
          return { path: fixture.repo, branch: 'main' }
        },
      }
      const h = createControlHarness({
        initialCwd: fixture.repo,
        services: { worktrees },
      })
      fixture.clearLog()
      try {
        await h.control.buildStatus(h.agent, h.session)
        assert.equal(fixture.spawns().length, 1)

        const result = await h.control.runWorktreeAction({
          sessionId: 's1',
          action: 'create',
          name: 'feature-x',
        })
        assert.equal(fixture.spawns().length, 2, 'worktree.action refreshes instead of reusing cache')
        assert.equal(result.branch, 'main')
        assert.equal(result.status.branch, 'main')
        assert.deepEqual(actions, [{ name: 'feature-x' }])
        assert.ok(h.events.some((event) => event.kind === 'status.updated'))

        await h.control.buildStatus(h.agent, h.session)
        assert.equal(fixture.spawns().length, 2, 'the forced refresh updates the cache')
      } finally {
        h.control.dispose()
      }
    })
  } finally {
    fixture.cleanup()
  }
})

test('session.create and session.resume request fresh status probes', async () => {
  const buildStatusCalls: Array<{ fresh?: boolean } | undefined> = []
  let nextId = 0
  const makeAgent = (sessionId: string): DshAgent => {
    const session: DshSession = { id: sessionId }
    return {
      id: sessionId,
      ctx: {},
      session,
      status: 'idle',
      model: {
        current: () => ({ provider: 'p', model: 'm' }),
        select: () => {},
      },
      followup: () => {},
      steer: () => {},
      cancel: () => {},
      whenIdle: async () => {},
    } as unknown as DshAgent
  }
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    agents: {
      create: async (params: { sessionId: string }) => ({ agent: makeAgent(params.sessionId), dispose: async () => {} }),
      resume: async (params: { resumeSessionId: string }) => ({
        agent: makeAgent(params.resumeSessionId),
        dispose: async () => {},
      }),
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    sessionQuery: {
      listSessions: async () => [],
      readSession: async () => ({ events: [] }),
    },
    workingDirectory: { get: () => '/tmp', ensure: async () => '/tmp', set: async () => {} },
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => { throw new Error('unused') } },
    skills: { list: async () => [] },
    credentials: {},
  } as unknown as DshContext
  const baseStatus = (): StatusSnapshot => ({
    provider: 'p',
    model: 'm',
    routeSource: 'test',
    permission: 'workspace-write',
    planMode: false,
    cwd: '/tmp',
  })
  const adapter = createSessionAdapter(ctx, {
    emit: () => {},
    buildStatus: async (_agent, _session, options) => {
      buildStatusCalls.push(options)
      return baseStatus()
    },
  })
  try {
    const created = await adapter.create({ cwd: '/tmp' })
    assert.deepEqual(buildStatusCalls.at(-1), { fresh: true })
    await adapter.resume({ sessionId: created.sessionId })
    assert.deepEqual(buildStatusCalls.at(-1), { fresh: true })
    await adapter.resume({ sessionId: `resumed-${++nextId}` })
    assert.deepEqual(buildStatusCalls.at(-1), { fresh: true })
  } finally {
    await adapter.dispose()
  }
})

test('buildStatus populates context breakdown, projected tokens, compaction threshold, usage, and rhythm from sessionProjections', async () => {
  const fixture = createGitFixture()
  try {
    const compactionConfig = { thresholdRatio: 0.75 }
    const sessionProjections = {
      getProjections: (_session: DshSession, ids: readonly string[]) => {
        assert.deepEqual(ids, ['contextPressure', 'contextBreakdown', 'tokenUsage', 'sessionStats'])
        return {
          values: {
            contextPressure: {
              contextWindow: 128_000,
              pressureTokens: 96_000,
              projectedTokens: 32_000,
            },
            contextBreakdown: {
              systemTokens: 5_000,
              toolsTokens: 10_000,
              messageTokens: 20_000,
            },
            tokenUsage: {
              uncachedInputTokens: 12_000,
              cacheReadTokens: 88_000,
              cacheWriteTokens: 4_000,
              outputTokens: 6_000,
            },
            sessionStats: {
              turns: 4,
              steps: 9,
              llmMs: 14_000,
              toolMs: 6_000,
              ttftMs: 5_400,
              ttftSteps: 9,
              decodeMs: 10_000,
              decodeTokens: 500,
            },
          },
        }
      },
    }
    const services = new Map<string, unknown>([
      ['sessionProjections', sessionProjections],
      ['compaction', { config: compactionConfig }],
    ])
    const session: DshSession = { id: 's-proj' }
    const selection = { provider: 'deepseek', model: 'deepseek-flash' }
    const agent = {
      id: 's-proj',
      ctx: {},
      session,
      status: 'idle',
      model: { current: () => selection, select: () => {} },
      followup: () => {},
      steer: () => {},
      cancel: () => {},
      whenIdle: async () => {},
    } as unknown as DshAgent
    const ctx = {
      on: () => () => {},
      get: (name: string) => services.get(name),
      agentDefaultModel: { currentSelection: () => undefined },
      workingDirectory: { get: () => fixture.plain, ensure: async () => fixture.plain, set: async () => {} },
      llm: {
        listProviders: () => [],
        listModels: async () => [],
        resolveModelInfo: async (provider: string, model: string) => ({ provider, id: model, name: model }),
      },
      skills: { list: async () => [] },
      credentials: {},
    } as unknown as DshContext
    const control = createControlAdapter(ctx, {
      sessions: {
        active: () => ({ sessionId: 's-proj', session, agent }),
        requireActive: () => ({ sessionId: 's-proj', session, agent }),
        getCacheHitPercent: () => 84.6,
        getTelemetry: () => ({
          compactionCount: 2,
          toolSchemaSplit: { builtinToolsTokens: 600, mcpToolsTokens: 400 },
          skillTokens: { catalogTokens: 800, loadedTokens: 1_200 },
        }),
      } as never,
      emit: () => {},
      routeSource: 'test',
      dshVersion: '0.4.0',
    })
    try {
      const status = await control.buildStatus(agent, session, { fresh: true })
      assert.equal(status.contextWindow, 128_000)
      assert.equal(status.contextTokens, 96_000)
      assert.equal(status.projectedContextTokens, 32_000)
      assert.equal(status.contextPercent, 25, 'contextPercent uses projectedTokens when available')
      assert.equal(status.compactThresholdRatio, 0.75)
      assert.equal(status.compactionCount, 2)
      assert.deepEqual(status.contextBreakdown, {
        systemTokens: 4_200,
        builtinToolsTokens: 6_000,
        mcpToolsTokens: 4_000,
        skillsTokens: 2_000,
        messageTokens: 18_800,
      })
      assert.deepEqual(status.tokenUsage, {
        uncachedInputTokens: 12_000,
        cacheReadTokens: 88_000,
        cacheWriteTokens: 4_000,
        outputTokens: 6_000,
      })
      assert.deepEqual(status.sessionRhythm, {
        turns: 4,
        steps: 9,
        llmMs: 14_000,
        toolMs: 6_000,
        ttftMs: 5_400,
        ttftSteps: 9,
        decodeMs: 10_000,
        decodeTokens: 500,
      })

      // Without compaction service, compactThresholdRatio stays undefined.
      services.delete('compaction')
      const noCompact = await control.buildStatus(agent, session, { fresh: true })
      assert.equal(noCompact.compactThresholdRatio, undefined)
    } finally {
      control.dispose()
    }
  } finally {
    fixture.cleanup()
  }
})
