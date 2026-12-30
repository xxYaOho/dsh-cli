#!/usr/bin/env node
/**
 * Fail-loud L3 integration runner for dsh-cli.
 * Resolves the real `dsh` binary in order: DSH_CLI_DSH_BIN, `dsh` on PATH,
 * then /opt/homebrew/bin/dsh. Verifies it is available (never silently skips),
 * then executes build + Bridge smoke + production CLI -> Bridge -> TUI E2E.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const probeOnly = process.argv.includes('--probe-only')

function findExecutableOnPath(command) {
  const pathValue = process.env.PATH ?? ''
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, command)
    try {
      if (!fs.statSync(candidate).isFile()) continue
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // Keep probing the remaining PATH entries.
    }
  }
  return undefined
}

function resolveDshBin() {
  const explicit = process.env.DSH_CLI_DSH_BIN?.trim()
  if (explicit) return explicit
  const onPath = findExecutableOnPath('dsh')
  if (onPath !== undefined) return onPath
  return '/opt/homebrew/bin/dsh'
}

const dshBin = resolveDshBin()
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
