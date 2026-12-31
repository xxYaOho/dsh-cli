import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { ModelEffortPolicy } from '../protocol/model-effort-policy.js'
import {
  resolveBuiltinModeCopy,
  resolveBuiltinModeEntry,
  resolveBuiltinModeMetadata,
} from '../protocol/mode-metadata.js'
import { ProtocolError } from '../protocol/types.js'
import type {
  AgentModeEntry,
  BridgeEvent,
  ConfigPreviewModelEffortsParams,
  ConfigPreviewModelEffortsResult,
  ConfigSetEffortParams,
  ConfigSetEffortResult,
  ConfigSetModelParams,
  ConfigSetModelResult,
  ConfigSetPermissionParams,
  ConfigSetPermissionResult,
  ConfigSetPlanModeParams,
  ConfigSetPlanModeResult,
  ContextBreakdownSnapshot,
  CredentialDescribeItem,
  CredentialsDescribeParams,
  CredentialsDescribeResult,
  CredentialsSetParams,
  CredentialsSetResult,
  DiscoveredModelEntry,
  McpServerStatus,
  McpStatusParams,
  McpStatusResult,
  PermissionCatalogEntry,
  ProviderCatalogEntry,
  ProviderDiscoverModelsParams,
  ProviderDiscoverModelsResult,
  ProviderModelEntry,
  RuntimeCapabilities,
  RuntimeInitResult,
  RuntimeRefreshProvidersResult,
  SessionRhythmSnapshot,
  SkillCatalogEntry,
  StatusSnapshot,
  TokenUsageSnapshot,
} from '../protocol/types.js'
import type { ModelInputModality } from '../protocol/shared-types.js'
import { mapBridgeError, mapMcpServers, record, type BuildStatusOptions } from './bridge-utils.js'
import type {
  DshAgent,
  DshAgentPresets,
  DshCompaction,
  DshContext,
  DshLlmProviderInfo,
  DshLlmResolvedModelInfo,
  DshMcpManager,
  DshPermissionPresets,
  DshPlanMode,
  DshSession,
  DshSessionEvent,
  DshSessionProjections,
  DshTokenMeter,
  DshWorktrees,
} from './dsh-types.js'
import { getOptionalService } from './dsh-types.js'
import type { SessionAdapter } from './session-adapter.js'

const execFileAsync = promisify(execFile)

export const DEFAULT_GIT_STATUS_CACHE_TTL_MS = 2_000

interface GitStatusMetadata {
  readonly branch?: string
  readonly worktreePath?: string
}

interface GitCacheEntry {
  readonly value: GitStatusMetadata | undefined
  readonly expiresAt: number
}

function parseGitStatusOutput(cwd: string, stdout: string): GitStatusMetadata | undefined {
  const lines = stdout.split(/\r?\n/)
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (lines.length < 4) return undefined
  const branchOutput = lines[0]?.trim() ?? ''
  const topLevel = lines[1]?.trim() ?? ''
  const gitDir = lines[2]?.trim() ?? ''
  const gitCommonDir = lines[3]?.trim() ?? ''
  if (topLevel === '' || gitDir === '' || gitCommonDir === '') return undefined
  const linkedWorktree = path.resolve(cwd, gitDir) !== path.resolve(cwd, gitCommonDir)
  return {
    ...(branchOutput === '' || branchOutput === 'HEAD' ? {} : { branch: branchOutput }),
    ...(linkedWorktree ? { worktreePath: topLevel } : {}),
  }
}

async function probeGitStatus(cwd: string): Promise<GitStatusMetadata | undefined> {
  try {
    const result = await execFileAsync('git', [
      '-C',
      cwd,
      'rev-parse',
      '--abbrev-ref',
      'HEAD',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
    ], {
      encoding: 'utf8',
      timeout: 3_000,
      maxBuffer: 1024 * 1024,
    })
    return parseGitStatusOutput(cwd, result.stdout)
  } catch {
    return undefined
  }
}

function mapModel(model: DshLlmResolvedModelInfo): ProviderModelEntry {
  const entry: ProviderModelEntry = { id: model.id, name: model.name || model.id }
  if (model.description !== undefined) entry.description = model.description
  if (model.context?.contextWindow !== undefined) entry.contextWindow = model.context.contextWindow
  if (model.inputModalities !== undefined) {
    const modalities = model.inputModalities.filter(
      (modality): modality is ModelInputModality => modality === 'text' || modality === 'image',
    )
    entry.inputModalities = modalities
  }
  if (model.reasoning !== undefined) {
    const reasoning: NonNullable<ProviderModelEntry['reasoning']> = {
      efforts: model.reasoning.efforts.map((effort) => ({
        id: effort.id,
        name: effort.name || effort.id,
        ...(effort.description === undefined ? {} : { description: effort.description }),
      })),
    }
    if (model.reasoning.defaultEffort !== undefined) reasoning.defaultEffort = model.reasoning.defaultEffort
    entry.reasoning = reasoning
  }
  return entry
}

export interface CatalogAdapterDeps {
  readonly sessions: SessionAdapter
  readonly emit: (event: BridgeEvent) => void
  readonly routeSource: string
  readonly dshVersion: string
  readonly providerCatalogTimeoutMs?: number
  readonly effortPolicy?: ModelEffortPolicy
  /** Override the per-cwd git metadata cache TTL; defaults to 2 seconds. */
  readonly statusGitCacheTtlMs?: number
}

export interface CatalogAdapter {
  collectRuntimeCatalog(): Promise<RuntimeInitResult>
  listSkillsFor(agent?: DshAgent, cwd?: string): Promise<SkillCatalogEntry[]>
  buildStatus(agent: DshAgent, session: DshSession, options?: BuildStatusOptions): Promise<StatusSnapshot>
  setModel(params: ConfigSetModelParams): Promise<ConfigSetModelResult>
  previewModelEfforts(params: ConfigPreviewModelEffortsParams): ConfigPreviewModelEffortsResult
  setEffort(params: ConfigSetEffortParams): Promise<ConfigSetEffortResult>
  setPermission(params: ConfigSetPermissionParams): Promise<ConfigSetPermissionResult>
  setPlanMode(params: ConfigSetPlanModeParams): Promise<ConfigSetPlanModeResult>
  mcpStatus(params: McpStatusParams): Promise<McpStatusResult>
  describeCredentials(params: CredentialsDescribeParams): Promise<CredentialsDescribeResult>
  setCredential(params: CredentialsSetParams): Promise<CredentialsSetResult>
  discoverModels(params: ProviderDiscoverModelsParams): Promise<ProviderDiscoverModelsResult>
  refreshProviders(): Promise<RuntimeRefreshProvidersResult>
  dispose(): void
}

export function createCatalogAdapter(ctx: DshContext, deps: CatalogAdapterDeps): CatalogAdapter {
  const disposers: Array<() => void> = []
  const effortPolicy = deps.effortPolicy ?? new ModelEffortPolicy()
  const gitCache = new Map<string, GitCacheEntry>()
  const gitInFlight = new Map<string, Promise<GitStatusMetadata | undefined>>()
  const gitCacheTtlMs = deps.statusGitCacheTtlMs ?? DEFAULT_GIT_STATUS_CACHE_TTL_MS
  let statusEmitSeq = 0

  const permissionService = (): DshPermissionPresets | undefined => getOptionalService<DshPermissionPresets>(ctx, 'permissionPresets')
  const mcpService = (): DshMcpManager | undefined => getOptionalService<DshMcpManager>(ctx, 'mcpManager')
  const agentPresetsService = (): DshAgentPresets | undefined => getOptionalService<DshAgentPresets>(ctx, 'agentPresets')
  const planServiceFor = (agent?: DshAgent): DshPlanMode | undefined =>
    (agent !== undefined ? agentPresetsService()?.serviceFor<DshPlanMode>(agent, 'planMode') : undefined)
    ?? getOptionalService<DshPlanMode>(ctx, 'planMode')
  const tokenService = (): DshTokenMeter | undefined => getOptionalService<DshTokenMeter>(ctx, 'tokenMeter')
  const compactionServiceFor = (agent?: DshAgent): DshCompaction | undefined =>
    (agent !== undefined ? agentPresetsService()?.serviceFor<DshCompaction>(agent, 'compaction') : undefined)
    ?? getOptionalService<DshCompaction>(ctx, 'compaction')
  const worktreeService = (): DshWorktrees | undefined => getOptionalService<DshWorktrees>(ctx, 'worktrees')

  const standardModeEntry = (): AgentModeEntry => {
    const entry = resolveBuiltinModeEntry('standard', 'zh')
    if (entry === undefined) throw new Error('Missing built-in standard mode metadata')
    return entry
  }

  const modes = async (): Promise<AgentModeEntry[]> => {
    const presets = agentPresetsService()
    if (presets === undefined) {
      return [standardModeEntry()]
    }
    try {
      const listed = await presets.list()
      const items: AgentModeEntry[] = []
      for (const preset of listed) {
        if (preset.id === 'cordis' || preset.broken !== undefined) continue
        const meta = resolveBuiltinModeMetadata(preset.id)
        const copy = resolveBuiltinModeCopy(preset.id, 'zh')
        const description = copy?.description ?? preset.description
        items.push({
          id: preset.id,
          name: copy?.name ?? preset.name ?? preset.id,
          ...(description ? { description } : {}),
          supportsPlan: meta?.supportsPlan ?? false,
        })
      }
      return items.length > 0 ? items : [standardModeEntry()]
    } catch {
      return [standardModeEntry()]
    }
  }

  const permissions = (): PermissionCatalogEntry[] => permissionService()?.catalog().options.map((option) => ({
    name: option.value,
    ...(option.name === undefined ? {} : { label: option.name }),
    ...(option.description === undefined ? {} : { description: option.description }),
  })) ?? []

  const listSkillsFor = async (agent?: DshAgent, cwd?: string): Promise<SkillCatalogEntry[]> => {
    try {
      const resolvedCwd = cwd
        ?? (agent !== undefined ? ctx.workingDirectory.get(agent.session) : undefined)
        ?? process.cwd()
      const entries = await ctx.skills.list({
        cwd: resolvedCwd,
        ...(agent !== undefined ? { scope: agent } : {}),
      })
      return entries
        .filter((entry) => entry.invocation?.userInvocable !== false)
        .map((entry) => ({ name: entry.name, description: entry.description ?? '' }))
    } catch {
      return []
    }
  }

  const mcpServers = (): McpServerStatus[] => mapMcpServers(mcpService()?.list() ?? [])

  const capabilities = (): RuntimeCapabilities => ({
    autoReview: permissionService()?.catalog().options.some((option) => option.value === 'auto') ?? false,
    worktree: worktreeService() !== undefined,
    mcp: mcpService() !== undefined,
    planMode: planServiceFor(deps.sessions.active()?.agent) !== undefined || agentPresetsService() !== undefined,
    compaction: compactionServiceFor(deps.sessions.active()?.agent) !== undefined || agentPresetsService() !== undefined,
  })

  const readGitStatus = (cwd: string, fresh: boolean): Promise<GitStatusMetadata | undefined> => {
    if (fresh) {
      gitCache.delete(cwd)
      gitInFlight.delete(cwd)
    }
    const cached = gitCache.get(cwd)
    if (cached !== undefined) {
      if (Date.now() < cached.expiresAt) return Promise.resolve(cached.value)
      gitCache.delete(cwd)
    }
    const existing = gitInFlight.get(cwd)
    if (existing !== undefined) return existing
    const promise = probeGitStatus(cwd).then((value) => {
      if (gitInFlight.get(cwd) === promise) {
        gitInFlight.delete(cwd)
        gitCache.set(cwd, { value, expiresAt: Date.now() + gitCacheTtlMs })
      }
      return value
    }).catch(() => {
      if (gitInFlight.get(cwd) === promise) gitInFlight.delete(cwd)
      return undefined
    })
    gitInFlight.set(cwd, promise)
    return promise
  }

  const buildStatus = async (
    agent: DshAgent,
    session: DshSession,
    options?: BuildStatusOptions,
  ): Promise<StatusSnapshot> => {
    const selection = agent.model.current() ?? ctx.agentDefaultModel.currentSelection()
    if (selection === undefined) {
      throw new ProtocolError('NO_MODEL_SELECTED', 'The active session has no model selection')
    }
    const cwd = ctx.workingDirectory.get(session) ?? await ctx.workingDirectory.ensure(agent)
    const gitInfo = await readGitStatus(cwd, options?.fresh === true)
    const branch = gitInfo?.branch
    const worktreePath = gitInfo?.worktreePath
    const presets = agentPresetsService()
    const mode = presets?.composedPreset(agent.ctx) ?? presets?.presetForSession(session) ?? undefined
    const plan = planServiceFor(agent)?.get(agent)
    const telemetry = deps.sessions.getTelemetry?.(session)

    let projValues: Record<string, unknown> | undefined
    try {
      const projections = getOptionalService<DshSessionProjections>(ctx, 'sessionProjections')
      projValues = projections?.getProjections?.(session, [
        'contextPressure',
        'contextBreakdown',
        'tokenUsage',
        'sessionStats',
      ])?.values
    } catch {
      projValues = undefined
    }

    const projPressure = record(projValues?.contextPressure)
    const meterPressure = tokenService()?.contextPressure(session)
    const finiteNonNeg = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined

    const contextWindow = finiteNonNeg(projPressure?.contextWindow) ?? finiteNonNeg(meterPressure?.contextWindow)
    const contextTokens = finiteNonNeg(projPressure?.pressureTokens) ?? finiteNonNeg(meterPressure?.pressureTokens)
    const projectedContextTokens = finiteNonNeg(projPressure?.projectedTokens)
    const effectiveTokens = projectedContextTokens ?? contextTokens
    const contextPercent = contextWindow !== undefined && contextWindow > 0 && effectiveTokens !== undefined
      ? effectiveTokens / contextWindow * 100
      : undefined

    const compaction = compactionServiceFor(agent)
    const rawThreshold = finiteNonNeg(compaction?.config?.thresholdRatio)
    const compactThresholdRatio = compaction !== undefined
      ? (rawThreshold !== undefined && rawThreshold > 0 && rawThreshold < 1 ? rawThreshold : 0.8)
      : undefined

    const projBreakdown = record(projValues?.contextBreakdown)
    let contextBreakdown: ContextBreakdownSnapshot | undefined
    if (projBreakdown !== undefined) {
      const rawSystem = finiteNonNeg(projBreakdown.systemTokens) ?? 0
      const rawTools = finiteNonNeg(projBreakdown.toolsTokens) ?? 0
      const rawMessages = finiteNonNeg(projBreakdown.messageTokens) ?? 0
      if (rawSystem + rawTools + rawMessages > 0) {
        let builtinToolsTokens = rawTools
        let mcpToolsTokens = 0
        const split = telemetry?.toolSchemaSplit
        if (split !== undefined && split.builtinToolsTokens + split.mcpToolsTokens > 0) {
          const splitSum = split.builtinToolsTokens + split.mcpToolsTokens
          mcpToolsTokens = Math.round((split.mcpToolsTokens / splitSum) * rawTools)
          builtinToolsTokens = Math.max(0, rawTools - mcpToolsTokens)
        }
        const catalogSkills = Math.min(rawSystem, telemetry?.skillTokens.catalogTokens ?? 0)
        const loadedSkills = Math.min(rawMessages, telemetry?.skillTokens.loadedTokens ?? 0)
        contextBreakdown = {
          systemTokens: Math.max(0, rawSystem - catalogSkills),
          builtinToolsTokens,
          mcpToolsTokens,
          skillsTokens: catalogSkills + loadedSkills,
          messageTokens: Math.max(0, rawMessages - loadedSkills),
        }
      }
    }

    const projUsage = record(projValues?.tokenUsage)
    let tokenUsage: TokenUsageSnapshot | undefined
    if (projUsage !== undefined) {
      const uncachedInputTokens = finiteNonNeg(projUsage.uncachedInputTokens) ?? 0
      const cacheReadTokens = finiteNonNeg(projUsage.cacheReadTokens) ?? 0
      const cacheWriteTokens = finiteNonNeg(projUsage.cacheWriteTokens) ?? 0
      const outputTokens = finiteNonNeg(projUsage.outputTokens) ?? 0
      if (uncachedInputTokens + cacheReadTokens + cacheWriteTokens + outputTokens > 0) {
        tokenUsage = { uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }
      }
    }
    tokenUsage ??= telemetry?.tokenUsage

    const projStats = record(projValues?.sessionStats)
    let sessionRhythm: SessionRhythmSnapshot | undefined
    if (projStats !== undefined) {
      const turns = finiteNonNeg(projStats.turns) ?? 0
      const steps = finiteNonNeg(projStats.steps) ?? 0
      if (turns > 0 || steps > 0) {
        sessionRhythm = {
          turns,
          steps,
          llmMs: finiteNonNeg(projStats.llmMs) ?? 0,
          toolMs: finiteNonNeg(projStats.toolMs) ?? 0,
          ttftMs: finiteNonNeg(projStats.ttftMs) ?? 0,
          ttftSteps: finiteNonNeg(projStats.ttftSteps) ?? 0,
          decodeMs: finiteNonNeg(projStats.decodeMs) ?? 0,
          decodeTokens: finiteNonNeg(projStats.decodeTokens) ?? 0,
        }
      }
    }
    sessionRhythm ??= telemetry?.sessionRhythm

    const compactionCount = telemetry !== undefined && telemetry.compactionCount > 0
      ? telemetry.compactionCount
      : undefined
    const cacheHitPercent = deps.sessions.getCacheHitPercent?.(session)
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort }),
      routeSource: deps.routeSource,
      permission: permissionService()?.current(session) ?? 'unknown',
      ...(mode === undefined ? {} : { mode }),
      planMode: plan?.active ?? false,
      ...(plan?.pending === undefined ? {} : { planPending: plan.pending }),
      cwd,
      ...(branch === undefined || branch === '' || branch === 'HEAD' ? {} : { branch }),
      ...(worktreePath === undefined ? {} : { worktreePath }),
      ...(contextTokens === undefined ? {} : { contextTokens }),
      ...(projectedContextTokens === undefined ? {} : { projectedContextTokens }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(contextPercent === undefined ? {} : { contextPercent }),
      ...(compactThresholdRatio === undefined ? {} : { compactThresholdRatio }),
      ...(compactionCount === undefined ? {} : { compactionCount }),
      ...(contextBreakdown === undefined ? {} : { contextBreakdown }),
      ...(tokenUsage === undefined ? {} : { tokenUsage }),
      ...(sessionRhythm === undefined ? {} : { sessionRhythm }),
      ...(cacheHitPercent === undefined ? {} : { cacheHitPercent }),
    }
  }

  const collectProvidersCatalog = async (): Promise<ProviderCatalogEntry[]> => {
    const timeoutMs = deps.providerCatalogTimeoutMs ?? 10_000
    const deadline = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        deadline.abort()
        reject(new Error(`Provider catalog refresh timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
    })
    const collectOne = async (provider: DshLlmProviderInfo): Promise<ProviderCatalogEntry> => {
      const catalog: ProviderCatalogEntry = {
        id: provider.id,
        ...(provider.name === undefined ? {} : { displayName: provider.name }),
        models: [],
      }
      try {
        const models = await Promise.race([ctx.llm.listModels(provider.id), timeoutPromise])
        const entries = await Promise.all(models.map(async (model) => {
          try {
            const resolved = await Promise.race([
              ctx.llm.resolveModelInfo(provider.id, model.id, deadline.signal),
              timeoutPromise,
            ])
            return mapModel(resolved)
          } catch (error) {
            if (deadline.signal.aborted) throw error
            return { id: model.id, name: model.name || model.id } satisfies ProviderModelEntry
          }
        }))
        catalog.models = entries
      } catch (error) {
        catalog.error = error instanceof Error ? error.message : String(error)
      }
      return catalog
    }
    try {
      return await Promise.all(ctx.llm.listProviders().map(collectOne))
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      deadline.abort()
    }
  }

  const discoverModels = async (params: ProviderDiscoverModelsParams): Promise<ProviderDiscoverModelsResult> => {
    if (typeof ctx.llm?.discoverModels !== 'function') {
      throw new ProtocolError('MODEL_DISCOVERY_FAILED', 'Model discovery is not available in llm service')
    }
    const apiKey = typeof params.apiKey === 'string' && params.apiKey !== '' ? params.apiKey : undefined
    try {
      const discovered = await ctx.llm.discoverModels('llm-pi-ai', {
        api: params.api,
        baseURL: params.baseURL,
        ...(apiKey === undefined ? {} : { apiKey: params.apiKey }),
        ...(params.provider === undefined ? {} : { provider: params.provider }),
      }, AbortSignal.timeout(12_000))
      const models: DiscoveredModelEntry[] = discovered.map((model) => {
        const entry: DiscoveredModelEntry = { id: model.id }
        if (model.name !== undefined) entry.name = model.name
        if (model.contextWindow !== undefined) entry.contextWindow = model.contextWindow
        if (model.maxTokens !== undefined) entry.maxTokens = model.maxTokens
        if (model.inputModalities !== undefined) {
          entry.inputModalities = model.inputModalities.filter(
            (modality): modality is ModelInputModality => modality === 'text' || modality === 'image',
          )
        }
        return entry
      })
      return { models }
    } catch (error) {
      throw mapBridgeError(error, 'MODEL_DISCOVERY_FAILED', {
        ...(apiKey === undefined ? {} : { redactSecrets: [apiKey] }),
      })
    }
  }

  const refreshProviders = async (): Promise<RuntimeRefreshProvidersResult> => ({
    providers: await collectProvidersCatalog(),
  })

  const setModel = async (params: ConfigSetModelParams): Promise<ConfigSetModelResult> => {
    try {
      const active = deps.sessions.requireActive(params.sessionId)
      const resolved = await ctx.llm.resolveModelInfo(params.provider, params.model, AbortSignal.timeout(5_000))
      const current = active.agent.model.current()
      if (current !== undefined) {
        effortPolicy.rememberSelection(params.sessionId, {
          provider: current.provider,
          model: current.model,
          ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
        })
      }
      const reasoning = resolved.reasoning
      const supported = reasoning?.efforts.map((effort) => effort.id) ?? []
      let reasoningEffort: string | undefined
      if (reasoning !== undefined) {
        reasoningEffort = effortPolicy.resolveSelection({
          sessionId: params.sessionId,
          ...(current === undefined
            ? {}
            : {
                current: {
                  provider: current.provider,
                  model: current.model,
                  ...(current.reasoningEffort === undefined ? {} : { effort: current.reasoningEffort }),
                },
              }),
          target: { provider: params.provider, model: params.model },
          supported,
        })
      }
      active.agent.model.select({
        provider: params.provider,
        model: params.model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      })
      effortPolicy.rememberSelection(params.sessionId, {
        provider: params.provider,
        model: params.model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      })
      return {
        status: await buildStatus(active.agent, active.session),
        efforts: reasoning?.efforts.map((effort) => ({
          id: effort.id,
          name: effort.name || effort.id,
          ...(effort.description === undefined ? {} : { description: effort.description }),
        })) ?? [],
        ...(reasoning?.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }),
      }
    } catch (error) {
      throw mapBridgeError(error, 'SET_MODEL_FAILED')
    }
  }

  const previewModelEfforts = (params: ConfigPreviewModelEffortsParams): ConfigPreviewModelEffortsResult => {
    const active = deps.sessions.requireActive(params.sessionId)
    if (!Array.isArray(params.targets)) {
      throw new ProtocolError('INVALID_ARG', 'targets must be an array')
    }
    const current = active.agent.model.current()
    const currentSelection = current === undefined
      ? undefined
      : {
          provider: current.provider,
          model: current.model,
          ...(current.reasoningEffort === undefined ? {} : { effort: current.reasoningEffort }),
        }
    const efforts: ConfigPreviewModelEffortsResult['efforts'] = {}
    for (const target of params.targets) {
      if (
        typeof target?.provider !== 'string' || target.provider.length === 0 ||
        typeof target?.model !== 'string' || target.model.length === 0 ||
        !Array.isArray(target?.supported) ||
        !target.supported.every((level) => typeof level === 'string')
      ) {
        throw new ProtocolError('INVALID_ARG', 'targets entries must have provider, model, and supported string levels')
      }
      const resolved = effortPolicy.resolveSelection({
        sessionId: params.sessionId,
        ...(currentSelection === undefined ? {} : { current: currentSelection }),
        target: { provider: target.provider, model: target.model },
        supported: target.supported,
      })
      if (resolved === undefined) continue
      const providerEfforts = efforts[target.provider] ?? (efforts[target.provider] = {})
      providerEfforts[target.model] = resolved
    }
    return { efforts }
  }

  const setEffort = async (params: ConfigSetEffortParams): Promise<ConfigSetEffortResult> => {
    try {
      const active = deps.sessions.requireActive(params.sessionId)
      const current = active.agent.model.current()
      if (current === undefined) throw new ProtocolError('NO_MODEL_SELECTED', 'The active session has no model selection')
      const resolved = await ctx.llm.resolveModelInfo(current.provider, current.model, AbortSignal.timeout(5_000))
      if (!resolved.reasoning?.efforts.some((effort) => effort.id === params.effort)) {
        throw new ProtocolError('INVALID_EFFORT', `Effort ${params.effort} is not supported by ${current.provider}/${current.model}`)
      }
      active.agent.model.select({ provider: current.provider, model: current.model, reasoningEffort: params.effort })
      effortPolicy.rememberExplicit(params.sessionId, current.provider, current.model, params.effort)
      return { status: await buildStatus(active.agent, active.session) }
    } catch (error) {
      throw mapBridgeError(error, 'SET_EFFORT_FAILED')
    }
  }

  const setPermission = async (params: ConfigSetPermissionParams): Promise<ConfigSetPermissionResult> => {
    try {
      const active = deps.sessions.requireActive(params.sessionId)
      const permissionPresets = permissionService()
      if (permissionPresets === undefined) {
        throw new ProtocolError('PERMISSION_UNAVAILABLE', 'permissionPresets service is not available')
      }
      permissionPresets.set(active.session, params.preset)
      return { status: await buildStatus(active.agent, active.session) }
    } catch (error) {
      throw mapBridgeError(error, 'SET_PERMISSION_FAILED')
    }
  }

  const setPlanMode = async (params: ConfigSetPlanModeParams): Promise<ConfigSetPlanModeResult> => {
    try {
      const active = deps.sessions.requireActive(params.sessionId)
      const planMode = planServiceFor(active.agent)
      if (planMode === undefined) throw new ProtocolError('PLAN_MODE_UNAVAILABLE', 'planMode service is not available')
      const result = planMode.set(active.agent, params.active)
      const status = await buildStatus(active.agent, active.session)
      deps.emit({ kind: 'status.updated', status })
      return { result, status }
    } catch (error) {
      throw mapBridgeError(error, 'SET_PLAN_MODE_FAILED')
    }
  }

  const mcpStatus = async (params: McpStatusParams): Promise<McpStatusResult> => {
    try {
      if (params.restart !== undefined) {
        const mcpManager = mcpService()
        if (mcpManager === undefined) throw new ProtocolError('MCP_UNAVAILABLE', 'mcpManager service is not available')
        await mcpManager.restart(params.restart)
        try {
          await mcpManager.whenSettled(AbortSignal.timeout(8_000))
        } catch {
          // A timed-out status read still returns every server's latest known state.
        }
      }
      return { servers: mcpServers() }
    } catch (error) {
      throw mapBridgeError(error, 'MCP_STATUS_FAILED')
    }
  }

  const describeCredentials = async (params: CredentialsDescribeParams): Promise<CredentialsDescribeResult> => {
    try {
      const creds = ctx.credentials
      if (creds === undefined || typeof creds.describe !== 'function') {
        throw new ProtocolError('CREDENTIALS_UNAVAILABLE', 'credentials.describe is not available')
      }
      const items: Record<string, CredentialDescribeItem> = {}
      const refPattern = /^[A-Za-z_][A-Za-z0-9_]*$/
      for (const rawRef of params.refs) {
        const ref = rawRef.trim()
        if (!refPattern.test(ref)) {
          throw new ProtocolError('INVALID_CREDENTIAL_REF', `Invalid credential reference "${rawRef}"`)
        }
        const info = await creds.describe(ref)
        items[ref] = {
          ref,
          configured: Boolean(info.configured),
          writable: Boolean(info.writable),
          ...(info.source !== undefined ? { source: info.source } : {}),
          ...(info.masked !== undefined ? { masked: info.masked } : {}),
        }
      }
      return { items }
    } catch (error) {
      throw mapBridgeError(error, 'CREDENTIALS_DESCRIBE_FAILED')
    }
  }

  const setCredential = async (params: CredentialsSetParams): Promise<CredentialsSetResult> => {
    const rawSecret = typeof params.value === 'string' && params.value !== '' ? params.value : undefined
    const trimmedSecret = typeof params.value === 'string' && params.value.trim().length > 0
      ? params.value.trim()
      : undefined
    const redactSecrets = [rawSecret, trimmedSecret].filter(
      (value, index, list): value is string => value !== undefined && list.indexOf(value) === index,
    )
    try {
      const creds = ctx.credentials
      const ref = params.ref.trim()
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) {
        throw new ProtocolError('INVALID_CREDENTIAL_REF', `Invalid credential reference "${params.ref}"`)
      }
      if (creds === undefined || typeof creds.describe !== 'function') {
        throw new ProtocolError('CREDENTIALS_UNAVAILABLE', 'credentials service is not available')
      }
      if (params.value === null) {
        if (typeof creds.unset !== 'function') {
          throw new ProtocolError('CREDENTIALS_UNAVAILABLE', 'credentials.unset is not available')
        }
        await creds.unset(ref)
      } else {
        if (trimmedSecret === undefined) {
          throw new ProtocolError('INVALID_CREDENTIAL_VALUE', 'Credential value must be non-empty (pass null to unset)')
        }
        if (typeof creds.set !== 'function') {
          throw new ProtocolError('CREDENTIALS_UNAVAILABLE', 'credentials.set is not available')
        }
        await creds.set(ref, trimmedSecret)
      }
      const info = await creds.describe(ref)
      return {
        info: {
          ref,
          configured: Boolean(info.configured),
          writable: Boolean(info.writable),
          ...(info.source !== undefined ? { source: info.source } : {}),
          ...(info.masked !== undefined ? { masked: info.masked } : {}),
        },
      }
    } catch (error) {
      throw mapBridgeError(error, 'CREDENTIALS_SET_FAILED', {
        ...(redactSecrets.length === 0 ? {} : { redactSecrets }),
      })
    }
  }

  const collectRuntimeCatalog = async (): Promise<RuntimeInitResult> => {
    const providers = await collectProvidersCatalog()
    return {
      dshVersion: deps.dshVersion,
      routeSource: deps.routeSource,
      providers,
      permissions: permissions(),
      modes: await modes(),
      skills: await listSkillsFor(),
      mcpServers: mcpServers(),
      capabilities: capabilities(),
    }
  }

  disposers.push(ctx.on('session/event', (session: DshSession, event: DshSessionEvent) => {
    const active = deps.sessions.active()
    if (active === undefined || active.sessionId !== session.id) return
    if (event.type !== 'plan/mode' && event.type !== 'step/start' && event.type !== 'step/end') return
    if (event.type === 'plan/mode' && planServiceFor(active.agent) === undefined) return
    const seq = ++statusEmitSeq
    void buildStatus(active.agent, active.session)
      .then((status) => {
        if (seq === statusEmitSeq && deps.sessions.active()?.sessionId === session.id) {
          deps.emit({ kind: 'status.updated', status })
        }
      })
      .catch(() => undefined)
  }))

  disposers.push(ctx.on('mcp-manager/status', () => {
    deps.emit({ kind: 'mcp.updated', servers: mcpServers() })
  }))

  return {
    collectRuntimeCatalog,
    listSkillsFor,
    buildStatus,
    setModel,
    previewModelEfforts,
    setEffort,
    setPermission,
    setPlanMode,
    mcpStatus,
    describeCredentials,
    setCredential,
    discoverModels,
    refreshProviders,
    dispose() {
      for (const dispose of disposers.splice(0)) dispose()
    },
  }
}
