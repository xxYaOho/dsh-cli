import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseCliArgs } from '../../dist/cli/args.js'
import {
  buildRuntimePatch,
  updateRuntimePatchAuxiliaryRows,
  writeRuntimePatchDocument,
} from '../../dist/cli/patch-builder.js'
import { ensureBaseProfile } from '../../dist/cli/profile-bootstrap.js'

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('ensureBaseProfile creates minimal dsh-base profile idempotently without touching other files', () => {
  const tmp = makeTempDir('dsh-prof-')
  const dshHome = path.join(tmp, 'dsh-home')
  fs.mkdirSync(dshHome, { recursive: true })
  fs.writeFileSync(path.join(dshHome, '.credentials.yaml'), 'refs:\n  KEEP: secret\n')
  fs.writeFileSync(path.join(dshHome, 'cordis.patch.yml'), '# user global\n')

  try {
    const first = ensureBaseProfile(dshHome)
    assert.equal(first.created, true)
    const manifest = JSON.parse(fs.readFileSync(first.manifestPath, 'utf8')) as {
      dsh: { profile: { bundles: string[] } }
    }
    assert.deepEqual(manifest.dsh.profile.bundles, [
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-sdk-app',
      '@deepseek-ai/dsh-sdk-preset',
    ])

    const second = ensureBaseProfile(dshHome)
    assert.equal(second.created, false)

    // Upgrades legacy 1-bundle dsh-base profile manifest in place
    fs.writeFileSync(
      first.manifestPath,
      JSON.stringify({ private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }) + '\n',
    )
    ensureBaseProfile(dshHome)
    const upgraded = JSON.parse(fs.readFileSync(first.manifestPath, 'utf8')) as {
      dsh: { profile: { bundles: string[] } }
    }
    assert.deepEqual(upgraded.dsh.profile.bundles, [
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-sdk-app',
      '@deepseek-ai/dsh-sdk-preset',
    ])

    // Verify existing files untouched
    assert.equal(fs.readFileSync(path.join(dshHome, '.credentials.yaml'), 'utf8'), 'refs:\n  KEEP: secret\n')
    assert.equal(fs.readFileSync(path.join(dshHome, 'cordis.patch.yml'), 'utf8'), '# user global\n')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('buildRuntimePatch supports both normal mode (keeps global credentials) and override mode (0600 ephemeral credentials + full models/efforts + zero plaintext)', () => {
  const tmp = makeTempDir('dsh-patch-')
  try {
    // 1. Normal mode (no env credentials override)
    const normalRunDir = path.join(tmp, 'run-normal')
    const normalCfg = parseCliArgs([], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    const normalBuilt = buildRuntimePatch({
      runDir: normalRunDir,
      socketPath: path.join(normalRunDir, 'b.sock'),
      bridgeModulePath: '/abs/dist/bridge/index.js',
      config: normalCfg,
      mcpServers: {},
    })
    assert.equal(normalBuilt.ephemeralCredentialsPath, null)
    assert.equal(fs.statSync(normalRunDir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(normalBuilt.patchPath).mode & 0o777, 0o600)
    const normalRaw = fs.readFileSync(normalBuilt.patchPath, 'utf8')
    assert.equal(normalRaw.includes('"id": "credentials"'), false)

    // 2. Custom teatin route with --reasoning-efforts and secret value in process.env
    const overrideRunDir = path.join(tmp, 'run-override')
    const secretVal = 'SUPER_SECRET_KEY_NEVER_ON_DISK_987654'
    const overrideCfg = parseCliArgs(
      [
        '--provider',
        'teatin-route',
        '-m',
        'model-a',
        '-e',
        'high',
        '--models',
        'model-b',
        '--input',
        'text,image',
        '--default-input',
        'text',
        '--reasoning-efforts',
        'low,high',
        '--api-key-env',
        'MY_ROUTE_TOKEN',
        '--base-url',
        'http://127.0.0.1:18080/v1',
      ],
      {
        cwd: tmp,
        env: { DSH_CLI_CONFIG_DIR: tmp, MY_ROUTE_TOKEN: secretVal },
        homedir: tmp,
      },
    )
    const overrideBuilt = buildRuntimePatch({
      runDir: overrideRunDir,
      socketPath: path.join(overrideRunDir, 'b.sock'),
      bridgeModulePath: '/abs/dist/bridge/index.js',
      config: overrideCfg,
      mcpServers: {
        demo: {
          transport: 'stdio',
          command: 'node',
          args: ['mcp.mjs'],
          env: { TOKEN: '${credential:MY_ROUTE_TOKEN}' },
        },
      },
    })

    assert.ok(overrideBuilt.ephemeralCredentialsPath)
    assert.equal(fs.statSync(overrideBuilt.ephemeralCredentialsPath).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(overrideBuilt.ephemeralCredentialsPath, 'utf8'), 'version: 1\nrefs: {}\n')
    assert.equal(fs.statSync(overrideBuilt.patchPath).mode & 0o777, 0o600)

    const patchText = fs.readFileSync(overrideBuilt.patchPath, 'utf8')
    assert.equal(patchText.includes(secretVal), false, 'plaintext secret leaked into patch')
    assert.equal(patchText.includes('"id": "credentials"'), true)
    assert.equal(patchText.includes('"apiKeyEnv": "MY_ROUTE_TOKEN"'), true)
    assert.equal(patchText.includes('"id": "model-a"'), true)
    assert.equal(patchText.includes('"id": "model-b"'), true)
    assert.equal(patchText.includes('"low": "low"'), true)
    assert.equal(patchText.includes('"high": "high"'), true)
    assert.equal(patchText.includes('"medium": "medium"'), false)
    assert.equal(patchText.includes('@deepseek-ai/dsh-experimental-auto-review'), true)
    assert.equal(patchText.includes('@deepseek-ai/dsh-experimental-worktree'), true)
    assert.equal(patchText.includes('@deepseek-ai/dsh-mcp-manager/server'), true)
    assert.equal(patchText.includes('"serverName": "demo"'), true)
    assert.equal(patchText.includes('"id": "mcp-manager"'), false, 'must not overwrite global mcp-manager.servers')
    assert.equal(patchText.includes('/abs/dist/bridge/index.js'), true)
    const overrideJson = JSON.parse(patchText) as Array<Record<string, unknown>>
    const overrideInsert = (overrideJson.find((row) => 'insert' in row) as {
      insert: Array<{ id?: string; config?: Record<string, unknown> }>
    }).insert
    const overrideRow = overrideInsert.find((row) => row.id === 'dsh-cli-provider-teatin-route')
    assert.deepEqual(overrideRow?.config?.defaultInput, ['text'])
    assert.deepEqual(
      (overrideRow?.config?.models as Array<{ id: string; input?: string[] }>).map((model) => [model.id, model.input]),
      [['model-a', ['text', 'image']], ['model-b', ['text', 'image']]],
    )

    // 3. --no-reasoning sets reasoningEfforts: false
    const noReasonRunDir = path.join(tmp, 'run-noreason')
    const noReasonCfg = parseCliArgs(
      [
        '--provider',
        'teatin-plain',
        '-m',
        'plain-m',
        '--no-reasoning',
        '--api-key-env',
        'PLAIN_KEY',
        '--base-url',
        'http://127.0.0.1:18080/v1',
      ],
      { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp },
    )
    const noReasonBuilt = buildRuntimePatch({
      runDir: noReasonRunDir,
      socketPath: path.join(noReasonRunDir, 'b.sock'),
      bridgeModulePath: '/abs/dist/bridge/index.js',
      config: noReasonCfg,
      mcpServers: {
        disabledSrv: {
          transport: 'streamable-http',
          url: 'http://127.0.0.1:9999/mcp',
          enabled: false,
        },
      },
    })
    const noReasonText = fs.readFileSync(noReasonBuilt.patchPath, 'utf8')
    assert.equal(noReasonText.includes('"reasoningEfforts": false'), true)
    assert.equal(noReasonText.includes('"serverName": "disabledSrv"'), true)
    assert.equal(noReasonText.includes('"disabled": true'), true)
    assert.equal(noReasonText.includes('"enabled": false'), false, 'server row must use row-level disabled, not config.enabled')
    const noReasonJson = JSON.parse(noReasonText) as Array<Record<string, unknown>>
    const noReasonInsert = (noReasonJson.find((row) => 'insert' in row) as {
      insert: Array<{ id?: string; config?: Record<string, unknown> }>
    }).insert
    const noReasonRow = noReasonInsert.find((row) => row.id === 'dsh-cli-provider-teatin-plain')
    assert.equal(Object.hasOwn(noReasonRow?.config ?? {}, 'defaultInput'), false, 'unconfigured custom route must leave defaultInput unset')
    assert.deepEqual(
      (noReasonRow?.config?.models as Array<{ id: string; input?: string[] }>).map((model) => [model.id, model.input]),
      [['plain-m', undefined]],
      'unconfigured custom route must leave model input unset',
    )

    // 4. Persisted builtin + custom providers from settings.json are injected cleanly without credential isolation
    const persistedDir = path.join(tmp, 'persisted-cfg')
    fs.mkdirSync(persistedDir, { recursive: true })
    fs.writeFileSync(
      path.join(persistedDir, 'settings.json'),
      JSON.stringify({
        version: 1,
        providers: {
          anthropic: { apiKeyEnv: 'ANTHROPIC_API_KEY' },
          'custom-gw': {
            displayName: 'Custom GW',
            api: 'openai-completions',
            baseURL: 'https://gw.example/v1',
            apiKeyEnv: 'GW_TOKEN',
            defaultInput: ['text'],
            models: [
              { id: 'gw-1', reasoningEfforts: ['off', 'high'], input: ['text', 'image'] },
              { id: 'gw-2', reasoningEfforts: { off: null, high: 'high' } },
            ],
          },
        },
      }),
    )
    const persistedCfg = parseCliArgs([], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: persistedDir }, homedir: tmp })
    const persistedBuilt = buildRuntimePatch({
      runDir: path.join(tmp, 'run-persisted'),
      socketPath: path.join(tmp, 'run-persisted', 'b.sock'),
      bridgeModulePath: '/abs/dist/bridge/index.js',
      config: persistedCfg,
      mcpServers: {},
    })
    assert.equal(persistedBuilt.ephemeralCredentialsPath, null)
    const persistedText = fs.readFileSync(persistedBuilt.patchPath, 'utf8')
    assert.equal(persistedText.includes('"provider": "anthropic"'), true)
    assert.equal(persistedText.includes('"apiKeyEnv": "ANTHROPIC_API_KEY"'), true)
    assert.equal(persistedText.includes('"provider": "custom-gw"'), true)
    assert.equal(persistedText.includes('"baseURL": "https://gw.example/v1"'), true)

    const persistedJson = JSON.parse(persistedText) as Array<Record<string, unknown>>
    const persistedInsert = (persistedJson.find((row) => 'insert' in row) as {
      insert: Array<Record<string, unknown>>
    }).insert
    const gwProvider = persistedInsert.find((row) => row.id === 'dsh-cli-provider-custom-gw') as {
      config: { defaultInput?: string[]; models: Array<{ id: string; input?: string[]; reasoningEfforts?: Record<string, unknown> }> }
    }
    assert.deepEqual(gwProvider.config.defaultInput, ['text'])
    for (const modelId of ['gw-1', 'gw-2']) {
      const model = gwProvider.config.models.find((m) => m.id === modelId)
      assert.ok(model, `missing model ${modelId}`)
      assert.ok(model.reasoningEfforts, `missing reasoningEfforts on ${modelId}`)
      assert.equal(model.reasoningEfforts.off, null)
      assert.equal(model.reasoningEfforts.high, 'high')
    }
    assert.deepEqual(gwProvider.config.models.find((m) => m.id === 'gw-1')?.input, ['text', 'image'])
    assert.equal(gwProvider.config.models.find((m) => m.id === 'gw-2')?.input, undefined)
    assert.equal(persistedText.includes('"off": null'), true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('buildRuntimePatch maps boolean multimodal switches and settings to input/defaultInput', () => {
  const tmp = makeTempDir('dsh-patch-multimodal-')
  try {
    const buildModelRows = (config: ReturnType<typeof parseCliArgs>, label: string) => {
      const runDir = path.join(tmp, `run-${label}`)
      const built = buildRuntimePatch({
        runDir,
        socketPath: path.join(runDir, 'b.sock'),
        bridgeModulePath: '/abs/dist/bridge/index.js',
        config,
        mcpServers: {},
      })
      const rows = JSON.parse(fs.readFileSync(built.patchPath, 'utf8')) as Array<Record<string, unknown>>
      const insert = (rows.find((row) => 'insert' in row) as {
        insert: Array<{ id?: string; config?: Record<string, unknown> }>
      }).insert
      return insert
    }

    const routeBase = [
      '--provider', 'vision-gw',
      '-m', 'vision-main',
      '--models', 'plain-extra',
      '--api-key-env', 'VISION_KEY',
      '--base-url', 'http://127.0.0.1:9999/v1',
    ]
    const routeOn = parseCliArgs([...routeBase, '--multimodal'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: tmp },
      homedir: tmp,
    })
    const routeOnRow = buildModelRows(routeOn, 'route-on').find((row) => row.id === 'dsh-cli-provider-vision-gw')
    assert.deepEqual(
      (routeOnRow?.config?.models as Array<{ id: string; input?: string[] }>).map((model) => [model.id, model.input]),
      [['vision-main', ['text', 'image']], ['plain-extra', undefined]],
    )
    assert.equal(Object.hasOwn(routeOnRow?.config ?? {}, 'defaultInput'), false)

    const routeOff = parseCliArgs([...routeBase, '--no-multimodal'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: tmp },
      homedir: tmp,
    })
    const routeOffRow = buildModelRows(routeOff, 'route-off').find((row) => row.id === 'dsh-cli-provider-vision-gw')
    assert.deepEqual(
      (routeOffRow?.config?.models as Array<{ id: string; input?: string[] }>).map((model) => [model.id, model.input]),
      [['vision-main', ['text']], ['plain-extra', undefined]],
    )

    const cfgDir = path.join(tmp, 'cfg')
    fs.mkdirSync(cfgDir, { recursive: true })
    fs.writeFileSync(
      path.join(cfgDir, 'settings.json'),
      JSON.stringify({
        version: 1,
        providers: {
          boolgw: {
            api: 'openai-completions',
            baseURL: 'https://gw.example/v1',
            apiKeyEnv: 'BOOL_KEY',
            multimodal: true,
            models: [
              { id: 'text-only', name: 'Text Only', multimodal: false },
              'inherits-provider',
            ],
          },
          offgw: {
            api: 'openai-completions',
            baseURL: 'https://gw.example/v1',
            apiKeyEnv: 'OFF_KEY',
            multimodal: false,
            models: [{ id: 'forced-on', multimodal: true }],
          },
        },
      }),
    )
    const settingsCfg = parseCliArgs(['--provider', 'boolgw', '-m', 'inherits-provider'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: cfgDir },
      homedir: tmp,
    })
    const settingsInserts = buildModelRows(settingsCfg, 'settings')
    const boolRow = settingsInserts.find((row) => row.id === 'dsh-cli-provider-boolgw')
    assert.deepEqual(boolRow?.config?.defaultInput, ['text', 'image'])
    assert.deepEqual(
      (boolRow?.config?.models as Array<{ id: string; input?: string[] }>).map((model) => [model.id, model.input]),
      [['text-only', ['text']], ['inherits-provider', undefined]],
    )
    const offRow = settingsInserts.find((row) => row.id === 'dsh-cli-provider-offgw')
    assert.deepEqual(offRow?.config?.defaultInput, ['text'])
    assert.deepEqual(
      (offRow?.config?.models as Array<{ id: string; input?: string[] }>).map((model) => [model.id, model.input]),
      [['forced-on', ['text', 'image']]],
    )

    const cliDefaultOverride = parseCliArgs(
      ['--provider', 'boolgw', '-m', 'inherits-provider', '--default-input', 'text'],
      { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: cfgDir }, homedir: tmp },
    )
    const overrideRow = buildModelRows(cliDefaultOverride, 'override').find((row) => row.id === 'dsh-cli-provider-boolgw')
    assert.deepEqual(overrideRow?.config?.defaultInput, ['text'])
    assert.deepEqual(
      (overrideRow?.config?.models as Array<{ id: string; input?: string[] }>).map((model) => [model.id, model.input]),
      [['text-only', ['text']], ['inherits-provider', undefined]],
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('buildRuntimePatch disables llm-deepseek, sets deepseek-account default model, and conditionally inserts web-server', () => {
  const tmp = makeTempDir('dsh-patch-account-')
  try {
    const cfg = parseCliArgs([], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })

    const defaultBuilt = buildRuntimePatch({
      runDir: path.join(tmp, 'run-default'),
      socketPath: path.join(tmp, 'run-default', 'b.sock'),
      bridgeModulePath: '/abs/dist/bridge/index.js',
      config: cfg,
      mcpServers: { demo: { transport: 'stdio', command: 'node', args: ['mcp.mjs'] } },
    })
    assert.deepEqual(defaultBuilt.patchDocument[2], { id: 'llm-deepseek', disabled: true })
    assert.deepEqual(defaultBuilt.patchDocument[3], {
      id: 'agent-default-model',
      config: { provider: 'deepseek-account', model: 'deepseek-flash' },
    })
    assert.deepEqual(defaultBuilt.patchDocument[4], {
      id: 'auxiliary-model-session-title',
      config: { model: 'primary' },
    })
    const defaultInsert = (defaultBuilt.patchDocument[5] as { insert: Array<Record<string, unknown>> }).insert
    assert.equal(defaultInsert.some((r) => r.id === 'auxiliary-model-session-title'), false)
    assert.equal(defaultInsert.some((r) => r.id === 'web-server'), false)
    assert.ok(defaultInsert.some((r) => r.id === 'auto-review'))
    assert.ok(defaultInsert.some((r) => r.id === 'worktree'))
    assert.ok(defaultInsert.some((r) => r.id === 'tool-worktree'))
    assert.ok(defaultInsert.some((r) => r.id === 'dsh-cli-bridge'))
    assert.ok(defaultInsert.some((r) => r.id === 'dsh-cli-mcp-demo-0'))

    const webRunDir = path.join(tmp, 'run-web')
    const webBuilt = buildRuntimePatch({
      runDir: webRunDir,
      socketPath: path.join(webRunDir, 'b.sock'),
      bridgeModulePath: '/abs/dist/bridge/index.js',
      config: cfg,
      mcpServers: {},
      enableWebServer: true,
    })
    const webInsert = (webBuilt.patchDocument.at(-1) as { insert: Array<Record<string, unknown>> }).insert
    assert.deepEqual(
      webInsert.find((r) => r.id === 'web-server'),
      {
        id: 'web-server',
        name: '@deepseek-ai/dsh-host-webserver',
        config: { host: '127.0.0.1', port: 0 },
      },
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('buildRuntimePatch pushes deduplicated auxiliaryInitialRows at top level and honors empty array', () => {
  const tmp = makeTempDir('dsh-patch-aux-')
  try {
    const cfg = parseCliArgs([], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    const custom = buildRuntimePatch({
      runDir: path.join(tmp, 'run-aux'),
      socketPath: path.join(tmp, 'run-aux', 'b.sock'),
      bridgeModulePath: '/abs/dist/bridge/index.js',
      config: {
        ...cfg,
        auxiliaryInitialRows: [
          { id: 'auxiliary-model-session-title', config: { model: 'primary' } },
          { id: 'auxiliary-model-timeline-report', config: { model: 'primary' } },
          { id: 'auxiliary-model-session-title', config: { model: 'primary' } },
        ],
      },
      mcpServers: {},
    })
    const titleRows = custom.patchDocument.filter(
      (row) => (row as { id?: string }).id === 'auxiliary-model-session-title',
    )
    assert.deepEqual(titleRows, [{ id: 'auxiliary-model-session-title', config: { model: 'primary' } }])
    assert.deepEqual(custom.patchDocument.at(-2), {
      id: 'auxiliary-model-timeline-report',
      config: { model: 'primary' },
    })
    const insert = (custom.patchDocument.at(-1) as { insert: Array<Record<string, unknown>> }).insert
    assert.equal(insert.some((row) => String(row.id).startsWith('auxiliary-model')), false)

    const empty = buildRuntimePatch({
      runDir: path.join(tmp, 'run-aux-empty'),
      socketPath: path.join(tmp, 'run-aux-empty', 'b.sock'),
      bridgeModulePath: '/abs/dist/bridge/index.js',
      config: { ...cfg, auxiliaryInitialRows: [] },
      mcpServers: {},
    })
    assert.equal(empty.patchDocument.some((row) => (row as { id?: string }).id === 'auxiliary-model-session-title'), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('buildRuntimePatch custom route omits contextWindow/maxTokens unless specified and honors explicit flags', () => {
  const tmp = makeTempDir('dsh-patch-maxtokens-')
  try {
    const baseArgs = [
      '--provider',
      'gw',
      '-m',
      'm1',
      '--models',
      'm2',
      '--api-key-env',
      'GW_KEY',
      '--base-url',
      'http://127.0.0.1:18080/v1',
    ]
    const readModels = (runDir: string, cfg: ReturnType<typeof parseCliArgs>) => {
      const built = buildRuntimePatch({
        runDir,
        socketPath: path.join(runDir, 'b.sock'),
        bridgeModulePath: '/abs/dist/bridge/index.js',
        config: cfg,
        mcpServers: {},
      })
      const last = built.patchDocument.at(-1) as { insert: Array<Record<string, unknown>> }
      const provider = last.insert.find((r) => r.id === 'dsh-cli-provider-gw') as {
        config: { models: Array<Record<string, unknown>> }
      }
      return provider.config.models
    }

    const defaultCfg = parseCliArgs(baseArgs, {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: tmp },
      homedir: tmp,
    })
    const defaultModels = readModels(path.join(tmp, 'run-default'), defaultCfg)
    assert.equal(defaultModels.length, 2)
    for (const m of defaultModels) {
      assert.equal('contextWindow' in m, false)
      assert.equal('maxTokens' in m, false)
    }

    const ctxOnlyCfg = parseCliArgs([...baseArgs, '--context-window', '1048576'], {
      cwd: tmp,
      env: { DSH_CLI_CONFIG_DIR: tmp },
      homedir: tmp,
    })
    const ctxOnlyModels = readModels(path.join(tmp, 'run-ctx-only'), ctxOnlyCfg)
    for (const m of ctxOnlyModels) {
      assert.equal(m.contextWindow, 1_048_576)
      assert.equal('maxTokens' in m, false)
    }

    const explicitCfg = parseCliArgs(
      [...baseArgs, '--context-window', '1048576', '--max-tokens', '65536'],
      { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp },
    )
    const explicitModels = readModels(path.join(tmp, 'run-explicit'), explicitCfg)
    for (const m of explicitModels) {
      assert.equal(m.contextWindow, 1_048_576)
      assert.equal(m.maxTokens, 65_536)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runtime patch helpers atomically update auxiliary rows while preserving private permissions', () => {
  const tmp = makeTempDir('dsh-patch-runtime-')
  try {
    const runDir = path.join(tmp, 'run-runtime')
    const cfg = parseCliArgs([], { cwd: tmp, env: { DSH_CLI_CONFIG_DIR: tmp }, homedir: tmp })
    const built = buildRuntimePatch({
      runDir,
      socketPath: path.join(runDir, 'b.sock'),
      bridgeModulePath: '/abs/dist/bridge/index.js',
      config: cfg,
      mcpServers: {},
    })

    const managedIds = new Set(['auxiliary-model-session-title', 'auxiliary-model-timeline-report'])
    const updated = updateRuntimePatchAuxiliaryRows(
      built.patchPath,
      [
        {
          id: 'auxiliary-model-session-title',
          config: { model: { provider: 'provider-a', model: 'model-x' } },
        },
        { id: 'auxiliary-model-timeline-report', config: { model: 'primary' } },
      ],
      managedIds,
    )
    assert.equal(updated, true)
    assert.equal(fs.statSync(built.patchPath).mode & 0o777, 0o600)
    assert.deepEqual(
      fs.readdirSync(runDir).filter((name) => name.endsWith('.tmp')),
      [],
      'temporary patch files must be cleaned up',
    )
    const doc = JSON.parse(fs.readFileSync(built.patchPath, 'utf8')) as Array<Record<string, unknown>>
    const titleRows = doc.filter((row) => row.id === 'auxiliary-model-session-title')
    assert.equal(titleRows.length, 1)
    assert.deepEqual(titleRows[0], {
      id: 'auxiliary-model-session-title',
      config: { model: { provider: 'provider-a', model: 'model-x' } },
    })
    assert.ok(doc.some((row) => row.id === 'auxiliary-model-timeline-report'))
    const insertRows = doc
      .filter((row) => Array.isArray(row.insert))
      .flatMap((row) => row.insert as Array<Record<string, unknown>>)
    assert.ok(insertRows.some((row) => row.id === 'dsh-cli-bridge'))

    const nonArrayPath = path.join(runDir, 'not-array.json')
    fs.writeFileSync(nonArrayPath, '{"id":"x"}\n', { mode: 0o600 })
    assert.equal(updateRuntimePatchAuxiliaryRows(nonArrayPath, [], new Set()), false)
    assert.equal(fs.readFileSync(nonArrayPath, 'utf8'), '{"id":"x"}\n')

    writeRuntimePatchDocument(nonArrayPath, [{ ok: true }])
    assert.deepEqual(JSON.parse(fs.readFileSync(nonArrayPath, 'utf8')), [{ ok: true }])
    assert.equal(fs.statSync(nonArrayPath).mode & 0o777, 0o600)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
