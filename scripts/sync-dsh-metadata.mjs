#!/usr/bin/env node
/**
 * Deterministic documentation sync for DSH compatibility metadata.
 *
 * `package.json` -> `dshCompat` is the single source of truth. This script
 * rewrites marker-delimited regions in README.md, README.en.md and
 * skills/dsc-manual/SKILL.md from that metadata:
 *
 *   node scripts/sync-dsh-metadata.mjs            # apply changes in place
 *   node scripts/sync-dsh-metadata.mjs --check    # read-only drift detection
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

function die(message) {
  console.error(`sync-dsh-metadata: ${message}`)
  process.exit(1)
}

function parseSemver(input) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(input)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [],
  }
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const len = Math.max(a.pre.length, b.pre.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= a.pre.length) return -1
    if (i >= b.pre.length) return 1
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === y) continue
    const xNum = typeof x === 'number'
    const yNum = typeof y === 'number'
    if (xNum && yNum) return x - y
    if (xNum) return -1
    if (yNum) return 1
    return x < y ? -1 : 1
  }
  return 0
}

function readCompat(rootDir) {
  const pkgPath = path.join(rootDir, 'package.json')
  if (!fs.existsSync(pkgPath)) die(`missing ${pkgPath}`)
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  } catch (err) {
    die(`failed to parse ${pkgPath}: ${err.message}`)
  }
  const compat = pkg && typeof pkg === 'object' && !Array.isArray(pkg) ? pkg.dshCompat : undefined
  if (!compat || typeof compat !== 'object' || Array.isArray(compat)) {
    die(`missing "dshCompat" object in ${pkgPath}`)
  }
  for (const key of ['recommended', 'min', 'maxExclusive']) {
    const value = compat[key]
    if (typeof value !== 'string' || !STRICT_SEMVER_RE.test(value)) {
      die(`invalid "dshCompat.${key}" in ${pkgPath}: expected a semver string, got ${JSON.stringify(value)}`)
    }
  }
  const min = parseSemver(compat.min)
  const rec = parseSemver(compat.recommended)
  const max = parseSemver(compat.maxExclusive)
  const effectiveMax = max.pre.length === 0 ? { ...max, pre: [0] } : max
  if (compareSemver(min, max) >= 0) {
    die(`invalid "dshCompat" in ${pkgPath}: min (${compat.min}) must be lower than maxExclusive (${compat.maxExclusive})`)
  }
  if (compareSemver(rec, min) < 0 || compareSemver(rec, effectiveMax) >= 0) {
    die(
      `invalid "dshCompat" in ${pkgPath}: recommended (${compat.recommended}) must satisfy min (${compat.min}) <= recommended < maxExclusive (${compat.maxExclusive})`,
    )
  }
  const nodeEngine =
    pkg && typeof pkg === 'object' && pkg.engines && typeof pkg.engines.node === 'string'
      ? pkg.engines.node.trim()
      : ''
  return {
    recommended: compat.recommended,
    min: compat.min,
    maxExclusive: compat.maxExclusive,
    nodeEngine,
  }
}

function replaceMarkedRegion(content, label, body, filePath) {
  const start = `<!-- dsh-compat:${label}:start -->`
  const end = `<!-- dsh-compat:${label}:end -->`
  const startCount = content.split(start).length - 1
  const endCount = content.split(end).length - 1
  if (startCount !== 1 || endCount !== 1) {
    die(
      `${filePath}: expected exactly one "${start}" and one "${end}" marker ` +
        `(found ${startCount} start, ${endCount} end)`,
    )
  }
  const startIdx = content.indexOf(start)
  const endIdx = content.indexOf(end)
  if (endIdx < startIdx) die(`${filePath}: "${end}" marker appears before "${start}"`)
  return content.slice(0, startIdx + start.length) + body + content.slice(endIdx)
}

function buildTargets(compat) {
  const { recommended, min, maxExclusive } = compat
  const badgeVersion = recommended.replace(/-/g, '--')
  const badgeImg = `<img alt="DSH" src="https://img.shields.io/badge/DSH-${badgeVersion}-3377ff?style=flat-square" />`
  const badgeBody = `\n  ${badgeImg}\n`
  const installBody = `\n\`\`\`bash\nnpm install -g @deepseek-ai/dsh@${recommended}\ndsh --version\n\`\`\`\n`
  const rangeZh = `\n- \`@deepseek-ai/dsh\`（兼容范围 \`>=${min} <${maxExclusive}\`，推荐基线 \`${recommended}\`）\n`
  const rangeEn = `\n- \`@deepseek-ai/dsh\` (compatible range \`>=${min} <${maxExclusive}\`, recommended baseline \`${recommended}\`)\n`
  const skillBody =
    `检查 \`dsh --version\` 是否在兼容范围（\`>=${min} <${maxExclusive}\`）；` +
    `缺失时运行 \`npm install -g @deepseek-ai/dsh@${recommended}\` 或重新运行 \`install.sh\`。`

  return [
    {
      file: 'README.md',
      replacements: [
        { label: 'badge', body: badgeBody },
        { label: 'range', body: rangeZh },
        { label: 'install', body: installBody },
      ],
    },
    {
      file: 'README.en.md',
      replacements: [
        { label: 'badge', body: badgeBody },
        { label: 'range', body: rangeEn },
        { label: 'install', body: installBody },
      ],
    },
    {
      file: 'skills/dsc-manual/SKILL.md',
      replacements: [{ label: 'skill', body: skillBody }],
    },
  ]
}

function main() {
  const args = process.argv.slice(2)
  let checkOnly = false
  for (const arg of args) {
    if (arg === '--check') {
      checkOnly = true
    } else {
      die(`unknown argument: ${arg}`)
    }
  }

  const compat = readCompat(ROOT_DIR)
  const targets = buildTargets(compat)
  const drifted = []
  const updated = []

  for (const target of targets) {
    const filePath = path.join(ROOT_DIR, target.file)
    if (!fs.existsSync(filePath)) die(`missing target file: ${target.file}`)
    const original = fs.readFileSync(filePath, 'utf8')
    let next = original
    for (const replacement of target.replacements) {
      next = replaceMarkedRegion(next, replacement.label, replacement.body, target.file)
    }
    if (next !== original) {
      if (checkOnly) {
        drifted.push(target.file)
      } else {
        fs.writeFileSync(filePath, next, 'utf8')
        updated.push(target.file)
      }
    }
  }

  const installShPath = path.join(ROOT_DIR, 'install.sh')
  if (compat.nodeEngine && fs.existsSync(installShPath)) {
    const installContent = fs.readFileSync(installShPath, 'utf8')
    const match = /^NODE_ENGINE_DESC="([^"]*)"$/m.exec(installContent)
    if (!match) {
      die('install.sh: missing NODE_ENGINE_DESC="..." declaration')
    }
    if (match[1] !== compat.nodeEngine) {
      if (checkOnly) {
        drifted.push(`install.sh (NODE_ENGINE_DESC=${JSON.stringify(match[1])} vs package.json engines.node=${JSON.stringify(compat.nodeEngine)})`)
      } else {
        const nextInstall = installContent.replace(
          /^NODE_ENGINE_DESC="[^"]*"$/m,
          `NODE_ENGINE_DESC="${compat.nodeEngine}"`,
        )
        fs.writeFileSync(installShPath, nextInstall, 'utf8')
        updated.push('install.sh')
      }
    }
  }

  if (checkOnly) {
    if (drifted.length > 0) {
      for (const file of drifted) {
        console.error(`sync-dsh-metadata: ${file} is out of date with package.json dshCompat`)
      }
      console.error('Run "node scripts/sync-dsh-metadata.mjs" to update documentation.')
      process.exit(1)
    }
    console.log(`sync-dsh-metadata: OK (${targets.length} files up to date)`)
    return
  }

  if (updated.length === 0) {
    console.log(`sync-dsh-metadata: already up to date (${targets.length} files)`)
  } else {
    console.log(`sync-dsh-metadata: updated ${updated.join(', ')}`)
  }
}

main()
