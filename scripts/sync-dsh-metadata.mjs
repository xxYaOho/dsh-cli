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
  return { recommended: compat.recommended, min: compat.min, maxExclusive: compat.maxExclusive }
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
