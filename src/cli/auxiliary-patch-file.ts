import fs from 'node:fs'
import path from 'node:path'

const WHITELIST_IDS = new Set([
  'auxiliary-model',
  'auxiliary-model-session-title',
  'auxiliary-model-timeline-report',
  'auxiliary-model-translation',
  'auxiliary-model-auto-review',
])

const ID_FIELD_PATTERN = /(?:^|[,{]\s*|\s+)(?:'id'|"id"|id)\s*:\s*('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^,}\]\s]+)/g

function stripYamlComment(line: string): string {
  let quote: "'" | '"' | undefined
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") i += 1
      else if (ch === "'") quote = undefined
      continue
    }
    if (quote === '"') {
      if (ch === '\\') i += 1
      else if (ch === '"') quote = undefined
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1] ?? ''))) {
      return line.slice(0, i)
    }
  }
  return line
}

function unquoteYamlScalar(raw: string): string | undefined {
  if (raw.startsWith("'")) {
    if (!raw.endsWith("'") || raw.length < 2) return undefined
    return raw.slice(1, -1).replace(/''/g, "'")
  }
  if (raw.startsWith('"')) {
    if (!raw.endsWith('"') || raw.length < 2) return undefined
    try {
      const parsed: unknown = JSON.parse(raw)
      return typeof parsed === 'string' ? parsed : undefined
    } catch {
      return raw.slice(1, -1)
    }
  }
  return raw
}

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
