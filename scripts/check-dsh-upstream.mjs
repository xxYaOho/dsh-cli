#!/usr/bin/env node
/**
 * Upstream candidate check for @deepseek-ai/dsh.
 *
 * Reads `dshCompat.recommended` from the root package.json and compares it
 * against the npm registry dist-tags (`alpha`, `next`, `latest`), printing a
 * candidate table with matching upgrade-guide links:
 *
 *   node scripts/check-dsh-upstream.mjs          # human-readable report
 *   node scripts/check-dsh-upstream.mjs --json   # machine-readable report
 *
 * Any registry or query failure exits non-zero; a failed query is never
 * reported as "already up to date".
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGE_NAME = '@deepseek-ai/dsh'
const REGISTRY_URL =
  process.env.DSH_UPSTREAM_REGISTRY?.trim() ||
  'https://registry.npmjs.org/@deepseek-ai%2Fdsh'
const UPGRADE_GUIDE_DIR_URL =
  'https://github.com/deepseek-ai/deepseek-harness/tree/main/docs/upgrade-guide'
const TAGS = ['alpha', 'next', 'latest']
const REQUEST_TIMEOUT_MS = 10000
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/

function die(message) {
  console.error(`check-dsh-upstream: ${message}`)
  process.exit(1)
}

function describeError(err) {
  if (!(err instanceof Error)) return String(err)
  const cause = err.cause
  if (cause instanceof Error && cause.message && cause.message !== err.message) {
    return `${err.message} (${cause.message})`
  }
  return err.message
}

function parseSemver(version) {
  const match = SEMVER_RE.exec(version)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : null,
  }
}

function comparePrerelease(a, b) {
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const left = a[i]
    const right = b[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    if (left === right) continue
    const leftNum = /^\d+$/.test(left)
    const rightNum = /^\d+$/.test(right)
    if (leftNum && rightNum) return Number(left) < Number(right) ? -1 : 1
    if (leftNum) return -1
    if (rightNum) return 1
    return left < right ? -1 : 1
  }
  return 0
}

function compareSemver(left, right) {
  const a = parseSemver(left)
  const b = parseSemver(right)
  if (!a || !b) throw new Error(`invalid semver: ${!a ? left : right}`)
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  return comparePrerelease(a.prerelease, b.prerelease)
}

function readRecommended() {
  const pkgPath = path.join(ROOT_DIR, 'package.json')
  if (!fs.existsSync(pkgPath)) die(`missing ${pkgPath}`)
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  } catch (err) {
    die(`failed to parse ${pkgPath}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const recommended = pkg?.dshCompat?.recommended
  if (typeof recommended !== 'string' || !parseSemver(recommended)) {
    die(`invalid "dshCompat.recommended" in ${pkgPath}: got ${JSON.stringify(recommended)}`)
  }
  return recommended
}

async function fetchDistTags() {
  let response
  try {
    response = await fetch(REGISTRY_URL, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (err) {
    die(`failed to query npm registry ${REGISTRY_URL}: ${describeError(err)}`)
  }
  if (!response.ok) {
    die(`npm registry ${REGISTRY_URL} responded with HTTP ${response.status} ${response.statusText}`)
  }
  let body
  try {
    body = await response.json()
  } catch (err) {
    die(`failed to parse npm registry response from ${REGISTRY_URL}: ${describeError(err)}`)
  }
  const distTags = body?.['dist-tags']
  if (!distTags || typeof distTags !== 'object' || Array.isArray(distTags)) {
    die(`npm registry response from ${REGISTRY_URL} has no "dist-tags" object`)
  }
  return distTags
}

function buildEntries(distTags, recommended) {
  const entries = TAGS.map((tag) => {
    const raw = distTags[tag]
    const version = typeof raw === 'string' ? raw.trim() : ''
    if (!version) {
      return { tag, version: null, status: 'missing', upgradeGuide: null }
    }
    let comparison
    try {
      comparison = compareSemver(version, recommended)
    } catch (err) {
      die(`invalid version for dist-tag "${tag}": ${err instanceof Error ? err.message : String(err)}`)
    }
    const status = comparison === 0 ? 'same' : comparison > 0 ? 'newer' : 'older'
    return {
      tag,
      version,
      status,
      upgradeGuide: `${UPGRADE_GUIDE_DIR_URL}/v${version}`,
    }
  })
  if (entries.every((entry) => entry.version === null)) {
    die(`npm registry response from ${REGISTRY_URL} has none of the tags: ${TAGS.join(', ')}`)
  }
  return entries
}

function printReport(recommended, entries) {
  const headers = ['tag', 'version', 'vs recommended', 'upgrade guide']
  const rows = entries.map((entry) => [
    entry.tag,
    entry.version ?? '-',
    entry.status,
    entry.upgradeGuide ?? '-',
  ])
  const widths = headers.map((header, col) =>
    Math.max(header.length, ...rows.map((row) => row[col].length)),
  )
  const formatRow = (row) =>
    row
      .map((cell, col) => (col === row.length - 1 ? cell : cell.padEnd(widths[col])))
      .join('  ')
      .trimEnd()

  console.log(`${PACKAGE_NAME} recommended: ${recommended}`)
  console.log(`registry: ${REGISTRY_URL}`)
  console.log(`upgrade guide dir: ${UPGRADE_GUIDE_DIR_URL}`)
  console.log('')
  console.log(formatRow(headers))
  console.log(widths.map((width) => '-'.repeat(width)).join('  '))
  for (const row of rows) console.log(formatRow(row))
  console.log('')

  const newer = entries.filter((entry) => entry.status === 'newer')
  if (newer.length === 0) {
    console.log(`newer candidates: none (no dist-tag version is newer than ${recommended})`)
  } else {
    console.log(
      `newer candidates: ${newer.map((entry) => `${entry.tag}@${entry.version}`).join(', ')}`,
    )
  }
  console.log('Follow docs/upstream-follow-sop.md before changing dshCompat.')
}

async function main() {
  const args = process.argv.slice(2)
  let json = false
  for (const arg of args) {
    if (arg === '--json') {
      json = true
    } else {
      die(`unknown argument: ${arg}`)
    }
  }

  const recommended = readRecommended()
  const distTags = await fetchDistTags()
  const entries = buildEntries(distTags, recommended)

  if (json) {
    const payload = {
      package: PACKAGE_NAME,
      recommended,
      registry: REGISTRY_URL,
      upgradeGuideDir: UPGRADE_GUIDE_DIR_URL,
      tags: Object.fromEntries(
        entries.map((entry) => [
          entry.tag,
          {
            version: entry.version,
            status: entry.status,
            upgradeGuide: entry.upgradeGuide,
          },
        ]),
      ),
      newerCandidates: entries
        .filter((entry) => entry.status === 'newer')
        .map((entry) => ({ tag: entry.tag, version: entry.version })),
    }
    console.log(JSON.stringify(payload, null, 2))
    return
  }

  printReport(recommended, entries)
}

main().catch((err) => {
  die(err instanceof Error ? err.message : String(err))
})
