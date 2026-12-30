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
import { createCliCopy, type CliCopy } from './cli-copy.js'
import {
  cliOptionHelpRows,
  cliOptionsForCommand,
  getCliCommandSpec,
} from './cli-spec.js'
import { loadUserSettings } from './settings-store.js'
import { parseYamlScalar, stripYamlComment } from './yaml-utils.js'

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

const CLI_VALUE: Record<LanguagePreference, string> = {
  auto: 'auto',
  zh: 'chinese',
  en: 'english',
}

function autoFollowsLine(state: ResolvedCliLanguage, t: CliCopy): string {
  const pref = state.dshPreference
  if (state.autoSource === 'dsh' && pref?.explicit && pref.locale) {
    return t('language.status.autoDsh', {
      raw: pref.raw ?? pref.locale,
      path: pref.sourcePath,
    })
  }
  return t('language.status.autoSystem', { locale: state.systemLocale })
}

export function formatLanguageStatusText(
  state: ResolvedCliLanguage,
  options: { savedNow?: boolean } = {},
): string {
  const locale = state.locale
  const t = createCliCopy(locale)
  const optionLabel: Record<LanguagePreference, string> = {
    auto: t('language.option.auto'),
    zh: t('language.option.zh'),
    en: t('language.option.en'),
  }
  const currentLocaleLabel = locale === 'zh' ? t('language.locale.zh') : t('language.locale.en')
  const currentLine = t('language.status.current', {
    label: currentLocaleLabel,
    locale,
  })
  const savedLine = t('language.status.saved', { label: optionLabel[state.saved] })
  const lines: string[] = []
  if (options.savedNow) {
    lines.push(t('language.status.savedNow', { label: optionLabel[state.saved] }))
    lines.push(currentLine)
  } else {
    lines.push(currentLine)
    lines.push(savedLine)
  }
  if (state.preference === 'auto') lines.push(autoFollowsLine(state, t))
  if (state.preferenceSource === 'cli') {
    lines.push(t('language.status.overrideCli', { value: CLI_VALUE[state.preference] }))
  } else if (state.preferenceSource === 'env') {
    lines.push(t('language.status.overrideEnv', { value: CLI_VALUE[state.preference] }))
  }
  lines.push(t('language.status.options'))
  lines.push(t('language.status.change'))
  return `${lines.join('\n')}\n`
}

export function formatLanguageHelpText(locale: UiLocale = 'en'): string {
  const version = readCliVersion()
  const t = createCliCopy(locale)
  const modePositional = getCliCommandSpec('language').positionals?.[0]
  const modeRows = (modePositional?.allowedValues ?? []).map((value) => ({
    label: value,
    description: modePositional?.valueDescriptionKeys?.[value]
      ? t(modePositional.valueDescriptionKeys[value]!)
      : value,
  }))
  const optionRows = cliOptionsForCommand('language').flatMap((option) =>
    cliOptionHelpRows(option).map((row) => ({
      label: row.label,
      description: t(row.descriptionKey),
    })),
  )
  return [
    t('help.title.language', { version }),
    '',
    t('heading.usage'),
    '  dsc language [mode] [options]',
    '  dsc --language <mode> <command>',
    '',
    t('heading.examples'),
    '  dsc language',
    '  dsc language chinese',
    '  dsc language auto',
    '  dsc --language english --help',
    '',
    t('heading.modes'),
    ...formatHelpRows(modeRows),
    '',
    t('heading.options'),
    ...formatHelpRows(optionRows),
    '',
    t('heading.notes'),
    t('help.language.note.saved'),
    t('help.language.note.override'),
  ].join('\n')
}
