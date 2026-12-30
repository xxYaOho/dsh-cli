import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { deriveProviderApiKeyEnv } from '../../dist/cli/settings-store.js'
import {
  CliArgError,
  DEFAULT_STARTUP_TIMEOUT_MS,
  formatHelpText,
  loadUserPrefs,
  parseCliArgs,
  readCliVersion,
  saveUserPrefs,
} from '../../dist/cli/args.js'

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('readCliVersion reads single source of truth from package.json and help uses dsc', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8'),
  ) as { version: string }
  assert.equal(readCliVersion(), pkg.version)
  assert.match(formatHelpText('en'), new RegExp(`dsc v${pkg.version.replace(/\./g, '\\.')}`))
  assert.match(formatHelpText('en'), /Usage:/)
  assert.match(formatHelpText('zh'), /用法:/)
})

test('enforces 5-level priority: CLI > DSH_CLI_* env > project .dsh-cli.json > user prefs > DSH default', () => {
  const tmp = makeTempDir('dsh-args-')
  const projDir = path.join(tmp, 'repo')
  const subDir = path.join(projDir, 'packages', 'sub')
  const configDir = path.join(tmp, 'config')
  fs.mkdirSync(path.join(projDir, '.git'), { recursive: true })
  fs.mkdirSync(subDir, { recursive: true })

  try {
    // 1. Bare run -> DSH default
    const bare = parseCliArgs([], { cwd: subDir, env: { DSH_CLI_CONFIG_DIR: configDir }, homedir: tmp })
    assert.equal(bare.routeSource, 'dsh default')
    assert.equal(bare.ephemeral, false)
    assert.equal(bare.useEphemeralCredentials, false)
    assert.equal(bare.startupTimeoutMs, DEFAULT_STARTUP_TIMEOUT_MS)
    assert.deepEqual(bare.selection, {})

    // 2. User prefs win over DSH default
    assert.equal(
      saveUserPrefs(configDir, { provider: 'user-p', model: 'user-m', effort: 'low', permission: 'workspace-write' }, { ephemeral: false }),
      true,
    )
    const fromUser = parseCliArgs([], { cwd: subDir, env: { DSH_CLI_CONFIG_DIR: configDir }, homedir: tmp })
    assert.equal(fromUser.selection.provider, 'user-p')
    assert.equal(fromUser.selection.model, 'user-m')
    assert.equal(fromUser.selection.effort, 'low')
    assert.equal(fromUser.routeSource, 'user settings')
    assert.equal(fromUser.ephemeral, false)

    // 3. Project config wins over user settings (.dsh-cli.json legacy still works)
    fs.writeFileSync(
      path.join(projDir, '.dsh-cli.json'),
      JSON.stringify({ provider: 'proj-p', model: 'proj-m', effort: 'medium' }),
    )
    const fromProj = parseCliArgs([], { cwd: subDir, env: { DSH_CLI_CONFIG_DIR: configDir }, homedir: tmp })
    assert.equal(fromProj.selection.provider, 'proj-p')
    assert.equal(fromProj.selection.model, 'proj-m')
    assert.equal(fromProj.selection.effort, 'medium')
    assert.equal(fromProj.routeSource, 'project .dsh-cli.json')
    assert.equal(fromProj.ephemeral, false)

    // 4. DSH_CLI_* env wins over project config and marks ephemeral
    const fromEnv = parseCliArgs([], {
      cwd: subDir,
      env: {
        DSH_CLI_CONFIG_DIR: configDir,
        DSH_CLI_PROVIDER: 'env-p',
        DSH_CLI_MODEL: 'env-m',
        DSH_CLI_EFFORT: 'high',
      },
      homedir: tmp,
    })
    assert.equal(fromEnv.selection.provider, 'env-p')
    assert.equal(fromEnv.selection.model, 'env-m')
    assert.equal(fromEnv.selection.effort, 'high')
    assert.equal(fromEnv.ephemeral, true)
    assert.equal(fromEnv.useEphemeralCredentials, false)

    // Ephemeral guard refuses to overwrite user prefs
    assert.equal(saveUserPrefs(configDir, { model: 'should-not-write' }, { ephemeral: true }), false)
    assert.equal(loadUserPrefs(configDir).model, 'user-m')

    // 5. CLI args win over env, --auto normalizes to --permission auto
    const fromCli = parseCliArgs(['--provider', 'cli-p', '-m', 'cli-m', '-e', 'xhigh', '--auto', '--cwd', projDir], {
      cwd: tmp,
      env: {
        DSH_CLI_CONFIG_DIR: configDir,
        DSH_CLI_PROVIDER: 'env-p',
        DSH_CLI_MODEL: 'env-m',
      },
      homedir: tmp,
    })
    assert.equal(fromCli.selection.provider, 'cli-p')
    assert.equal(fromCli.selection.model, 'cli-m')
    assert.equal(fromCli.selection.effort, 'xhigh')
    assert.equal(fromCli.permission, 'auto')
    assert.equal(fromCli.resolvedCwd, path.resolve(projDir))
    assert.equal(fromCli.ephemeral, true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('validates custom route, --reasoning-efforts, --no-reasoning, --env-credentials, -c/-r conflicts and bare -r', () => {
  const tmp = makeTempDir('dsh-args-val-')
  try {
    // Custom route with explicit --reasoning-efforts
    const custom = parseCliArgs(
      [
        '--provider',
        'teatin',
        '-m',
        'my-model',
        '-e',
        'high',
        '--api-key-env',
        'TEATIN_KEY',
        '--base-url',
        'http://127.0.0.1:9999/v1',
        '--models',
        'extra-1,extra-2',
        '--reasoning-efforts',
        'low,high',
      ],
      { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp },
    )
    assert.equal(custom.useEphemeralCredentials, true)
    assert.equal(custom.ephemeral, true)
    assert.deepEqual(custom.customRoute?.models, ['my-model', 'extra-1', 'extra-2'])
    assert.deepEqual(custom.customRoute?.reasoningEfforts, ['low', 'high'])

    // --env-credentials flips useEphemeralCredentials even without custom route
    const mcpOnly = parseCliArgs(['--env-credentials'], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    assert.equal(mcpOnly.useEphemeralCredentials, true)
    assert.equal(mcpOnly.customRoute, undefined)

    // Invalid thinking level rejected
    assert.throws(
      () => parseCliArgs(['--reasoning-efforts', 'low,turbo'], { cwd: tmp, env: {}, homedir: tmp }),
      (e: unknown) => e instanceof CliArgError && e.code === 'INVALID_ARG',
    )

    // -e not in --reasoning-efforts rejected
    assert.throws(
      () => parseCliArgs(['-e', 'max', '--reasoning-efforts', 'low,high'], { cwd: tmp, env: {}, homedir: tmp }),
      (e: unknown) => e instanceof CliArgError && e.code === 'CONFLICTING_ARGS',
    )

    // --no-reasoning + --reasoning-efforts rejected
    assert.throws(
      () => parseCliArgs(['--no-reasoning', '--reasoning-efforts', 'low'], { cwd: tmp, env: {}, homedir: tmp }),
      (e: unknown) => e instanceof CliArgError && e.code === 'CONFLICTING_ARGS',
    )

    // Bare -r without <sessionId> rejected with guidance
    assert.throws(
      () => parseCliArgs(['-r'], { cwd: tmp, env: {}, homedir: tmp }),
      (e: unknown) => e instanceof CliArgError && e.code === 'MISSING_SESSION_ID' && /use -c/.test(e.message),
    )

    // -c and -r conflict rejected
    assert.throws(
      () => parseCliArgs(['-c', '-r', 'sess-1'], { cwd: tmp, env: {}, homedir: tmp }),
      (e: unknown) => e instanceof CliArgError && e.code === 'CONFLICTING_ARGS',
    )

    // Explicit -e + --no-reasoning rejected
    assert.throws(
      () => parseCliArgs(['-e', 'high', '--no-reasoning'], { cwd: tmp, env: {}, homedir: tmp }),
      (e: unknown) => e instanceof CliArgError && e.code === 'CONFLICTING_ARGS',
    )

    // Saved prefs.effort must NOT break --reasoning-efforts or leak into --no-reasoning
    const cfgDir = path.join(tmp, 'prefs-guard')
    saveUserPrefs(cfgDir, { provider: 'saved-p', model: 'saved-m', effort: 'medium' }, { ephemeral: false })

    const narrowed = parseCliArgs(
      [
        '--provider',
        'teatin',
        '-m',
        'my-model',
        '--api-key-env',
        'TEATIN_KEY',
        '--base-url',
        'http://127.0.0.1:9999/v1',
        '--reasoning-efforts',
        'low,high',
      ],
      { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: cfgDir }, homedir: tmp },
    )
    assert.equal(narrowed.selection.effort, undefined)
    assert.deepEqual(narrowed.customRoute?.reasoningEfforts, ['low', 'high'])

    const noReason = parseCliArgs(
      [
        '--provider',
        'teatin',
        '-m',
        'my-model',
        '--api-key-env',
        'TEATIN_KEY',
        '--base-url',
        'http://127.0.0.1:9999/v1',
        '--no-reasoning',
      ],
      { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: cfgDir }, homedir: tmp },
    )
    assert.equal(noReason.selection.effort, undefined)
    assert.equal(noReason.customRoute?.reasoningEfforts, false)

    // --help and --version short-circuit before env validation
    const helpRes = parseCliArgs(['--help'], {
      cwd: tmp,
      env: { DSH_CLI_STARTUP_TIMEOUT_MS: 'not-a-number', DSH_CLI_BASE_URL: 'http://incomplete' },
      homedir: tmp,
    })
    assert.equal(helpRes.showHelp, true)

    // Malformed .dsh-cli.json fails loudly
    const badProj = path.join(tmp, 'bad-proj')
    fs.mkdirSync(badProj, { recursive: true })
    fs.writeFileSync(path.join(badProj, '.dsh-cli.json'), '{not-valid-json')
    assert.throws(
      () => parseCliArgs([], { cwd: badProj, env: { DSH_CLI_CONFIG_DIR: cfgDir }, homedir: tmp }),
      (e: unknown) => e instanceof CliArgError && e.code === 'INVALID_CONFIG',
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('custom route and persisted provider input capability flags parse, validate, and override', () => {
  const tmp = makeTempDir('dsh-args-input-modalities-')
  try {
    const routeArgs = [
      '--provider', 'gateway',
      '-m', 'vision-model',
      '--api-key-env', 'GATEWAY_KEY',
      '--base-url', 'http://127.0.0.1:9999/v1',
    ]
    const unconfigured = parseCliArgs(routeArgs, { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    assert.equal(unconfigured.customRoute?.input, undefined)
    assert.equal(unconfigured.customRoute?.defaultInput, undefined)

    const flagged = parseCliArgs(
      [...routeArgs, '--input', 'image,text,image', '--default-input', 'text,text'],
      { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp },
    )
    assert.deepEqual(flagged.customRoute?.input, ['image', 'text'])
    assert.deepEqual(flagged.customRoute?.defaultInput, ['text'])

    const fromEnv = parseCliArgs(routeArgs, {
      cwd: tmp,
      env: {
        DSH_CLI_CONFIG_DIR: tmp,
        DSH_CLI_INPUT: 'text,image',
        DSH_CLI_DEFAULT_INPUT: 'image',
      },
      homedir: tmp,
    })
    assert.deepEqual(fromEnv.customRoute?.input, ['text', 'image'])
    assert.deepEqual(fromEnv.customRoute?.defaultInput, ['image'])
    assert.equal(fromEnv.ephemeral, true)

    for (const bad of ['audio', 'text,audio', '', ',']) {
      assert.throws(
        () => parseCliArgs([...routeArgs, '--input', bad], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp }),
        (error: unknown) => error instanceof CliArgError && error.code === 'INVALID_ARG',
        `expected invalid --input "${bad}" to be rejected`,
      )
    }
    assert.throws(
      () => parseCliArgs(['--provider', 'gateway', '-m', 'm', '--default-input', 'text'], {
        cwd: tmp,
        env: { DSH_CLI_CONFIG_DIR: tmp },
        homedir: tmp,
      }),
      (error: unknown) => error instanceof CliArgError && error.code === 'INVALID_ARG',
    )

    const configDir = path.join(tmp, 'cfg')
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(
      path.join(configDir, 'settings.json'),
      JSON.stringify({
        version: 1,
        providers: {
          gateway: {
            api: 'openai-completions',
            baseURL: 'http://127.0.0.1:9999/v1',
            apiKeyEnv: 'GATEWAY_KEY',
            models: ['m-one', { id: 'm-two', name: 'M Two', input: ['text'] }],
          },
          catalogish: { apiKeyEnv: 'GATEWAY_KEY' },
        },
      }),
    )
    const persistedPlain = parseCliArgs(['--provider', 'gateway', '-m', 'm-two'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: configDir },
      homedir: tmp,
    })
    assert.deepEqual(persistedPlain.providers.gateway?.models, ['m-one', { id: 'm-two', name: 'M Two', input: ['text'] }])
    const persistedOverride = parseCliArgs(
      ['--provider', 'gateway', '-m', 'm-one', '--input', 'text,image', '--default-input', 'text'],
      { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: configDir }, homedir: tmp },
    )
    assert.equal(persistedOverride.customRoute, undefined)
    assert.deepEqual(persistedOverride.providers.gateway?.defaultInput, ['text'])
    assert.deepEqual(persistedOverride.providers.gateway?.models, [
      { id: 'm-one', input: ['text', 'image'] },
      { id: 'm-two', name: 'M Two', input: ['text', 'image'] },
    ])
    assert.equal(persistedOverride.providers.catalogish?.defaultInput, undefined)

    assert.throws(
      () => parseCliArgs(['--provider', 'catalogish', '-m', 'm', '--input', 'text,image'], {
        cwd: tmp,
        env: { DSH_CLI_CONFIG_DIR: configDir },
        homedir: tmp,
      }),
      (error: unknown) => error instanceof CliArgError && error.code === 'INVALID_ARG',
    )
    const persistedDefaultOnly = parseCliArgs(['--provider', 'catalogish', '-m', 'm', '--default-input', 'text,image'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: configDir },
      homedir: tmp,
    })
    assert.deepEqual(persistedDefaultOnly.providers.catalogish?.defaultInput, ['text', 'image'])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('multimodal boolean switch maps to model input with precedence, aliases, and conflict checks', () => {
  const tmp = makeTempDir('dsh-args-multimodal-')
  try {
    const routeArgs = [
      '--provider', 'gateway',
      '-m', 'vision-model',
      '--models', 'extra-model',
      '--api-key-env', 'GATEWAY_KEY',
      '--base-url', 'http://127.0.0.1:9999/v1',
    ]
    const on = parseCliArgs([...routeArgs, '--multimodal'], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    assert.deepEqual(on.customRoute?.modelInputs, { 'vision-model': ['text', 'image'] })
    assert.equal(on.customRoute?.input, undefined)
    assert.equal(on.ephemeral, true)

    const off = parseCliArgs([...routeArgs, '--no-multimodal'], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    assert.deepEqual(off.customRoute?.modelInputs, { 'vision-model': ['text'] })
    const equalsOff = parseCliArgs([...routeArgs, '--multimodal=false'], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    assert.deepEqual(equalsOff.customRoute?.modelInputs, { 'vision-model': ['text'] })

    const fromPrimaryEnv = parseCliArgs(routeArgs, {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: tmp, DSH_CLI_MULTIMODAL: 'true' },
      homedir: tmp,
    })
    assert.deepEqual(fromPrimaryEnv.customRoute?.modelInputs, { 'vision-model': ['text', 'image'] })
    assert.equal(fromPrimaryEnv.ephemeral, true)
    const fromAliasEnv = parseCliArgs(routeArgs, {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: tmp, DSC_MULTIMODAL: 'false' },
      homedir: tmp,
    })
    assert.deepEqual(fromAliasEnv.customRoute?.modelInputs, { 'vision-model': ['text'] })
    const cliWinsOverEnv = parseCliArgs([...routeArgs, '--multimodal'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: tmp, DSH_CLI_MULTIMODAL: 'false' },
      homedir: tmp,
    })
    assert.deepEqual(cliWinsOverEnv.customRoute?.modelInputs, { 'vision-model': ['text', 'image'] })

    for (const badEnv of ['maybe', '1']) {
      assert.throws(
        () => parseCliArgs(routeArgs, { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp, DSH_CLI_MULTIMODAL: badEnv }, homedir: tmp }),
        (error: unknown) => error instanceof CliArgError && error.code === 'INVALID_ARG',
      )
    }
    assert.throws(
      () => parseCliArgs([...routeArgs, '--multimodal=yes'], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp }),
      (error: unknown) => error instanceof CliArgError && error.code === 'INVALID_ARG',
    )
    assert.throws(
      () => parseCliArgs(routeArgs, {
        cwd: tmp,
        env: { DSH_CLI_CONFIG_DIR: tmp, DSH_CLI_MULTIMODAL: 'true', DSC_MULTIMODAL: 'false' },
        homedir: tmp,
      }),
      (error: unknown) => error instanceof CliArgError && error.code === 'CONFLICTING_ARGS',
    )
    assert.throws(
      () => parseCliArgs([...routeArgs, '--multimodal', '--no-multimodal'], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp }),
      (error: unknown) => error instanceof CliArgError && error.code === 'CONFLICTING_ARGS',
    )
    assert.throws(
      () => parseCliArgs([...routeArgs, '--multimodal', '--input', 'text'], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp }),
      (error: unknown) => error instanceof CliArgError && error.code === 'CONFLICTING_ARGS',
    )
    assert.throws(
      () => parseCliArgs(routeArgs, {
        cwd: tmp,
        env: { DSH_CLI_CONFIG_DIR: tmp, DSH_CLI_MULTIMODAL: 'true', DSH_CLI_INPUT: 'text' },
        homedir: tmp,
      }),
      (error: unknown) => error instanceof CliArgError && error.code === 'CONFLICTING_ARGS',
    )
    assert.throws(
      () => parseCliArgs([...routeArgs, '--multimodal=true', '--input', 'text,image'], {
        cwd: tmp,
        env: { DSH_CLI_CONFIG_DIR: tmp },
        homedir: tmp,
      }),
      (error: unknown) => error instanceof CliArgError && error.code === 'CONFLICTING_ARGS',
    )
    const withDefaultInput = parseCliArgs([...routeArgs, '--multimodal', '--default-input', 'text'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: tmp },
      homedir: tmp,
    })
    assert.deepEqual(withDefaultInput.customRoute?.modelInputs, { 'vision-model': ['text', 'image'] })
    assert.deepEqual(withDefaultInput.customRoute?.defaultInput, ['text'])

    const configDir = path.join(tmp, 'cfg')
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(
      path.join(configDir, 'settings.json'),
      JSON.stringify({
        version: 1,
        providers: {
          gateway: {
            api: 'openai-completions',
            baseURL: 'http://127.0.0.1:9999/v1',
            apiKeyEnv: 'GATEWAY_KEY',
            multimodal: true,
            models: [
              'm-one',
              { id: 'm-two', name: 'M Two', multimodal: false },
              { id: 'm-three', name: 'M Three', input: ['text'] },
            ],
          },
          catalogish: { apiKeyEnv: 'GATEWAY_KEY' },
        },
      }),
    )
    const configured = parseCliArgs(['--provider', 'gateway', '-m', 'm-one'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: configDir },
      homedir: tmp,
    })
    assert.equal(configured.providers.gateway?.multimodal, true)
    assert.deepEqual(configured.providers.gateway?.models, [
      'm-one',
      { id: 'm-two', name: 'M Two', multimodal: false },
      { id: 'm-three', name: 'M Three', input: ['text'] },
    ])

    const persistedOn = parseCliArgs(['--provider', 'gateway', '-m', 'm-one', '--multimodal'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: configDir },
      homedir: tmp,
    })
    assert.deepEqual(persistedOn.providers.gateway?.models, [
      { id: 'm-one', input: ['text', 'image'] },
      { id: 'm-two', name: 'M Two', multimodal: false },
      { id: 'm-three', name: 'M Three', input: ['text'] },
    ])
    assert.equal(persistedOn.providers.gateway?.multimodal, true)
    assert.equal(persistedOn.customRoute, undefined)

    const persistedOffReplacesBool = parseCliArgs(['--provider', 'gateway', '-m', 'm-two', '--no-multimodal'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: configDir },
      homedir: tmp,
    })
    const mTwo = persistedOffReplacesBool.providers.gateway?.models?.[1]
    assert.deepEqual(mTwo, { id: 'm-two', name: 'M Two', input: ['text'] })
    assert.equal(typeof mTwo === 'object' && mTwo !== null && Object.hasOwn(mTwo, 'multimodal'), false)

    const persistedDefaultInputOverridesBool = parseCliArgs(['--provider', 'gateway', '-m', 'm-one', '--default-input', 'text'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: configDir },
      homedir: tmp,
    })
    assert.equal(persistedDefaultInputOverridesBool.providers.gateway?.multimodal, undefined)
    assert.deepEqual(persistedDefaultInputOverridesBool.providers.gateway?.defaultInput, ['text'])

    assert.throws(
      () => parseCliArgs(['--provider', 'gateway', '-m', 'missing', '--multimodal'], {
        cwd: tmp,
        env: { DSH_CLI_CONFIG_DIR: configDir },
        homedir: tmp,
      }),
      (error: unknown) => error instanceof CliArgError && error.code === 'INVALID_ARG',
    )
    assert.throws(
      () => parseCliArgs(['--provider', 'catalogish', '-m', 'm', '--multimodal'], {
        cwd: tmp,
        env: { DSH_CLI_CONFIG_DIR: configDir },
        homedir: tmp,
      }),
      (error: unknown) => error instanceof CliArgError && error.code === 'INVALID_ARG',
    )

    // Settings validation: boolean switch is mutually exclusive with advanced arrays and must be boolean.
    const badDir = path.join(tmp, 'bad-cfg')
    fs.mkdirSync(badDir, { recursive: true })
    for (const [label, provider] of [
      ['provider-both', { apiKeyEnv: 'K', multimodal: true, defaultInput: ['text'], models: ['m'] }],
      ['model-both', { apiKeyEnv: 'K', models: [{ id: 'm', multimodal: true, input: ['text'] }] }],
      ['provider-type', { apiKeyEnv: 'K', multimodal: 'yes', models: ['m'] }],
      ['model-type', { apiKeyEnv: 'K', models: [{ id: 'm', multimodal: 1 }] }],
    ] as const) {
      fs.writeFileSync(path.join(badDir, 'settings.json'), JSON.stringify({ version: 1, providers: { bad: provider } }))
      assert.throws(
        () => parseCliArgs([], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: badDir }, homedir: tmp }),
        (error: unknown) => error instanceof CliArgError && error.code === 'INVALID_CONFIG',
        `expected settings conflict/type rejection for ${label}`,
      )
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('follows DSH > .agents > self precedence for user settings, legacy prefs fallback, project configs, and dsc setting subcommands', () => {
  const tmp = makeTempDir('dsh-args-hierarchy-')
  const fakeHome = path.join(tmp, 'home')
  const dshHome = path.join(fakeHome, '.dsh')
  const repo = path.join(tmp, 'repo')
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
  fs.mkdirSync(path.join(fakeHome, '.config', 'dsh-cli'), { recursive: true })

  try {
    // 1. Default configDir lives under $DSH_HOME/config/dsh-cli/settings.json
    const defCfg = parseCliArgs([], { cwd: repo, env: {}, homedir: fakeHome })
    assert.equal(defCfg.configDir, path.join(dshHome, 'config', 'dsh-cli'))
    assert.equal(defCfg.settingsPath, path.join(dshHome, 'config', 'dsh-cli', 'settings.json'))
    assert.equal(defCfg.agentsHome, path.join(fakeHome, '.agents'))

    // 2. Legacy ~/.config/dsh-cli/prefs.json read-only fallback when settings.json is absent
    const legacyPath = path.join(fakeHome, '.config', 'dsh-cli', 'prefs.json')
    fs.writeFileSync(legacyPath, JSON.stringify({ provider: 'legacy-p', model: 'legacy-m' }))
    const fromLegacy = parseCliArgs([], { cwd: repo, env: {}, homedir: fakeHome })
    assert.equal(fromLegacy.selection.provider, 'legacy-p')
    assert.equal(fromLegacy.selection.model, 'legacy-m')
    assert.equal(fromLegacy.legacyPrefsPath, legacyPath)
    assert.equal(fromLegacy.routeSource, 'user prefs (legacy)')

    // 3. New settings.json supersedes legacy prefs and keeps persisted providers without isolating credentials
    fs.mkdirSync(path.join(dshHome, 'config', 'dsh-cli'), { recursive: true })
    fs.writeFileSync(
      path.join(dshHome, 'config', 'dsh-cli', 'settings.json'),
      JSON.stringify({
        version: 1,
        defaults: { provider: 'anthropic', model: 'claude-sonnet-4-5', mode: 'ptc' },
        providers: {
          anthropic: { apiKeyEnv: 'ANTHROPIC_API_KEY' },
        },
      }),
    )
    const fromSettings = parseCliArgs([], { cwd: repo, env: {}, homedir: fakeHome })
    assert.equal(fromSettings.selection.provider, 'anthropic')
    assert.equal(fromSettings.mode, 'ptc')
    assert.equal(fromSettings.providers.anthropic?.apiKeyEnv, 'ANTHROPIC_API_KEY')
    assert.equal(fromSettings.providerSources.anthropic, 'user')
    assert.equal(fromSettings.useEphemeralCredentials, false)

    // 4. Project config precedence: .dsh/cli.json > .agents/dsh-cli.json > .dsh-cli.json
    fs.writeFileSync(path.join(repo, '.dsh-cli.json'), JSON.stringify({ model: 'legacy-root-m' }))
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true })
    fs.writeFileSync(
      path.join(repo, '.agents', 'dsh-cli.json'),
      JSON.stringify({
        version: 1,
        defaults: { model: 'agents-m' },
        providers: { 'proj-gw': { api: 'openai-completions', baseURL: 'http://127.0.0.1:8080/v1', apiKeyEnv: 'GW_KEY', models: ['m1'] } },
      }),
    )
    const fromAgentsProj = parseCliArgs([], { cwd: repo, env: {}, homedir: fakeHome })
    assert.equal(fromAgentsProj.selection.model, 'agents-m')
    assert.equal(fromAgentsProj.routeSource, 'project .agents/dsh-cli.json')
    assert.equal(fromAgentsProj.providerSources['proj-gw'], 'project')

    fs.mkdirSync(path.join(repo, '.dsh'), { recursive: true })
    fs.writeFileSync(
      path.join(repo, '.dsh', 'cli.json'),
      JSON.stringify({ version: 1, defaults: { model: 'dsh-proj-m' } }),
    )
    const fromDshProj = parseCliArgs([], { cwd: repo, env: {}, homedir: fakeHome })
    assert.equal(fromDshProj.selection.model, 'dsh-proj-m')
    assert.equal(fromDshProj.routeSource, 'project .dsh/cli.json')

    // 5. `dsc setting` subcommands and aliases
    assert.equal(parseCliArgs(['setting'], { cwd: repo, env: {}, homedir: fakeHome }).settingCommand?.section, 'home')
    assert.equal(parseCliArgs(['settings', 'providers'], { cwd: repo, env: {}, homedir: fakeHome }).settingCommand?.section, 'provider')
    assert.equal(parseCliArgs(['setting', 'default'], { cwd: repo, env: {}, homedir: fakeHome }).settingCommand?.section, 'default')
    assert.equal(parseCliArgs(['setting', 'mcp'], { cwd: repo, env: {}, homedir: fakeHome }).settingCommand?.section, 'mcp')
    assert.equal(parseCliArgs(['setting', 'paths'], { cwd: repo, env: {}, homedir: fakeHome }).settingCommand?.section, 'path')

    assert.throws(
      () => parseCliArgs(['setting', 'unknown-tab'], { cwd: repo, env: {}, homedir: fakeHome }),
      (e: unknown) => e instanceof CliArgError && e.code === 'UNKNOWN_SETTING_SECTION',
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('parses dsc login / dsc logout subcommands, documents them in help, and derives provider env names', () => {
  const tmp = makeTempDir('dsh-args-auth-')
  try {
    const login = parseCliArgs(['login'], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    assert.equal(login.authCommand, 'login')
    assert.equal(login.settingCommand, undefined)

    const logout = parseCliArgs(['logout', '--cwd', tmp], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    assert.equal(logout.authCommand, 'logout')
    assert.equal(logout.resolvedCwd, tmp)

    const bare = parseCliArgs([], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    assert.equal(bare.authCommand, undefined)

    const helpLogin = parseCliArgs(['login', '--help'], { cwd: tmp, env: {}, homedir: tmp })
    assert.equal(helpLogin.showHelp, true)
    assert.equal(helpLogin.authCommand, 'login')

    assert.throws(
      () => parseCliArgs(['login', 'extra-positional'], { cwd: tmp, env: {}, homedir: tmp }),
      (e: unknown) => e instanceof CliArgError && e.code === 'UNKNOWN_ARG',
    )

    const zhHelp = formatHelpText('zh')
    const enHelp = formatHelpText('en')
    for (const help of [zhHelp, enHelp]) {
      assert.match(help, /dsc login\b/)
      assert.match(help, /dsc logout\b/)
    }

    assert.equal(deriveProviderApiKeyEnv('my-gw'), 'MY_GW_API_KEY')
    assert.equal(deriveProviderApiKeyEnv('anthropic'), 'ANTHROPIC_API_KEY')
    assert.equal(deriveProviderApiKeyEnv('my.custom--gw'), 'MY_CUSTOM_GW_API_KEY')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('--dsh-home overrides DSH_HOME for main conversation without triggering ephemeral credentials', () => {
  const tmp = makeTempDir('dsh-args-home-')
  const fakeHome = path.join(tmp, 'home')
  fs.mkdirSync(fakeHome, { recursive: true })
  try {
    const flagHome = path.join(tmp, 'flag-home')
    const envHome = path.join(tmp, 'env-home')

    // Flag wins over DSH_HOME; configDir and settingsPath follow the resolved dshHome
    const fromFlag = parseCliArgs(['--dsh-home', flagHome], {
      cwd: tmp,
      env: { DSH_HOME: envHome },
      homedir: fakeHome,
    })
    assert.equal(fromFlag.dshHome, flagHome)
    assert.equal(fromFlag.configDir, path.join(flagHome, 'config', 'dsh-cli'))
    assert.equal(fromFlag.settingsPath, path.join(flagHome, 'config', 'dsh-cli', 'settings.json'))
    assert.equal(fromFlag.useEphemeralCredentials, false)
    assert.equal(fromFlag.ephemeral, false)

    // ~ expansion and relative path resolution
    const tilde = parseCliArgs(['--dsh-home', '~/custom-dsh'], { cwd: tmp, env: {}, homedir: fakeHome })
    assert.equal(tilde.dshHome, path.join(fakeHome, 'custom-dsh'))
    assert.equal(tilde.configDir, path.join(fakeHome, 'custom-dsh', 'config', 'dsh-cli'))

    const relative = parseCliArgs(['--dsh-home', 'rel-dsh'], { cwd: tmp, env: {}, homedir: fakeHome })
    assert.equal(relative.dshHome, path.resolve('rel-dsh'))

    // Priority: flag > env DSH_HOME > ~/.dsh
    const fromEnv = parseCliArgs([], { cwd: tmp, env: { DSH_HOME: envHome }, homedir: fakeHome })
    assert.equal(fromEnv.dshHome, envHome)
    const fallback = parseCliArgs([], { cwd: tmp, env: {}, homedir: fakeHome })
    assert.equal(fallback.dshHome, path.join(fakeHome, '.dsh'))
    assert.equal(fallback.configDir, path.join(fakeHome, '.dsh', 'config', 'dsh-cli'))

    // Missing or empty values throw CliArgError
    for (const argv of [
      ['--dsh-home'],
      ['--dsh-home', ''],
      ['--dsh-home', '   '],
      ['--dsh-home', '--cwd', tmp],
    ]) {
      assert.throws(
        () => parseCliArgs(argv, { cwd: tmp, env: {}, homedir: fakeHome }),
        (e: unknown) => e instanceof CliArgError && e.code === 'MISSING_VALUE',
      )
    }

    // Subcommands about/setting/login do not accept --dsh-home
    for (const argv of [
      ['about', '--dsh-home', flagHome],
      ['setting', '--dsh-home', flagHome],
      ['login', '--dsh-home', flagHome],
    ]) {
      assert.throws(
        () => parseCliArgs(argv, { cwd: tmp, env: {}, homedir: fakeHome }),
        (e: unknown) => e instanceof CliArgError && e.code === 'UNKNOWN_ARG',
      )
    }

    // Help documents the flag in both locales
    assert.match(formatHelpText('zh'), /--dsh-home <path>/)
    assert.match(formatHelpText('en'), /--dsh-home <path>/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('parseCliArgs main chat extracts auxiliary env/settings/initial rows without triggering ephemeral overrides', () => {
  const tmp = makeTempDir('dsc-aux-args-')
  try {
    const dshHome = path.join(tmp, 'dsh-home')
    const configDir = path.join(dshHome, 'config', 'dsh-cli')
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(
      path.join(configDir, 'settings.json'),
      JSON.stringify({
        version: 1,
        auxiliary: {
          model: 'settings-shared',
          title: 'settings-title',
          reasoningEffort: 'low',
        },
      }),
      { mode: 0o600 },
    )
    fs.writeFileSync(
      path.join(dshHome, 'cordis.patch.yml'),
      "- id: auxiliary-model-translation\n  config:\n    model: primary\n",
      'utf8',
    )

    const baseEnv = {
      DSH_HOME: dshHome,
      DSH_CLI_AUXILIARY_MODEL: '  env-provider/env-shared  ',
      DSH_CLI_AUXILIARY_TITLE_MODEL: '   ',
      DSH_CLI_AUXILIARY_AUTO_REVIEW_MODEL: ' / ',
    }
    const cfg = parseCliArgs([], { cwd: tmp, env: baseEnv, homedir: tmp })
    assert.deepEqual(cfg.auxiliaryEnv, {
      DSH_CLI_AUXILIARY_MODEL: 'env-provider/env-shared',
      DSH_CLI_AUXILIARY_AUTO_REVIEW_MODEL: '/',
    })
    assert.deepEqual(cfg.auxiliarySettings, {
      model: 'settings-shared',
      title: 'settings-title',
      reasoningEffort: 'low',
    })
    assert.deepEqual(cfg.auxiliaryInitialRows, [
      { id: 'auxiliary-model-session-title', config: { model: 'primary' } },
      { id: 'auxiliary-model-timeline-report', config: { model: 'primary' } },
      { id: 'auxiliary-model-auto-review', config: { model: 'primary' } },
    ])
    assert.equal(cfg.ephemeral, false)
    assert.equal(cfg.useEphemeralCredentials, false)
    assert.equal(cfg.routeSource, 'dsh default')
    assert.deepEqual(cfg.selection, {})

    const bare = parseCliArgs([], { cwd: tmp, env: { DSH_HOME: dshHome }, homedir: tmp })
    assert.deepEqual(bare.auxiliaryEnv, {})
    assert.deepEqual(bare.auxiliarySettings, { model: 'settings-shared', title: 'settings-title', reasoningEffort: 'low' })

    for (const argv of [['setting', 'default'], ['login'], ['logout'], ['about'], ['--help']]) {
      const sub = parseCliArgs(argv, { cwd: tmp, env: baseEnv, homedir: tmp })
      assert.equal(sub.auxiliaryEnv, undefined, `${argv[0]} must not carry auxiliaryEnv`)
      assert.equal(sub.auxiliarySettings, undefined, `${argv[0]} must not carry auxiliarySettings`)
      assert.equal(sub.auxiliaryInitialRows, undefined, `${argv[0]} must not carry auxiliaryInitialRows`)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('login/logout/setting ignore chat custom-route/ephemeral env vars and reject chat flags', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-sub-iso-'))
  try {
    const env: NodeJS.ProcessEnv = {
      DSH_HOME: path.join(tmp, 'dsh'),
      DSH_CLI_CONFIG_DIR: path.join(tmp, 'cfg'),
      DSH_CLI_ENV_CREDENTIALS: '1',
      DSH_CLI_BASE_URL: 'https://partial.example/v1',
    }
    for (const argv of [['login'], ['logout'], ['setting'], ['setting', 'provider']]) {
      const cfg = parseCliArgs(argv, { cwd: tmp, env, homedir: tmp })
      assert.equal(cfg.useEphemeralCredentials, false, `${argv.join(' ')} must not use ephemeral credentials`)
      assert.equal(cfg.ephemeral, false, `${argv.join(' ')} must not be ephemeral`)
      assert.equal(cfg.customRoute, undefined, `${argv.join(' ')} must not carry customRoute`)
    }
    for (const bad of [
      ['login', '--provider', 'acme'],
      ['logout', '--env-credentials'],
      ['setting', '-m', 'deepseek-chat'],
      ['setting', '--auto'],
    ]) {
      assert.throws(
        () => parseCliArgs(bad, { cwd: tmp, env, homedir: tmp }),
        (err: unknown) => err instanceof CliArgError && err.code === 'UNKNOWN_ARG',
      )
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('leading --language <mode> works before any subcommand and trailing --language overrides it', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-lead-lang-'))
  try {
    const env: NodeJS.ProcessEnv = { DSH_HOME: path.join(tmp, 'dsh'), DSH_CLI_CONFIG_DIR: path.join(tmp, 'cfg') }
    const u = parseCliArgs(['--language', 'english', 'update', '--yes'], { cwd: tmp, env, homedir: tmp })
    assert.equal(u.language, 'en')
    assert.equal(u.updateCommand?.yes, true)

    const s = parseCliArgs(['--language', 'english', 'setting', 'default'], { cwd: tmp, env, homedir: tmp })
    assert.equal(s.language, 'en')
    assert.equal(s.settingCommand?.section, 'default')

    const l = parseCliArgs(['--language', 'english', 'login', '--language', 'chinese'], { cwd: tmp, env, homedir: tmp })
    assert.equal(l.language, 'zh')
    assert.equal(l.authCommand, 'login')

    const a = parseCliArgs(['--language', 'english', 'about'], { cwd: tmp, env, homedir: tmp })
    assert.equal(a.language, 'en')
    assert.equal(a.aboutCommand, true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
