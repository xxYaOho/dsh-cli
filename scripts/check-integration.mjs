#!/usr/bin/env node
/**
 * Fail-loud L3 integration runner for dsh-cli.
 * Verifies the real `dsh` binary is available (never silently skips),
 * then executes build + Bridge smoke + production CLI -> Bridge -> TUI E2E.
 */

import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dshBin = process.env.DSH_CLI_DSH_BIN?.trim() || '/opt/homebrew/bin/dsh'
const probeOnly = process.argv.includes('--probe-only')
let version

try {
  version = execFileSync(dshBin, ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  if (!version) {
    console.error(`check-integration: "${dshBin} --version" returned empty output`)
    process.exit(1)
  }
  if (probeOnly) {
    console.log(`check-integration: probe OK (${dshBin} ${version})`)
    process.exit(0)
  }
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err)
  console.error(`check-integration: required real dsh binary "${dshBin}" is unavailable: ${msg}`)
  process.exit(1)
}

console.log(`check-integration: dsh under test ${dshBin} --version => ${version}`)

for (const script of ['build', 'test:smoke', 'test:e2e']) {
  execFileSync('pnpm', ['run', script], {
    cwd: rootDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      DSH_CLI_DSH_BIN: dshBin,
      DSH_BIN: dshBin,
    },
  })
}
