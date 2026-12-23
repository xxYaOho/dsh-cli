import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import {
  BUILTIN_PI_AI_PROVIDERS,
  loadUserSettings,
  removeUserProvider,
  saveUserSettings,
  upsertUserProvider,
} from '../../dist/cli/settings-store.js'
import { runCli } from '../../dist/index.js'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import type { DshCliSettings, SettingsDefaults } from '../../dist/protocol/types.js'
import { DshSettingApp, buildSettingPathEntries } from '../../dist/tui/setting-app.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function countClearSequences(raw: string): { clear2J: number; clear3J: number } {
  return {
    clear2J: (raw.match(/\x1b\[2J/g) ?? []).length,
    clear3J: (raw.match(/\x1b\[3J/g) ?? []).length,
  }
}

function sendKeys(mt: MemoryTerminal, text: string): void {
  for (const ch of text) mt.emitInput(ch)
}

test('DshSettingApp: adds built-in provider, writes masked credential via RPC, updates defaults, and stays zero-flicker', async () => {
  const tmp = makeTempDir('dsh-setting-tui-')
  const configDir = path.join(tmp, 'config', 'dsh-cli')
  const settingsPath = path.join(configDir, 'settings.json')
  const mt = new MemoryTerminal(100, 30)
  const engine = new MockEngine({
    mcpServers: [{ name: 'sketch', status: 'connected', toolCount: 12 }],
  })
  const initResult = await engine.init()

  let exited = false
  const app = new DshSettingApp({
    version: '0.1.0',
    initialSection: 'provider',
    settingsPath,
    homeDir: tmp,
    settings: { version: 1 },
    projectProviders: {},
    builtinProviders: BUILTIN_PI_AI_PROVIDERS,
    mcpServerSources: {
      sketch: { layer: 'project-agents', filePath: path.join(tmp, '.agents', 'mcp_config.json') },
    },
    pathEntries: [],
    initResult,
    engine,
    terminal: mt,
    onSaveDefaults: (patch: SettingsDefaults) => {
      const cur = loadUserSettings(configDir).settings
      const next: DshCliSettings = { ...cur, defaults: { ...(cur.defaults ?? {}), ...patch } }
      saveUserSettings(configDir, next)
      return next
    },
    onResetDefaults: (key) => {
      const cur = loadUserSettings(configDir).settings
      const defs = { ...(cur.defaults ?? {}) }
      delete defs[key]
      const next: DshCliSettings = { ...cur, defaults: defs }
      saveUserSettings(configDir, next)
      return next
    },
    onUpsertProvider: (id, spec) => upsertUserProvider(configDir, id, spec),
    onRemoveProvider: (id) => removeUserProvider(configDir, id),
    onRequestExit: () => {
      exited = true
    },
  })

  try {
    await app.start()
    await wait(20)

    // 1. Select "+ Add built-in provider" (first item) -> Enter -> select "anthropic" (first item) -> Enter
    mt.emitInput('\r')
    await wait(20)
    mt.emitInput('\r')
    await wait(20)

    // Step 1/2: apiKeyEnv prefilled as ANTHROPIC_API_KEY -> Enter
    mt.emitInput('\r')
    await wait(20)

    // Step 2/2: enter secret value -> Enter (never written into settings.json, only stored via engine.setCredential)
    const secretVal = 'sk-ant-secret-never-on-settings-9999'
    sendKeys(mt, secretVal)
    await wait(10)
    // Verify masked rendering (secret never echoed verbatim)
    const rendered = stripTerminalSequences(mt.peekWrites())
    assert.equal(rendered.includes(secretVal), false, 'API key secret must be masked on terminal')

    mt.emitInput('\r')
    await wait(30)

    // Verify settings.json contains anthropic provider reference without plaintext secret
    const rawSettings = fs.readFileSync(settingsPath, 'utf8')
    assert.equal(rawSettings.includes(secretVal), false, 'plaintext secret leaked into settings.json')
    const parsed = JSON.parse(rawSettings) as DshCliSettings
    assert.equal(parsed.providers?.anthropic?.apiKeyEnv, 'ANTHROPIC_API_KEY')

    // Verify credential was stored in DSH credentials service
    const desc = await engine.describeCredentials({ refs: ['ANTHROPIC_API_KEY'] })
    assert.equal(desc.items.ANTHROPIC_API_KEY?.configured, true)
    assert.equal(desc.items.ANTHROPIC_API_KEY?.source, 'file')

    // Exit cleanly with 'q' and confirm zero clear2J / clear3J
    mt.emitInput('q')
    await wait(20)
    assert.equal(exited, true)
    const clears = countClearSequences(mt.peekWrites())
    assert.equal(clears.clear2J, 0)
    assert.equal(clears.clear3J, 0)
  } finally {
    await app.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runCli(["setting", "path"]) opens inline path inspector instantly without spawning dsh backend', async () => {
  const tmp = makeTempDir('dsh-setting-path-')
  const fakeHome = path.join(tmp, 'home')
  const repo = path.join(tmp, 'repo')
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true })
  fs.writeFileSync(path.join(repo, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: {} }))

  const mt = new MemoryTerminal(100, 30)
  try {
    const res = await runCli(['setting', 'path', '--dsh-bin', '/nonexistent/dsh-should-not-run'], {
      cwd: repo,
      env: {},
      homedir: fakeHome,
      terminal: mt,
      attachProcessHandlers: false,
    })
    assert.equal(res.earlyExit, false)
    assert.equal(res.backend, undefined, 'dst setting path should not spawn dsh backend')
    assert.ok(res.settingApp)

    await wait(25)
    const plain = stripTerminalSequences(mt.peekWrites())
    assert.ok(plain.includes('dst setting · Paths'), plain)
    assert.ok(plain.includes('settings.json'), plain)
    assert.ok(plain.includes('.agents/mcp_config.json'), plain)

    mt.emitInput('q')
    await res.done
    const clears = countClearSequences(mt.peekWrites())
    assert.equal(clears.clear2J, 0)
    assert.equal(clears.clear3J, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('buildSettingPathEntries marks legacy prefs fallback cleanly', () => {
  const entries = buildSettingPathEntries({
    dshHome: '/h/.dsh',
    agentsHome: '/h/.agents',
    settingsPath: '/h/.dsh/config/dsh-cli/settings.json',
    settingsExists: false,
    legacyPrefsPath: '/h/.config/dsh-cli/prefs.json',
    legacyPrefsExists: true,
    profileManifestPath: '/h/.dsh/profiles/dsh-cli/package.json',
    profileManifestExists: true,
    globalPatchPath: '/h/.dsh/cordis.patch.yml',
    globalPatchExists: false,
    credentialsPath: '/h/.dsh/.credentials.yaml',
    credentialsExists: true,
    projectCandidates: [{ path: '/p/.dsh/cli.json', label: '.dsh/cli.json', exists: false }],
    activeProjectPath: null,
    mcpCandidates: [{ layer: 'project-agents', filePath: '/p/.agents/mcp_config.json', exists: true }],
  })
  assert.ok(entries.some((e) => e.label === 'Legacy Prefs' && e.status === 'legacy'))
  assert.ok(entries.some((e) => e.label === 'project-agents' && e.status === 'active'))
})
