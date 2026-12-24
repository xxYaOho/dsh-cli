#!/usr/bin/env node
/**
 * Lightweight mechanical check for CHANGELOG.md:
 * 1. File exists and contains a `## [Unreleased]` section.
 * 2. The `[Unreleased]` section has at least one `- ` entry.
 * 3. Contains no Emoji characters (per repository documentation style).
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const EMOJI_RE = /\p{Extended_Pictographic}/u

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
