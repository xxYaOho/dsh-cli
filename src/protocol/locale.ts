/**
 * Terminal locale detection for user-facing command descriptions.
 * Precedence: LC_ALL > LC_MESSAGES > LANG.
 * Supported locales: 'en' (default) and 'zh'. Any unsupported locale falls back to 'en'.
 */

export type UiLocale = 'en' | 'zh'

function normalizeLocaleValue(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  // Strip encoding and modifier suffixes (e.g. zh_CN.UTF-8 -> zh_CN, sr_RS@latin -> sr_RS)
  const base = trimmed.split(/[.@]/)[0]?.trim()
  if (!base) return undefined
  const upper = base.toUpperCase()
  if (upper === 'C' || upper === 'POSIX') return 'en'
  return base.toLowerCase()
}

export function detectTerminalLocale(env: NodeJS.ProcessEnv = process.env): UiLocale {
  const candidates = [env.LC_ALL, env.LC_MESSAGES, env.LANG]
  for (const raw of candidates) {
    const norm = normalizeLocaleValue(raw)
    if (!norm) continue
    if (norm === 'zh' || norm.startsWith('zh_') || norm.startsWith('zh-')) {
      return 'zh'
    }
    return 'en'
  }
  return 'en'
}
