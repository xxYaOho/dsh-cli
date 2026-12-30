/**
 * Declarative CLI specification — single source of truth for commands,
 * aliases, positional arguments, option syntax and bilingual copy keys.
 *
 * Consumed by args.ts (parsing + help), completion.ts (Zsh/Bash/Fish scripts)
 * and language.ts (language help/status) so accepted arguments, help output
 * and Tab completion cannot drift apart.
 */

import { PI_AI_THINKING_LEVELS } from '../protocol/shared-types.js'
import type { SettingSection } from '../protocol/config-types.js'
import type { CliCopyKey } from './cli-copy.js'

export type CliCommandId =
  | 'chat'
  | 'login'
  | 'logout'
  | 'setting'
  | 'about'
  | 'update'
  | 'completion'
  | 'language'

export interface CliPositionalSpec {
  readonly name: string
  readonly optional: boolean
  readonly aliases?: Readonly<Record<string, string>>
  readonly allowedValues?: readonly string[]
  readonly valueDescriptionKeys?: Readonly<Record<string, CliCopyKey>>
}

export interface CliCommandSpec {
  readonly id: CliCommandId
  /** Invocation name for subcommands; absent for the default chat command. */
  readonly name?: string
  readonly aliases?: readonly string[]
  readonly positionals?: readonly CliPositionalSpec[]
  readonly acceptsLeadingLanguage: boolean
  readonly descriptionKey: CliCopyKey
  readonly helpTitleKey?: CliCopyKey
}

export type CliOptionValueKind =
  | 'flag'
  | 'string'
  | 'int'
  | 'enum'
  | 'optional-string'
  | 'tri-bool'

export interface CliOptionSpec {
  readonly long: string
  readonly short?: string
  readonly valueKind: CliOptionValueKind
  readonly valueLabel?: string
  readonly allowInlineEquals?: boolean
  readonly repeatable?: boolean
  readonly enumValues?: readonly string[]
  readonly negatedLong?: string
  readonly negatedDescriptionKey?: CliCopyKey
  readonly valueCompletion?: 'directory' | 'file'
  readonly commands: readonly CliCommandId[]
  readonly descriptionKey: CliCopyKey
}

export const LANGUAGE_MODE_VALUES = ['auto', 'chinese', 'english'] as const
export const COMPLETION_SHELL_VALUES = ['zsh', 'bash', 'fish'] as const
export const SETTING_SECTION_VALUES = ['provider', 'default', 'mcp', 'path'] as const
export const PERMISSION_VALUES = [
  'read-only',
  'workspace-write',
  'auto',
  'danger-full-access',
] as const
export const EFFORT_VALUES = PI_AI_THINKING_LEVELS
export const API_PROTOCOL_VALUES = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
] as const

export const SETTING_SECTION_ALIASES: Readonly<Record<string, SettingSection>> = {
  provider: 'provider',
  providers: 'provider',
  default: 'default',
  defaults: 'default',
  mcp: 'mcp',
  path: 'path',
  paths: 'path',
}

export const CLI_COMMAND_IDS: readonly CliCommandId[] = [
  'chat',
  'login',
  'logout',
  'setting',
  'language',
  'update',
  'completion',
  'about',
]

const ALL_COMMANDS: readonly CliCommandId[] = CLI_COMMAND_IDS

export const CLI_COMMANDS: readonly CliCommandSpec[] = [
  {
    id: 'chat',
    acceptsLeadingLanguage: true,
    descriptionKey: 'help.root.command.chat',
  },
  {
    id: 'login',
    name: 'login',
    acceptsLeadingLanguage: true,
    descriptionKey: 'command.login.desc',
    helpTitleKey: 'help.title.login',
  },
  {
    id: 'logout',
    name: 'logout',
    acceptsLeadingLanguage: true,
    descriptionKey: 'command.logout.desc',
    helpTitleKey: 'help.title.logout',
  },
  {
    id: 'setting',
    name: 'setting',
    aliases: ['settings'],
    acceptsLeadingLanguage: true,
    descriptionKey: 'command.setting.desc',
    helpTitleKey: 'help.title.setting',
    positionals: [
      {
        name: 'section',
        optional: true,
        aliases: SETTING_SECTION_ALIASES,
        allowedValues: SETTING_SECTION_VALUES,
        valueDescriptionKeys: {
          provider: 'setting.section.provider',
          default: 'setting.section.default',
          mcp: 'setting.section.mcp',
          path: 'setting.section.path',
        },
      },
    ],
  },
  {
    id: 'language',
    name: 'language',
    acceptsLeadingLanguage: true,
    descriptionKey: 'command.language.desc',
    helpTitleKey: 'help.title.language',
    positionals: [
      {
        name: 'mode',
        optional: true,
        allowedValues: LANGUAGE_MODE_VALUES,
        valueDescriptionKeys: {
          auto: 'language.mode.auto',
          chinese: 'language.mode.chinese',
          english: 'language.mode.english',
        },
      },
    ],
  },
  {
    id: 'update',
    name: 'update',
    acceptsLeadingLanguage: true,
    descriptionKey: 'command.update.desc',
    helpTitleKey: 'help.title.update',
  },
  {
    id: 'completion',
    name: 'completion',
    acceptsLeadingLanguage: true,
    descriptionKey: 'command.completion.desc',
    helpTitleKey: 'help.title.completion',
    positionals: [
      {
        name: 'shell',
        optional: true,
        allowedValues: COMPLETION_SHELL_VALUES,
        valueDescriptionKeys: {
          zsh: 'completion.shell.zsh',
          bash: 'completion.shell.bash',
          fish: 'completion.shell.fish',
        },
      },
    ],
  },
  {
    id: 'about',
    name: 'about',
    acceptsLeadingLanguage: true,
    descriptionKey: 'command.about.desc',
    helpTitleKey: 'help.title.about',
  },
]

export const CLI_OPTIONS: readonly CliOptionSpec[] = [
  {
    long: '--provider',
    valueKind: 'string',
    valueLabel: 'id',
    commands: ['chat'],
    descriptionKey: 'option.provider',
  },
  {
    long: '--model',
    short: '-m',
    valueKind: 'string',
    valueLabel: 'id',
    commands: ['chat'],
    descriptionKey: 'option.model',
  },
  {
    long: '--effort',
    short: '-e',
    valueKind: 'enum',
    valueLabel: 'level',
    enumValues: EFFORT_VALUES,
    commands: ['chat'],
    descriptionKey: 'option.effort',
  },
  {
    long: '--permission',
    valueKind: 'enum',
    valueLabel: 'preset',
    enumValues: PERMISSION_VALUES,
    commands: ['chat'],
    descriptionKey: 'option.permission',
  },
  {
    long: '--auto',
    valueKind: 'flag',
    commands: ['chat'],
    descriptionKey: 'option.auto',
  },
  {
    long: '--continue',
    short: '-c',
    valueKind: 'flag',
    commands: ['chat'],
    descriptionKey: 'option.continue',
  },
  {
    long: '--resume',
    short: '-r',
    valueKind: 'string',
    valueLabel: 'sessionId',
    commands: ['chat'],
    descriptionKey: 'option.resume',
  },
  {
    long: '--worktree',
    valueKind: 'optional-string',
    valueLabel: 'name',
    commands: ['chat'],
    descriptionKey: 'option.worktree',
  },
  {
    long: '--cwd',
    valueKind: 'string',
    valueLabel: 'dir',
    valueCompletion: 'directory',
    commands: ['chat', 'login', 'logout', 'setting'],
    descriptionKey: 'option.cwd',
  },
  {
    long: '--language',
    valueKind: 'enum',
    valueLabel: 'mode',
    enumValues: LANGUAGE_MODE_VALUES,
    repeatable: true,
    commands: ALL_COMMANDS,
    descriptionKey: 'option.language',
  },
  {
    long: '--dsh-bin',
    valueKind: 'string',
    valueLabel: 'path',
    valueCompletion: 'file',
    commands: ['chat', 'login', 'logout', 'setting', 'about'],
    descriptionKey: 'option.dshBin',
  },
  {
    long: '--dsh-home',
    valueKind: 'string',
    valueLabel: 'path',
    valueCompletion: 'directory',
    commands: ['chat'],
    descriptionKey: 'option.dshHome',
  },
  {
    long: '--startup-timeout-ms',
    valueKind: 'int',
    valueLabel: 'n',
    commands: ['chat', 'login', 'logout', 'setting'],
    descriptionKey: 'option.startupTimeoutMs',
  },
  {
    long: '--api-key-env',
    valueKind: 'string',
    valueLabel: 'ENV_NAME',
    commands: ['chat'],
    descriptionKey: 'option.apiKeyEnv',
  },
  {
    long: '--base-url',
    valueKind: 'string',
    valueLabel: 'url',
    commands: ['chat'],
    descriptionKey: 'option.baseUrl',
  },
  {
    long: '--api',
    valueKind: 'string',
    valueLabel: 'protocol',
    enumValues: API_PROTOCOL_VALUES,
    commands: ['chat'],
    descriptionKey: 'option.api',
  },
  {
    long: '--models',
    valueKind: 'string',
    valueLabel: 'csv',
    commands: ['chat'],
    descriptionKey: 'option.models',
  },
  {
    long: '--multimodal',
    valueKind: 'tri-bool',
    allowInlineEquals: true,
    negatedLong: '--no-multimodal',
    negatedDescriptionKey: 'option.noMultimodal',
    commands: ['chat'],
    descriptionKey: 'option.multimodal',
  },
  {
    long: '--input',
    valueKind: 'string',
    valueLabel: 'csv',
    commands: ['chat'],
    descriptionKey: 'option.input',
  },
  {
    long: '--default-input',
    valueKind: 'string',
    valueLabel: 'csv',
    commands: ['chat'],
    descriptionKey: 'option.defaultInput',
  },
  {
    long: '--reasoning-efforts',
    valueKind: 'string',
    valueLabel: 'csv',
    commands: ['chat'],
    descriptionKey: 'option.reasoningEfforts',
  },
  {
    long: '--no-reasoning',
    valueKind: 'flag',
    commands: ['chat'],
    descriptionKey: 'option.noReasoning',
  },
  {
    long: '--context-window',
    valueKind: 'int',
    valueLabel: 'n',
    commands: ['chat'],
    descriptionKey: 'option.contextWindow',
  },
  {
    long: '--max-tokens',
    valueKind: 'int',
    valueLabel: 'n',
    commands: ['chat'],
    descriptionKey: 'option.maxTokens',
  },
  {
    long: '--env-credentials',
    valueKind: 'flag',
    commands: ['chat'],
    descriptionKey: 'option.envCredentials',
  },
  {
    long: '--version',
    short: '-v',
    valueKind: 'flag',
    commands: ['chat', 'login', 'logout', 'setting'],
    descriptionKey: 'option.version',
  },
  {
    long: '--help',
    short: '-h',
    valueKind: 'flag',
    commands: ALL_COMMANDS,
    descriptionKey: 'option.help',
  },
  {
    long: '--yes',
    short: '-y',
    valueKind: 'flag',
    commands: ['update'],
    descriptionKey: 'option.yes',
  },
  {
    long: '--upgrade-dsh',
    valueKind: 'flag',
    commands: ['update'],
    descriptionKey: 'option.upgradeDsh',
  },
  {
    long: '--skip-dsh',
    valueKind: 'flag',
    commands: ['update'],
    descriptionKey: 'option.skipDsh',
  },
  {
    long: '--nightly',
    valueKind: 'flag',
    commands: ['update'],
    descriptionKey: 'option.nightly',
  },
  {
    long: '--ref',
    valueKind: 'string',
    valueLabel: 'branch|tag',
    commands: ['update'],
    descriptionKey: 'option.ref',
  },
  {
    long: '--proxy',
    valueKind: 'string',
    valueLabel: 'url',
    commands: ['update'],
    descriptionKey: 'option.proxy',
  },
  {
    long: '--dir',
    valueKind: 'string',
    valueLabel: 'path',
    valueCompletion: 'directory',
    commands: ['update'],
    descriptionKey: 'option.dir',
  },
  {
    long: '--bin-dir',
    valueKind: 'string',
    valueLabel: 'dir',
    valueCompletion: 'directory',
    commands: ['update'],
    descriptionKey: 'option.binDir',
  },
  {
    long: '--repo',
    valueKind: 'string',
    valueLabel: 'url',
    commands: ['update'],
    descriptionKey: 'option.repo',
  },
  {
    long: '--script-url',
    valueKind: 'string',
    valueLabel: 'url',
    commands: ['update'],
    descriptionKey: 'option.scriptUrl',
  },
  {
    long: '--force',
    valueKind: 'flag',
    commands: ['update'],
    descriptionKey: 'option.force',
  },
]

const COMMAND_BY_ID = new Map<CliCommandId, CliCommandSpec>(
  CLI_COMMANDS.map((command) => [command.id, command]),
)

const COMMAND_BY_INVOCATION = new Map<string, CliCommandSpec>()
for (const command of CLI_COMMANDS) {
  if (command.name) COMMAND_BY_INVOCATION.set(command.name, command)
  for (const alias of command.aliases ?? []) COMMAND_BY_INVOCATION.set(alias, command)
}

const OPTION_TOKENS_BY_COMMAND = new Map<CliCommandId, Map<string, CliOptionSpec>>()
for (const commandId of CLI_COMMAND_IDS) {
  OPTION_TOKENS_BY_COMMAND.set(commandId, new Map())
}
for (const option of CLI_OPTIONS) {
  for (const commandId of option.commands) {
    const tokens = OPTION_TOKENS_BY_COMMAND.get(commandId)!
    tokens.set(option.long, option)
    if (option.short) tokens.set(option.short, option)
    if (option.negatedLong) tokens.set(option.negatedLong, option)
  }
}

const SHARED_OPTION_ORDER = [
  '--cwd',
  '--dsh-bin',
  '--startup-timeout-ms',
  '--language',
  '--version',
  '--help',
] as const

export function getCliCommandSpec(id: CliCommandId): CliCommandSpec {
  const command = COMMAND_BY_ID.get(id)
  if (!command) throw new Error(`Unknown CLI command id: ${id}`)
  return command
}

export function findCliCommandByInvocation(token: string | undefined): CliCommandSpec | undefined {
  if (token === undefined) return undefined
  return COMMAND_BY_INVOCATION.get(token)
}

export function findCliOptionForToken(
  commandId: CliCommandId,
  token: string,
): CliOptionSpec | undefined {
  return OPTION_TOKENS_BY_COMMAND.get(commandId)?.get(token)
}

export function findCliInlineEqualsOption(
  commandId: CliCommandId,
  token: string,
): { option: CliOptionSpec; value: string } | undefined {
  const equalsIndex = token.indexOf('=')
  if (equalsIndex < 0) return undefined
  const flag = token.slice(0, equalsIndex)
  const option = findCliOptionForToken(commandId, flag)
  if (!option || !option.allowInlineEquals) return undefined
  return { option, value: token.slice(equalsIndex + 1) }
}

export function cliOptionsForCommand(commandId: CliCommandId): readonly CliOptionSpec[] {
  const options = CLI_OPTIONS.filter((option) => option.commands.includes(commandId))
  if (commandId === 'chat') return options
  const specific = options.filter((option) => option.commands.length === 1)
  const shared = options
    .filter((option) => option.commands.length > 1)
    .slice()
    .sort((a, b) => {
      const orderOf = (option: CliOptionSpec): number => {
        const index = SHARED_OPTION_ORDER.indexOf(option.long as (typeof SHARED_OPTION_ORDER)[number])
        return index < 0 ? SHARED_OPTION_ORDER.length : index
      }
      return orderOf(a) - orderOf(b)
    })
  return [...specific, ...shared]
}

export function formatCliOptionUsageLabel(option: CliOptionSpec): string {
  const names = option.short ? `${option.short}, ${option.long}` : option.long
  switch (option.valueKind) {
    case 'flag':
    case 'tri-bool':
      return names
    case 'optional-string':
      return `${names} [${option.valueLabel ?? 'value'}]`
    default:
      return `${names} <${option.valueLabel ?? 'value'}>`
  }
}

export function cliOptionHelpRows(option: CliOptionSpec): Array<{
  label: string
  descriptionKey: CliCopyKey
}> {
  if (option.negatedLong && option.negatedDescriptionKey) {
    return [
      { label: formatCliOptionUsageLabel(option), descriptionKey: option.descriptionKey },
      { label: option.negatedLong, descriptionKey: option.negatedDescriptionKey },
    ]
  }
  return [{ label: formatCliOptionUsageLabel(option), descriptionKey: option.descriptionKey }]
}

export function cliOptionTokens(option: CliOptionSpec): string[] {
  const tokens = [option.long]
  if (option.short) tokens.unshift(option.short)
  if (option.negatedLong) tokens.push(option.negatedLong)
  return tokens
}

export function cliOptionValueTokens(option: CliOptionSpec): string {
  switch (option.valueKind) {
    case 'flag':
    case 'tri-bool':
      return ''
    case 'optional-string':
      return option.valueLabel ? `[${option.valueLabel}]` : '[value]'
    default:
      return option.valueLabel ? `<${option.valueLabel}>` : '<value>'
  }
}
