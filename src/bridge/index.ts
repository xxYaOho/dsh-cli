import fs from 'node:fs'
import path from 'node:path'
import { ProtocolError } from '../protocol/types.js'
import type {
  BridgeHandlerMap,
  RuntimeInitParams,
  RuntimeInitResult,
} from '../protocol/types.js'
import { ModelEffortPolicy } from '../protocol/model-effort-policy.js'
import { NdjsonSocketServer } from '../protocol/ndjson.js'
import { applyAuxiliaryRows } from './auxiliary-adapter.js'
import { abortableDelay, mapMcpServers } from './bridge-utils.js'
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
  const requireControl = (): ControlAdapter => {
    if (control === undefined) throw new ProtocolError('BRIDGE_NOT_READY', 'Control adapter is not initialized')
    return control
  }
  const sessions = createSessionAdapter(ctx, {
    emit,
    buildStatus: async (agent, session, options) => {
      return requireControl().buildStatus(agent, session, options)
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

    const catalog = await requireControl().collectRuntimeCatalog()
    const mcpServers = mcpManager === undefined
      ? catalog.mcpServers
      : mapMcpServers(mcpManager.list())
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

  const handlers: BridgeHandlerMap = {
    'runtime.init': (params) => initRuntime(params),
    'runtime.shutdown': () => {
      setImmediate(() => process.kill(process.pid, 'SIGTERM'))
      return { ok: true }
    },
    'session.create': (params) => sessions.create(params),
    'session.list': () => sessions.list(),
    'session.resume': (params) => sessions.resume(params),
    'session.compact': (params) => sessions.compact(params),
    'turn.send': (params) => sessions.send(params),
    'turn.cancel': (params) => sessions.cancel(params),
    'agent.send': (params) => sessions.agentSend(params),
    'agent.interrupt': (params) => sessions.agentInterrupt(params),
    'approval.respond': (params) => requireControl().respondApproval(params.requestId, params.outcome),
    'question.respond': (params) => requireControl().respondQuestion(params.requestId, params.answer),
    'config.setModel': (params) => requireControl().setModel(params),
    'config.previewModelEfforts': (params) => requireControl().previewModelEfforts(params),
    'config.setEffort': (params) => requireControl().setEffort(params),
    'config.setPermission': (params) => requireControl().setPermission(params),
    'config.setPlanMode': (params) => requireControl().setPlanMode(params),
    'worktree.list': (params) => requireControl().listWorktrees(params),
    'worktree.action': (params) => requireControl().runWorktreeAction(params),
    'mcp.status': (params) => requireControl().mcpStatus(params),
    'credentials.describe': (params) => requireControl().describeCredentials(params),
    'credentials.set': (params) => requireControl().setCredential(params),
    'account.state': (params) => requireControl().accountState(params),
    'account.signIn': (params) => requireControl().accountSignIn(params),
    'account.cancelSignIn': (params) => requireControl().accountCancelSignIn(params),
    'account.signOut': (params) => requireControl().accountSignOut(params),
    'provider.discoverModels': (params) => requireControl().discoverModels(params),
    'runtime.refreshProviders': () => requireControl().refreshProviders(),
    'runtime.applyAuxiliary': (params) => applyAuxiliaryRows(ctx, params),
  }
  server.onRequestMap(handlers)

  let closed = false
  const cleanup = async (): Promise<void> => {
    if (closed) return
    closed = true
    disposeBundledSkills()
    control?.dispose()
    await sessions.dispose()
    await server.close()
  }
  ctx.effect?.(() => cleanup)
  await server.listen()
}
