import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  HELP_DESCRIPTION_COLUMN,
  CliArgError,
  formatHelpText,
  parseCliArgs,
} from '../../dist/cli/args.js'
import {
  formatLanguageHelpText,
  resolveCliLanguage,
  readDshLocalePreference,
} from '../../dist/cli/language.js'
import {
  detectTerminalLocale,
  parseLanguagePreference,
} from '../../dist/protocol/locale.js'
import { formatAccountPhaseLabel } from '../../dist/tui/setting-app.js'
import { runCli } from '../../dist/index.js'

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeSettings(configDir: string, settings: Record<string, unknown>): void {
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify(settings, null, 2), {
    mode: 0o600,
  })
}

function readSettings(configDir: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8')) as Record<
    string,
    unknown
  >
}

function writePatch(dshHome: string, relativePath: string, content: string): void {
  const target = path.join(dshHome, relativePath)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
}

async function runCliCapture(
  argv: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd: string; homedir: string },
): Promise<{ out: string; err: string; exitCode: number; earlyExit: boolean }> {
  let out = ''
  let err = ''
  const res = await runCli(argv, {
    ...options,
    attachProcessHandlers: false,
    stdout: (text) => {
      out += text
    },
    stderr: (text) => {
      err += text
    },
  })
  return { out, err, exitCode: res.exitCode, earlyExit: res.earlyExit }
}

function sectionLines(text: string, heading: string, nextHeading = ''): string[] {
  const lines = text.split('\n')
  const start = lines.indexOf(heading)
  assert.ok(start >= 0, `missing heading ${heading}`)
  const end = nextHeading ? lines.indexOf(nextHeading) : lines.length
  assert.ok(end > start, `missing heading ${nextHeading} after ${heading}`)
  return lines.slice(start + 1, end).filter((line) => line.trim().length > 0)
}

function assertRowsAligned(lines: readonly string[], context: string): void {
  for (const line of lines) {
    if (line.trimEnd().endsWith(':')) continue
    assert.equal(
      line[HELP_DESCRIPTION_COLUMN - 1],
      ' ',
      `${context}: expected separator before description: ${JSON.stringify(line)}`,
    )
    assert.notEqual(
      line[HELP_DESCRIPTION_COLUMN],
      ' ',
      `${context}: expected description at column ${HELP_DESCRIPTION_COLUMN}: ${JSON.stringify(line)}`,
    )
    assert.ok(
      (line[HELP_DESCRIPTION_COLUMN] ?? '').length > 0,
      `${context}: missing description: ${JSON.stringify(line)}`,
    )
  }
}

test('language tag and preference parsing accept UI options and reject unsupported overrides', () => {
  assert.equal(parseLanguagePreference('auto'), 'auto')
  assert.equal(parseLanguagePreference(' AUTO '), 'auto')
  assert.equal(parseLanguagePreference('Chinese'), 'zh')
  assert.equal(parseLanguagePreference('zh'), 'zh')
  assert.equal(parseLanguagePreference('zh-CN'), 'zh')
  assert.equal(parseLanguagePreference('中文'), 'zh')
  assert.equal(parseLanguagePreference('English'), 'en')
  assert.equal(parseLanguagePreference('en_US.UTF-8'), 'en')
  assert.equal(parseLanguagePreference('英文'), 'en')
  assert.equal(parseLanguagePreference('fr'), undefined)
  assert.equal(parseLanguagePreference(''), undefined)
  assert.equal(parseLanguagePreference(undefined), undefined)

  assert.equal(detectTerminalLocale({ LC_ALL: 'zh_CN.UTF-8', LANG: 'en_US.UTF-8' }), 'zh')
  assert.equal(detectTerminalLocale({ LANG: 'zh_CN.UTF-8', LC_MESSAGES: 'en_US.UTF-8' }), 'en')
  assert.equal(detectTerminalLocale({ LANG: 'ja_JP.UTF-8' }), 'en')
  assert.equal(detectTerminalLocale({}), 'en')

  assert.equal(formatAccountPhaseLabel('waiting-browser', 'en'), 'Waiting for browser authorization')
  assert.equal(formatAccountPhaseLabel('waiting-browser'), '等待浏览器授权')
})

test('readDshLocalePreference reads locale.preference from patches and legacy settings with precedence', () => {
  const tmp = makeTempDir('dsc-language-dsh-pref-')
  try {
    const dshHome = path.join(tmp, 'dsh')
    fs.mkdirSync(dshHome, { recursive: true })
    assert.equal(readDshLocalePreference(dshHome), undefined)

    writePatch(
      dshHome,
      path.join('profiles', 'web', 'cordis.patch.yml'),
      [
        '# web profile preference',
        '- id: locale',
        '  config:',
        '    preference: zh # comment',
      ].join('\n'),
    )
    let pref = readDshLocalePreference(dshHome)
    assert.equal(pref?.explicit, true)
    assert.equal(pref?.raw, 'zh')
    assert.equal(pref?.locale, 'zh')
    assert.ok(pref?.sourcePath.endsWith(path.join('profiles', 'web', 'cordis.patch.yml')))

    writePatch(
      dshHome,
      path.join('profiles', 'desktop', 'cordis.patch.yml'),
      '- { id: locale, config: { preference: "en" } }\n',
    )
    pref = readDshLocalePreference(dshHome)
    assert.equal(pref?.locale, 'en')
    assert.ok(pref?.sourcePath.endsWith(path.join('profiles', 'desktop', 'cordis.patch.yml')))

    writePatch(
      dshHome,
      'cordis.patch.yml',
      [
        '- id: llm-deepseek',
        '  config:',
        '    preference: zh',
        '- id: locale',
        '  config:',
        '    preference: en',
        '- id: locale',
        '  config:',
        '    preference: zh',
      ].join('\n'),
    )
    pref = readDshLocalePreference(dshHome)
    assert.equal(pref?.explicit, true)
    assert.equal(pref?.raw, 'zh')
    assert.equal(pref?.locale, 'zh')
    assert.equal(pref?.sourcePath, path.join(dshHome, 'cordis.patch.yml'))

    writePatch(
      dshHome,
      'cordis.patch.yml',
      '- id: locale\n  config:\n    preference: null\n',
    )
    pref = readDshLocalePreference(dshHome)
    assert.equal(pref?.explicit, false)
    assert.equal(pref?.sourcePath, path.join(dshHome, 'cordis.patch.yml'))

    fs.rmSync(path.join(dshHome, 'cordis.patch.yml'))
    fs.rmSync(path.join(dshHome, 'profiles'), { recursive: true, force: true })
    writePatch(dshHome, 'settings.yaml', 'locale:\n  preference: en\nother:\n  preference: zh\n')
    pref = readDshLocalePreference(dshHome)
    assert.equal(pref?.explicit, true)
    assert.equal(pref?.locale, 'en')
    assert.equal(pref?.sourcePath, path.join(dshHome, 'settings.yaml'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('resolveCliLanguage enforces CLI > env > saved setting > Auto DSH preference > system locale', () => {
  const tmp = makeTempDir('dsc-language-resolve-')
  try {
    const dshHome = path.join(tmp, 'dsh')
    const configDir = path.join(tmp, 'config')
    fs.mkdirSync(dshHome, { recursive: true })
    writeSettings(configDir, { version: 1, language: 'auto' })
    writePatch(dshHome, 'cordis.patch.yml', '- id: locale\n  config:\n    preference: zh\n')

    const baseEnv: NodeJS.ProcessEnv = { LANG: 'en_US.UTF-8' }
    let state = resolveCliLanguage({ env: baseEnv, configDir, dshHome })
    assert.equal(state.locale, 'zh')
    assert.equal(state.autoSource, 'dsh')
    assert.equal(state.preferenceSource, 'settings')
    assert.equal(state.saved, 'auto')

    state = resolveCliLanguage({ env: { ...baseEnv, DSH_CLI_LANGUAGE: 'english' }, configDir, dshHome })
    assert.equal(state.locale, 'en')
    assert.equal(state.preference, 'en')
    assert.equal(state.preferenceSource, 'env')

    state = resolveCliLanguage({
      env: { ...baseEnv, DSH_CLI_LANGUAGE: 'english' },
      configDir,
      dshHome,
      cliLanguage: 'zh',
    })
    assert.equal(state.locale, 'zh')
    assert.equal(state.preference, 'zh')
    assert.equal(state.preferenceSource, 'cli')

    state = resolveCliLanguage({
      env: { ...baseEnv, DSH_CLI_LANGUAGE: 'not-a-language' },
      configDir,
      dshHome,
      cliLanguage: 'en',
    })
    assert.equal(state.locale, 'en', 'CLI override wins without validating ignored env override')

    assert.throws(
      () => resolveCliLanguage({ env: { ...baseEnv, DSH_CLI_LANGUAGE: 'fr' }, configDir, dshHome }),
      (err: unknown) => err instanceof CliArgError && err.code === 'INVALID_ARG',
    )

    fs.rmSync(path.join(dshHome, 'cordis.patch.yml'))
    state = resolveCliLanguage({ env: { LANG: 'zh_CN.UTF-8' }, configDir, dshHome })
    assert.equal(state.locale, 'zh')
    assert.equal(state.autoSource, 'system')

    writeSettings(configDir, { version: 1, language: 'en' })
    state = resolveCliLanguage({ env: { LANG: 'zh_CN.UTF-8' }, configDir, dshHome })
    assert.equal(state.locale, 'en', 'explicit saved language overrides system locale')

    writeSettings(configDir, { version: 1, language: 'zh' })
    state = resolveCliLanguage({ env: { LANG: 'en_US.UTF-8' }, configDir, dshHome })
    assert.equal(state.locale, 'zh', 'explicit saved language overrides system locale')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('dsc --help follows persisted language, DSH app preference, and Auto fallback without edits', async () => {
  const tmp = makeTempDir('dsc-language-help-')
  try {
    const dshHome = path.join(tmp, 'dsh')
    const configDir = path.join(tmp, 'config')
    fs.mkdirSync(dshHome, { recursive: true })
    writeSettings(configDir, { version: 1, language: 'auto' })
    const env: NodeJS.ProcessEnv = {
      DSH_HOME: dshHome,
      DSH_CLI_CONFIG_DIR: configDir,
      LANG: 'en_US.UTF-8',
    }
    const common = { env, cwd: tmp, homedir: tmp }

    let res = await runCliCapture(['--help'], common)
    assert.match(res.out, /^Usage:/m)
    assert.doesNotMatch(res.out, /^用法:/m)

    writePatch(dshHome, 'cordis.patch.yml', '- id: locale\n  config:\n    preference: zh\n')
    res = await runCliCapture(['--help'], common)
    assert.match(res.out, /^用法:/m, 'Auto should follow DSH app language')

    writePatch(dshHome, 'cordis.patch.yml', '- id: locale\n  config:\n    preference: null\n')
    res = await runCliCapture(['--help'], { ...common, env: { ...env, LANG: 'zh_CN.UTF-8' } })
    assert.match(res.out, /^用法:/m, 'Auto should fall back to terminal locale when DSH preference is unset')

    fs.rmSync(path.join(dshHome, 'cordis.patch.yml'))
    res = await runCliCapture(['--help'], { ...common, env: { ...env, LANG: 'zh_CN.UTF-8' } })
    assert.match(res.out, /^用法:/m)

    res = await runCliCapture(['--help'], {
      ...common,
      env: { ...env, LANG: 'zh_CN.UTF-8', DSH_CLI_LANGUAGE: 'english' },
    })
    assert.match(res.out, /^Usage:/m)
    assert.deepEqual(readSettings(configDir), { version: 1, language: 'auto' })

    res = await runCliCapture(['--help', '--language', 'chinese'], {
      ...common,
      env: { ...env, LANG: 'en_US.UTF-8' },
    })
    assert.match(res.out, /^用法:/m)
    assert.deepEqual(readSettings(configDir), { version: 1, language: 'auto' })

    writeSettings(configDir, { version: 1, language: 'en' })
    res = await runCliCapture(['--help'], { ...common, env: { ...env, LANG: 'zh_CN.UTF-8' } })
    assert.match(res.out, /^Usage:/m, 'persisted explicit language overrides system locale')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('dsc language persists selection, prints localized status, and temporary overrides do not save', async () => {
  const tmp = makeTempDir('dsc-language-command-')
  try {
    const dshHome = path.join(tmp, 'dsh')
    const configDir = path.join(tmp, 'config')
    fs.mkdirSync(dshHome, { recursive: true })
    writeSettings(configDir, {
      version: 1,
      language: 'auto',
      futureTopLevel: { keep: true },
      defaults: { model: 'keep-model' },
    })
    const env: NodeJS.ProcessEnv = {
      DSH_HOME: dshHome,
      DSH_CLI_CONFIG_DIR: configDir,
      LANG: 'zh_CN.UTF-8',
    }
    const common = { env, cwd: tmp, homedir: tmp }

    let res = await runCliCapture(['language', 'english'], common)
    assert.equal(res.exitCode, 0)
    assert.equal(res.earlyExit, true)
    assert.match(res.out, /^Language saved: English$/m)
    assert.match(res.out, /^Current language: English \(en\)$/m)
    assert.deepEqual(readSettings(configDir), {
      version: 1,
      language: 'en',
      futureTopLevel: { keep: true },
      defaults: { model: 'keep-model' },
    })

    res = await runCliCapture(['--help'], common)
    assert.match(res.out, /^Usage:/m, 'saved English persists across restarts')

    res = await runCliCapture(['language', 'chinese'], {
      ...common,
      env: { ...env, LANG: 'en_US.UTF-8' },
    })
    assert.match(res.out, /^已保存语言：Chinese$/m)
    assert.match(res.out, /^当前语言：中文 \(zh\)$/m)
    assert.equal(readSettings(configDir).language, 'zh')

    res = await runCliCapture(['--help'], { ...common, env: { ...env, LANG: 'en_US.UTF-8' } })
    assert.match(res.out, /^用法:/m, 'saved Chinese persists across restarts')

    writePatch(dshHome, 'cordis.patch.yml', '- id: locale\n  config:\n    preference: en\n')
    res = await runCliCapture(['language', 'auto'], {
      ...common,
      env: { ...env, LANG: 'zh_CN.UTF-8' },
    })
    assert.match(res.out, /^Language saved: Auto$/m)
    assert.match(res.out, /^Current language: English \(en\)$/m)
    assert.match(res.out, /^Auto follows: DSH app language \(en\)/m)
    assert.equal(readSettings(configDir).language, 'auto')
    assert.equal(readSettings(configDir).futureTopLevel !== undefined, true)

    res = await runCliCapture(['language'], {
      ...common,
      env: { ...env, LANG: 'zh_CN.UTF-8', DSH_CLI_LANGUAGE: 'chinese' },
    })
    assert.match(res.out, /^当前语言：中文 \(zh\)$/m)
    assert.match(res.out, /^已保存语言：Auto$/m)
    assert.match(res.out, /^临时覆盖：DSH_CLI_LANGUAGE=chinese$/m)
    assert.match(res.out, /dsc language <auto\|chinese\|english>/)

    res = await runCliCapture(['language', '--language', 'english'], {
      ...common,
      env: { ...env, LANG: 'zh_CN.UTF-8' },
    })
    assert.match(res.out, /^Current language: English \(en\)$/m)
    assert.match(res.out, /^Temporary override: --language english$/m)
    assert.equal(readSettings(configDir).language, 'auto', 'temporary flag must not change saved language')

    await assert.rejects(
      () => runCliCapture(['language', 'fr'], common),
      (err: unknown) => err instanceof CliArgError && err.code === 'INVALID_ARG',
    )
    await assert.rejects(
      () => runCliCapture(['--help'], { ...common, env: { ...env, DSH_CLI_LANGUAGE: 'fr' } }),
      (err: unknown) => err instanceof CliArgError && err.code === 'INVALID_ARG',
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('parseCliArgs supports dsc language, --language, and rejects invalid values', () => {
  const tmp = makeTempDir('dsc-language-args-')
  try {
    const opts = { cwd: tmp, env: {}, homedir: tmp }
    const store = parseCliArgs(['language', 'english'], opts)
    assert.deepEqual(store.languageCommand, { preference: 'en' })
    assert.equal(store.showHelp, false)

    const status = parseCliArgs(['language'], opts)
    assert.deepEqual(status.languageCommand, {})

    const auto = parseCliArgs(['language', 'auto'], opts)
    assert.deepEqual(auto.languageCommand, { preference: 'auto' })

    const help = parseCliArgs(['language', '--help', '--language', 'chinese'], opts)
    assert.equal(help.showHelp, true)
    assert.equal(help.language, 'zh')
    assert.deepEqual(help.languageCommand, {})

    const rootHelp = parseCliArgs(['--help', '--language', 'english'], opts)
    assert.equal(rootHelp.showHelp, true)
    assert.equal(rootHelp.language, 'en')

    const settingHelp = parseCliArgs(['setting', '--help', '--language', 'chinese'], opts)
    assert.equal(settingHelp.showHelp, true)
    assert.equal(settingHelp.language, 'zh')

    const loginHelp = parseCliArgs(['login', '--help', '--language', 'english'], opts)
    assert.equal(loginHelp.showHelp, true)
    assert.equal(loginHelp.language, 'en')

    const aboutHelp = parseCliArgs(['about', '--help', '--language', 'chinese'], opts)
    assert.equal(aboutHelp.showHelp, true)
    assert.equal(aboutHelp.language, 'zh')

    const updateHelp = parseCliArgs(['update', '--help', '--language', 'english'], opts)
    assert.equal(updateHelp.showHelp, true)
    assert.equal(updateHelp.language, 'en')

    const completionHelp = parseCliArgs(['completion', '--help', '--language', 'chinese'], opts)
    assert.equal(completionHelp.showHelp, true)
    assert.equal(completionHelp.language, 'zh')

    for (const argv of [
      ['--language', 'fr'],
      ['language', 'fr'],
      ['language', 'english', 'chinese'],
      ['--language'],
    ]) {
      assert.throws(
        () => parseCliArgs(argv, opts),
        (err: unknown) => err instanceof CliArgError,
        `expected ${argv.join(' ')} to be rejected`,
      )
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('root help uses Usage -> Commons -> Other groups -> Options in both languages with aligned rows', () => {
  const en = formatHelpText('en')
  const zh = formatHelpText('zh')

  const enHeadings = ['Usage:', 'Examples:', 'Common Commands:', 'Other Commands:', 'Options:']
  const zhHeadings = ['用法:', '示例:', '常用命令:', '其它命令:', '选项:']
  for (const headings of [enHeadings, zhHeadings]) {
    const positions = headings.map((heading) => {
      const index = headings === enHeadings ? en.indexOf(heading) : zh.indexOf(heading)
      assert.ok(index >= 0, `missing heading ${heading}`)
      return index
    })
    assert.deepEqual([...positions].sort((a, b) => a - b), positions, `headings out of order: ${headings.join(' -> ')}`)
  }
  assert.equal(en.split('\n').length, zh.split('\n').length, 'en/zh help must share the same structure')

  const enCommon = sectionLines(en, 'Common Commands:', 'Other Commands:')
  assert.equal(enCommon.length, 4)
  assert.ok(enCommon.length < 10)
  const zhCommon = sectionLines(zh, '常用命令:', '其它命令:')
  assert.equal(zhCommon.length, enCommon.length)

  for (const expected of [
    'Account:',
    'Settings:',
    'Maintenance:',
    'Info:',
    'dsc setting provider',
    'dsc setting default',
    'dsc setting mcp',
    'dsc setting path',
    'dsc language [mode]',
    'dsc update [options]',
    'dsc completion [shell]',
    'dsc about',
  ]) {
    assert.ok(en.includes(expected), `English help missing ${expected}`)
  }
  for (const expected of [
    '账号:',
    '设置:',
    '维护:',
    '信息:',
    'dsc setting provider',
    'dsc setting default',
    'dsc setting mcp',
    'dsc setting path',
    'dsc language [mode]',
    'dsc update [options]',
    'dsc completion [shell]',
    'dsc about',
    '--language <mode>',
  ]) {
    assert.ok(zh.includes(expected), `Chinese help missing ${expected}`)
  }
  assert.ok(en.includes('--language <mode>'))
  assert.ok(en.includes('dsc language chinese'))

  const enOptions = sectionLines(en, 'Options:')
  const zhOptions = sectionLines(zh, '选项:')
  assert.equal(enOptions.length, zhOptions.length)
  assertRowsAligned(enCommon, 'en common')
  assertRowsAligned(enOptions, 'en options')
  assertRowsAligned(zhCommon, 'zh common')
  assertRowsAligned(zhOptions, 'zh options')

  const enOther = sectionLines(en, 'Other Commands:', 'Options:')
  assertRowsAligned(enOther, 'en other')
  const zhOther = sectionLines(zh, '其它命令:', '选项:')
  assertRowsAligned(zhOther, 'zh other')
  assert.ok(enOther.some((line) => line.trim() === 'Account:'))
  assert.ok(zhOther.some((line) => line.trim() === '账号:'))
  assert.equal(
    enOther.filter((line) => !line.trimEnd().endsWith(':')).length,
    zhOther.filter((line) => !line.trimEnd().endsWith(':')).length,
  )
})

test('subcommand help follows the selected language and keeps Usage, Examples, and Options aligned', async () => {
  const tmp = makeTempDir('dsc-language-subhelp-')
  try {
    const env: NodeJS.ProcessEnv = {
      DSH_HOME: path.join(tmp, 'dsh'),
      DSH_CLI_CONFIG_DIR: path.join(tmp, 'config'),
      LANG: 'en_US.UTF-8',
    }
    const common = { env, cwd: tmp, homedir: tmp }

    let res = await runCliCapture(['update', '--help'], common)
    assert.deepEqual(
      ['Usage:', 'Examples:', 'Options:'].map((h) => res.out.indexOf(h) >= 0),
      [true, true, true],
    )
    assert.ok(res.out.indexOf('Usage:') < res.out.indexOf('Examples:'))
    assert.ok(res.out.indexOf('Examples:') < res.out.indexOf('Options:'))
    assert.match(res.out, /--language <mode>/)

    res = await runCliCapture(['update', '--help', '--language', 'chinese'], common)
    assert.ok(res.out.indexOf('用法:') < res.out.indexOf('示例:'))
    assert.ok(res.out.indexOf('示例:') < res.out.indexOf('选项:'))
    assert.match(res.out, /--language <mode>/)

    res = await runCliCapture(['completion', '--help'], common)
    assert.match(res.out, /^Usage:$/m)
    assert.match(res.out, /^Examples:$/m)
    assert.match(res.out, /^Options:$/m)
    res = await runCliCapture(['completion', '--help'], { ...common, env: { ...env, LANG: 'zh_CN.UTF-8' } })
    assert.match(res.out, /^用法:$/m)
    assert.match(res.out, /^示例:$/m)
    assert.match(res.out, /^选项:$/m)

    res = await runCliCapture(['language', '--help', '--language', 'english'], common)
    assert.match(res.out, /^dsc language \(v/m)
    assert.match(res.out, /^Modes:$/m)
    assert.match(res.out, /\$DSH_HOME\/config\/dsh-cli\/settings\.json/)
    assert.match(res.out, /DSH_CLI_LANGUAGE/)
    assert.match(res.out, /auto, chinese, english/)

    res = await runCliCapture(['language', '--help'], { ...common, env: { ...env, LANG: 'zh_CN.UTF-8' } })
    assert.match(res.out, /^模式:$/m)
    assert.match(res.out, /DSH_CLI_LANGUAGE/)
    assert.equal(formatLanguageHelpText('en').split('\n').length, formatLanguageHelpText('zh').split('\n').length)

    res = await runCliCapture(['setting', '--help'], common)
    assert.match(res.out, /^dsc setting \(v/m)
    assert.match(res.out, /^Sections:$/m)
    assert.match(res.out, /^Options:$/m)
    res = await runCliCapture(['login', '--help', '--language', 'chinese'], common)
    assert.match(res.out, /^dsc login \(v/m)
    assert.match(res.out, /^用法:$/m)
    res = await runCliCapture(['logout', '--help'], { ...common, env: { ...env, LANG: 'zh_CN.UTF-8' } })
    assert.match(res.out, /^dsc logout \(v/m)
    res = await runCliCapture(['about', '--help'], common)
    assert.match(res.out, /^dsc about \(v/m)
    assert.match(res.out, /^Options:$/m)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
