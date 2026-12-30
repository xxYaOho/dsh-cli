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
import { formatLanguageHelpText } from '../../dist/cli/language.js'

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
