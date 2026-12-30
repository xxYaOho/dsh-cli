/**
 * Shared YAML scalar helpers for the read-only patch/settings parsers.
 *
 * DSH configuration files are YAML-like but only a small subset of scalar
 * syntax is needed: strip trailing comments outside quotes, unquote a single
 * token, and parse a scalar with null/empty semantics.
 */

export function stripYamlComment(line: string): string {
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

export function unquoteYamlScalar(raw: string): string | undefined {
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

export function parseYamlScalar(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed === '~' || /^null$/i.test(trimmed)) return undefined
  return unquoteYamlScalar(trimmed)
}
