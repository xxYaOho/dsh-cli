/**
 * Terminal and interface locale helpers.
 * Terminal detection precedence: LC_ALL > LC_MESSAGES > LANG.
 * Supported interface locales: 'en' (default) and 'zh'. Unsupported locales fall back to 'en'.
 */

export type UiLocale = 'en' | 'zh'
export type LanguagePreference = 'auto' | UiLocale

export const LANGUAGE_PREFERENCES: readonly LanguagePreference[] = ['auto', 'zh', 'en']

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

function localeFromNormalized(normalized: string): UiLocale {
  return normalized === 'zh' || normalized.startsWith('zh_') || normalized.startsWith('zh-')
    ? 'zh'
    : 'en'
}

export function normalizeLocaleTag(raw: string | undefined): UiLocale | undefined {
  const normalized = normalizeLocaleValue(raw)
  return normalized ? localeFromNormalized(normalized) : undefined
}

export function parseLanguagePreference(raw: string | undefined): LanguagePreference | undefined {
  if (!raw) return undefined
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return undefined
  if (normalized === 'auto') return 'auto'
  if (
    normalized === 'chinese' ||
    normalized === '中文' ||
    normalized === 'zh' ||
    normalized.startsWith('zh_') ||
    normalized.startsWith('zh-')
  ) {
    return 'zh'
  }
  if (
    normalized === 'english' ||
    normalized === '英文' ||
    normalized === 'en' ||
    normalized.startsWith('en_') ||
    normalized.startsWith('en-')
  ) {
    return 'en'
  }
  return undefined
}

export function detectTerminalLocale(env: NodeJS.ProcessEnv = process.env): UiLocale {
  const candidates = [env.LC_ALL, env.LC_MESSAGES, env.LANG]
  for (const raw of candidates) {
    const locale = normalizeLocaleTag(raw)
    if (locale) return locale
  }
  return 'en'
}
