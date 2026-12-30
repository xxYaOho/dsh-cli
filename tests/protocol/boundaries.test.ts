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
    'ok-v.md': '# Changelog\n\n## [Unreleased]\n\n- 修复本次边界检查问题。\n\n## v0.1.1 (2026-12-24)\n\n- 历史条目\n',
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

test('check-integration prefers DSH_CLI_DSH_BIN and falls back to dsh on PATH', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-integration-probe-'))
  try {
    const explicitDir = path.join(dir, 'explicit')
    fs.mkdirSync(explicitDir, { recursive: true })
    const explicitBin = path.join(explicitDir, 'dsh')
    fs.writeFileSync(explicitBin, '#!/bin/sh\necho "explicit-dsh 9.9.9"\n', 'utf8')
    fs.chmodSync(explicitBin, 0o755)

    const pathBinDir = path.join(dir, 'path-bin')
    fs.mkdirSync(pathBinDir, { recursive: true })
    const pathBin = path.join(pathBinDir, 'dsh')
    fs.writeFileSync(pathBin, '#!/bin/sh\necho "path-dsh 1.2.3"\n', 'utf8')
    fs.chmodSync(pathBin, 0o755)
    const pathWithFake = `${pathBinDir}${path.delimiter}${process.env.PATH ?? ''}`

    const explicitOut = execFileSync(process.execPath, [INTEGRATION_SCRIPT, '--probe-only'], {
      encoding: 'utf8',
      env: { ...process.env, DSH_CLI_DSH_BIN: explicitBin, PATH: pathWithFake },
    })
    assert.ok(explicitOut.includes(explicitBin), explicitOut)
    assert.ok(explicitOut.includes('explicit-dsh 9.9.9'), explicitOut)
    assert.ok(!explicitOut.includes(pathBin), explicitOut)

    const pathOut = execFileSync(process.execPath, [INTEGRATION_SCRIPT, '--probe-only'], {
      encoding: 'utf8',
      env: { ...process.env, DSH_CLI_DSH_BIN: '', PATH: pathWithFake },
    })
    assert.ok(pathOut.includes(pathBin), pathOut)
    assert.ok(pathOut.includes('path-dsh 1.2.3'), pathOut)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('check-boundaries rejects lowercase dst remnants in src/bin while allowing DST_ env names', () => {
  const cleanDir = makeFixture({
    'package.json': JSON.stringify({ name: 'ok', dependencies: { '@earendil-works/pi-tui': '1.10.0' } }),
    'src/cli/update.ts': "export const ref = process.env.DSC_REF || process.env.DST_REF\nexport const name = 'dsc'\n",
    'bin/dsc.js': "console.log('dsc')\n",
  })
  try {
    const out = execFileSync(process.execPath, [SCRIPT, cleanDir], { encoding: 'utf8' })
    assert.match(out, /check-boundaries: OK/)
  } finally {
    fs.rmSync(cleanDir, { recursive: true, force: true })
  }

  const badDir = makeFixture({
    'package.json': JSON.stringify({ name: 'bad-dst' }),
    'src/cli/bad.ts': "export const ok = 1\nconst legacy = 'dst login'\nexport { legacy }\n",
    'bin/legacy.js': "// 旧的 dst 命令\nconsole.log('dsc')\n",
  })
  try {
    let failed = false
    let stderr = ''
    try {
      execFileSync(process.execPath, [SCRIPT, badDir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      failed = true
      stderr = String((err as { stderr?: string }).stderr ?? '')
    }
    assert.equal(failed, true, 'expected lowercase dst remnants to fail check-boundaries')
    assert.match(stderr, /src\/cli\/bad\.ts:2/)
    assert.match(stderr, /bin\/legacy\.js:1/)
    assert.match(stderr, /dst/)
  } finally {
    fs.rmSync(badDir, { recursive: true, force: true })
  }
})

test('check-changelog enforces ASD-STE100 Unreleased bullet format and placeholder exception', () => {
  const dir = makeFixture({
    'valid.md': '# Changelog\n\n## [Unreleased]\n\n### 问题修复\n\n- 修复 MCP 连接超时与 `/mode` 显示。\n\n## v0.1.2 (2026-12-25)\n\n- 历史版本条目可以很长甚至超过五十字也不检查因为它已经发布归档了不需要再改写历史\n',
    'placeholder.md': '# Changelog\n\n## [Unreleased]\n\n- 暂无未发布变更。\n\n## v0.1.2 (2026-12-25)\n\n- 修复历史问题。\n',
    'single-semi.md': '# Changelog\n\n## [Unreleased]\n\n- 修复超时显示；补充状态提示。\n',
    'long.md': `# Changelog\n\n## [Unreleased]\n\n- 修复${'一'.repeat(48)}问题。\n`,
    'paren-cn.md': '# Changelog\n\n## [Unreleased]\n\n- 修复超时问题（兼容旧网关）。\n',
    'paren-en.md': '# Changelog\n\n## [Unreleased]\n\n- 修复超时问题 (兼容旧网关)。\n',
    'multi-semi.md': '# Changelog\n\n## [Unreleased]\n\n- 修复超时显示；优化重连；补充日志。\n',
    'no-han.md': '# Changelog\n\n## [Unreleased]\n\n- Fix MCP startup timeout issue.\n',
    'no-verb.md': '# Changelog\n\n## [Unreleased]\n\n- 配置项在下次启动生效。\n',
  })
  try {
    for (const name of ['valid.md', 'placeholder.md', 'single-semi.md']) {
      const out = execFileSync(process.execPath, [CHANGELOG_SCRIPT, path.join(dir, name)], { encoding: 'utf8' })
      assert.match(out, /check-changelog: OK/, `${name} should pass`)
    }
    for (const [name, pattern] of [
      ['long.md', /50/],
      ['paren-cn.md', /parenth|括号/i],
      ['paren-en.md', /parenth|括号/i],
      ['multi-semi.md', /semicolon|分号/i],
      ['no-han.md', /Chinese|中文|Han/i],
      ['no-verb.md', /verb|动作/i],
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
      assert.match(stderr, pattern, `${name} stderr: ${stderr}`)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('check-boundaries enforces downward layering for protocol/bridge and uses word-boundary dst matching', () => {
  const cleanDir = makeFixture({
    'package.json': JSON.stringify({ name: 'ok' }),
    'src/cli/stream.ts': "export const state = 'midstream headstart'\n",
  })
  try {
    const out = execFileSync(process.execPath, [SCRIPT, cleanDir], { encoding: 'utf8' })
    assert.match(out, /check-boundaries: OK/)
  } finally {
    fs.rmSync(cleanDir, { recursive: true, force: true })
  }

  const badDir = makeFixture({
    'package.json': JSON.stringify({ name: 'upward' }),
    'src/protocol/bad.ts': "import { x } from '../cli/args.js'\nexport { x }\n",
    'src/bridge/bad.ts': "import { y } from '../tui/app.js'\nexport { y }\n",
  })
  try {
    let failed = false
    let stderr = ''
    try {
      execFileSync(process.execPath, [SCRIPT, badDir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      failed = true
      stderr = String((err as { stderr?: string }).stderr ?? '')
    }
    assert.equal(failed, true)
    assert.match(stderr, /src\/protocol\/bad\.ts:1/)
    assert.match(stderr, /src\/bridge\/bad\.ts:1/)
  } finally {
    fs.rmSync(badDir, { recursive: true, force: true })
  }
})

test('check-boundaries blocks main-TUI imports of setting-app/onboarding and handwritten interpolate()', () => {
  const badDir = makeFixture({
    'package.json': JSON.stringify({ name: 'bad-tui' }),
    'src/tui/about-screen.ts': "import { x } from './setting-app.js'\nexport { x }\n",
    'src/tui/copy-helper.ts': 'function interpolate(s: string) { return s }\nexport { interpolate }\n',
  })
  try {
    let failed = false
    let stderr = ''
    try {
      execFileSync(process.execPath, [SCRIPT, badDir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      failed = true
      stderr = String((err as { stderr?: string }).stderr ?? '')
    }
    assert.equal(failed, true)
    assert.match(stderr, /src\/tui\/about-screen\.ts:1/)
    assert.match(stderr, /src\/tui\/copy-helper\.ts:1/)
  } finally {
    fs.rmSync(badDir, { recursive: true, force: true })
  }
})

test('check-boundaries blocks unguarded void Promise.resolve in src/tui/ while allowing guarded chains', () => {
  const cleanDir = makeFixture({
    'package.json': JSON.stringify({ name: 'ok-tui-promises' }),
    'src/tui/guarded.ts': [
      'export function run(fn: () => Promise<void>) {',
      '  void Promise.resolve(fn()).catch(() => undefined)',
      '  void Promise.resolve().then(() => fn()).catch(() => undefined).finally(() => {})',
      '  void Promise.resolve(fn()).then(() => {}, () => {})',
      '}',
      '',
    ].join('\n'),
  })
  try {
    const out = execFileSync(process.execPath, [SCRIPT, cleanDir], { encoding: 'utf8' })
    assert.match(out, /check-boundaries: OK/)
  } finally {
    fs.rmSync(cleanDir, { recursive: true, force: true })
  }

  const badDir = makeFixture({
    'package.json': JSON.stringify({ name: 'bad-tui-promises' }),
    'src/tui/unguarded.ts': [
      'export function run(fn: () => Promise<void>) {',
      '  void Promise.resolve(fn())',
      '  void Promise.resolve().then(() => fn(),)',
      '  void Promise.resolve().then(() => fn()).finally(() => {})',
      '  void Promise.resolve(fn()).catch(() => {}).then(() => fn())',
      '}',
      '',
    ].join('\n'),
  })
  try {
    let failed = false
    let stderr = ''
    try {
      execFileSync(process.execPath, [SCRIPT, badDir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      failed = true
      stderr = String((err as { stderr?: string }).stderr ?? '')
    }
    assert.equal(failed, true)
    assert.match(stderr, /src\/tui\/unguarded\.ts:2/)
    assert.match(stderr, /src\/tui\/unguarded\.ts:3/)
    assert.match(stderr, /src\/tui\/unguarded\.ts:4/)
    assert.match(stderr, /src\/tui\/unguarded\.ts:5/)
  } finally {
    fs.rmSync(badDir, { recursive: true, force: true })
  }
})
