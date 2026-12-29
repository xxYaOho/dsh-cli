/**
 * Global test preload: isolate the backend registry so tests never read or
 * mutate the real per-user registry under os.tmpdir().
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

if (!process.env.DSC_BACKEND_STATE_DIR) {
  const baseTmp = (() => {
    try {
      return fs.realpathSync(os.tmpdir())
    } catch {
      return os.tmpdir()
    }
  })()
  const dir = fs.mkdtempSync(path.join(baseTmp, 'dsc-test-state-'))
  fs.chmodSync(dir, 0o700)
  process.env.DSC_BACKEND_STATE_DIR = dir
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup
    }
  })
}
