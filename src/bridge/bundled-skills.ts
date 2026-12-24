/**
 * Bundled skill provider for dsh-cli (`dst-manual`).
 *
 * Reads `skills/dst-manual/SKILL.md` from the installed dsh-cli package root,
 * registers it into DSH's global skill registry at BUNDLED_SKILL_RANK (600) so
 * project/user skills always win on name collisions, and appends resolved
 * absolute paths to `documents/*.md` so the agent can read detailed references
 * from any working directory without duplicating documentation.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  DshContext,
  DshDisposer,
  DshSkillCandidate,
  DshSkillDefinition,
} from './dsh-types.js'

const BUNDLED_PROVIDER_NAME = 'dsh-cli-bundled'
const BUNDLED_SKILL_RANK = 600
const BUNDLED_SKILL_NAMES = ['dst-manual'] as const

const REFERENCE_DOCS = [
  { file: 'cli-reference.md', label: 'CLI 参数、settings.json、优先级、Provider 与凭据隔离完整参考' },
  { file: 'mcp.md', label: '项目与共享 MCP 多层发现、${credential:VAR} 编译与进程组回收' },
  { file: 'interactive.md', label: '内置命令、/mode、/plan、技能与文件补全、快捷键与像素 Logo' },
] as const

export interface ParsedBundledSkill {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly content: string
}

export function parseBundledSkillMarkdown(raw: string, fallbackName: string): ParsedBundledSkill {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  if (!match || match[1] === undefined) {
    throw new Error(`Bundled skill "${fallbackName}" is missing YAML frontmatter`)
  }

  const frontmatter: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const sepIdx = trimmed.indexOf(':')
    if (sepIdx <= 0) continue
    const key = trimmed.slice(0, sepIdx).trim()
    let val = trimmed.slice(sepIdx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    frontmatter[key] = val
  }

  const name = frontmatter.name || fallbackName
  const description = frontmatter.description
  if (!description) {
    throw new Error(`Bundled skill "${name}" is missing required frontmatter field "description"`)
  }

  const body = raw.slice(match[0].length).trim()
  return {
    name,
    description,
    ...(frontmatter.whenToUse ? { whenToUse: frontmatter.whenToUse } : {}),
    content: body,
  }
}

function buildReferenceSection(docsDir: string): string {
  const lines = [
    '## 5. 延伸参考文档（单一事实源）',
    '',
    '需要查阅完整配置字段 Schema、所有快捷键或边界细节时，请按需读取安装目录内的原文：',
    '',
  ]
  for (const doc of REFERENCE_DOCS) {
    const absPath = path.join(docsDir, doc.file).split(path.sep).join('/')
    lines.push(`- \`${absPath}\` — ${doc.label}`)
  }
  return lines.join('\n')
}

export function resolvePackageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
}

export interface RegisterBundledSkillsOptions {
  packageRoot?: string
}

export function registerBundledSkills(
  ctx: DshContext,
  options: RegisterBundledSkillsOptions = {},
): DshDisposer {
  if (typeof ctx.skills?.registerProvider !== 'function') {
    return () => {}
  }

  const packageRoot = options.packageRoot ?? resolvePackageRoot()
  const skillsRoot = path.join(packageRoot, 'skills')
  const docsDir = path.join(packageRoot, 'documents')
  const normalizedDocsDir = docsDir.split(path.sep).join('/')

  async function loadSkill(
    skillName: string,
    signal?: AbortSignal,
  ): Promise<{ filePath: string; parsed: ParsedBundledSkill } | null> {
    const filePath = path.join(skillsRoot, skillName, 'SKILL.md')
    try {
      const raw = await fs.readFile(filePath, { encoding: 'utf8', signal })
      return { filePath, parsed: parseBundledSkillMarkdown(raw, skillName) }
    } catch (err) {
      if (signal?.aborted) throw err
      return null
    }
  }

  return ctx.skills.registerProvider(() => ({
    name: BUNDLED_PROVIDER_NAME,
    async list({ signal }) {
      const loaded = await Promise.all(
        BUNDLED_SKILL_NAMES.map((skillName) => loadSkill(skillName, signal)),
      )
      const candidates: DshSkillCandidate[] = []
      for (const entry of loaded) {
        if (!entry) continue
        const { filePath, parsed } = entry
        candidates.push({
          name: parsed.name,
          description: parsed.description,
          ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
          path: filePath.split(path.sep).join('/'),
          invocation: { modelInvocable: true, userInvocable: true },
          source: 'bundled',
          provider: BUNDLED_PROVIDER_NAME,
          rank: BUNDLED_SKILL_RANK,
          resourceBase: { kind: 'directory', path: normalizedDocsDir },
          locator: filePath,
        })
      }
      return { candidates, complete: true }
    },
    async get(candidate, { signal }) {
      const entry = await loadSkill(candidate.name, signal)
      if (!entry) return undefined
      const { rank: _rank, locator: _locator, ...summary } = candidate
      const content = `${entry.parsed.content}\n\n${buildReferenceSection(docsDir)}`
      const definition: DshSkillDefinition = {
        ...summary,
        content,
      }
      return definition
    },
  }))
}
