/**
 * Online self-update command (`dsc update`) backed by the latest upstream install.sh.
 *
 * Downloads the installer script to a private temporary directory before executing it
 * with inherited stdio, preserving interactive TTY prompts and guarding against
 * accidentally overwriting a custom development checkout.
 */

import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from 'node:child_process'
import fs from 'node:fs'
import * as http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import type { UpdateCommandOptions } from '../protocol/config-types.js'
import { resolveUpdateProxy } from './proxy.js'

export const DEFAULT_INSTALL_REPO_RAW_BASE =
  'https://raw.githubusercontent.com/xxYaOho/dsh-cli'

export function resolveInstallScriptUrl(
  options: UpdateCommandOptions,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (options.scriptUrl) return options.scriptUrl
  const envUrl = env.DSC_INSTALL_SCRIPT_URL?.trim() || env.DST_INSTALL_SCRIPT_URL?.trim()
  if (envUrl) return envUrl
  const ref = options.nightly ? 'main' : options.ref ?? (env.DSC_REF?.trim() || env.DST_REF?.trim()) ?? 'main'
  return `${DEFAULT_INSTALL_REPO_RAW_BASE}/${encodeURIComponent(ref)}/install.sh`
}

export function resolveManagedInstallDir(
  options: UpdateCommandOptions,
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
): string {
  if (options.dir) return path.resolve(options.dir)
  const envDir = env.DSC_INSTALL_DIR?.trim() || env.DST_INSTALL_DIR?.trim()
  if (envDir) return path.resolve(envDir)
  const xdgDataHome = env.XDG_DATA_HOME?.trim() || path.join(homedir, '.local', 'share')
  return path.resolve(xdgDataHome, 'dsh-cli')
}

export function buildInstallScriptArgs(options: UpdateCommandOptions): string[] {
  const args: string[] = []
  if (options.yes) args.push('--yes')
  if (options.upgradeDsh) args.push('--upgrade-dsh')
  if (options.skipDsh) args.push('--skip-dsh')
  // --nightly is an alias for the main branch; install.sh receives the same ref as before.
  if (options.nightly) args.push('--ref', 'main')
  else if (options.ref) args.push('--ref', options.ref)
  // Proxy credentials are passed to install.sh via the DSC_PROXY environment variable, never argv.
  if (options.dir) args.push('--dir', options.dir)
  if (options.binDir) args.push('--bin-dir', options.binDir)
  if (options.repo) args.push('--repo', options.repo)
  return args
}

function safeRealpath(target: string): string {
  try {
    return fs.realpathSync(target)
  } catch {
    return path.resolve(target)
  }
}

export interface RunUpdateDependencies {
  env?: NodeJS.ProcessEnv
  homedir?: string
  locale?: UiLocale
  platform?: NodeJS.Platform
  scutilOutput?: string | null
  proxyTimeoutMs?: number
  directTimeoutMs?: number
  currentPackageRoot?: string
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  fetchImpl?: typeof fetch
  spawnImpl?: (
    command: string,
    args: readonly string[],
    options: SpawnSyncOptions,
  ) => SpawnSyncReturns<Buffer | string>
}

function targetHostForLog(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.host || 'update server'
  } catch {
    return 'update server'
  }
}

function describeNetworkError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'timeout'
    const cause = (err as Error & { cause?: unknown }).cause
    if (cause && typeof cause === 'object' && 'code' in cause && typeof (cause as { code?: unknown }).code === 'string') {
      return (cause as { code: string }).code
    }
    return err.message
  }
  return String(err)
}

function isProxyFailureStatus(status: number): boolean {
  return status === 407 || status === 502 || status === 503 || status === 504
}

export async function runUpdateCommand(
  options: UpdateCommandOptions,
  deps: RunUpdateDependencies = {},
): Promise<number> {
  const env = deps.env ?? process.env
  const home = deps.homedir ?? os.homedir()
  const locale = deps.locale ?? detectTerminalLocale(env)
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text))
  const writeErr = deps.stderr ?? ((text: string) => process.stderr.write(text))
  const fetchFn = deps.fetchImpl ?? globalThis.fetch
  const spawnFn = deps.spawnImpl ?? spawnSync

  const currentRoot =
    deps.currentPackageRoot ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const managedDir = resolveManagedInstallDir(options, env, home)
  const hasExplicitDir = Boolean(options.dir || env.DSC_INSTALL_DIR?.trim() || env.DST_INSTALL_DIR?.trim())

  if (!options.force && !hasExplicitDir) {
    const realCurrent = safeRealpath(currentRoot)
    const realManaged = safeRealpath(managedDir)
    if (realCurrent !== realManaged) {
      if (locale === 'zh') {
        writeErr(
          `检测到当前 dsc 运行在自定义/开发目录：\n  ${realCurrent}\n` +
            `而非默认托管安装目录：\n  ${realManaged}\n\n` +
            `请直接在该仓库目录中执行 git pull && pnpm install && pnpm build，\n` +
            `或运行 "dsc update --force" 更新托管安装目录。\n`,
        )
      } else {
        writeErr(
          `Current dsc is running from a custom/development checkout:\n  ${realCurrent}\n` +
            `instead of the managed install directory:\n  ${realManaged}\n\n` +
            `Update this checkout directly with "git pull && pnpm install && pnpm build",\n` +
            `or run "dsc update --force" to update the managed installation.\n`,
        )
      }
      return 1
    }
  }

  const scriptUrl = resolveInstallScriptUrl(options, env)
  const targetLabel = targetHostForLog(scriptUrl)
  const zh = locale === 'zh'
  const proxyResolution = resolveUpdateProxy({
    targetUrl: scriptUrl,
    ...(options.proxy ? { explicitProxy: options.proxy } : {}),
    env,
    ...(deps.platform ? { platform: deps.platform } : {}),
    ...(deps.scutilOutput !== undefined ? { scutilOutput: deps.scutilOutput } : {}),
  })
  for (const warning of proxyResolution.warnings) {
    writeErr(
      zh
        ? `忽略无效的代理配置（来源：${warning.source}）\n`
        : `Ignoring invalid proxy configuration from ${warning.source}\n`,
    )
  }
  if (proxyResolution.bypassedByNoProxy) {
    writeOut(
      zh
        ? `命中 NO_PROXY，直连 ${targetLabel}\n`
        : `NO_PROXY matched; connecting directly to ${targetLabel}\n`,
    )
  }
  if (proxyResolution.proxy) {
    writeOut(
      zh
        ? `使用代理 ${proxyResolution.proxy.display}（来源：${proxyResolution.proxy.source}）\n`
        : `Using proxy ${proxyResolution.proxy.display} (source: ${proxyResolution.proxy.source})\n`,
    )
  }
  writeOut(
    zh
      ? `正在从 ${targetLabel} 获取最新安装脚本\n`
      : `Fetching latest installer script from ${targetLabel}\n`,
  )

  const usingCustomFetch = deps.fetchImpl !== undefined
  const proxyTimeoutMs = deps.proxyTimeoutMs ?? 15_000
  const directTimeoutMs = deps.directTimeoutMs ?? 45_000
  const fetchOnce = async (proxyUrl: string | null, timeoutMs: number): Promise<Response> => {
    const init: RequestInit = {
      redirect: 'follow',
      headers: { 'user-agent': 'dsh-cli-updater' },
      signal: AbortSignal.timeout(timeoutMs),
    }
    if (usingCustomFetch) return fetchFn(scriptUrl, init)
    if (typeof http.setGlobalProxyFromEnv !== 'function') {
      if (!proxyUrl) return fetchFn(scriptUrl, init)
      throw new Error('proxy support is unavailable in this Node.js runtime')
    }
    if (!proxyUrl) {
      // Force a genuinely direct connection even when NODE_USE_ENV_PROXY/--use-env-proxy is enabled.
      const restore = http.setGlobalProxyFromEnv({})
      try {
        return await fetchFn(scriptUrl, init)
      } finally {
        restore()
      }
    }
    const restore = http.setGlobalProxyFromEnv({
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      NO_PROXY: proxyResolution.noProxy,
      no_proxy: proxyResolution.noProxy,
    })
    try {
      return await fetchFn(scriptUrl, init)
    } finally {
      restore()
    }
  }

  const writeHttpStatusFailure = (status: number): number => {
    writeErr(
      zh
        ? `下载安装脚本失败（${targetLabel}，HTTP ${status}）\n`
        : `Failed to download installer script from ${targetLabel} (HTTP ${status})\n`,
    )
    return 1
  }

  let scriptBody: string | undefined
  if (proxyResolution.proxy) {
    const activeProxy = proxyResolution.proxy
    let proxyFailure: string | undefined
    try {
      const proxyResponse = await fetchOnce(activeProxy.url, proxyTimeoutMs)
      if (isProxyFailureStatus(proxyResponse.status)) {
        await proxyResponse.body?.cancel().catch(() => undefined)
        proxyFailure = `HTTP ${proxyResponse.status}`
      } else if (!proxyResponse.ok) {
        await proxyResponse.body?.cancel().catch(() => undefined)
        return writeHttpStatusFailure(proxyResponse.status)
      } else {
        try {
          scriptBody = await proxyResponse.text()
        } catch (err) {
          await proxyResponse.body?.cancel().catch(() => undefined)
          proxyFailure = describeNetworkError(err)
        }
      }
    } catch (err) {
      proxyFailure = describeNetworkError(err)
    }
    if (proxyFailure !== undefined) {
      writeErr(
        zh
          ? `经代理 ${activeProxy.display} 连接失败（${proxyFailure}），回退直连\n`
          : `Proxy connection via ${activeProxy.display} failed (${proxyFailure}); falling back to direct connection\n`,
      )
    }
  }
  if (scriptBody === undefined) {
    try {
      const directResponse = await fetchOnce(null, directTimeoutMs)
      if (!directResponse.ok) {
        await directResponse.body?.cancel().catch(() => undefined)
        return writeHttpStatusFailure(directResponse.status)
      }
      try {
        scriptBody = await directResponse.text()
      } catch (err) {
        await directResponse.body?.cancel().catch(() => undefined)
        throw err
      }
    } catch (err) {
      writeErr(
        zh
          ? `从 ${targetLabel} 获取安装脚本失败：${describeNetworkError(err)}\n`
          : `Failed to fetch installer script from ${targetLabel}: ${describeNetworkError(err)}\n`,
      )
      return 1
    }
  }

  if (!scriptBody.startsWith('#!')) {
    writeErr(
      locale === 'zh'
        ? `下载到的内容不是有效的 shell 脚本，已中止更新。\n`
        : `Downloaded content is not a valid shell script; aborting update.\n`,
    )
    return 1
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-update-'))
  const tmpScript = path.join(tmpDir, 'install.sh')
  try {
    fs.writeFileSync(tmpScript, scriptBody, { mode: 0o700 })
    const scriptArgs = buildInstallScriptArgs(options)
    const childEnv: NodeJS.ProcessEnv = { ...env }
    if (options.proxy) childEnv.DSC_PROXY = options.proxy
    const result = spawnFn('bash', [tmpScript, ...scriptArgs], {
      stdio: 'inherit',
      env: childEnv,
    })
    if (result.error) {
      writeErr(
        locale === 'zh'
          ? `dsc update 启动 bash 失败：${result.error.message}\n`
          : `dsc update failed to launch bash: ${result.error.message}\n`,
      )
      return 1
    }
    return result.status ?? 1
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}
