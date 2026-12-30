#!/usr/bin/env node
process.title = 'dsc'
import { runCli } from '../dist/index.js'

try {
  const result = await runCli(process.argv.slice(2))
  if (result.earlyExit) {
    process.exit(result.exitCode)
  }
  await result.done
  process.exit(process.exitCode ?? 0)
} catch (err) {
  const message = err instanceof Error ? err.message : String(err)
  process.stderr.write(`dsc error: ${message}\n`)
  process.exit(1)
}
