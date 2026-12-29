import fs from 'node:fs'
import path from 'node:path'
import { ProtocolError } from '../protocol/types.js'
import type {
  BridgeMethod,
  BridgeMethodMap,
  McpServerStatus,
  RuntimeInitParams,
  RuntimeInitResult,
  RuntimeShutdownResult,
} from '../protocol/types.js'
import { ModelEffortPolicy } from '../protocol/model-effort-policy.js'
import { NdjsonSocketServer } from '../protocol/ndjson.js'
import { applyAuxiliaryRows } from './auxiliary-adapter.js'
import { registerBundledSkills } from './bundled-skills.js'
import { createControlAdapter, type ControlAdapter } from './control-adapter.js'
import { getOptionalService, type DshContext, type DshLoader, type DshMcpManager } from './dsh-types.js'
import { createSessionAdapter } from './session-adapter.js'

export const name = 'dsh-cli-bridge'

export const inject = [
  'agents',
  'agentDefaultModel',
  'sessions',
  'sessionQuery',
  'workingDirectory',
  'approval',
  'userQuestions',
  'llm',
  'skills',
  'credentials',
] as const

export interface BridgeConfig {
  readonly socketPath: string
  readonly routeSource?: string
  readonly dshVersion?: string
}

export const Config = {
  '~standard': {
    version: 1 as const,
    vendor: 'dsh-cli-bridge',
    validate(value: unknown) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { issues: [{ message: 'Bridge config must be an object', path: [] }] }
      }
      const candidate = value as Record<string, unknown>
      if (typeof candidate.socketPath !== 'string' || candidate.socketPath.length === 0) {
        return { issues: [{ message: 'socketPath must be a non-empty string', path: ['socketPath'] }] }
      }
      if (candidate.routeSource !== undefined && typeof candidate.routeSource !== 'string') {
        return { issues: [{ message: 'routeSource must be a string', path: ['routeSource'] }] }
      }
      if (candidate.dshVersion !== undefined && typeof candidate.dshVersion !== 'string') {
        return { issues: [{ message: 'dshVersion must be a string', path: ['dshVersion'] }] }
      }
      return { value: value as BridgeConfig }
    },
  },
}

function findPackageVersion(start: string): string | undefined {
  let cursor: string
  try {
    cursor = fs.realpathSync(start)
  } catch {
    return undefined
  }
  const stat = fs.statSync(cursor, { throwIfNoEntry: false })
  if (stat?.isFile() === true) cursor = path.dirname(cursor)
  for (;;) {
    const packagePath = path.join(cursor, 'package.json')
    try {
      const parsed = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as { name?: unknown; version?: unknown }
      if (parsed.name === '@deepseek-ai/dsh' && typeof parsed.version === 'string') return parsed.version
    } catch {
      // Keep walking toward the filesystem root.
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) return undefined
    cursor = parent
  }
}

function resolveDshVersion(configured: string | undefined): string {
  if (configured !== undefined && configured.length > 0) return configured
  const entry = process.argv[1]
  if (entry !== undefined) {
    const detected = findPackageVersion(entry)
    if (detected !== undefined) return detected
  }
  return process.env.DSH_VERSION ?? 'unknown'
}

function optionalService<T>(ctx: DshContext, key: string): T | undefined {
  return getOptionalService<T>(ctx, key)
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted === true) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    timer.unref?.()
    function done(): void {
      signal?.removeEventListener('abort', done)
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

async function boundedRestart(manager: DshMcpManager, name: string, deadline: number): Promise<void> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return
  const restart = manager.restart(name).catch(() => undefined)
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), remaining)
  timer.unref?.()
  try {
    await Promise.race([
      restart,
      abortableDelay(remaining, timeout.signal),
    ])
  } catch {
    // Keep the bridge responsive; mcp.status will expose the latest durable state.
  } finally {
    clearTimeout(timer)
    timeout.abort()
  }
}

async function settleMcp(manager: DshMcpManager, deadline: number): Promise<void> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return
  const budget = Math.min(8_000, remaining)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), budget)
  timer.unref?.()
  try {
    await manager.whenSettled(controller.signal)
  } catch {
    // Timeout/abort is expected when the shared startup budget is exhausted.
  } finally {
    clearTimeout(timer)
  }
}

export async function apply(ctx: DshContext, config: BridgeConfig): Promise<void> {
  if (typeof config.socketPath !== 'string' || config.socketPath.length === 0) {
    throw new ProtocolError('INVALID_CONFIG', 'socketPath must be configured')
  }
  const routeSource = config.routeSource ?? 'dsh-default'
  const dshVersion = resolveDshVersion(config.dshVersion)
  const effortPolicy = new ModelEffortPolicy()
  const disposeBundledSkills = registerBundledSkills(ctx)
  const server = new NdjsonSocketServer(config.socketPath)
  const emit = (event: Parameters<NdjsonSocketServer['emitEvent']>[0]): void => {
    server.emitEvent(event)
  }

  let control: ControlAdapter | undefined
  const sessions = createSessionAdapter(ctx, {
    emit,
    buildStatus: async (agent, session) => {
      if (control === undefined) throw new ProtocolError('BRIDGE_NOT_READY', 'Control adapter is not initialized')
      return control.buildStatus(agent, session)
    },
    listSkillsFor: async (agent, cwd) => {
      if (control === undefined) return []
      return control.listSkillsFor(agent, cwd)
    },
    clearPending: (sessionId) => control?.clearPending(sessionId),
    rememberSelection: (sessionId, selection) => {
      effortPolicy.rememberSelection(sessionId, selection)
    },
    clearSessionSelection: (sessionId) => {
      effortPolicy.clearSession(sessionId)
    },
  })
  control = createControlAdapter(ctx, {
    sessions,
    emit,
    routeSource,
    dshVersion,
    effortPolicy,
  })

  const initRuntime = async (params: RuntimeInitParams): Promise<RuntimeInitResult> => {
    const requestedBudget = params.timeoutMs !== undefined && params.timeoutMs > 0 ? params.timeoutMs : 15_000
    const deadline = Date.now() + requestedBudget
    const loader = optionalService<DshLoader>(ctx, 'loader')
    await loader?.await()
    if (ctx.credentials === undefined) {
      throw new ProtocolError('CREDENTIALS_UNAVAILABLE', 'credentials service is not ready')
    }

    const mcpManager = optionalService<DshMcpManager>(ctx, 'mcpManager')
    if (mcpManager !== undefined) {
      await settleMcp(mcpManager, deadline)
      const failed = mcpManager.list().filter((entry) => entry.status?.state === 'failed')
      for (const entry of failed) await boundedRestart(mcpManager, entry.name, deadline)
      await settleMcp(mcpManager, deadline)
    }

    const catalog = await control.collectRuntimeCatalog()
    const mcpServers: McpServerStatus[] = mcpManager === undefined
      ? catalog.mcpServers
      : mcpManager.list().map((entry) => {
          const mapped: McpServerStatus = {
            name: entry.name,
            status: entry.status?.state ?? 'unknown',
          }
          if (entry.status?.toolCount !== undefined) mapped.toolCount = entry.status.toolCount
          const error = entry.status?.lastError ?? entry.status?.reason
          if (error !== undefined) mapped.lastError = error
          return mapped
        })
    return {
      ...catalog,
      routeSource: params.routeSource ?? catalog.routeSource,
      mcpServers,
      capabilities: {
        ...catalog.capabilities,
        mcp: mcpManager !== undefined,
      },
    }
  }

  server.onRequest(async <M extends BridgeMethod>(
    method: M,
    params: BridgeMethodMap[M]['params'],
  ): Promise<BridgeMethodMap[M]['result']> => {
    switch (method) {
      case 'runtime.init':
        return await initRuntime(params as RuntimeInitParams) as BridgeMethodMap[M]['result']
      case 'runtime.shutdown': {
        const result: RuntimeShutdownResult = { ok: true }
        setImmediate(() => process.kill(process.pid, 'SIGTERM'))
        return result as BridgeMethodMap[M]['result']
      }
      case 'session.create':
        return await sessions.create(params as BridgeMethodMap['session.create']['params']) as BridgeMethodMap[M]['result']
      case 'session.list':
        return await sessions.list() as BridgeMethodMap[M]['result']
      case 'session.resume':
        return await sessions.resume(params as BridgeMethodMap['session.resume']['params']) as BridgeMethodMap[M]['result']
      case 'session.compact':
        return await sessions.compact(params as BridgeMethodMap['session.compact']['params']) as BridgeMethodMap[M]['result']
      case 'turn.send':
        return await sessions.send(params as BridgeMethodMap['turn.send']['params']) as BridgeMethodMap[M]['result']
      case 'turn.cancel':
        return await sessions.cancel(params as BridgeMethodMap['turn.cancel']['params']) as BridgeMethodMap[M]['result']
      case 'agent.send':
        return await sessions.agentSend(params as BridgeMethodMap['agent.send']['params']) as BridgeMethodMap[M]['result']
      case 'agent.interrupt':
        return await sessions.agentInterrupt(params as BridgeMethodMap['agent.interrupt']['params']) as BridgeMethodMap[M]['result']
      case 'approval.respond': {
        const input = params as BridgeMethodMap['approval.respond']['params']
        return await control.respondApproval(input.requestId, input.outcome) as BridgeMethodMap[M]['result']
      }
      case 'question.respond': {
        const input = params as BridgeMethodMap['question.respond']['params']
        return await control.respondQuestion(input.requestId, input.answer) as BridgeMethodMap[M]['result']
      }
      case 'config.setModel':
        return await control.setModel(params as BridgeMethodMap['config.setModel']['params']) as BridgeMethodMap[M]['result']
      case 'config.previewModelEfforts':
        return control.previewModelEfforts(
          params as BridgeMethodMap['config.previewModelEfforts']['params'],
        ) as BridgeMethodMap[M]['result']
      case 'config.setEffort':
        return await control.setEffort(params as BridgeMethodMap['config.setEffort']['params']) as BridgeMethodMap[M]['result']
      case 'config.setPermission':
        return await control.setPermission(params as BridgeMethodMap['config.setPermission']['params']) as BridgeMethodMap[M]['result']
      case 'config.setPlanMode':
        return await control.setPlanMode(params as BridgeMethodMap['config.setPlanMode']['params']) as BridgeMethodMap[M]['result']
      case 'worktree.list':
        return await control.listWorktrees(params as BridgeMethodMap['worktree.list']['params']) as BridgeMethodMap[M]['result']
      case 'worktree.action':
        return await control.runWorktreeAction(params as BridgeMethodMap['worktree.action']['params']) as BridgeMethodMap[M]['result']
      case 'mcp.status':
        return await control.mcpStatus(params as BridgeMethodMap['mcp.status']['params']) as BridgeMethodMap[M]['result']
      case 'credentials.describe':
        return await control.describeCredentials(params as BridgeMethodMap['credentials.describe']['params']) as BridgeMethodMap[M]['result']
      case 'credentials.set':
        return await control.setCredential(params as BridgeMethodMap['credentials.set']['params']) as BridgeMethodMap[M]['result']
      case 'account.state':
        return await control.accountState(params as BridgeMethodMap['account.state']['params']) as BridgeMethodMap[M]['result']
      case 'account.signIn':
        return await control.accountSignIn(params as BridgeMethodMap['account.signIn']['params']) as BridgeMethodMap[M]['result']
      case 'account.cancelSignIn':
        return await control.accountCancelSignIn(params as BridgeMethodMap['account.cancelSignIn']['params']) as BridgeMethodMap[M]['result']
      case 'account.signOut':
        return await control.accountSignOut(params as BridgeMethodMap['account.signOut']['params']) as BridgeMethodMap[M]['result']
      case 'provider.discoverModels':
        return await control.discoverModels(params as BridgeMethodMap['provider.discoverModels']['params']) as BridgeMethodMap[M]['result']
      case 'runtime.refreshProviders':
        return await control.refreshProviders() as BridgeMethodMap[M]['result']
      case 'runtime.applyAuxiliary':
        return await applyAuxiliaryRows(
          ctx,
          params as BridgeMethodMap['runtime.applyAuxiliary']['params'],
        ) as BridgeMethodMap[M]['result']
      default: {
        const unreachable: never = method
        throw new ProtocolError('UNKNOWN_METHOD', `Unknown method ${String(unreachable)}`)
      }
    }
  })

  let closed = false
  const cleanup = async (): Promise<void> => {
    if (closed) return
    closed = true
    disposeBundledSkills()
    control.dispose()
    await sessions.dispose()
    await server.close()
  }
  ctx.effect?.(() => cleanup)
  await server.listen()
}
