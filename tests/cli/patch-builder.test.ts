import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseCliArgs } from '../../dist/cli/args.js'
import { buildRuntimePatch } from '../../dist/cli/patch-builder.js'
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
            models: [{ id: 'gw-1', reasoningEfforts: ['off', 'high'] }],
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
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
