#!/usr/bin/env node
/**
 * Static boundary gate for dsh-cli.
 *
 * Enforces:
 * 1. package.json must not declare any @deepseek-ai/* dependency.
 * 2. Frontend/shared directories (src/cli, src/protocol, src/tui, src/index.ts, bin)
 *    must never import/export/require any @deepseek-ai/* package or any module inside src/bridge.
 * 3. src/ and bin/ must not contain lowercase "dst" remnants (legacy rename residue; uppercase DST_* env vars are exempt).
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE_EXTS = new Set(['.ts', '.mts', '.js', '.mjs', '.cjs'])

const SPECIFIER_PATTERNS = [
  /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
]

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '')
}

function collectFiles(targetPath) {
  if (!fs.existsSync(targetPath)) return []
  const stat = fs.statSync(targetPath)
  if (stat.isFile()) {
    return SOURCE_EXTS.has(path.extname(targetPath)) ? [targetPath] : []
  }
  const results = []
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue
    results.push(...collectFiles(path.join(targetPath, entry.name)))
  }
  return results
}

function lineNumberAt(text, index) {
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

function isBridgeImport(filePath, specifier, rootDir) {
  if (/(?:^|\/)bridge(?:\/|$)/.test(specifier)) {
    if (specifier.startsWith('.')) {
      const resolved = path.resolve(path.dirname(filePath), specifier)
      const bridgeSrc = path.resolve(rootDir, 'src', 'bridge')
      const bridgeDist = path.resolve(rootDir, 'dist', 'bridge')
      if (
        resolved === bridgeSrc ||
        resolved.startsWith(`${bridgeSrc}${path.sep}`) ||
        resolved === bridgeDist ||
        resolved.startsWith(`${bridgeDist}${path.sep}`)
      ) {
        return true
      }
    }
  }
  return false
}

export function checkBoundaries(rootDir) {
  const violations = []

  // 1. Check package.json dependencies
  const pkgPath = path.join(rootDir, 'package.json')
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const deps = pkg[section]
      if (!deps || typeof deps !== 'object') continue
      for (const name of Object.keys(deps)) {
        if (name.startsWith('@deepseek-ai/')) {
          violations.push({
            file: path.relative(rootDir, pkgPath),
            line: 1,
            reason: `Forbidden ${section} entry "${name}" in package.json`,
          })
        }
      }
    }
  }

  // 2. Scan restricted frontend/shared paths
  const scanTargets = [
    path.join(rootDir, 'src', 'cli'),
    path.join(rootDir, 'src', 'protocol'),
    path.join(rootDir, 'src', 'tui'),
    path.join(rootDir, 'src', 'index.ts'),
    path.join(rootDir, 'bin'),
  ]

  for (const target of scanTargets) {
    for (const filePath of collectFiles(target)) {
      const raw = fs.readFileSync(filePath, 'utf8')
      const cleaned = stripComments(raw)
      for (const pattern of SPECIFIER_PATTERNS) {
        pattern.lastIndex = 0
        let match
        while ((match = pattern.exec(cleaned)) !== null) {
          const specifier = match[1]
          if (!specifier) continue
          const line = lineNumberAt(cleaned, match.index)
          if (specifier.startsWith('@deepseek-ai/')) {
            violations.push({
              file: path.relative(rootDir, filePath),
              line,
              reason: `Forbidden @deepseek-ai import "${specifier}" outside src/bridge/`,
            })
          } else if (isBridgeImport(filePath, specifier, rootDir)) {
            violations.push({
              file: path.relative(rootDir, filePath),
              line,
              reason: `Forbidden direct bridge import "${specifier}" (use src/protocol/ instead)`,
            })
          }
        }
      }
    }
  }

  // 3. Reject lowercase legacy command name `dst` in src/ and bin/ (case-sensitive: `DST_*` env names do not match)
  for (const target of [path.join(rootDir, 'src'), path.join(rootDir, 'bin')]) {
    for (const filePath of collectFiles(target)) {
      const raw = fs.readFileSync(filePath, 'utf8')
      let from = 0
      while (true) {
        const idx = raw.indexOf('dst', from)
        if (idx === -1) break
        violations.push({
          file: path.relative(rootDir, filePath),
          line: lineNumberAt(raw, idx),
          reason: 'Forbidden lowercase legacy command name "dst" (use "dsc")',
        })
        from = idx + 3
      }
    }
  }

  return violations
}

const isDirect =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))

if (isDirect) {
  const rootDir = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const violations = checkBoundaries(rootDir)
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`boundary violation: ${v.file}:${v.line} — ${v.reason}`)
    }
    process.exit(1)
  }
  console.log(`check-boundaries: OK (${rootDir})`)
}
