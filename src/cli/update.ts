/**
 * Online self-update command (`dsc update`) backed by the latest upstream install.sh.
 *
 * Downloads the installer script to a private temporary directory before executing it
 * with inherited stdio, preserving interactive TTY prompts and guarding against
 * accidentally overwriting a custom development checkout.
 */

import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import type { UpdateCommandOptions } from '../protocol/types.js'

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
  writeOut(
    locale === 'zh'
      ? `正在获取最新安装脚本: ${scriptUrl}\n`
      : `Fetching latest installer script: ${scriptUrl}\n`,
  )

  let scriptBody: string
  try {
    const response = await fetchFn(scriptUrl, {
      redirect: 'follow',
      headers: { 'user-agent': 'dsh-cli-updater' },
    })
    if (!response.ok) {
      writeErr(
        locale === 'zh'
          ? `下载安装脚本失败 (HTTP ${response.status}): ${scriptUrl}\n`
          : `Failed to download installer script (HTTP ${response.status}): ${scriptUrl}\n`,
      )
      return 1
    }
    scriptBody = await response.text()
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    writeErr(
      locale === 'zh'
        ? `无法连接更新服务器 (${scriptUrl}): ${reason}\n`
        : `Failed to fetch installer script (${scriptUrl}): ${reason}\n`,
    )
    return 1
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
    const result = spawnFn('bash', [tmpScript, ...scriptArgs], {
      stdio: 'inherit',
      env,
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
