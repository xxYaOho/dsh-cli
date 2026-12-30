/**
 * Generates temporary 0600 JSON --patch overlay and optional 0600 ephemeral credentials file.
 * - Zero plaintext secrets ever touch disk.
 * - Injects MCP servers via `@deepseek-ai/dsh-mcp-manager/server` rows so DSH global/profile
 *   `mcp-manager.servers` entries remain completely intact (DSH native > project/user files).
 * - Injects persisted and CLI providers via `@deepseek-ai/dsh-llm-pi-ai/provider` rows so
 *   DSH global/profile providers remain completely intact.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { AuxiliaryRowConfig, PiAiThinkingLevel } from '../protocol/shared-types.js'
import type {
  LaunchConfig,
  McpServerSpec,
  SettingsModelEntry,
  SettingsProviderConfig,
} from '../protocol/config-types.js'
import { mergeAuxiliaryRowsIntoPatchDocument } from './auxiliary-config.js'
import { modalitiesForMultimodal } from './multimodal.js'

export interface BuildRuntimePatchOptions {
  runDir: string
  socketPath: string
  bridgeModulePath: string
  config: LaunchConfig
  mcpServers: Record<string, McpServerSpec>
  enableAutoReview?: boolean
  enableWorktree?: boolean
  enableWebServer?: boolean
}

export interface BuiltRuntimePatch {
  patchPath: string
  ephemeralCredentialsPath: string | null
  patchDocument: unknown[]
}

function buildReasoningEffortsMap(
  levels: PiAiThinkingLevel[] | Record<string, string | null> | false,
): Record<string, string | null> | false {
  if (levels === false) return false
  if (Array.isArray(levels)) {
    const map: Record<string, string | null> = {}
    for (const level of levels) {
      map[level] = level === 'off' ? null : level
    }
    return map
  }
  const map: Record<string, string | null> = {}
  for (const [k, v] of Object.entries(levels)) {
    map[k] = k === 'off' || v === null ? null : v
  }
  return map
}

function sanitizeRowIdSegment(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || 'entry'
}

function compileSettingsModel(
  entry: string | SettingsModelEntry,
  fallbackContextWindow?: number,
  fallbackMaxTokens?: number,
): Record<string, unknown> {
  if (typeof entry === 'string') {
    return {
      id: entry,
      name: entry,
      ...(fallbackContextWindow !== undefined ? { contextWindow: fallbackContextWindow } : {}),
      ...(fallbackMaxTokens !== undefined ? { maxTokens: fallbackMaxTokens } : {}),
    }
  }
  const compiled: Record<string, unknown> = {
    id: entry.id,
    name: entry.name ?? entry.id,
  }
  if (entry.contextWindow !== undefined) compiled.contextWindow = entry.contextWindow
  else if (fallbackContextWindow !== undefined) compiled.contextWindow = fallbackContextWindow
  if (entry.maxTokens !== undefined) compiled.maxTokens = entry.maxTokens
  else if (fallbackMaxTokens !== undefined) compiled.maxTokens = fallbackMaxTokens
  if (entry.reasoningEfforts !== undefined) {
    compiled.reasoningEfforts = buildReasoningEffortsMap(entry.reasoningEfforts)
  }
  if (entry.multimodal !== undefined) compiled.input = modalitiesForMultimodal(entry.multimodal)
  else if (entry.input !== undefined) compiled.input = entry.input
  if (entry.compat !== undefined) compiled.compat = entry.compat
  return compiled
}

function compilePersistedProviderRow(
  providerId: string,
  spec: SettingsProviderConfig,
): Record<string, unknown> {
  const rowConfig: Record<string, unknown> = {
    provider: providerId,
  }
  if (spec.displayName !== undefined) rowConfig.displayName = spec.displayName
  if (spec.apiKeyEnv !== undefined) rowConfig.apiKeyEnv = spec.apiKeyEnv
  if (spec.api !== undefined) rowConfig.api = spec.api
  if (spec.baseURL !== undefined) rowConfig.baseURL = spec.baseURL
  if (spec.models !== undefined && spec.models.length > 0) {
    rowConfig.models = spec.models.map((m) =>
      compileSettingsModel(m, spec.defaultContextWindow, spec.defaultMaxTokens),
    )
  }
  if (spec.defaultContextWindow !== undefined) rowConfig.defaultContextWindow = spec.defaultContextWindow
  if (spec.defaultMaxTokens !== undefined) rowConfig.defaultMaxTokens = spec.defaultMaxTokens
  if (spec.multimodal !== undefined) rowConfig.defaultInput = modalitiesForMultimodal(spec.multimodal)
  else if (spec.defaultInput !== undefined) rowConfig.defaultInput = spec.defaultInput
  if (spec.reasoning !== undefined) rowConfig.reasoning = spec.reasoning
  if (spec.compat !== undefined) rowConfig.compat = spec.compat

  return {
    id: `dsh-cli-provider-${sanitizeRowIdSegment(providerId)}`,
    name: '@deepseek-ai/dsh-llm-pi-ai/provider',
    config: rowConfig,
  }
}

function compileMcpServerRow(serverName: string, spec: McpServerSpec, idx: number): Record<string, unknown> {
  const { enabled, ...entryWithoutEnabled } = spec
  const row: Record<string, unknown> = {
    id: `dsh-cli-mcp-${sanitizeRowIdSegment(serverName)}-${idx}`,
    name: '@deepseek-ai/dsh-mcp-manager/server',
    config: {
      serverName,
      ...entryWithoutEnabled,
    },
  }
  if (enabled === false) {
    row.disabled = true
  }
  return row
}

export function buildRuntimePatch(options: BuildRuntimePatchOptions): BuiltRuntimePatch {
  const { runDir, socketPath, bridgeModulePath, config, mcpServers } = options
  const enableAutoReview = options.enableAutoReview ?? true
  const enableWorktree = options.enableWorktree ?? true
  const enableWebServer = options.enableWebServer ?? false

  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(runDir, 0o700)

  const patchDocument: unknown[] = [
    { id: 'sdk-jsonrpc-server', disabled: true },
    { id: 'preset-cordis', disabled: true },
    { id: 'llm-deepseek', disabled: true },
    {
      id: 'agent-default-model',
      config: { provider: 'deepseek-account', model: 'deepseek-flash' },
    },
  ]
  const auxiliaryInitialRows = config.auxiliaryInitialRows ?? [
    { id: 'auxiliary-model-session-title', config: { model: 'primary' as const } },
  ]
  const topLevelIds = new Set(
    patchDocument
      .map((row) => (row as { id?: unknown }).id)
      .filter((id): id is string => typeof id === 'string'),
  )
  for (const row of auxiliaryInitialRows) {
    if (!row || typeof row.id !== 'string' || topLevelIds.has(row.id)) continue
    topLevelIds.add(row.id)
    patchDocument.push({ id: row.id, config: row.config })
  }
  let ephemeralCredentialsPath: string | null = null

  if (config.useEphemeralCredentials) {
    ephemeralCredentialsPath = path.join(runDir, 'ephemeral-credentials.yaml')
    fs.writeFileSync(ephemeralCredentialsPath, 'version: 1\nrefs: {}\n', { mode: 0o600 })
    fs.chmodSync(ephemeralCredentialsPath, 0o600)
    patchDocument.push({
      id: 'credentials',
      config: {
        path: ephemeralCredentialsPath,
      },
    })
  }

  const inserts: unknown[] = []

  if (enableAutoReview) {
    inserts.push({
      id: 'auto-review',
      name: '@deepseek-ai/dsh-experimental-auto-review',
    })
  }

  if (enableWorktree) {
    inserts.push(
      {
        id: 'worktree',
        name: '@deepseek-ai/dsh-experimental-worktree',
      },
      {
        id: 'tool-worktree',
        name: '@deepseek-ai/dsh-experimental-tool-worktree',
      },
    )
  }

  if (enableWebServer) {
    inserts.push({
      id: 'web-server',
      name: '@deepseek-ai/dsh-host-webserver',
      config: { host: '127.0.0.1', port: 0 },
    })
  }

  // Persisted providers (user settings.json + project config), skipping any id overridden by CLI customRoute
  const overriddenProviderId = config.customRoute?.provider
  for (const [providerId, spec] of Object.entries(config.providers ?? {})) {
    if (providerId === overriddenProviderId) continue
    inserts.push(compilePersistedProviderRow(providerId, spec))
  }

  if (config.customRoute) {
    const route = config.customRoute
    const reasoningEfforts = buildReasoningEffortsMap(route.reasoningEfforts)
    const models = route.models.map((id) => {
      const modelInput = route.modelInputs?.[id] ?? route.input
      return {
        ...compileSettingsModel(id, route.contextWindow, route.maxTokens),
        ...(modelInput !== undefined ? { input: [...modelInput] } : {}),
        reasoningEfforts,
      }
    })
    inserts.push({
      id: `dsh-cli-provider-${sanitizeRowIdSegment(route.provider)}`,
      name: '@deepseek-ai/dsh-llm-pi-ai/provider',
      config: {
        provider: route.provider,
        displayName: route.displayName ?? route.provider,
        apiKeyEnv: route.apiKeyEnv,
        api: route.api,
        baseURL: route.baseURL,
        ...(route.defaultInput !== undefined ? { defaultInput: [...route.defaultInput] } : {}),
        models,
      },
    })
  }

  // MCP servers injected as individual @deepseek-ai/dsh-mcp-manager/server rows so DSH global/profile
  // mcp-manager.config.servers entries remain untouched and take precedence on name collisions.
  let mcpIdx = 0
  for (const [serverName, spec] of Object.entries(mcpServers)) {
    inserts.push(compileMcpServerRow(serverName, spec, mcpIdx))
    mcpIdx += 1
  }

  inserts.push({
    id: 'dsh-cli-bridge',
    name: path.resolve(bridgeModulePath),
    config: {
      socketPath,
      routeSource: config.routeSource,
    },
  })

  patchDocument.push({ insert: inserts })

  const patchPath = path.join(runDir, 'runtime.patch.json')
  fs.writeFileSync(patchPath, `${JSON.stringify(patchDocument, null, 2)}\n`, { mode: 0o600 })
  fs.chmodSync(patchPath, 0o600)

  return {
    patchPath,
    ephemeralCredentialsPath,
    patchDocument,
  }
}

/** Atomically replace a runtime.patch.json document with 0600 permissions. */
export function writeRuntimePatchDocument(patchPath: string, document: unknown): void {
  const dir = path.dirname(patchPath)
  const tmpPath = path.join(
    dir,
    `.${path.basename(patchPath)}.${process.pid}.${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  )
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
    fs.chmodSync(tmpPath, 0o600)
    fs.renameSync(tmpPath, patchPath)
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {
      // Best-effort cleanup of the temporary patch file.
    }
    throw err
  }
}

/**
 * Merge applied auxiliary rows into an existing runtime.patch.json document.
 * Returns false when the document is not a JSON array (left untouched).
 */
export function updateRuntimePatchAuxiliaryRows(
  patchPath: string,
  rows: ReadonlyArray<{ id: string; config: AuxiliaryRowConfig }>,
  managedRowIds: ReadonlySet<string>,
): boolean {
  const doc: unknown = JSON.parse(fs.readFileSync(patchPath, 'utf8'))
  if (!Array.isArray(doc)) return false
  const nextDoc = mergeAuxiliaryRowsIntoPatchDocument(
    doc,
    rows.map((row) => ({ id: row.id, config: row.config })),
    managedRowIds,
  )
  writeRuntimePatchDocument(patchPath, nextDoc)
  return true
}
