/**
 * Shell Tab completion script generator (`dsc completion zsh|bash|fish`).
 *
 * Produces standalone, zero-runtime-overhead completion scripts generated
 * from the declarative cli-spec.ts table so commands, options, enums and
 * directory/file completions match the parser and help text.
 */

import path from 'node:path'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import type { CompletionShell } from '../protocol/config-types.js'
import { formatHelpRows } from './args.js'
import { createCliCopy, type CliCopy } from './cli-copy.js'
import {
  CLI_COMMANDS,
  CLI_OPTIONS,
  cliOptionHelpRows,
  cliOptionTokens,
  cliOptionsForCommand,
  getCliCommandSpec,
  type CliCommandId,
  type CliCommandSpec,
  type CliOptionSpec,
} from './cli-spec.js'

export const SUPPORTED_COMPLETION_SHELLS: readonly CompletionShell[] = ['zsh', 'bash', 'fish']

export function parseCompletionShell(raw: string | undefined): CompletionShell | null {
  if (!raw) return null
  const norm = raw.trim().toLowerCase()
  if (norm === 'zsh' || norm === 'bash' || norm === 'fish') return norm
  return null
}

export function detectCompletionShell(env: NodeJS.ProcessEnv = process.env): CompletionShell | null {
  const shellPath = env.SHELL?.trim()
  if (!shellPath) return null
  return parseCompletionShell(path.basename(shellPath))
}

export function formatCompletionHelpText(
  version: string,
  locale: UiLocale = detectTerminalLocale(),
): string {
  const t = createCliCopy(locale)
  const rows = [
    { label: 'shell', description: t('help.completion.shell') },
    ...cliOptionsForCommand('completion').flatMap((option) =>
      cliOptionHelpRows(option).map((row) => ({
        label: row.label,
        description: t(row.descriptionKey),
      })),
    ),
  ]
  return [
    t('help.title.completion', { version }),
    '',
    t('heading.usage'),
    '  dsc completion [zsh|bash|fish]',
    '',
    t('heading.examples'),
    '  dsc completion zsh > ~/.zsh/completions/_dsc',
    '  dsc completion bash > ~/.local/share/bash-completion/completions/dsc',
    '  dsc completion fish > ~/.config/fish/completions/dsc.fish',
    '',
    t('heading.options'),
    ...formatHelpRows(rows),
    '',
    t('heading.notes'),
    t('help.completion.note.zsh'),
    t('help.completion.note.detect'),
    t('help.completion.note.reopen'),
  ].join('\n')
}

const SUBCOMMAND_SPECS = CLI_COMMANDS.filter((command) => command.id !== 'chat')

function subcommandNames(spec: CliCommandSpec): string[] {
  return [spec.name ?? spec.id, ...(spec.aliases ?? [])]
}

function positionalFor(id: CliCommandId) {
  return getCliCommandSpec(id).positionals?.[0]
}

function escapeZshDescription(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "'\\''")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
}

function escapeFishDescription(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function zshOptionSpecLines(option: CliOptionSpec, t: CliCopy): string[] {
  const desc = escapeZshDescription(t(option.descriptionKey))
  if (option.valueKind === 'tri-bool' && option.negatedLong) {
    const negatedDesc = escapeZshDescription(
      option.negatedDescriptionKey ? t(option.negatedDescriptionKey) : '',
    )
    return [
      `'${option.long}[${desc}]'`,
      `'${option.negatedLong}[${negatedDesc}]'`,
    ]
  }
  const label = option.valueLabel ?? 'value'
  let argSpec = ''
  if (option.valueKind === 'optional-string') {
    argSpec = `::${label}:`
  } else if (option.valueKind !== 'flag') {
    if (option.valueCompletion === 'directory') argSpec = `:${label}:directory:_files -/`
    else if (option.valueCompletion === 'file') argSpec = `:${label}:file:_files`
    else if (option.enumValues?.length) argSpec = `:${label}:(${option.enumValues.join(' ')})`
    else argSpec = `:${label}:`
  }
  if (option.short) {
    const shortLetter = option.short.slice(1)
    return [`'(-${shortLetter} ${option.long})'{-${shortLetter},${option.long}}'[${desc}]${argSpec}'`]
  }
  return [`'${option.long}[${desc}]${argSpec}'`]
}

function zshArgumentSpecs(specs: readonly string[], prefix: string, indent: string): string[] {
  const lines = [`${indent}${prefix} \\`]
  specs.forEach((spec, index) => {
    const suffix = index < specs.length - 1 ? ' \\' : ''
    lines.push(`${indent}  ${spec}${suffix}`)
  })
  return lines
}

export function generateZshCompletion(): string {
  const t = createCliCopy('en')
  const subcommandArray = SUBCOMMAND_SPECS.map(
    (spec) => `    '${spec.name}:${escapeZshDescription(t(spec.descriptionKey))}'`,
  ).join('\n')

  const settingPositional = positionalFor('setting')
  const settingSections = (settingPositional?.allowedValues ?? [])
    .map((value) => {
      const key = settingPositional?.valueDescriptionKeys?.[value]
      return `    '${value}:${escapeZshDescription(key ? t(key) : value)}'`
    })
    .join('\n')

  const completionPositional = positionalFor('completion')
  const completionShells = (completionPositional?.allowedValues ?? [])
    .map((value) => {
      const key = completionPositional?.valueDescriptionKeys?.[value]
      return `    '${value}:${escapeZshDescription(key ? t(key) : value)}'`
    })
    .join('\n')

  const caseBlocks: string[] = []
  for (const spec of SUBCOMMAND_SPECS) {
    const positional = spec.positionals?.[0]
    const specs: string[] = []
    if (positional) specs.push(`'1:${positional.name}:->${positional.name}'`)
    for (const option of cliOptionsForCommand(spec.id)) {
      specs.push(...zshOptionSpecLines(option, t))
    }
    const lines = [`    ${subcommandNames(spec).join('|')})`]
    lines.push(...zshArgumentSpecs(specs, `_arguments${positional ? ' -C' : ''}`, '      '))
    if (positional) {
      lines.push(`      if [[ "$state" == "${positional.name}" ]]; then`)
      if (positional.name === 'section') {
        lines.push("        _describe -t sections 'setting section' setting_sections")
      } else if (positional.name === 'shell') {
        lines.push("        _describe -t shells 'shell' completion_shells")
      } else if (positional.name === 'mode') {
        lines.push(`        _values 'language mode' ${(positional.allowedValues ?? []).join(' ')}`)
      }
      lines.push('      fi')
    }
    lines.push('      return', '      ;;')
    caseBlocks.push(lines.join('\n'))
  }

  const rootSpecs = cliOptionsForCommand('chat').flatMap((option) => zshOptionSpecLines(option, t))
  const rootLines = zshArgumentSpecs(rootSpecs, '_arguments -C', '  ')

  return [
    '#compdef dsc',
    '# Generated by dsc completion zsh',
    '',
    '_dsc() {',
    '  local -a subcommands setting_sections completion_shells',
    '',
    '  subcommands=(',
    subcommandArray,
    '  )',
    '',
    '  setting_sections=(',
    settingSections,
    '  )',
    '',
    '  completion_shells=(',
    completionShells,
    '  )',
    '',
    '  if (( CURRENT == 2 )); then',
    "    _describe -t commands 'dsc subcommand' subcommands",
    '  fi',
    '',
    '  case "$words[2]" in',
    caseBlocks.join('\n'),
    '  esac',
    '',
    ...rootLines,
    '}',
    '',
    'if [[ "$funcstack[1]" == "_dsc" ]]; then',
    '  _dsc "$@"',
    'else',
    '  compdef _dsc dsc',
    'fi',
    '',
  ].join('\n')
}

export function generateBashCompletion(): string {
  const nonChatNames = SUBCOMMAND_SPECS.map((spec) => spec.name ?? spec.id)
  const settingPositional = positionalFor('setting')
  const completionPositional = positionalFor('completion')

  const commandTokens = (id: CliCommandId): string =>
    cliOptionsForCommand(id).flatMap(cliOptionTokens).join(' ')
  const rootTokens = commandTokens('chat')
  const updateTokens = commandTokens('update')

  const lines: string[] = [
    '# Generated by dsc completion bash',
    '',
    '_dsc_completions() {',
    '  local cur prev words cword',
    '  cur="${COMP_WORDS[COMP_CWORD]}"',
    '  prev="${COMP_WORDS[COMP_CWORD-1]}"',
    '',
    `  local subcommands="${nonChatNames.join(' ')}"`,
    `  local setting_sections="${(settingPositional?.allowedValues ?? []).join(' ')}"`,
    `  local completion_shells="${(completionPositional?.allowedValues ?? []).join(' ')}"`,
  ]
  const enumVarByLong: Record<string, string> = {
    '--permission': 'permissions',
    '--effort': 'efforts',
    '--api': 'api_protocols',
    '--language': 'language_modes',
  }
  for (const [long, variable] of Object.entries(enumVarByLong)) {
    const option = CLI_OPTIONS.find((item) => item.long === long)
    if (!option?.enumValues) continue
    lines.push(`  local ${variable}="${option.enumValues.join(' ')}"`)
  }
  const enumSpecs = CLI_OPTIONS.filter((option) => option.enumValues && enumVarByLong[option.long])
  lines.push(
    `  local root_opts="${rootTokens}"`,
    `  local update_opts="${updateTokens}"`,
    '',
    '  if [[ "${COMP_CWORD}" -eq 1 ]]; then',
    '    if [[ "${cur}" == -* ]]; then',
    '      COMPREPLY=( $(compgen -W "${root_opts}" -- "${cur}") )',
    '    else',
    '      COMPREPLY=( $(compgen -W "${subcommands}" -- "${cur}") )',
    '    fi',
    '    return 0',
    '  fi',
    '',
    '  case "${prev}" in',
  )

  for (const option of enumSpecs) {
    const variable = enumVarByLong[option.long]!
    lines.push(
      `    ${cliOptionTokens(option).join('|')})`,
      `      COMPREPLY=( $(compgen -W "\${${variable}}" -- "\${cur}") )`,
      '      return 0',
      '      ;;',
    )
  }

  const directoryOptions = CLI_OPTIONS.filter((option) => option.valueCompletion === 'directory')
  if (directoryOptions.length > 0) {
    const pattern = directoryOptions.map((option) => option.long).join('|')
    lines.push(
      `    ${pattern})`,
      '      COMPREPLY=( $(compgen -d -- "${cur}") )',
      '      return 0',
      '      ;;',
    )
  }

  lines.push('  esac', '', '  case "${COMP_WORDS[1]}" in')

  for (const spec of SUBCOMMAND_SPECS) {
    const pattern = subcommandNames(spec).join('|')
    const positional = spec.positionals?.[0]
    if (positional) {
      const valuesVar = positional.name === 'section'
        ? 'setting_sections'
        : positional.name === 'shell'
          ? 'completion_shells'
          : 'language_modes'
      lines.push(
        `    ${pattern})`,
        '      if [[ "${COMP_CWORD}" -eq 2 && "${cur}" != -* ]]; then',
        `        COMPREPLY=( $(compgen -W "\${${valuesVar}}" -- "\${cur}") )`,
        '      else',
        `        COMPREPLY=( $(compgen -W "${commandTokens(spec.id)}" -- "\${cur}") )`,
        '      fi',
        '      return 0',
        '      ;;',
      )
    } else if (spec.id === 'update') {
      lines.push(
        `    ${pattern})`,
        '      COMPREPLY=( $(compgen -W "${update_opts}" -- "${cur}") )',
        '      return 0',
        '      ;;',
      )
    } else {
      lines.push(
        `    ${pattern})`,
        `      COMPREPLY=( $(compgen -W "${commandTokens(spec.id)}" -- "\${cur}") )`,
        '      return 0',
        '      ;;',
      )
    }
  }

  lines.push(
    '  esac',
    '',
    '  COMPREPLY=( $(compgen -W "${root_opts}" -- "${cur}") )',
    '  return 0',
    '}',
    '',
    'complete -F _dsc_completions dsc',
    '',
  )
  return lines.join('\n')
}

function fishOptionLines(option: CliOptionSpec, condition: string, t: CliCopy): string[] {
  const lines: string[] = []
  const needsValue = option.valueKind === 'string' ||
    option.valueKind === 'int' ||
    option.valueKind === 'enum'
  const emit = (long: string, description: string, withShort: boolean): void => {
    let line = `complete -c dsc -n "${condition}"`
    if (withShort && option.short) line += ` -s ${option.short.slice(1)}`
    line += ` -l ${long}`
    if (needsValue) line += ' -r'
    if (option.enumValues?.length) line += ` -a "${option.enumValues.join(' ')}"`
    else if (option.valueCompletion === 'directory') line += ' -a "(__fish_complete_directories)"'
    line += ` -d "${escapeFishDescription(description)}"`
    lines.push(line)
  }
  emit(option.long.slice(2), t(option.descriptionKey), true)
  if (option.negatedLong) {
    const description = option.negatedDescriptionKey
      ? t(option.negatedDescriptionKey)
      : option.negatedLong
    lines.push(
      `complete -c dsc -n "${condition}" -l ${option.negatedLong.slice(2)} -d "${escapeFishDescription(description)}"`,
    )
  }
  return lines
}

export function generateFishCompletion(): string {
  const t = createCliCopy('en')
  const lines: string[] = [
    '# Generated by dsc completion fish',
    '',
    'complete -c dsc -f',
    '',
    '# Subcommands',
  ]
  for (const spec of SUBCOMMAND_SPECS) {
    lines.push(
      `complete -c dsc -n "__fish_use_subcommand" -a "${spec.name}" -d "${escapeFishDescription(t(spec.descriptionKey))}"`,
    )
  }

  for (const spec of SUBCOMMAND_SPECS) {
    const positional = spec.positionals?.[0]
    if (!positional) continue
    const condition = `__fish_seen_subcommand_from ${subcommandNames(spec).join(' ')}`
    for (const value of positional.allowedValues ?? []) {
      const key = positional.valueDescriptionKeys?.[value]
      lines.push(
        `complete -c dsc -n "${condition}" -a "${value}" -d "${escapeFishDescription(key ? t(key) : value)}"`,
      )
    }
  }

  for (const spec of CLI_COMMANDS) {
    const condition = spec.id === 'chat'
      ? '__fish_use_subcommand'
      : `__fish_seen_subcommand_from ${subcommandNames(spec).join(' ')}`
    lines.push('', spec.id === 'chat' ? '# Root options' : `# ${spec.name} options`)
    for (const option of cliOptionsForCommand(spec.id)) {
      lines.push(...fishOptionLines(option, condition, t))
    }
  }
  lines.push('')
  return lines.join('\n')
}

export function generateCompletionScript(shell: CompletionShell): string {
  switch (shell) {
    case 'zsh':
      return generateZshCompletion()
    case 'bash':
      return generateBashCompletion()
    case 'fish':
      return generateFishCompletion()
  }
}
