import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const SCRIPT = path.resolve(import.meta.dirname, '../../scripts/check-boundaries.mjs')
const CHANGELOG_SCRIPT = path.resolve(import.meta.dirname, '../../scripts/check-changelog.mjs')
const INTEGRATION_SCRIPT = path.resolve(import.meta.dirname, '../../scripts/check-integration.mjs')

function makeFixture(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-boundary-'))
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
  return dir
}

test('passes on clean workspace with bridge isolated', () => {
  const dir = makeFixture({
    'package.json': JSON.stringify({ name: 'ok', dependencies: { '@earendil-works/pi-tui': '1.10.0' } }),
    'src/protocol/types.ts': 'export type X = string\n',
    'src/tui/app.ts': "import type { X } from '../protocol/types.js'\nexport const y: X = 'ok'\n",
    'src/bridge/index.ts': "import { x } from '@deepseek-ai/cordis'\nexport { x }\n",
  })
  try {
    const out = execFileSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' })
    assert.match(out, /check-boundaries: OK/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('blocks static import, dynamic import, require of @deepseek-ai/* and direct bridge imports', () => {
  const dir = makeFixture({
    'package.json': JSON.stringify({ name: 'bad', dependencies: { '@deepseek-ai/dsh': '0.3.0' } }),
    'src/cli/args.ts': "import { foo } from '@deepseek-ai/dsh-agent'\nexport { foo }\n",
    'src/tui/app.ts': "export async function load() { return import('@deepseek-ai/dsh-llm') }\n",
    'src/protocol/ndjson.ts': "export const b = require('../bridge/index.js')\n",
    'src/index.ts': "import { x } from './bridge/session-adapter.js'\nexport { x }\n",
  })
  try {
    let failed = false
    let stderr = ''
    try {
      execFileSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      failed = true
      stderr = String((err as { stderr?: string }).stderr ?? '')
    }
    assert.equal(failed, true)
    assert.match(stderr, /package\.json/)
    assert.match(stderr, /src\/cli\/args\.ts/)
    assert.match(stderr, /src\/tui\/app\.ts/)
    assert.match(stderr, /src\/protocol\/ndjson\.ts/)
    assert.match(stderr, /src\/index\.ts/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('check-changelog passes on valid Unreleased changelog and rejects missing/empty/emoji fixtures', () => {
  const dir = makeFixture({
    'ok.md': '# Changelog\n\n## [Unreleased]\n\n### Added\n\n- 支持 `/mode` 预设切换\n',
    'missing.md': '# Changelog\n\n## [0.1.0]\n\n- 初始版本\n',
    'empty.md': '# Changelog\n\n## [Unreleased]\n\n## [0.1.0]\n\n- 初始版本\n',
    'emoji.md': '# Changelog\n\n## [Unreleased]\n\n- 新增功能 🚀\n',
    'empty-v.md': '# Changelog\n\n## [Unreleased]\n\n## v0.1.1 (2026-12-24)\n\n- 历史条目\n',
    'ok-v.md': '# Changelog\n\n## [Unreleased]\n\n- 本次新条目\n\n## v0.1.1 (2026-12-24)\n\n- 历史条目\n',
  })
  try {
    const okOut = execFileSync(process.execPath, [CHANGELOG_SCRIPT, path.join(dir, 'ok.md')], { encoding: 'utf8' })
    assert.match(okOut, /check-changelog: OK/)
    const okVOut = execFileSync(process.execPath, [CHANGELOG_SCRIPT, path.join(dir, 'ok-v.md')], { encoding: 'utf8' })
    assert.match(okVOut, /check-changelog: OK/)

    for (const [name, pattern] of [
      ['missing.md', /Missing required "## \[Unreleased\]"/],
      ['empty.md', /must contain at least one "- " entry/],
      ['emoji.md', /contains Emoji/],
      ['empty-v.md', /must contain at least one "- " entry/],
    ] as const) {
      let failed = false
      let stderr = ''
      try {
        execFileSync(process.execPath, [CHANGELOG_SCRIPT, path.join(dir, name)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (err) {
        failed = true
        stderr = String((err as { stderr?: string }).stderr ?? '')
      }
      assert.equal(failed, true, `${name} should fail check-changelog`)
      assert.match(stderr, pattern)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('check-integration fails loud when dsh binary is unavailable', () => {
  let failed = false
  let stderr = ''
  try {
    execFileSync(process.execPath, [INTEGRATION_SCRIPT, '--probe-only'], {
      encoding: 'utf8',
      env: { ...process.env, DSH_CLI_DSH_BIN: '/nonexistent/path/to/dsh-missing' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    failed = true
    stderr = String((err as { stderr?: string }).stderr ?? '')
  }
  assert.equal(failed, true)
  assert.match(stderr, /unavailable/)
})
