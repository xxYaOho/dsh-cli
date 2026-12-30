/**
 * Multi-layer MCP discovery and zero-plaintext ${credential:REF} compiler.
 *
 * Precedence (highest first, merged by server name; DSH native cordis.patch.yml
 * always wins at runtime via @deepseek-ai/dsh-mcp-manager/server rows):
 *   1. <projectRoot>/.dsh/mcp.json            (project-dsh)
 *   2. <projectRoot>/.agents/mcp.json         (project-agents)
 *   3. <projectRoot>/.agents/mcp_config.json  (project-agents)
 *   4. <projectRoot>/.mcp.json                (project-root)
 *   5. <agentsHome>/mcp.json                  (user-agents, default ~/.agents)
 *   6. <agentsHome>/mcp_config.json           (user-agents, default ~/.agents)
 */

import fs from 'node:fs'
import path from 'node:path'
import type {
  CompiledMcpSourceInfo,
  McpConfigLayer,
  McpReconnectOptions,
  McpServerSpec,
} from '../protocol/config-types.js'
import { findProjectRoot, resolveAgentsHome } from './settings-store.js'

export { findProjectRoot }

export class McpCompileError extends Error {
  readonly code: string
  readonly filePath: string

  constructor(code: string, filePath: string, message: string) {
    super(`${filePath}: ${message}`)
    this.name = 'McpCompileError'
    this.code = code
    this.filePath = filePath
  }
}

export interface McpCandidateFile {
  layer: McpConfigLayer
  filePath: string
  baseDir: string
  exists: boolean
}

export interface CompiledProjectMcp {
  projectRoot: string
  /** Highest-priority discovered MCP config file (null if none exist). */
  sourceFile: string | null
  /** All existing MCP config files in precedence order (highest first). */
  sources: CompiledMcpSourceInfo[]
  /** Candidate file probe table for diagnostics (dsc setting path). */
  candidates: McpCandidateFile[]
  /** Final winning source per server name. */
  serverSources: Record<string, { layer: McpConfigLayer; filePath: string }>
  servers: Record<string, McpServerSpec>
}

export interface CompileMcpOptions {
  agentsHome?: string
  includeUserAgents?: boolean
}

/**
 * Translate ${VAR} / $VAR into DSH's zero-plaintext ${credential:VAR} template.
 * Already-formatted ${credential:VAR} templates are preserved verbatim.
 */
export function translateEnvTemplates(value: string): string {
  return value
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, varName: string) => `\${credential:${varName}}`)
    .replace(/(^|[^$\\])\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, prefix: string, varName: string) => {
      return `${prefix}\${credential:${varName}}`
    })
}

function translateStringRecord(
  record: Record<string, unknown> | undefined,
  envRefs: Record<string, unknown> | undefined,
  filePath: string,
  serverName: string,
  fieldLabel: string,
): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  if (record !== undefined) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new McpCompileError('INVALID_MCP_FIELD', filePath, `server "${serverName}".${fieldLabel} must be an object`)
    }
    for (const [k, v] of Object.entries(record)) {
      if (typeof v !== 'string') {
        throw new McpCompileError(
          'INVALID_MCP_FIELD',
          filePath,
          `server "${serverName}".${fieldLabel}.${k} must be a string`,
        )
      }
      out[k] = translateEnvTemplates(v)
    }
  }
  if (envRefs !== undefined) {
    if (!envRefs || typeof envRefs !== 'object' || Array.isArray(envRefs)) {
      throw new McpCompileError('INVALID_MCP_FIELD', filePath, `server "${serverName}".envRefs must be an object`)
    }
    for (const [k, v] of Object.entries(envRefs)) {
      if (typeof v !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) {
        throw new McpCompileError(
          'INVALID_MCP_FIELD',
          filePath,
          `server "${serverName}".envRefs.${k} must be a valid env var name`,
        )
      }
      out[k] = `\${credential:${v}}`
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

const RECONNECT_KEYS = new Set(['enabled', 'initialDelayMs', 'maxDelayMs', 'maxAttempts'])

function compileReconnectOptions(
  raw: unknown,
  filePath: string,
  serverName: string,
): McpReconnectOptions | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new McpCompileError('INVALID_MCP_FIELD', filePath, `server "${serverName}".reconnect must be an object`)
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!RECONNECT_KEYS.has(key)) {
      throw new McpCompileError(
        'INVALID_MCP_FIELD',
        filePath,
        `server "${serverName}".reconnect.${key} is not a reconnect option`,
      )
    }
  }
  const out: McpReconnectOptions = {}
  if (obj.enabled !== undefined) {
    if (typeof obj.enabled !== 'boolean') {
      throw new McpCompileError('INVALID_MCP_FIELD', filePath, `server "${serverName}".reconnect.enabled must be a boolean`)
    }
    out.enabled = obj.enabled
  }
  for (const key of ['initialDelayMs', 'maxDelayMs'] as const) {
    const v = obj[key]
    if (v !== undefined) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 1) {
        throw new McpCompileError(
          'INVALID_MCP_FIELD',
          filePath,
          `server "${serverName}".reconnect.${key} must be a positive number`,
        )
      }
      out[key] = v
    }
  }
  if (obj.maxAttempts !== undefined) {
    if (typeof obj.maxAttempts !== 'number' || !Number.isSafeInteger(obj.maxAttempts) || obj.maxAttempts < 1) {
      throw new McpCompileError(
        'INVALID_MCP_FIELD',
        filePath,
        `server "${serverName}".reconnect.maxAttempts must be a positive integer`,
      )
    }
    out.maxAttempts = obj.maxAttempts
  }
  return out
}

function compileSharedServerPolicy(
  obj: Record<string, unknown>,
  sourceFile: string,
  name: string,
): Pick<McpServerSpec, 'startupTimeoutMs' | 'reconnect' | 'toolLoading'> {
  let startupTimeoutMs: number | undefined
  if (obj.startupTimeoutMs !== undefined) {
    if (
      typeof obj.startupTimeoutMs !== 'number' ||
      !Number.isSafeInteger(obj.startupTimeoutMs) ||
      obj.startupTimeoutMs < 1
    ) {
      throw new McpCompileError(
        'INVALID_MCP_FIELD',
        sourceFile,
        `server "${name}".startupTimeoutMs must be a positive integer`,
      )
    }
    startupTimeoutMs = obj.startupTimeoutMs
  }
  let toolLoading: 'eager' | 'on-demand' | undefined
  if (obj.toolLoading !== undefined) {
    if (obj.toolLoading !== 'eager' && obj.toolLoading !== 'on-demand') {
      throw new McpCompileError(
        'INVALID_MCP_FIELD',
        sourceFile,
        `server "${name}".toolLoading must be "eager" or "on-demand"`,
      )
    }
    toolLoading = obj.toolLoading
  }
  const reconnect = compileReconnectOptions(obj.reconnect, sourceFile, name)
  return {
    ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}),
    ...(reconnect !== undefined ? { reconnect } : {}),
    ...(toolLoading !== undefined ? { toolLoading } : {}),
  }
}

function compileSingleMcpFile(sourceFile: string, baseDir: string): Record<string, McpServerSpec> {
  let raw: string
  try {
    raw = fs.readFileSync(sourceFile, 'utf8')
  } catch (err) {
    throw new McpCompileError('MCP_READ_ERROR', sourceFile, `failed to read file: ${(err as Error).message}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new McpCompileError('INVALID_MCP_JSON', sourceFile, `invalid JSON: ${(err as Error).message}`)
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new McpCompileError('INVALID_MCP_SCHEMA', sourceFile, 'root value must be a JSON object')
  }

  const rootObj = parsed as Record<string, unknown>
  const rawServers = (rootObj.mcpServers ?? rootObj.servers) as unknown
  if (rawServers === undefined) {
    return {}
  }
  if (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers)) {
    throw new McpCompileError('INVALID_MCP_SCHEMA', sourceFile, 'mcpServers must be an object')
  }

  const servers: Record<string, McpServerSpec> = {}
  for (const [name, entry] of Object.entries(rawServers as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new McpCompileError('INVALID_MCP_SERVER', sourceFile, `server "${name}" must be an object`)
    }
    const obj = entry as Record<string, unknown>
    const enabled = typeof obj.disabled === 'boolean' ? !obj.disabled : typeof obj.enabled === 'boolean' ? obj.enabled : true
    const sharedPolicy = compileSharedServerPolicy(obj, sourceFile, name)

    const hasCommand = typeof obj.command === 'string' && obj.command.trim().length > 0
    const hasUrl = typeof obj.url === 'string' && obj.url.trim().length > 0

    if (hasCommand) {
      const command = (obj.command as string).trim()
      const argsRaw = obj.args
      let args: string[] | undefined
      if (argsRaw !== undefined) {
        if (!Array.isArray(argsRaw) || !argsRaw.every((a) => typeof a === 'string')) {
          throw new McpCompileError('INVALID_MCP_FIELD', sourceFile, `server "${name}".args must be string[]`)
        }
        args = argsRaw.map((a) => translateEnvTemplates(a))
      }
      const env = translateStringRecord(
        obj.env as Record<string, unknown> | undefined,
        obj.envRefs as Record<string, unknown> | undefined,
        sourceFile,
        name,
        'env',
      )
      const rawCwd = typeof obj.cwd === 'string' && obj.cwd.trim().length > 0 ? obj.cwd.trim() : undefined
      const cwd = rawCwd ? path.resolve(baseDir, rawCwd) : baseDir

      servers[name] = {
        transport: 'stdio',
        command,
        ...(args ? { args } : {}),
        ...(env ? { env } : {}),
        cwd,
        enabled,
        ...sharedPolicy,
      }
    } else if (hasUrl) {
      const url = translateEnvTemplates((obj.url as string).trim())
      const headers = translateStringRecord(
        obj.headers as Record<string, unknown> | undefined,
        undefined,
        sourceFile,
        name,
        'headers',
      )
      servers[name] = {
        transport: 'streamable-http',
        url,
        ...(headers ? { headers } : {}),
        enabled,
        ...sharedPolicy,
      }
    } else {
      throw new McpCompileError(
        'MISSING_TRANSPORT',
        sourceFile,
        `server "${name}" must specify either "command" (stdio) or "url" (streamable-http)`,
      )
    }
  }

  return servers
}

export function listMcpCandidates(
  resolvedCwd: string,
  options: CompileMcpOptions = {},
): { projectRoot: string; candidates: McpCandidateFile[] } {
  const projectRoot = findProjectRoot(resolvedCwd)
  const includeUserAgents = options.includeUserAgents ?? true
  const agentsHome = options.agentsHome ?? resolveAgentsHome()

  const rawList: Array<{ layer: McpConfigLayer; filePath: string; baseDir: string }> = [
    { layer: 'project-dsh', filePath: path.join(projectRoot, '.dsh', 'mcp.json'), baseDir: projectRoot },
    { layer: 'project-agents', filePath: path.join(projectRoot, '.agents', 'mcp.json'), baseDir: projectRoot },
    { layer: 'project-agents', filePath: path.join(projectRoot, '.agents', 'mcp_config.json'), baseDir: projectRoot },
    { layer: 'project-root', filePath: path.join(projectRoot, '.mcp.json'), baseDir: projectRoot },
  ]

  if (includeUserAgents) {
    rawList.push(
      { layer: 'user-agents', filePath: path.join(agentsHome, 'mcp.json'), baseDir: projectRoot },
      { layer: 'user-agents', filePath: path.join(agentsHome, 'mcp_config.json'), baseDir: projectRoot },
    )
  }

  // Deduplicate identical resolved paths (e.g. if projectRoot === agentsHome)
  const seen = new Set<string>()
  const candidates: McpCandidateFile[] = []
  for (const item of rawList) {
    const norm = path.resolve(item.filePath)
    if (seen.has(norm)) continue
    seen.add(norm)
    candidates.push({
      ...item,
      filePath: norm,
      exists: fs.existsSync(norm),
    })
  }

  return { projectRoot, candidates }
}

export function compileProjectMcp(
  resolvedCwd: string,
  options: CompileMcpOptions = {},
): CompiledProjectMcp {
  const { projectRoot, candidates } = listMcpCandidates(resolvedCwd, options)
  const existing = candidates.filter((c) => c.exists)
  if (existing.length === 0) {
    return {
      projectRoot,
      sourceFile: null,
      sources: [],
      candidates,
      serverSources: {},
      servers: {},
    }
  }

  const servers: Record<string, McpServerSpec> = {}
  const serverSources: Record<string, { layer: McpConfigLayer; filePath: string }> = {}
  const sources: CompiledMcpSourceInfo[] = []

  // Highest priority first: first seen server name wins, lower layers fill non-conflicting servers.
  for (const candidate of existing) {
    const compiled = compileSingleMcpFile(candidate.filePath, candidate.baseDir)
    const contributed: string[] = []
    for (const [name, spec] of Object.entries(compiled)) {
      if (!(name in servers)) {
        servers[name] = spec
        serverSources[name] = { layer: candidate.layer, filePath: candidate.filePath }
        contributed.push(name)
      }
    }
    sources.push({
      layer: candidate.layer,
      filePath: candidate.filePath,
      serverNames: contributed,
    })
  }

  return {
    projectRoot,
    sourceFile: existing[0]!.filePath,
    sources,
    candidates,
    serverSources,
    servers,
  }
}
