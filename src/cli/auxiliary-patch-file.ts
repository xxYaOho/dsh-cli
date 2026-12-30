import fs from 'node:fs'
import path from 'node:path'
import { stripYamlComment, unquoteYamlScalar } from './yaml-utils.js'

const WHITELIST_IDS = new Set([
  'auxiliary-model',
  'auxiliary-model-session-title',
  'auxiliary-model-timeline-report',
  'auxiliary-model-translation',
  'auxiliary-model-auto-review',
])

const ID_FIELD_PATTERN = /(?:^|[,{]\s*|\s+)(?:'id'|"id"|id)\s*:\s*('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^,}\]\s]+)/g

export function collectUserConfiguredAuxiliaryRowIds(dshHome: string): Set<string> {
  const found = new Set<string>()
  const candidates = [
    path.join(dshHome, 'cordis.patch.yml'),
    path.join(dshHome, 'profiles', 'dsh-cli', 'cordis.patch.yml'),
  ]

  for (const filePath of candidates) {
    let content: string
    try {
      content = fs.readFileSync(filePath, 'utf8')
    } catch {
      continue
    }
    for (const line of content.split(/\r?\n/)) {
      const clean = stripYamlComment(line)
      if (!clean.trim()) continue
      ID_FIELD_PATTERN.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = ID_FIELD_PATTERN.exec(clean)) !== null) {
        const value = unquoteYamlScalar(match[1] ?? '')
        if (value !== undefined && WHITELIST_IDS.has(value)) found.add(value)
      }
    }
  }

  return found
}
