/**
 * Global test preload: isolate host state directories and default locale so
 * tests never read or mutate real ~/.dsh / ~/.agents / registry dirs and stay
 * deterministic regardless of host LANG/LC_ALL.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let isolatedRoot = null

function ensureIsolatedRoot() {
  if (isolatedRoot) return isolatedRoot
  const baseTmp = (() => {
    try {
      return fs.realpathSync(os.tmpdir())
    } catch {
      return os.tmpdir()
    }
  })()
  const dir = fs.mkdtempSync(path.join(baseTmp, 'dsc-test-state-'))
  fs.chmodSync(dir, 0o700)
  isolatedRoot = dir
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup
    }
  })
  return dir
}

if (!process.env.DSC_BACKEND_STATE_DIR) {
  process.env.DSC_BACKEND_STATE_DIR = ensureIsolatedRoot()
}

if (!process.env.DSH_HOME) {
  const dshHome = path.join(ensureIsolatedRoot(), 'dsh-home')
  fs.mkdirSync(dshHome, { recursive: true, mode: 0o700 })
  process.env.DSH_HOME = dshHome
}

if (!process.env.DSH_CLI_CONFIG_DIR) {
  const configDir = path.join(ensureIsolatedRoot(), 'config')
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 })
  process.env.DSH_CLI_CONFIG_DIR = configDir
}

if (!process.env.DSH_AGENTS_HOME) {
  const agentsHome = path.join(ensureIsolatedRoot(), 'agents')
  fs.mkdirSync(agentsHome, { recursive: true, mode: 0o700 })
  process.env.DSH_AGENTS_HOME = agentsHome
}

if (!process.env.DSC_DISABLE_BROWSER_OPEN) {
  process.env.DSC_DISABLE_BROWSER_OPEN = '1'
}

if (process.env.DSC_TEST_PRESERVE_LOCALE !== '1') {
  delete process.env.LC_ALL
  delete process.env.LC_MESSAGES
  delete process.env.LANGUAGE
  delete process.env.DSH_CLI_LANGUAGE
  process.env.LANG = 'C'
}
