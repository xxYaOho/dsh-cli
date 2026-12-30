/**
 * Single source of DSH compatibility metadata.
 *
 * Reads `dshCompat` from the repository root `package.json` (two levels above
 * `src/cli` or `dist/cli`) and exposes the version window consumed by the
 * supervisor. Missing or malformed metadata is a hard error; there are no
 * hardcoded version fallbacks.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly pre: readonly (number | string)[]
}

export interface DshCompatMetadata {
  readonly recommended: string
  readonly min: string
  readonly maxExclusive: string
}

const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

export function parseSemver(input: string): ParsedSemver | null {
  const match = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(input)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [],
  }
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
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
    const x = a.pre[i]!
    const y = b.pre[i]!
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

export function readDshCompatMetadata(pkgPath: string): DshCompatMetadata {
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`Missing DSH compatibility metadata source: ${pkgPath}`)
  }
  let pkg: unknown
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  } catch (err) {
    throw new Error(`Failed to parse ${pkgPath}: ${(err as Error).message}`, { cause: err })
  }
  const compat =
    pkg && typeof pkg === 'object' && !Array.isArray(pkg)
      ? (pkg as Record<string, unknown>).dshCompat
      : undefined
  if (!compat || typeof compat !== 'object' || Array.isArray(compat)) {
    throw new Error(`Missing "dshCompat" object in ${pkgPath}`)
  }
  const record = compat as Record<string, unknown>
  const values: Record<'recommended' | 'min' | 'maxExclusive', string> = {
    recommended: '',
    min: '',
    maxExclusive: '',
  }
  for (const key of ['recommended', 'min', 'maxExclusive'] as const) {
    const value = record[key]
    if (typeof value !== 'string' || value.trim() === '' || !STRICT_SEMVER_RE.test(value.trim())) {
      throw new Error(
        `Invalid "dshCompat.${key}" in ${pkgPath}: expected a non-empty semver string, got ${JSON.stringify(value)}`,
      )
    }
    values[key] = value.trim()
  }
  const min = parseSemver(values.min)!
  const recommended = parseSemver(values.recommended)!
  const max = parseSemver(values.maxExclusive)!
  if (compareSemver(min, max) >= 0) {
    throw new Error(
      `Invalid "dshCompat" in ${pkgPath}: dshCompat.min must be lower than dshCompat.maxExclusive`,
    )
  }
  const effectiveMax: ParsedSemver = max.pre.length === 0 ? { ...max, pre: [0] } : max
  if (compareSemver(recommended, min) < 0 || compareSemver(recommended, effectiveMax) >= 0) {
    throw new Error(
      `Invalid "dshCompat" in ${pkgPath}: dshCompat.recommended (${values.recommended}) must satisfy min (${values.min}) <= recommended < maxExclusive (${values.maxExclusive})`,
    )
  }
  return {
    recommended: values.recommended,
    min: values.min,
    maxExclusive: values.maxExclusive,
  }
}

const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../package.json')
const compat = readDshCompatMetadata(pkgPath)

export const DSH_COMPAT_MIN = compat.min
export const DSH_COMPAT_MAX_EXCLUSIVE = compat.maxExclusive
export const DSH_RECOMMENDED_VERSION = compat.recommended

export type DshVersionCompatStatus = 'compatible' | 'too-old' | 'too-new' | 'unknown'

export function classifyDshVersion(rawVersion: string): DshVersionCompatStatus {
  const cur = parseSemver(rawVersion)
  const min = parseSemver(DSH_COMPAT_MIN)
  const max = parseSemver(DSH_COMPAT_MAX_EXCLUSIVE)
  if (!cur || !min || !max) return 'unknown'
  if (compareSemver(cur, min) < 0) return 'too-old'
  const effectiveMax: ParsedSemver = max.pre.length === 0 ? { ...max, pre: [0] } : max
  if (compareSemver(cur, effectiveMax) >= 0) return 'too-new'
  return 'compatible'
}
