/**
 * Proxy detection for `dsc update` and its delegated installer.
 *
 * Resolution priority:
 *   1. Explicit configuration (--proxy / DSC_PROXY / DST_PROXY)
 *   2. Proxy environment variables (HTTPS_PROXY / HTTP_PROXY / ALL_PROXY, any case)
 *   3. macOS system proxy (`scutil --proxy`)
 *   4. Direct connection
 *
 * NO_PROXY/no_proxy is honored before environment and system proxy selection.
 * Proxy URLs are validated up front; credentials are never included in log labels.
 */

import { spawnSync } from 'node:child_process'

export interface ProxyWarning {
  kind: 'invalid-proxy'
  source: string
}

export interface ActiveProxy {
  /** Validated proxy URL used for the actual connection. Never log this value directly. */
  url: string
  /** Credential-free label safe for user-facing logs. */
  display: string
  /** Where the proxy came from, e.g. `--proxy`, `HTTPS_PROXY`, `macOS system proxy`. */
  source: string
}

export interface ResolvedUpdateProxy {
  proxy: ActiveProxy | null
  bypassedByNoProxy: boolean
  /** Effective NO_PROXY list for redirects and child network tools. Empty when explicit proxy overrides NO_PROXY. */
  noProxy: string
  warnings: ProxyWarning[]
}

export interface ResolveUpdateProxyOptions {
  targetUrl: string
  explicitProxy?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** Injected `scutil --proxy` output for deterministic tests; `null` skips system detection. */
  scutilOutput?: string | null
}

export interface MacSystemProxyConfig {
  https?: string
  http?: string
  exceptions: string[]
}

export function normalizeProxyUrl(raw: string | undefined): string | null {
  const trimmed = (raw ?? '').trim()
  if (!trimmed || /\s/.test(trimmed)) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (!parsed.hostname) return null
  if (parsed.port === '0') return null
  const auth = parsed.username ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@` : ''
  return `${parsed.protocol}//${auth}${parsed.host}`
}

export function formatProxyDisplay(raw: string | undefined): string {
  const normalized = normalizeProxyUrl(raw)
  if (!normalized) return '[invalid proxy]'
  const parsed = new URL(normalized)
  return `${parsed.protocol}//${parsed.host}`
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function parseIpv4(value: string): number | null {
  const parts = value.split('.')
  if (parts.length !== 4) return null
  let result = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const num = Number(part)
    if (num < 0 || num > 255) return null
    result = (result * 256) + num
  }
  return result >>> 0
}

function ipv4CidrMatches(host: string, entry: string): boolean {
  const [base, bitsRaw] = entry.split('/')
  if (!base || !bitsRaw || !/^\d+$/.test(bitsRaw)) return false
  const bits = Number(bitsRaw)
  if (bits < 0 || bits > 32) return false
  const hostNum = parseIpv4(host)
  const baseNum = parseIpv4(base)
  if (hostNum === null || baseNum === null) return false
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return (hostNum & mask) === (baseNum & mask)
}

export function matchesNoProxy(targetUrl: string, noProxyValue: string): boolean {
  if (!noProxyValue.trim()) return false
  let target: URL
  try {
    target = new URL(targetUrl)
  } catch {
    return false
  }
  const host = stripBrackets(target.hostname.toLowerCase())
  const port = target.port || (target.protocol === 'https:' ? '443' : target.protocol === 'http:' ? '80' : '')
  for (const rawEntry of noProxyValue.split(',')) {
    let entry = rawEntry.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    entry = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    if (entry.includes('/')) {
      if (ipv4CidrMatches(host, entry)) return true
      continue
    }
    let entryHost = entry
    let entryPort = ''
    if (entry.startsWith('[')) {
      const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry)
      if (!match) continue
      entryHost = match[1] ?? ''
      entryPort = match[2] ?? ''
    } else if ((entry.match(/:/g)?.length ?? 0) > 1) {
      // Bare IPv6 literal (e.g. ::1); brackets are required only when a port is present.
      entryHost = entry
    } else {
      const colon = entry.lastIndexOf(':')
      if (colon > 0 && /^\d+$/.test(entry.slice(colon + 1))) {
        entryHost = entry.slice(0, colon)
        entryPort = entry.slice(colon + 1)
      }
    }
    if (entryPort && port && entryPort !== port) continue
    entryHost = entryHost.replace(/^\./, '')
    let wildcardSubdomainOnly = false
    if (entryHost.startsWith('*.')) {
      entryHost = entryHost.slice(2)
      wildcardSubdomainOnly = true
    }
    if (!entryHost) continue
    if (wildcardSubdomainOnly) {
      if (host.endsWith(`.${entryHost}`)) return true
    } else if (host === entryHost || host.endsWith(`.${entryHost}`)) {
      return true
    }
  }
  return false
}

function readEnvValue(env: NodeJS.ProcessEnv, lowerName: string): { key: string; value: string } | undefined {
  const lower = lowerName.toLowerCase()
  const ordered = [lower, lower.toUpperCase()]
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && !ordered.includes(key)) ordered.push(key)
  }
  for (const key of ordered) {
    const value = env[key]
    if (typeof value === 'string' && value.trim()) {
      return { key, value: value.trim() }
    }
  }
  return undefined
}

function readNoProxyValue(env: NodeJS.ProcessEnv): string {
  const values: string[] = []
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'no_proxy' && typeof value === 'string' && value.trim()) {
      values.push(value.trim())
    }
  }
  return values.join(',')
}

export function parseMacSystemProxy(output: string): MacSystemProxyConfig | null {
  if (!output.trim()) return null
  const fields = new Map<string, string>()
  const exceptions: string[] = []
  let inExceptions = false
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false
        continue
      }
      const item = /^\d+\s*:\s*(.+)$/.exec(line)
      if (item?.[1]) exceptions.push(item[1].trim())
      continue
    }
    const kv = /^([A-Za-z0-9]+)\s*:\s*(.*)$/.exec(line)
    if (!kv) continue
    const key = kv[1] ?? ''
    const value = (kv[2] ?? '').trim()
    if (key === 'ExceptionsList' && value.includes('<array>')) {
      inExceptions = true
      continue
    }
    fields.set(key, value)
  }
  const proxyUrl = (prefix: 'HTTPS' | 'HTTP'): string | undefined => {
    if (fields.get(`${prefix}Enable`) !== '1') return undefined
    const host = fields.get(`${prefix}Proxy`)
    if (!host) return undefined
    const port = fields.get(`${prefix}Port`) ?? ''
    if (port && !/^\d+$/.test(port)) return undefined
    const hostPart = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
    return `http://${hostPart}${port ? `:${port}` : ''}`
  }
  const https = proxyUrl('HTTPS')
  const http = proxyUrl('HTTP')
  if (!https && !http && exceptions.length === 0) return null
  return {
    ...(https ? { https } : {}),
    ...(http ? { http } : {}),
    exceptions,
  }
}

function readMacSystemProxyOutput(): string | null {
  try {
    const result = spawnSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 1500 })
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null
    return result.stdout
  } catch {
    return null
  }
}

export function resolveUpdateProxy(options: ResolveUpdateProxyOptions): ResolvedUpdateProxy {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const warnings: ProxyWarning[] = []
  const envNoProxy = readNoProxyValue(env)
  let target: URL
  try {
    target = new URL(options.targetUrl)
  } catch {
    return { proxy: null, bypassedByNoProxy: false, noProxy: envNoProxy, warnings }
  }

  const fromExplicit = (raw: string, source: string): ResolvedUpdateProxy | null => {
    const normalized = normalizeProxyUrl(raw)
    if (!normalized) {
      warnings.push({ kind: 'invalid-proxy', source })
      return null
    }
    return {
      proxy: { url: normalized, display: formatProxyDisplay(normalized), source },
      bypassedByNoProxy: false,
      // Explicit proxy configuration takes precedence over NO_PROXY.
      noProxy: '',
      warnings,
    }
  }

  if (options.explicitProxy?.trim()) {
    const explicit = fromExplicit(options.explicitProxy, '--proxy')
    if (explicit) return explicit
  }
  for (const source of ['DSC_PROXY', 'DST_PROXY'] as const) {
    const raw = env[source]?.trim()
    if (!raw) continue
    const explicit = fromExplicit(raw, source)
    if (explicit) return explicit
  }

  if (target.protocol === 'http:' || target.protocol === 'https:') {
    if (envNoProxy && matchesNoProxy(options.targetUrl, envNoProxy)) {
      return { proxy: null, bypassedByNoProxy: true, noProxy: envNoProxy, warnings }
    }
    const names = target.protocol === 'http:'
      ? ['http_proxy', 'all_proxy', 'https_proxy']
      : ['https_proxy', 'all_proxy', 'http_proxy']
    for (const name of names) {
      const found = readEnvValue(env, name)
      if (!found) continue
      const normalized = normalizeProxyUrl(found.value)
      if (!normalized) {
        warnings.push({ kind: 'invalid-proxy', source: found.key })
        continue
      }
      return {
        proxy: { url: normalized, display: formatProxyDisplay(normalized), source: found.key },
        bypassedByNoProxy: false,
        noProxy: envNoProxy,
        warnings,
      }
    }
  }

  if (platform === 'darwin') {
    const output = options.scutilOutput === undefined ? readMacSystemProxyOutput() : options.scutilOutput
    const system = output ? parseMacSystemProxy(output) : null
    if (system) {
      const systemExceptions = system.exceptions.join(',')
      if (systemExceptions && matchesNoProxy(options.targetUrl, systemExceptions)) {
        return { proxy: null, bypassedByNoProxy: false, noProxy: envNoProxy, warnings }
      }
      const raw = target.protocol === 'http:' ? system.http ?? system.https : system.https ?? system.http
      if (raw) {
        const normalized = normalizeProxyUrl(raw)
        if (normalized) {
          const mergedNoProxy = [envNoProxy, systemExceptions].filter(Boolean).join(',')
          return {
            proxy: { url: normalized, display: formatProxyDisplay(normalized), source: 'macOS system proxy' },
            bypassedByNoProxy: false,
            noProxy: mergedNoProxy,
            warnings,
          }
        }
        warnings.push({ kind: 'invalid-proxy', source: 'macOS system proxy' })
      }
    }
  }

  return { proxy: null, bypassedByNoProxy: false, noProxy: envNoProxy, warnings }
}
