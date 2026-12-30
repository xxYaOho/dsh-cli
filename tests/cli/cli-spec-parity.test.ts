/**
 * CLI golden matrix and export stability baseline.
 *
 * The golden section intentionally does not import cli-spec.ts or cli-copy.ts:
 * it locks user-observable behavior captured before the declarative spec
 * refactor so the refactor cannot self-validate against its own source.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import * as argsModule from '../../dist/cli/args.js'
import {
  CliArgError,
  DEFAULT_STARTUP_TIMEOUT_MS,
  HELP_DESCRIPTION_COLUMN,
  formatAboutHelpText,
  formatAuthHelpText,
  formatHelpRows,
  formatHelpText,
  formatSettingHelpText,
  formatUpdateHelpText,
  loadUserPrefs,
  parseCliArgs,
  readCliVersion,
  saveUserPrefs,
  type HelpRow,
  type StoredUserPrefs,
} from '../../dist/cli/args.js'
import * as completionModule from '../../dist/cli/completion.js'
import {
  SUPPORTED_COMPLETION_SHELLS,
  formatCompletionHelpText,
  generateCompletionScript,
} from '../../dist/cli/completion.js'
import * as languageModule from '../../dist/cli/language.js'
import {
  formatLanguageHelpText,
  formatLanguageStatusText,
  resolveCliLanguage,
} from '../../dist/cli/language.js'

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function withTempDir(fn: (tmp: string) => void): void {
  const tmp = makeTempDir(`dsc-spec-golden-`)
  try {
    fn(tmp)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

function baseOptions(tmp: string): { cwd: string; env: Record<string, string>; homedir: string } {
  return {
    cwd: tmp,
    env: {
      DSH_HOME: path.join(tmp, 'dsh-home'),
      DSH_CLI_CONFIG_DIR: path.join(tmp, 'config'),
    },
    homedir: tmp,
  }
}

const CUSTOM_ROUTE_ARGS = [
  '--provider', 'gateway',
  '-m', 'vision-model',
  '--api-key-env', 'GATEWAY_KEY',
  '--base-url', 'http://127.0.0.1:9999/v1',
]

// ---------------------------------------------------------------------------
// Export stability baseline
// ---------------------------------------------------------------------------

test('golden: public exports from args/completion/language stay available', () => {
  for (const name of [
    'CliArgError',
    'DEFAULT_STARTUP_TIMEOUT_MS',
    'HELP_DESCRIPTION_COLUMN',
    'parseCliArgs',
    'formatHelpText',
    'formatHelpRows',
    'formatUpdateHelpText',
    'formatSettingHelpText',
    'formatAuthHelpText',
    'formatAboutHelpText',
    'readCliVersion',
    'loadUserPrefs',
    'saveUserPrefs',
  ] as const) {
    assert.ok(name in argsModule, `args.js missing public export ${name}`)
  }
  for (const name of [
    'formatCompletionHelpText',
    'generateCompletionScript',
    'SUPPORTED_COMPLETION_SHELLS',
  ] as const) {
    assert.ok(name in completionModule, `completion.js missing public export ${name}`)
  }
  assert.ok('formatLanguageHelpText' in languageModule, 'language.js missing formatLanguageHelpText')
  assert.equal(typeof CliArgError, 'function')
  assert.equal(typeof parseCliArgs, 'function')
  assert.equal(typeof formatHelpText, 'function')
  assert.equal(typeof formatHelpRows, 'function')
  assert.equal(typeof readCliVersion, 'function')
  assert.equal(typeof loadUserPrefs, 'function')
  assert.equal(typeof saveUserPrefs, 'function')
  assert.equal(typeof formatCompletionHelpText, 'function')
  assert.equal(typeof generateCompletionScript, 'function')
  assert.equal(typeof formatLanguageHelpText, 'function')

  // Compile-time companion types remain importable with their public shapes.
  const row: HelpRow = { label: '--sample', description: 'sample description' }
  const prefs: StoredUserPrefs = { provider: 'sample', model: 'sample-model' }
  assert.equal(row.label, '--sample')
  assert.equal(prefs.provider, 'sample')
  assert.equal(typeof DEFAULT_STARTUP_TIMEOUT_MS, 'number')
  assert.equal(HELP_DESCRIPTION_COLUMN, 30)
  assert.deepEqual(SUPPORTED_COMPLETION_SHELLS, ['zsh', 'bash', 'fish'])
})

// ---------------------------------------------------------------------------
// Golden parse matrix (independent of cli-spec.ts)
// ---------------------------------------------------------------------------

test('golden: main command parses root flags, aliases and defaults', () => {
  withTempDir((tmp) => {
    const opts = baseOptions(tmp)
    const bare = parseCliArgs([], opts)
    assert.equal(bare.showHelp, false)
    assert.equal(bare.showVersion, false)
    assert.equal(bare.routeSource, 'dsh default')
    assert.equal(bare.ephemeral, false)
    assert.equal(bare.useEphemeralCredentials, false)
    assert.equal(bare.startupTimeoutMs, DEFAULT_STARTUP_TIMEOUT_MS)
    assert.deepEqual(bare.selection, {})
    assert.equal(bare.continueLatest, false)
    assert.equal(bare.authCommand, undefined)
    assert.equal(bare.settingCommand, undefined)
    assert.equal(bare.updateCommand, undefined)
    assert.equal(bare.completionCommand, undefined)
    assert.equal(bare.languageCommand, undefined)

    const worktree = parseCliArgs(['--worktree', 'feature-x'], opts)
    assert.equal(worktree.worktreeName, 'feature-x')
    const bareWorktree = parseCliArgs(['--worktree'], opts)
    assert.equal(bareWorktree.worktreeName, true)
    const beforeFlag = parseCliArgs(['--worktree', '-c'], opts)
    assert.equal(beforeFlag.worktreeName, true)
    assert.equal(beforeFlag.continueLatest, true)

    const main = parseCliArgs(
      [
        '--provider', 'p1',
        '-m', 'm1',
        '-e', 'high',
        '--permission', 'workspace-write',
        '--auto',
        '-c',
        '--cwd', tmp,
        '--dsh-bin', '/opt/dsh',
        '--startup-timeout-ms', '4321',
        '--language', 'english',
      ],
      opts,
    )
    assert.equal(main.selection.provider, 'p1')
    assert.equal(main.selection.model, 'm1')
    assert.equal(main.selection.effort, 'high')
    assert.equal(main.permission, 'auto')
    assert.equal(main.continueLatest, true)
    assert.equal(main.resolvedCwd, path.resolve(tmp))
    assert.equal(main.dshBin, '/opt/dsh')
    assert.equal(main.startupTimeoutMs, 4321)
    assert.equal(main.language, 'en')
    assert.equal(main.ephemeral, true)
  })
})

test('golden: all seven subcommands and aliases parse with stable contracts', () => {
  withTempDir((tmp) => {
    const opts = baseOptions(tmp)

    const login = parseCliArgs(['login'], opts)
    assert.equal(login.authCommand, 'login')
    const logout = parseCliArgs(['logout', '--cwd', tmp], opts)
    assert.equal(logout.authCommand, 'logout')
    assert.equal(logout.resolvedCwd, path.resolve(tmp))

    assert.deepEqual(parseCliArgs(['setting'], opts).settingCommand, { section: 'home' })
    assert.deepEqual(parseCliArgs(['settings'], opts).settingCommand, { section: 'home' })
    assert.deepEqual(parseCliArgs(['setting', 'provider'], opts).settingCommand, { section: 'provider' })
    assert.deepEqual(parseCliArgs(['settings', 'providers'], opts).settingCommand, { section: 'provider' })
    assert.deepEqual(parseCliArgs(['setting', 'default'], opts).settingCommand, { section: 'default' })
    assert.deepEqual(parseCliArgs(['setting', 'defaults'], opts).settingCommand, { section: 'default' })
    assert.deepEqual(parseCliArgs(['setting', 'mcp'], opts).settingCommand, { section: 'mcp' })
    assert.deepEqual(parseCliArgs(['setting', 'path'], opts).settingCommand, { section: 'path' })
    assert.deepEqual(parseCliArgs(['setting', 'paths'], opts).settingCommand, { section: 'path' })

    const about = parseCliArgs(['about', '--dsh-bin', '/bin/dsh'], opts)
    assert.equal(about.aboutCommand, true)
    assert.equal(about.dshBin, '/bin/dsh')

    const update = parseCliArgs(
      ['update', '--yes', '--upgrade-dsh', '--skip-dsh', '--nightly', '--force', '--dir', tmp],
      opts,
    )
    assert.deepEqual(update.updateCommand, {
      yes: true,
      upgradeDsh: true,
      skipDsh: true,
      nightly: true,
      force: true,
      dir: tmp,
    })

    assert.deepEqual(parseCliArgs(['completion'], opts).completionCommand, {})
    for (const shell of SUPPORTED_COMPLETION_SHELLS) {
      assert.deepEqual(parseCliArgs(['completion', shell], opts).completionCommand, { shell })
    }

    assert.deepEqual(parseCliArgs(['language'], opts).languageCommand, {})
    assert.deepEqual(parseCliArgs(['language', 'auto'], opts).languageCommand, { preference: 'auto' })
    assert.deepEqual(parseCliArgs(['language', 'chinese'], opts).languageCommand, { preference: 'zh' })
    assert.deepEqual(parseCliArgs(['language', 'english'], opts).languageCommand, { preference: 'en' })
  })
})

test('golden: --multimodal=<bool> and --worktree [name] syntax', () => {
  withTempDir((tmp) => {
    const opts = baseOptions(tmp)
    const on = parseCliArgs([...CUSTOM_ROUTE_ARGS, '--multimodal=true'], opts)
    assert.deepEqual(on.customRoute?.modelInputs, { 'vision-model': ['text', 'image'] })
    const off = parseCliArgs([...CUSTOM_ROUTE_ARGS, '--multimodal=false'], opts)
    assert.deepEqual(off.customRoute?.modelInputs, { 'vision-model': ['text'] })
    const bare = parseCliArgs([...CUSTOM_ROUTE_ARGS, '--multimodal'], opts)
    assert.deepEqual(bare.customRoute?.modelInputs, { 'vision-model': ['text', 'image'] })
    const negated = parseCliArgs([...CUSTOM_ROUTE_ARGS, '--no-multimodal'], opts)
    assert.deepEqual(negated.customRoute?.modelInputs, { 'vision-model': ['text'] })

    assert.throws(
      () => parseCliArgs([...CUSTOM_ROUTE_ARGS, '--multimodal=yes'], opts),
      (err: unknown) => err instanceof CliArgError && err.code === 'INVALID_ARG',
    )
    assert.throws(
      () => parseCliArgs([...CUSTOM_ROUTE_ARGS, '--multimodal', '--no-multimodal'], opts),
      (err: unknown) => err instanceof CliArgError && err.code === 'CONFLICTING_ARGS',
    )
    assert.throws(
      () => parseCliArgs([...CUSTOM_ROUTE_ARGS, '--multimodal', '--input', 'text'], opts),
      (err: unknown) => err instanceof CliArgError && err.code === 'CONFLICTING_ARGS',
    )

    const named = parseCliArgs(['--worktree', 'plan-a'], opts)
    assert.equal(named.worktreeName, 'plan-a')
    const unnamed = parseCliArgs(['--worktree', '--cwd', tmp], opts)
    assert.equal(unnamed.worktreeName, true)
    assert.equal(unnamed.resolvedCwd, path.resolve(tmp))
  })
})

test('golden: leading --language applies before any subcommand and trailing overrides', () => {
  withTempDir((tmp) => {
    const opts = baseOptions(tmp)
    const update = parseCliArgs(['--language', 'english', 'update', '--yes'], opts)
    assert.equal(update.language, 'en')
    assert.equal(update.updateCommand?.yes, true)

    const setting = parseCliArgs(['--language', 'english', 'setting', 'default'], opts)
    assert.equal(setting.language, 'en')
    assert.equal(setting.settingCommand?.section, 'default')

    const login = parseCliArgs(['--language', 'english', 'login', '--language', 'chinese'], opts)
    assert.equal(login.language, 'zh')
    assert.equal(login.authCommand, 'login')

    const about = parseCliArgs(['--language', 'english', 'about'], opts)
    assert.equal(about.language, 'en')
    assert.equal(about.aboutCommand, true)

    assert.throws(
      () => parseCliArgs(['--language', 'english', 'login', '--language', 'fr'], opts),
      (err: unknown) => err instanceof CliArgError && err.code === 'INVALID_ARG',
    )
  })
})

test('golden: key CliArgError codes stay stable', () => {
  withTempDir((tmp) => {
    const opts = baseOptions(tmp)
    const expectCode = (argv: readonly string[], code: string): void => {
      assert.throws(
        () => parseCliArgs(argv, opts),
        (err: unknown) => err instanceof CliArgError && err.code === code,
        `expected ${code} for ${argv.join(' ')}`,
      )
    }

    expectCode(['--unknown-flag'], 'UNKNOWN_ARG')
    expectCode(['about', '--unknown-flag'], 'UNKNOWN_ARG')
    expectCode(['login', 'extra-positional'], 'UNKNOWN_ARG')
    expectCode(['--startup-timeout-ms', 'nope'], 'INVALID_ARG')
    expectCode(['language', 'fr'], 'INVALID_ARG')
    expectCode(['completion', 'tcsh'], 'INVALID_ARG')
    expectCode(['--language'], 'MISSING_VALUE')
    expectCode(['--dsh-home', '   '], 'MISSING_VALUE')
    expectCode(['-r'], 'MISSING_SESSION_ID')
    expectCode(['-c', '-r', 'session-1'], 'CONFLICTING_ARGS')
    expectCode(['update', '--nightly', '--ref', 'main'], 'CONFLICTING_ARGS')
    expectCode(['setting', 'unknown-section'], 'UNKNOWN_SETTING_SECTION')
    expectCode(['--api-key-env', 'ONLY_KEY'], 'INCOMPLETE_CUSTOM_ROUTE')

    const configDir = path.join(tmp, 'broken-config')
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(path.join(configDir, 'settings.json'), '{not-valid-json', 'utf8')
    assert.throws(
      () => parseCliArgs([], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: configDir }, homedir: tmp }),
      (err: unknown) => err instanceof CliArgError && err.code === 'INVALID_CONFIG',
    )
  })
})

test('golden: export round-trip loadUserPrefs/saveUserPrefs still works', () => {
  withTempDir((tmp) => {
    const configDir = path.join(tmp, 'config')
    assert.equal(saveUserPrefs(configDir, { provider: 'p', model: 'm' }, { ephemeral: false }), true)
    assert.deepEqual(loadUserPrefs(configDir), { provider: 'p', model: 'm' })
    assert.equal(saveUserPrefs(configDir, { model: 'blocked' }, { ephemeral: true }), false)
    assert.deepEqual(loadUserPrefs(configDir), { provider: 'p', model: 'm' })
  })
})

// ---------------------------------------------------------------------------
// Golden help and completion matrix
// ---------------------------------------------------------------------------

test('golden: help texts keep key sections in both locales', () => {
  const version = readCliVersion()
  assert.equal(version, JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8')).version)

  const en = formatHelpText('en')
  const zh = formatHelpText('zh')
  assert.ok(en.startsWith(`dsc v${version} — `))
  assert.ok(zh.startsWith(`dsc v${version} — `))
  for (const heading of ['Usage:', 'Examples:', 'Common Commands:', 'Other Commands:', 'Options:']) {
    assert.ok(en.includes(heading), `en root help missing ${heading}`)
  }
  for (const heading of ['用法:', '示例:', '常用命令:', '其它命令:', '选项:']) {
    assert.ok(zh.includes(heading), `zh root help missing ${heading}`)
  }
  for (const snippet of [
    'dsc setting [section]',
    'dsc login',
    'dsc logout',
    'dsc setting provider',
    'dsc setting default',
    'dsc setting mcp',
    'dsc setting path',
    'dsc language [mode]',
    'dsc update [options]',
    'dsc completion [shell]',
    'dsc about',
    '--provider <id>',
    '-m, --model <id>',
    '-e, --effort <level>',
    '--permission <preset>',
    '--worktree [name]',
    '--cwd <dir>',
    '--language <mode>',
    '--dsh-bin <path>',
    '--dsh-home <path>',
    '--multimodal',
    '--no-multimodal',
    '-v, --version',
    '-h, --help',
  ]) {
    assert.ok(en.includes(snippet), `en root help missing ${snippet}`)
  }

  const updateEn = formatUpdateHelpText('en')
  const updateZh = formatUpdateHelpText('zh')
  for (const text of [updateEn, updateZh]) {
    assert.ok(text.includes('dsc update (v'), 'update help title missing')
    assert.ok(text.includes('Usage:') || text.includes('用法:'))
    assert.ok(text.includes('Examples:') || text.includes('示例:'))
    assert.ok(text.includes('Options:') || text.includes('选项:'))
    for (const snippet of ['--nightly', '--ref <branch|tag>', '--proxy <url>', '--upgrade-dsh', '--force']) {
      assert.ok(text.includes(snippet), `update help missing ${snippet}`)
    }
  }

  const settingEn = formatSettingHelpText('en')
  const settingZh = formatSettingHelpText('zh')
  for (const text of [settingEn, settingZh]) {
    assert.ok(text.includes('dsc setting (v'))
    for (const snippet of ['provider', 'default', 'mcp', 'path', '--cwd <dir>', '--language <mode>', '--dsh-bin <path>']) {
      assert.ok(text.includes(snippet), `setting help missing ${snippet}`)
    }
  }
  assert.ok(settingEn.includes('Sections:'))
  assert.ok(settingZh.includes('分区:'))

  const login = formatAuthHelpText('login', 'en')
  const logout = formatAuthHelpText('logout', 'zh')
  assert.ok(login.includes('dsc login (v'))
  assert.ok(login.includes('Sign in to DeepSeek'))
  assert.ok(logout.includes('dsc logout (v'))
  assert.ok(logout.includes('退出 DeepSeek'))
  for (const text of [login, logout]) {
    assert.ok(text.includes('--language <mode>'))
    assert.ok(text.includes('--cwd <dir>'))
  }

  const aboutEn = formatAboutHelpText('en')
  const aboutZh = formatAboutHelpText('zh')
  assert.ok(aboutEn.includes('dsc about (v'))
  assert.ok(aboutZh.includes('dsc about (v'))
  assert.ok(aboutEn.includes('--dsh-bin <path>'))
  assert.ok(aboutZh.includes('--language <mode>'))

  const completionEn = formatCompletionHelpText('9.9.9', 'en')
  const completionZh = formatCompletionHelpText('9.9.9', 'zh')
  assert.ok(completionEn.includes('dsc completion (v9.9.9)'))
  assert.ok(completionZh.includes('dsc completion (v9.9.9)'))
  for (const text of [completionEn, completionZh]) {
    assert.ok(text.includes('  dsc completion [zsh|bash|fish]'))
    for (const snippet of ['zsh', 'bash', 'fish', '--language <mode>', '-h, --help']) {
      assert.ok(text.includes(snippet), `completion help missing ${snippet}`)
    }
  }
  assert.ok(completionEn.includes('Usage:'))
  assert.ok(completionZh.includes('用法:'))

  const languageEn = formatLanguageHelpText('en')
  const languageZh = formatLanguageHelpText('zh')
  for (const text of [languageEn, languageZh]) {
    assert.ok(text.includes('dsc language (v'))
    assert.ok(text.includes('  dsc language [mode] [options]'))
    assert.ok(text.includes('  dsc --language <mode> <command>'))
    assert.ok(text.includes('--language <mode>'))
    assert.ok(text.includes('DSH_CLI_LANGUAGE'))
    assert.ok(text.includes('$DSH_HOME/config/dsh-cli/settings.json'))
  }
  assert.ok(languageEn.includes('auto, chinese, english'))
  assert.ok(languageZh.includes('auto、chinese、english'))
  assert.ok(languageEn.includes('Modes:'))
  assert.ok(languageZh.includes('模式:'))

  // formatHelpRows preserves the fixed description column.
  const rows = formatHelpRows([{ label: 'short', description: 'desc' }])
  assert.equal(rows[0]!.indexOf('desc'), HELP_DESCRIPTION_COLUMN)
})

test('golden: zsh/bash/fish completions keep key tokens and option snippets', () => {
  const commonTokens = [
    'dsc',
    'login',
    'logout',
    'setting',
    'language',
    'update',
    'completion',
    'about',
    'provider',
    'default',
    'mcp',
    'path',
    'read-only',
    'workspace-write',
    'danger-full-access',
    'openai-completions',
    'openai-responses',
    'anthropic-messages',
    'google-generative-ai',
    'off',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'auto',
    'chinese',
    'english',
    'zsh',
    'bash',
    'fish',
  ]
  for (const shell of SUPPORTED_COMPLETION_SHELLS) {
    const script = generateCompletionScript(shell)
    for (const token of commonTokens) {
      assert.ok(script.includes(token), `${shell} completion missing token "${token}"`)
    }
  }

  const zsh = generateCompletionScript('zsh')
  assert.ok(zsh.startsWith('#compdef dsc\n'))
  assert.ok(zsh.includes("'about:"))
  assert.ok(zsh.includes("'--multimodal["))
  assert.ok(zsh.includes("'--no-multimodal["))
  assert.ok(zsh.includes("'--language["))
  assert.ok(zsh.includes(':mode:(auto chinese english)'))
  assert.ok(zsh.includes("'--dsh-home["))
  assert.equal(zsh.split('--dsh-home').length - 1, 1)

  const bash = generateCompletionScript('bash')
  assert.ok(bash.includes('complete -F _dsc_completions dsc'))
  assert.ok(bash.includes(' about"'))
  assert.ok(bash.includes('--multimodal --no-multimodal'))
  assert.ok(bash.includes('--input --default-input'))
  assert.ok(bash.includes('--skip-dsh --nightly --ref --proxy'))
  assert.ok(bash.includes('language_modes="auto chinese english"'))
  assert.match(bash, /--cwd\|--dsh-home\|--dir\|--bin-dir\)/)
  assert.equal(bash.split('--dsh-home').length - 1, 2)

  const fish = generateCompletionScript('fish')
  assert.ok(fish.includes('complete -c dsc'))
  assert.ok(fish.includes('-a "about"'))
  assert.ok(fish.includes('-a "language"'))
  assert.ok(fish.includes('-l multimodal'))
  assert.ok(fish.includes('-l no-multimodal'))
  assert.ok(fish.includes('-l nightly'))
  assert.ok(fish.includes('-l proxy'))
  assert.ok(fish.includes('-l language -r -a "auto chinese english"'))
  assert.equal(fish.split('--dsh-home').length - 1, 0)
  assert.equal(fish.split(' -l dsh-home').length - 1, 1)
})

// ---------------------------------------------------------------------------
// Spec ↔ parse ↔ help ↔ completion parity (Task-2)
// ---------------------------------------------------------------------------

function assertNoCjk(label: string, text: string): void {
  const cjk = /[\u3000-\u303F\u3400-\u9FFF\uFF00-\uFFEF]/
  const match = cjk.exec(text)
  assert.equal(match, null, `${label} contains CJK text: ${JSON.stringify(match?.[0])}`)
}

test('parity: cli-spec models all 8 commands, aliases, positionals and option syntax', async () => {
  const spec = await import('../../dist/cli/cli-spec.js')
  const copyMod = await import('../../dist/cli/cli-copy.js')

  assert.deepEqual(
    [...spec.CLI_COMMANDS.map((command) => command.id)].sort(),
    ['about', 'chat', 'completion', 'language', 'login', 'logout', 'setting', 'update'],
  )
  const setting = spec.getCliCommandSpec('setting')
  assert.deepEqual([...(setting.aliases ?? [])], ['settings'])
  const section = setting.positionals?.[0]
  assert.equal(section?.name, 'section')
  assert.deepEqual({ ...(section?.aliases ?? {}) }, {
    provider: 'provider',
    providers: 'provider',
    default: 'default',
    defaults: 'default',
    mcp: 'mcp',
    path: 'path',
    paths: 'path',
  })
  assert.deepEqual([...(section?.allowedValues ?? [])], ['provider', 'default', 'mcp', 'path'])

  const languagePositional = spec.getCliCommandSpec('language').positionals?.[0]
  assert.deepEqual([...(languagePositional?.allowedValues ?? [])], ['auto', 'chinese', 'english'])
  const completionPositional = spec.getCliCommandSpec('completion').positionals?.[0]
  assert.deepEqual([...(completionPositional?.allowedValues ?? [])], ['zsh', 'bash', 'fish'])

  const multimodal = spec.CLI_OPTIONS.find((option) => option.long === '--multimodal')
  assert.equal(multimodal?.valueKind, 'tri-bool')
  assert.equal(multimodal?.allowInlineEquals, true)
  assert.equal(multimodal?.negatedLong, '--no-multimodal')
  const worktree = spec.CLI_OPTIONS.find((option) => option.long === '--worktree')
  assert.equal(worktree?.valueKind, 'optional-string')
  const language = spec.CLI_OPTIONS.find((option) => option.long === '--language')
  assert.equal(language?.valueKind, 'enum')
  assert.equal(language?.repeatable, true)
  assert.deepEqual([...(language?.enumValues ?? [])], ['auto', 'chinese', 'english'])

  for (const command of spec.CLI_COMMANDS) {
    assert.equal(command.acceptsLeadingLanguage, true)
    assert.ok(language!.commands.includes(command.id))
    assert.ok(command.descriptionKey in copyMod.CLI_COPY.en)
    assert.ok(command.descriptionKey in copyMod.CLI_COPY.zh)
    if (command.helpTitleKey) {
      assert.ok(command.helpTitleKey in copyMod.CLI_COPY.en)
      assert.ok(command.helpTitleKey in copyMod.CLI_COPY.zh)
    }
  }
  for (const option of spec.CLI_OPTIONS) {
    assert.ok(option.descriptionKey in copyMod.CLI_COPY.en)
    assert.ok(option.descriptionKey in copyMod.CLI_COPY.zh)
    if (option.negatedDescriptionKey) {
      assert.ok(option.negatedDescriptionKey in copyMod.CLI_COPY.en)
      assert.ok(option.negatedDescriptionKey in copyMod.CLI_COPY.zh)
    }
  }
  const aliases = ['provider', 'providers', 'default', 'defaults', 'mcp', 'path', 'paths']
  assert.deepEqual(
    aliases.map((alias) => spec.findCliCommandByInvocation('setting')?.positionals?.[0]?.aliases?.[alias]),
    ['provider', 'provider', 'default', 'default', 'mcp', 'path', 'path'],
  )
})

test('parity: spec options, positionals and aliases agree with parser, help and three-shell completion', async () => {
  const spec = await import('../../dist/cli/cli-spec.js')
  const copyMod = await import('../../dist/cli/cli-copy.js')
  withTempDir((tmp) => {
    const opts = baseOptions(tmp)
    const version = readCliVersion()
    const scripts = {
      zsh: generateCompletionScript('zsh'),
      bash: generateCompletionScript('bash'),
      fish: generateCompletionScript('fish'),
    } as const
    const helpFor = (id: string, locale: 'en' | 'zh'): string => {
      switch (id) {
        case 'chat':
          return formatHelpText(locale)
        case 'login':
          return formatAuthHelpText('login', locale)
        case 'logout':
          return formatAuthHelpText('logout', locale)
        case 'setting':
          return formatSettingHelpText(locale)
        case 'about':
          return formatAboutHelpText(locale)
        case 'update':
          return formatUpdateHelpText(locale)
        case 'completion':
          return formatCompletionHelpText(version, locale)
        case 'language':
          return formatLanguageHelpText(locale)
        default:
          throw new Error(`unexpected command ${id}`)
      }
    }

    for (const command of spec.CLI_COMMANDS) {
      for (const locale of ['en', 'zh'] as const) {
        const help = helpFor(command.id, locale)
        const t = copyMod.createCliCopy(locale)
        for (const option of spec.cliOptionsForCommand(command.id)) {
          for (const row of spec.cliOptionHelpRows(option)) {
            assert.ok(help.includes(row.label), `${command.id}/${locale} help missing label ${row.label}`)
            assert.ok(
              help.includes(t(row.descriptionKey)),
              `${command.id}/${locale} help missing description for ${row.label}`,
            )
          }
          assert.ok(scripts.zsh.includes(option.long), `zsh missing ${option.long}`)
          assert.ok(scripts.bash.includes(option.long), `bash missing ${option.long}`)
          assert.ok(
            scripts.fish.includes(`-l ${option.long.slice(2)}`),
            `fish missing ${option.long}`,
          )
          if (option.negatedLong) {
            assert.ok(scripts.zsh.includes(option.negatedLong), `zsh missing ${option.negatedLong}`)
            assert.ok(scripts.bash.includes(option.negatedLong), `bash missing ${option.negatedLong}`)
            assert.ok(
              scripts.fish.includes(`-l ${option.negatedLong.slice(2)}`),
              `fish missing ${option.negatedLong}`,
            )
          }
          if (option.enumValues) {
            for (const value of option.enumValues) {
              for (const [shell, script] of Object.entries(scripts)) {
                assert.ok(script.includes(value), `${shell} missing enum value ${value}`)
              }
            }
          }
        }
        const positional = spec.getCliCommandSpec(command.id).positionals?.[0]
        for (const value of positional?.allowedValues ?? []) {
          assert.ok(help.includes(value), `${command.id}/${locale} help missing positional value ${value}`)
          for (const [shell, script] of Object.entries(scripts)) {
            assert.ok(script.includes(value), `${shell} missing positional value ${value}`)
          }
        }
      }
    }

    for (const alias of ['provider', 'providers', 'default', 'defaults', 'mcp', 'path', 'paths']) {
      const expected = spec.SETTING_SECTION_ALIASES[alias]
      assert.equal(parseCliArgs(['setting', alias], opts).settingCommand?.section, expected)
    }
    for (const command of spec.CLI_COMMANDS.filter((item) => item.id !== 'chat')) {
      assert.throws(
        () => parseCliArgs([command.name!, '--provider', 'nope'], opts),
        (err: unknown) => err instanceof CliArgError && err.code === 'UNKNOWN_ARG',
        `${command.id} must reject option outside its spec`,
      )
    }
    assert.throws(
      () => parseCliArgs(['update', '--dsh-home', tmp], opts),
      (err: unknown) => err instanceof CliArgError && err.code === 'UNKNOWN_ARG',
    )
    assert.deepEqual(parseCliArgs(['completion', 'ZSH'], opts).completionCommand, { shell: 'zsh' })
  })
})

test('parity: parseCliArgsWithSelection exposes CLI over env selection override', async () => {
  const args = await import('../../dist/cli/args.js')
  withTempDir((tmp) => {
    const opts = baseOptions(tmp)
    const fromCli = args.parseCliArgsWithSelection(
      ['--provider', 'p', '-m', 'm', '-e', 'high', '--language', 'english'],
      { ...opts, env: { ...opts.env, DSH_CLI_PROVIDER: 'env-p' } },
    )
    assert.deepEqual(fromCli.cliSelectionOverride, { provider: 'p', model: 'm', effort: 'high' })
    assert.equal(fromCli.config.selection.provider, 'p')

    const fromEnv = args.parseCliArgsWithSelection([], {
      ...opts,
      env: { ...opts.env, DSH_CLI_PROVIDER: 'env-p', DSH_CLI_MODEL: 'env-m', DSH_CLI_EFFORT: 'low' },
    })
    assert.deepEqual(fromEnv.cliSelectionOverride, { provider: 'env-p', model: 'env-m', effort: 'low' })

    const lastWins = args.parseCliArgsWithSelection(['-m', 'first', '--model', 'second'], opts)
    assert.deepEqual(lastWins.cliSelectionOverride, { model: 'second' })
  })
})

test('parity: shared yaml-utils scalar helpers keep comment and quote semantics', async () => {
  const yaml = await import('../../dist/cli/yaml-utils.js')
  assert.equal(yaml.stripYamlComment('preference: zh # comment').trim(), 'preference: zh')
  assert.equal(yaml.stripYamlComment("key: 'a # b' # tail").trim(), "key: 'a # b'")
  assert.equal(yaml.parseYamlScalar(" 'it''s' "), "it's")
  assert.equal(yaml.parseYamlScalar(' ~ '), undefined)
  assert.equal(yaml.parseYamlScalar(' null '), undefined)
  assert.equal(yaml.unquoteYamlScalar('"a b"'), 'a b')
  assert.equal(yaml.unquoteYamlScalar('plain'), 'plain')
  assert.equal(yaml.parseYamlScalar('"unterminated'), undefined)
})

test('parity: locale en product copy contains no CJK characters', async () => {
  const aux = await import('../../dist/cli/auxiliary-config.js')
  withTempDir((tmp) => {
    const version = readCliVersion()
    const outputs: Array<[string, string]> = [
      ['help root', formatHelpText('en')],
      ['help update', formatUpdateHelpText('en')],
      ['help setting', formatSettingHelpText('en')],
      ['help login', formatAuthHelpText('login', 'en')],
      ['help logout', formatAuthHelpText('logout', 'en')],
      ['help about', formatAboutHelpText('en')],
      ['help completion', formatCompletionHelpText(version, 'en')],
      ['help language', formatLanguageHelpText('en')],
      ...SUPPORTED_COMPLETION_SHELLS.map(
        (shell) => [`completion ${shell}`, generateCompletionScript(shell)] as [string, string],
      ),
    ]
    const configDir = path.join(tmp, 'config')
    const dshHome = path.join(tmp, 'dsh')
    fs.mkdirSync(configDir, { recursive: true })
    fs.mkdirSync(dshHome, { recursive: true })
    const states = [
      ['auto system', resolveCliLanguage({ env: { LANG: 'en_US.UTF-8' }, configDir, dshHome })],
      ['env english', resolveCliLanguage({ env: { LANG: 'en_US.UTF-8', DSH_CLI_LANGUAGE: 'english' }, configDir, dshHome })],
      ['cli english', resolveCliLanguage({ env: { LANG: 'zh_CN.UTF-8' }, configDir, dshHome, cliLanguage: 'en' })],
    ] as const
    for (const [label, state] of states) {
      outputs.push([`${label} status`, formatLanguageStatusText(state)])
      outputs.push([`${label} status savedNow`, formatLanguageStatusText(state, { savedNow: true })])
    }
    fs.writeFileSync(path.join(dshHome, 'cordis.patch.yml'), '- id: locale\n  config:\n    preference: en\n')
    outputs.push([
      'auto dsh status',
      formatLanguageStatusText(resolveCliLanguage({ env: { LANG: 'zh_CN.UTF-8' }, configDir, dshHome })),
    ])
    for (const [label, text] of outputs) assertNoCjk(label, text)

    // Auxiliary model diagnostics under explicit locale: 'en' stay CJK-free.
    for (const raw of ['', 'auxiliary', 'auto', 'provider/', '//model', { provider: 'p' }]) {
      const shared = aux.parseAuxiliaryTarget(raw, 'shared', 'en')
      const task = aux.parseAuxiliaryTarget(raw, 'task', 'en')
      if ('error' in shared) assertNoCjk('aux shared error', shared.error)
      if ('error' in task) assertNoCjk('aux task error', task.error)
    }
    const resolved = aux.resolveAuxiliaryValues({
      env: {
        DSH_CLI_AUXILIARY_MODEL: '/',
        DSH_CLI_AUXILIARY_TITLE_MODEL: 'auto',
        DSH_CLI_AUXILIARY_TIMELINE_MODEL: '//bad',
      },
      locale: 'en',
    })
    for (const warning of [
      ...resolved.shared.warnings,
      ...resolved.tasks.title.warnings,
      ...resolved.tasks.timeline.warnings,
    ]) {
      assertNoCjk('aux env warning', warning)
    }
    const resolvedFinal = aux.resolveFinalAuxiliaryRows({
      settings: { model: 'missing-m', reasoningEffort: 'high', title: 'main-p/m1' },
      initialRows: [],
      userPatchRowIds: new Set(),
      catalogProviders: [
        { id: 'main-p', models: [{ id: 'm1', reasoning: { efforts: [{ id: 'low' }] } }] },
      ],
      primaryProvider: 'main-p',
      locale: 'en',
    })
    for (const warning of resolvedFinal.warnings) assertNoCjk('aux final warning', warning)
  })
})
