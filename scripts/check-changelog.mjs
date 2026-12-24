#!/usr/bin/env node
/**
 * Mechanical check for CHANGELOG.md (ASD-STE100 Unreleased rules):
 * 1. File exists and contains a `## [Unreleased]` section (bounded by next `## [` or version heading).
 * 2. The `[Unreleased]` section has at least one `- ` entry.
 * 3. Contains no Emoji characters anywhere.
 * 4. Every Unreleased `- ` bullet: <= 50 chars, no parentheses, < 2 semicolons,
 *    contains Han characters, starts with an action verb (documented placeholder excepted).
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const EMOJI_RE = /\p{Extended_Pictographic}/u
const HAN_RE = /\p{Script=Han}/u
const PAREN_RE = /[()（）]/
const PLACEHOLDER_BODY = '暂无未发布变更。'
const MAX_UNRELEASED_CHARS = 50
const ACTION_VERB_RE = /^(?:新增|修改|优化|修复|移除|支持|调整|统一|改进|提升|降低|兼容|恢复|合并|重命名|迁移|升级|补充|简化|清理|防止|删除)/

export function checkChangelog(changelogPath) {
  const errors = []
  if (!fs.existsSync(changelogPath)) {
    return [`Missing CHANGELOG file: ${changelogPath}`]
  }

  const content = fs.readFileSync(changelogPath, 'utf8')
  const lines = content.split(/\r?\n/)

  const unreleasedIdx = lines.findIndex((line) => /^##\s+\[Unreleased\]\s*$/.test(line))
  if (unreleasedIdx === -1) {
    errors.push('Missing required "## [Unreleased]" heading')
  } else {
    let nextReleaseIdx = lines.length
    for (let i = unreleasedIdx + 1; i < lines.length; i += 1) {
      if (/^##\s+(?:\[|v?\d)/.test(lines[i] ?? '')) {
        nextReleaseIdx = i
        break
      }
    }
    const sectionLines = lines.slice(unreleasedIdx + 1, nextReleaseIdx)
    const hasEntry = sectionLines.some((line) => /^\s*-\s+\S/.test(line))
    if (!hasEntry) {
      errors.push('"## [Unreleased]" section must contain at least one "- " entry')
    }
    for (let i = unreleasedIdx + 1; i < nextReleaseIdx; i += 1) {
      const m = /^\s*-\s+(\S.*?)\s*$/.exec(lines[i] ?? '')
      if (!m || m[1] === undefined) continue
      const body = m[1]
      const charCount = [...body].length
      if (charCount > MAX_UNRELEASED_CHARS) {
        errors.push(`Line ${i + 1}: Unreleased entry exceeds ${MAX_UNRELEASED_CHARS} characters (${charCount})`)
      }
      if (PAREN_RE.test(body)) {
        errors.push(`Line ${i + 1}: Unreleased entry contains parentheses (forbidden aside)`)
      }
      const semis = body.match(/[;；]/g)
      if ((semis?.length ?? 0) >= 2) {
        errors.push(`Line ${i + 1}: Unreleased entry contains multiple semicolons`)
      }
      if (!HAN_RE.test(body)) {
        errors.push(`Line ${i + 1}: Unreleased entry must be in Chinese (no Han characters found)`)
      }
      if (body !== PLACEHOLDER_BODY && !ACTION_VERB_RE.test(body)) {
        errors.push(`Line ${i + 1}: Unreleased entry must start with an action verb`)
      }
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (EMOJI_RE.test(line)) {
      errors.push(`Line ${i + 1} contains Emoji characters (forbidden in documentation)`)
    }
  }

  return errors
}

const isDirect =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))

if (isDirect) {
  const target = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'CHANGELOG.md')
  const errors = checkChangelog(target)
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`check-changelog: ${err}`)
    }
    process.exit(1)
  }
  console.log(`check-changelog: OK (${target})`)
}
