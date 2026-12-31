import { execFile as nodeExecFile } from 'node:child_process'

export type ExecFileLike = (
  file: string,
  args: string[],
  callback: (error: unknown) => void,
) => unknown

export interface OpenUrlInBrowserOptions {
  platform?: NodeJS.Platform | string
  execFile?: ExecFileLike
  env?: NodeJS.ProcessEnv
}

const LOOPBACK_HTTP_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

export function isAllowedBrowserUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol === 'http:') {
    return LOOPBACK_HTTP_HOSTNAMES.has(parsed.hostname.toLowerCase())
  }
  return false
}

function resolveBrowserCommand(
  platform: string,
  url: string,
): { file: string; args: string[] } | null {
  switch (platform) {
    case 'darwin':
      return { file: 'open', args: [url] }
    case 'linux':
      return { file: 'xdg-open', args: [url] }
    case 'win32':
      return { file: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] }
    default:
      return null
  }
}

export function openUrlInBrowser(
  url: string,
  options: OpenUrlInBrowserOptions = {},
): Promise<boolean> {
  if (!isAllowedBrowserUrl(url)) return Promise.resolve(false)

  const env = options.env ?? process.env
  if (options.execFile === undefined && env.DSC_DISABLE_BROWSER_OPEN === '1') {
    return Promise.resolve(false)
  }

  const command = resolveBrowserCommand(options.platform ?? process.platform, url)
  if (!command) return Promise.resolve(false)

  const exec: ExecFileLike =
    options.execFile ??
    ((file, args, cb) => {
      nodeExecFile(file, args, (err) => cb(err))
    })

  return new Promise<boolean>((resolve) => {
    try {
      exec(command.file, command.args, (error) => {
        resolve(!error)
      })
    } catch {
      resolve(false)
    }
  })
}
