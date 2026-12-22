/**
 * Project-level MCP discovery and zero-plaintext ${credential:REF} compiler.
 * Discovery priority: <projectRoot>/.dsh/mcp.json > <projectRoot>/.mcp.json
 */

import fs from 'node:fs'
import path from 'node:path'
import type { McpServerSpec } from '../protocol/types.js'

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

export interface CompiledProjectMcp {
  projectRoot: string
  sourceFile: string | null
  servers: Record<string, McpServerSpec>
}

export function findProjectRoot(resolvedCwd: string): string {
  let cursor = path.resolve(resolvedCwd)
  while (true) {
    if (fs.existsSync(path.join(cursor, '.git'))) {
      return cursor
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) {
      return path.resolve(resolvedCwd)
    }
    cursor = parent
  }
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

export function compileProjectMcp(resolvedCwd: string): CompiledProjectMcp {
  const projectRoot = findProjectRoot(resolvedCwd)
  const candidates = [
    path.join(projectRoot, '.dsh', 'mcp.json'),
    path.join(projectRoot, '.mcp.json'),
  ]
  const sourceFile = candidates.find((p) => fs.existsSync(p)) ?? null
  if (!sourceFile) {
    return { projectRoot, sourceFile: null, servers: {} }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(sourceFile, 'utf8'))
  } catch (err) {
    throw new McpCompileError('INVALID_MCP_JSON', sourceFile, `invalid JSON: ${(err as Error).message}`)
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new McpCompileError('INVALID_MCP_SCHEMA', sourceFile, 'root value must be a JSON object')
  }

  const rootObj = parsed as Record<string, unknown>
  const rawServers = (rootObj.mcpServers ?? rootObj.servers) as unknown
  if (rawServers === undefined) {
    return { projectRoot, sourceFile, servers: {} }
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
    const startupTimeoutMs =
      typeof obj.startupTimeoutMs === 'number' && Number.isSafeInteger(obj.startupTimeoutMs) && obj.startupTimeoutMs > 0
        ? obj.startupTimeoutMs
        : 8000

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
      const cwd = rawCwd ? path.resolve(projectRoot, rawCwd) : projectRoot

      const rawReconnect =
        obj.reconnect && typeof obj.reconnect === 'object' && !Array.isArray(obj.reconnect)
          ? (obj.reconnect as Record<string, unknown>)
          : undefined
      const reconnect = {
        enabled: typeof rawReconnect?.enabled === 'boolean' ? rawReconnect.enabled : true,
        initialDelayMs:
          typeof rawReconnect?.initialDelayMs === 'number' && rawReconnect.initialDelayMs > 0
            ? rawReconnect.initialDelayMs
            : 100,
        maxDelayMs:
          typeof rawReconnect?.maxDelayMs === 'number' && rawReconnect.maxDelayMs > 0
            ? rawReconnect.maxDelayMs
            : 1000,
        maxAttempts:
          typeof rawReconnect?.maxAttempts === 'number' && rawReconnect.maxAttempts >= 0
            ? rawReconnect.maxAttempts
            : 3,
      }

      servers[name] = {
        transport: 'stdio',
        command,
        ...(args ? { args } : {}),
        ...(env ? { env } : {}),
        cwd,
        enabled,
        startupTimeoutMs,
        toolLoading: 'eager',
        reconnect,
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
        startupTimeoutMs,
      }
    } else {
      throw new McpCompileError(
        'MISSING_TRANSPORT',
        sourceFile,
        `server "${name}" must specify either "command" (stdio) or "url" (streamable-http)`,
      )
    }
  }

  return { projectRoot, sourceFile, servers }
}
