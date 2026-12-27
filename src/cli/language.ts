/**
 * CLI language resolution.
 *
 * Precedence:
 *   --language > DSH_CLI_LANGUAGE > settings.json language > Auto
 * Auto follows the DSH app locale preference when present, then the terminal
 * locale (LC_ALL > LC_MESSAGES > LANG), and finally English.
 */

import fs from 'node:fs'
import path from 'node:path'
import {
  detectTerminalLocale,
  normalizeLocaleTag,
  parseLanguagePreference,
  type LanguagePreference,
  type UiLocale,
} from '../protocol/locale.js'
import { CliArgError, formatHelpRows, readCliVersion } from './args.js'
import { loadUserSettings } from './settings-store.js'

export interface DshLocalePreference {
  sourcePath: string
  explicit: boolean
  raw?: string
  locale?: UiLocale
}

export interface ResolvedCliLanguage {
  locale: UiLocale
  preference: LanguagePreference
  saved: LanguagePreference
  preferenceSource: 'cli' | 'env' | 'settings'
  autoSource: 'dsh' | 'system'
  systemLocale: UiLocale
  dshPreference?: DshLocalePreference
}

interface ParsedLocaleEntry {
  present: boolean
  preference?: string
}

interface EntryLine {
  indent: number
  content: string
}

function stripYamlComment(line: string): string {
  let quote: "'" | '"' | undefined
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") i += 1
      else if (ch === "'") quote = undefined
      continue
    }
    if (quote === '"') {
      if (ch === '\\') i += 1
      else if (ch === '"') quote = undefined
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1] ?? ''))) {
      return line.slice(0, i)
    }
  }
  return line
}

function parseYamlScalar(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed === '~' || /^null$/i.test(trimmed)) return undefined
  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'") || trimmed.length < 2) return undefined
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) return undefined
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return typeof parsed === 'string' ? parsed : undefined
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

function parseMappingLine(content: string): { key: string; value: string } | undefined {
  const match = /^(?:'([^']+)'|"([^"]+)"|([^:\s][^:]*?))\s*:\s*(.*)$/.exec(content.trim())
  if (!match) return undefined
  const key = (match[1] ?? match[2] ?? match[3] ?? '').trim()
  if (!key) return undefined
  return { key, value: (match[4] ?? '').trim() }
}

function parseFlowMapping(raw: string): Map<string, string> {
  const result = new Map<string, string>()
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return result
  const inner = trimmed.slice(1, -1)
  const segments: string[] = []
  let quote: "'" | '"' | undefined
  let depth = 0
  let segmentStart = 0

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (quote === "'") {
      if (ch === "'") {
        if (inner[i + 1] === "'") i += 1
        else quote = undefined
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\') i += 1
      else if (ch === '"') quote = undefined
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '{' || ch === '[') {
      depth += 1
    } else if (ch === '}' || ch === ']') {
      depth -= 1
    } else if (ch === ',' && depth === 0) {
      segments.push(inner.slice(segmentStart, i))
      segmentStart = i + 1
    }
  }
  segments.push(inner.slice(segmentStart))

  for (const segment of segments) {
    let colon = -1
    let q: "'" | '"' | undefined
    let d = 0
    for (let i = 0; i < segment.length; i += 1) {
      const ch = segment[i]
      if (q === "'") {
        if (ch === "'") {
          if (segment[i + 1] === "'") i += 1
          else q = undefined
        }
        continue
      }
      if (q === '"') {
        if (ch === '\\') i += 1
        else if (ch === '"') q = undefined
        continue
      }
      if (ch === "'" || ch === '"') {
        q = ch
      } else if (ch === '{' || ch === '[') {
        d += 1
      } else if (ch === '}' || ch === ']') {
        d -= 1
      } else if (ch === ':' && d === 0) {
        colon = i
        break
      }
    }
    if (colon < 0) continue
    const key = parseYamlScalar(segment.slice(0, colon))
    const value = segment.slice(colon + 1).trim()
    if (key) result.set(key, value)
  }
  return result
}

function preferenceFromConfigMapping(rawConfig: string | undefined): string | undefined {
  if (rawConfig === undefined) return undefined
  const config = parseFlowMapping(rawConfig)
  const preference = config.get('preference')
  return preference !== undefined ? parseYamlScalar(preference) : undefined
}

function evaluatePatchEntry(lines: readonly EntryLine[]): ParsedLocaleEntry {
  const first = lines[0]
  if (!first) return { present: false }

  if (first.content.trim().startsWith('{')) {
    const flow = parseFlowMapping(lines.map((line) => line.content).join(' '))
    if (flow.get('id') !== 'locale') return { present: false }
    const preference = preferenceFromConfigMapping(flow.get('config'))
    return { present: true, ...(preference !== undefined ? { preference } : {}) }
  }

  const baseIndent = first.indent
  let isLocale = false
  let preference: string | undefined
  let configIndent: number | null = null

  for (const line of lines) {
    if (configIndent !== null) {
      if (line.indent <= configIndent) {
        configIndent = null
      } else {
        const kv = parseMappingLine(line.content)
        if (kv?.key === 'preference') preference = parseYamlScalar(kv.value)
        continue
      }
    }
    if (line.indent !== baseIndent) continue
    const kv = parseMappingLine(line.content)
    if (!kv) continue
    if (kv.key === 'id') {
      if (parseYamlScalar(kv.value) === 'locale') isLocale = true
    } else if (kv.key === 'config') {
      const value = kv.value.trim()
      if (value.startsWith('{')) {
        preference = preferenceFromConfigMapping(value)
      } else if (value === '') {
        configIndent = line.indent
        preference = undefined
      }
    }
  }

  if (!isLocale) return { present: false }
  return { present: true, ...(preference !== undefined ? { preference } : {}) }
}

function parsePatchLocalePreference(content: string): ParsedLocaleEntry {
  let found: ParsedLocaleEntry = { present: false }
  let entryIndent: number | null = null
  let entryLines: EntryLine[] = []

  const flush = (): void => {
    if (entryIndent === null) return
    const result = evaluatePatchEntry(entryLines)
    if (result.present) found = result
    entryIndent = null
    entryLines = []
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = stripYamlComment(rawLine).replace(/\s+$/, '')
    if (!cleaned.trim()) continue
    const indent = cleaned.length - cleaned.trimStart().length
    const trimmed = cleaned.trimStart()
    const listMatch = /^-(?:\s+(.*))?$/.exec(trimmed)
    if (listMatch) {
      if (entryIndent === null || indent <= entryIndent) {
        flush()
        entryIndent = indent
        entryLines = [{ indent: indent + 2, content: listMatch[1] ?? '' }]
      } else {
        entryLines.push({ indent, content: trimmed })
      }
      continue
    }
    if (entryIndent !== null && indent > entryIndent) {
      entryLines.push({ indent, content: trimmed })
    } else {
      flush()
    }
  }
  flush()
  return found
}

function parseLegacyLocalePreference(content: string): ParsedLocaleEntry {
  let localeIndent: number | null = null
  let localePresent = false
  let preference: string | undefined

  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = stripYamlComment(rawLine).replace(/\s+$/, '')
    if (!cleaned.trim()) continue
    const indent = cleaned.length - cleaned.trimStart().length
    const kv = parseMappingLine(cleaned.trimStart())
    if (localeIndent === null) {
      if (indent === 0 && kv?.key === 'locale') {
        localePresent = true
        const value = kv.value.trim()
        if (value.startsWith('{')) {
          preference = preferenceFromConfigMapping(value)
          return { present: true, ...(preference !== undefined ? { preference } : {}) }
        }
        if (value === '') localeIndent = indent
        else return { present: true }
      }
      continue
    }
    if (indent <= localeIndent) break
    if (kv?.key === 'preference') {
      preference = parseYamlScalar(kv.value)
      return { present: true, ...(preference !== undefined ? { preference } : {}) }
    }
  }

  return localePresent
    ? { present: true, ...(preference !== undefined ? { preference } : {}) }
    : { present: false }
}

/**
 * Read the DSH app language preference (`locale.preference`).
 * Home patch overrides profile patches; desktop precedes web. Legacy
 * `settings.yaml` is the last fallback for pre-0.4 homes.
 */
export function readDshLocalePreference(dshHome: string): DshLocalePreference | undefined {
  const candidates: Array<{ filePath: string; legacy: boolean }> = [
    { filePath: path.join(dshHome, 'cordis.patch.yml'), legacy: false },
    { filePath: path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'), legacy: false },
    { filePath: path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), legacy: false },
    { filePath: path.join(dshHome, 'settings.yaml'), legacy: true },
  ]

  for (const candidate of candidates) {
    let content: string
    try {
      content = fs.readFileSync(candidate.filePath, 'utf8')
    } catch {
      continue
    }
    const parsed = candidate.legacy
      ? parseLegacyLocalePreference(content)
      : parsePatchLocalePreference(content)
    if (!parsed.present) continue
    if (parsed.preference === undefined || parsed.preference === '') {
      return { sourcePath: candidate.filePath, explicit: false }
    }
    return {
      sourcePath: candidate.filePath,
      explicit: true,
      raw: parsed.preference,
      locale: normalizeLocaleTag(parsed.preference) ?? 'en',
    }
  }
  return undefined
}

export function resolveCliLanguage(options: {
  env: NodeJS.ProcessEnv
  configDir: string
  dshHome: string
  legacyPrefsPath?: string
  cliLanguage?: LanguagePreference
}): ResolvedCliLanguage {
  const loaded = loadUserSettings(
    options.configDir,
    options.legacyPrefsPath ? { legacyPrefsPath: options.legacyPrefsPath } : {},
  )
  const saved: LanguagePreference = loaded.settings.language ?? 'auto'
  let preference: LanguagePreference
  let preferenceSource: ResolvedCliLanguage['preferenceSource']

  if (options.cliLanguage !== undefined) {
    preference = options.cliLanguage
    preferenceSource = 'cli'
  } else {
    const rawEnv = options.env.DSH_CLI_LANGUAGE?.trim()
    if (rawEnv) {
      const parsed = parseLanguagePreference(rawEnv)
      if (!parsed) {
        throw new CliArgError(
          'INVALID_ARG',
          `Unsupported DSH_CLI_LANGUAGE "${rawEnv}"; expected one of: auto, chinese, english`,
        )
      }
      preference = parsed
      preferenceSource = 'env'
    } else {
      preference = saved
      preferenceSource = 'settings'
    }
  }

  const systemLocale = detectTerminalLocale(options.env)
  const dshPreference = preference === 'auto' ? readDshLocalePreference(options.dshHome) : undefined
  let locale: UiLocale
  let autoSource: ResolvedCliLanguage['autoSource']
  if (preference === 'auto') {
    if (dshPreference?.explicit && dshPreference.locale) {
      locale = dshPreference.locale
      autoSource = 'dsh'
    } else {
      locale = systemLocale
      autoSource = 'system'
    }
  } else {
    locale = preference
    autoSource = 'system'
  }

  return {
    locale,
    preference,
    saved,
    preferenceSource,
    autoSource,
    systemLocale,
    ...(dshPreference ? { dshPreference } : {}),
  }
}

const OPTION_LABEL: Record<LanguagePreference, string> = {
  auto: 'Auto',
  zh: 'Chinese',
  en: 'English',
}

const CLI_VALUE: Record<LanguagePreference, string> = {
  auto: 'auto',
  zh: 'chinese',
  en: 'english',
}

const LOCALE_LABEL: Record<UiLocale, { en: string; zh: string }> = {
  zh: { en: 'Chinese', zh: '中文' },
  en: { en: 'English', zh: '英文' },
}

function autoFollowsLine(state: ResolvedCliLanguage, locale: UiLocale): string {
  const zh = locale === 'zh'
  const pref = state.dshPreference
  if (state.autoSource === 'dsh' && pref?.explicit && pref.locale) {
    const raw = pref.raw ?? pref.locale
    return zh
      ? `Auto 来源：DSH 应用语言 (${raw}) — ${pref.sourcePath}`
      : `Auto follows: DSH app language (${raw}) — ${pref.sourcePath}`
  }
  return zh
    ? `Auto 来源：系统语言环境 (${state.systemLocale})`
    : `Auto follows: System locale (${state.systemLocale})`
}

export function formatLanguageStatusText(
  state: ResolvedCliLanguage,
  options: { savedNow?: boolean } = {},
): string {
  const locale = state.locale
  const zh = locale === 'zh'
  const currentLine = zh
    ? `当前语言：${LOCALE_LABEL[locale][locale]} (${locale})`
    : `Current language: ${LOCALE_LABEL[locale][locale]} (${locale})`
  const savedLine = zh
    ? `已保存语言：${OPTION_LABEL[state.saved]}`
    : `Saved language: ${OPTION_LABEL[state.saved]}`
  const lines: string[] = []
  if (options.savedNow) {
    lines.push(zh
      ? `已保存语言：${OPTION_LABEL[state.saved]}`
      : `Language saved: ${OPTION_LABEL[state.saved]}`)
    lines.push(currentLine)
  } else {
    lines.push(currentLine)
    lines.push(savedLine)
  }
  if (state.preference === 'auto') lines.push(autoFollowsLine(state, locale))
  if (state.preferenceSource === 'cli') {
    lines.push(zh
      ? `临时覆盖：--language ${CLI_VALUE[state.preference]}`
      : `Temporary override: --language ${CLI_VALUE[state.preference]}`)
  } else if (state.preferenceSource === 'env') {
    lines.push(zh
      ? `临时覆盖：DSH_CLI_LANGUAGE=${CLI_VALUE[state.preference]}`
      : `Temporary override: DSH_CLI_LANGUAGE=${CLI_VALUE[state.preference]}`)
  }
  lines.push(zh ? '可选：Auto, Chinese, English' : 'Options: Auto, Chinese, English')
  lines.push(zh
    ? '切换：dsc language <auto|chinese|english>'
    : 'Change: dsc language <auto|chinese|english>')
  return `${lines.join('\n')}\n`
}

export function formatLanguageHelpText(locale: UiLocale = 'en'): string {
  const version = readCliVersion()
  const zh = locale === 'zh'
  const row = (label: string, en: string, zhText: string) => ({
    label,
    description: zh ? zhText : en,
  })
  return [
    zh ? `dsc language (v${version}) — 查看或保存界面语言` : `dsc language (v${version}) — Show or save the interface language`,
    '',
    zh ? '用法:' : 'Usage:',
    '  dsc language [mode] [options]',
    '  dsc --language <mode> <command>',
    '',
    zh ? '示例:' : 'Examples:',
    '  dsc language',
    '  dsc language chinese',
    '  dsc language auto',
    '  dsc --language english --help',
    '',
    zh ? '模式:' : 'Modes:',
    ...formatHelpRows([
      row('auto', 'Follow the DSH app language, then the system locale', '跟随 DSH 应用语言，否则跟随系统语言环境'),
      row('chinese', 'Use Chinese', '使用中文'),
      row('english', 'Use English', '使用英文'),
    ]),
    '',
    zh ? '选项:' : 'Options:',
    ...formatHelpRows([
      row('--language <mode>', 'Temporary override for this run: auto, chinese, english', '仅本次运行临时覆盖：auto、chinese、english'),
      row('-h, --help', 'Show this help and exit', '显示此帮助信息并退出'),
    ]),
    '',
    zh ? '说明:' : 'Notes:',
    zh
      ? '  保存的模式写入 $DSH_HOME/config/dsh-cli/settings.json。'
      : '  Saved modes persist in $DSH_HOME/config/dsh-cli/settings.json.',
    zh
      ? '  --language 和 DSH_CLI_LANGUAGE 仅临时覆盖本次运行。'
      : '  --language and DSH_CLI_LANGUAGE override this run only.',
  ].join('\n')
}
