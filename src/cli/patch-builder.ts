/**
 * Generates temporary 0600 JSON --patch overlay and optional 0600 ephemeral credentials file.
 * Zero plaintext secrets ever touch disk.
 */

import fs from 'node:fs'
import path from 'node:path'
import type { LaunchConfig, McpServerSpec, PiAiThinkingLevel } from '../protocol/types.js'

export interface BuildRuntimePatchOptions {
  runDir: string
  socketPath: string
  bridgeModulePath: string
  config: LaunchConfig
  mcpServers: Record<string, McpServerSpec>
  enableAutoReview?: boolean
  enableWorktree?: boolean
}

export interface BuiltRuntimePatch {
  patchPath: string
  ephemeralCredentialsPath: string | null
  patchDocument: unknown[]
}

function buildReasoningEffortsMap(
  levels: PiAiThinkingLevel[] | false,
): Record<string, string> | false {
  if (levels === false) return false
  const map: Record<string, string> = {}
  for (const level of levels) {
    map[level] = level
  }
  return map
}

export function buildRuntimePatch(options: BuildRuntimePatchOptions): BuiltRuntimePatch {
  const { runDir, socketPath, bridgeModulePath, config, mcpServers } = options
  const enableAutoReview = options.enableAutoReview ?? true
  const enableWorktree = options.enableWorktree ?? true

  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(runDir, 0o700)

  const patchDocument: unknown[] = [
    { id: 'sdk-jsonrpc-server', disabled: true },
    { id: 'preset-cordis', disabled: true },
  ]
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

  if (config.customRoute) {
    const route = config.customRoute
    const reasoningEfforts = buildReasoningEffortsMap(route.reasoningEfforts)
    const models = route.models.map((id) => ({
      id,
      name: id,
      contextWindow: route.contextWindow ?? 128_000,
      maxTokens: route.maxTokens ?? 8_192,
      reasoningEfforts,
    }))
    inserts.push({
      id: `dsh-cli-provider-${route.provider}`,
      name: '@deepseek-ai/dsh-llm-pi-ai/provider',
      config: {
        provider: route.provider,
        displayName: route.displayName ?? route.provider,
        apiKeyEnv: route.apiKeyEnv,
        api: route.api,
        baseURL: route.baseURL,
        models,
      },
    })
  }

  if (Object.keys(mcpServers).length > 0) {
    patchDocument.push({
      id: 'mcp-manager',
      config: {
        servers: mcpServers,
      },
    })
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
