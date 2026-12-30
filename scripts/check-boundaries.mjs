#!/usr/bin/env node
/**
 * Static boundary gate for dsh-cli.
 *
 * Enforces:
 * 1. package.json must not declare any @deepseek-ai/* dependency.
 * 2. Frontend/shared directories (src/cli, src/protocol, src/tui, src/index.ts, bin)
 *    must never import/export/require any @deepseek-ai/* package or any module inside src/bridge.
 * 3. Downward layering, main-TUI isolation from setting-app/onboarding, no handwritten `interpolate(`,
 *    and no unguarded `void Promise.resolve(...)` without rejection handling in src/tui/.
 * 4. src/ and bin/ must not contain lowercase "dst" remnants (legacy rename residue; uppercase DST_* env vars are exempt).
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

function findMatchingDelimiter(source, openIndex, openChar, closeChar) {
  let depth = 0
  let quote = null
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === openChar) depth += 1
    else if (ch === closeChar) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function hasSecondTopLevelArg(source, openParenIndex, closeParenIndex) {
  let depth = 0
  let quote = null
  for (let i = openParenIndex + 1; i < closeParenIndex; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1
    else if (ch === ',' && depth === 0) {
      if (source.slice(i + 1, closeParenIndex).trim().length > 0) return true
    }
  }
  return false
}

function findUnguardedVoidPromiseResolve(cleaned) {
  const lines = []
  const re = /\bvoid\s+Promise\.resolve\s*\(/g
  let match
  while ((match = re.exec(cleaned)) !== null) {
    const openParen = cleaned.indexOf('(', match.index)
    let cursor = findMatchingDelimiter(cleaned, openParen, '(', ')')
    if (cursor === -1) continue
    cursor += 1
    let guarded = false
    while (cursor < cleaned.length) {
      while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor += 1
      if (cleaned[cursor] !== '.') break
      cursor += 1
      while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor += 1
      const idMatch = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(cleaned.slice(cursor))
      if (!idMatch) break
      const method = idMatch[0]
      cursor += method.length
      while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor += 1
      if (cleaned[cursor] !== '(') break
      const callEnd = findMatchingDelimiter(cleaned, cursor, '(', ')')
      if (callEnd === -1) break
      if (method === 'catch') {
        guarded = true
      } else if (method === 'then') {
        guarded = hasSecondTopLevelArg(cleaned, cursor, callEnd)
      }
      cursor = callEnd + 1
    }
    if (!guarded) {
      lines.push(lineNumberAt(cleaned, match.index))
    }
  }
  return lines
}

function resolveRelativeTarget(filePath, specifier, rootDir) {
  if (!specifier.startsWith('.')) return null
  const resolved = path.resolve(path.dirname(filePath), specifier)
  const rel = path.relative(rootDir, resolved).split(path.sep).join('/')
  return rel
}

function layerOfRelPath(rel) {
  if (!rel) return null
  if (rel === 'src/index.ts' || rel === 'src/index.js' || rel === 'dist/index.js') return 'entry'
  for (const layer of ['bridge', 'protocol', 'cli', 'tui']) {
    if (
      rel === `src/${layer}` ||
      rel.startsWith(`src/${layer}/`) ||
      rel === `dist/${layer}` ||
      rel.startsWith(`dist/${layer}/`)
    ) {
      return layer
    }
  }
  return null
}

function isBridgeImport(filePath, specifier, rootDir) {
  return layerOfRelPath(resolveRelativeTarget(filePath, specifier, rootDir)) === 'bridge'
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

  // 2b. Enforce strict downward layering for src/protocol/ and src/bridge/
  for (const { dir, forbidden, label } of [
    {
      dir: path.join(rootDir, 'src', 'protocol'),
      forbidden: new Set(['cli', 'tui', 'bridge', 'entry']),
      label: 'src/protocol/',
    },
    {
      dir: path.join(rootDir, 'src', 'bridge'),
      forbidden: new Set(['cli', 'tui', 'entry']),
      label: 'src/bridge/',
    },
  ]) {
    for (const filePath of collectFiles(dir)) {
      const raw = fs.readFileSync(filePath, 'utf8')
      const cleaned = stripComments(raw)
      for (const pattern of SPECIFIER_PATTERNS) {
        pattern.lastIndex = 0
        let match
        while ((match = pattern.exec(cleaned)) !== null) {
          const specifier = match[1]
          if (!specifier || !specifier.startsWith('.')) continue
          const targetLayer = layerOfRelPath(resolveRelativeTarget(filePath, specifier, rootDir))
          if (targetLayer && forbidden.has(targetLayer)) {
            violations.push({
              file: path.relative(rootDir, filePath),
              line: lineNumberAt(cleaned, match.index),
              reason: `Forbidden upward import "${specifier}" from ${label} into ${targetLayer}`,
            })
          }
        }
      }
    }
  }

  // 2c. Main-screen TUI modules must not import standalone Inline apps (setting-app / onboarding)
  // and src/tui/ must not re-implement handwritten `function interpolate(`.
  const STANDALONE_TUI_TARGETS = new Set([
    'src/tui/setting-app.ts',
    'src/tui/setting-app.js',
    'src/tui/onboarding.ts',
    'src/tui/onboarding.js',
  ])
  const STANDALONE_TUI_SOURCES = new Set(['src/tui/setting-app.ts', 'src/tui/onboarding.ts'])
  for (const filePath of collectFiles(path.join(rootDir, 'src', 'tui'))) {
    const relSource = path.relative(rootDir, filePath).split(path.sep).join('/')
    const raw = fs.readFileSync(filePath, 'utf8')
    const cleaned = stripComments(raw)
    if (!STANDALONE_TUI_SOURCES.has(relSource)) {
      for (const pattern of SPECIFIER_PATTERNS) {
        pattern.lastIndex = 0
        let match
        while ((match = pattern.exec(cleaned)) !== null) {
          const specifier = match[1]
          if (!specifier || !specifier.startsWith('.')) continue
          const targetRel = resolveRelativeTarget(filePath, specifier, rootDir)
          if (targetRel && STANDALONE_TUI_TARGETS.has(targetRel)) {
            violations.push({
              file: path.relative(rootDir, filePath),
              line: lineNumberAt(cleaned, match.index),
              reason: `Forbidden main-TUI import "${specifier}" of standalone Inline app (extract shared helper instead)`,
            })
          }
        }
      }
    }
    const interpMatch = /\bfunction\s+interpolate\s*\(/.exec(cleaned)
    if (interpMatch) {
      violations.push({
        file: path.relative(rootDir, filePath),
        line: lineNumberAt(cleaned, interpMatch.index),
        reason: 'Forbidden handwritten "function interpolate(" in src/tui/ (use createCopyTranslator/interpolateCopy from src/cli/i18n.ts)',
      })
    }
    for (const line of findUnguardedVoidPromiseResolve(cleaned)) {
      violations.push({
        file: path.relative(rootDir, filePath),
        line,
        reason: 'Forbidden unguarded "void Promise.resolve(...)" in src/tui/ (attach .catch(...) or 2-arg .then(onFulfilled, onRejected))',
      })
    }
  }

  // 3. Reject lowercase legacy command name `dst` word remnants in src/ and bin/ (case-sensitive; DST_* env names exempt)
  const LEGACY_DST_RE = /(?<![A-Za-z0-9_])dst(?![A-Za-z0-9_])/g
  for (const target of [path.join(rootDir, 'src'), path.join(rootDir, 'bin')]) {
    for (const filePath of collectFiles(target)) {
      const raw = fs.readFileSync(filePath, 'utf8')
      LEGACY_DST_RE.lastIndex = 0
      let match
      while ((match = LEGACY_DST_RE.exec(raw)) !== null) {
        violations.push({
          file: path.relative(rootDir, filePath),
          line: lineNumberAt(raw, match.index),
          reason: 'Forbidden lowercase legacy command name "dst" (use "dsc")',
        })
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
