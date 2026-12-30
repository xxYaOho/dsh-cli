import path from 'node:path'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import { hasInlineQuoteBlock } from './quote-draft.js'

export const BUILTINS = [
  'models',
  'effort',
  'mode',
  'worktree',
  'permission',
  'new',
  'clear',
  'resume',
  'compact',
  'status',
  'context',
  'mcp',
  'plan',
  'about',
  'shell',
] as const

export type BuiltinName = (typeof BUILTINS)[number]

export const BUILTIN_DESCRIPTIONS_EN: Record<BuiltinName, string> = {
  models: 'Select model',
  effort: 'Switch reasoning effort',
  mode: 'Switch agent preset (standard/chat/ptc/minimal; starts new session)',
  worktree: 'Manage git worktrees',
  permission: 'Switch permission preset',
  new: 'Start a new session (keep scrollback)',
  clear: 'Start a new session and clear screen',
  resume: 'Resume a previous session',
  compact: 'Compact conversation context',
  status: 'Show session status details',
  context: 'Show context details (alias of /status)',
  mcp: 'Show or restart MCP servers',
  plan: 'Toggle plan mode',
  about: 'Show about screen and version info',
  shell: 'View full output of the latest local shell command',
}

export const BUILTIN_DESCRIPTIONS_ZH: Record<BuiltinName, string> = {
  models: '选择模型',
  effort: '切换推理强度',
  mode: '切换预设模式（standard/chat/ptc/minimal，将创建新会话）',
  worktree: '管理工作树',
  permission: '切换权限预设',
  new: '新建会话（保留 scrollback）',
  clear: '新建会话并清屏',
  resume: '恢复历史会话',
  compact: '压缩上下文',
  status: '查看状态详情',
  context: '查看上下文状态（status 别名）',
  mcp: 'MCP 连接状态',
  plan: '切换 Plan 规划模式',
  about: '查看关于页面与版本信息',
  shell: '查看最近一次本地 Shell 命令的完整输出',
}

export function getBuiltinDescriptions(locale: UiLocale = detectTerminalLocale()): Record<BuiltinName, string> {
  return locale === 'zh' ? BUILTIN_DESCRIPTIONS_ZH : BUILTIN_DESCRIPTIONS_EN
}

export const BUILTIN_DESCRIPTIONS: Record<BuiltinName, string> = BUILTIN_DESCRIPTIONS_EN

export type ParsedUserInput =
  | { kind: 'command'; name: BuiltinName; args: string }
  | { kind: 'shell'; command: string }
  | { kind: 'prompt'; text: string; skills: string[]; files: string[] }

const BUILTIN_SET: ReadonlySet<string> = new Set<string>(BUILTINS)
const COMMAND_LINE_RE = /^\s*\/([A-Za-z][A-Za-z0-9-]*)(?:\s+([\s\S]*))?$/
const SKILL_TOKEN_RE = /(?:^|\s)\/([A-Za-z][A-Za-z0-9._-]*)(?=\s|$|[，。、；：！？])/gu
const FILE_TOKEN_RE = /(?:^|\s)@("[^"]+"|[^\s，。、；：！？]+)/gu

function isBuiltin(name: string): name is BuiltinName {
  return BUILTIN_SET.has(name)
}

export function normalizeFileToken(token: string, cwd?: string): string | null {
  let clean = token.replace(/^"|"$/g, '').trim()
  if (!clean || clean.includes('\0')) return null
  clean = clean.replace(/\\/g, '/')
  if (cwd) {
    const normCwd = path.resolve(cwd).replace(/\\/g, '/')
    if (clean.startsWith(normCwd + '/')) {
      clean = clean.slice(normCwd.length + 1)
    }
  }
  const normalized = path.posix.normalize(clean).replace(/^\.\//, '')
  if (!normalized || normalized === '.' || normalized.startsWith('..')) return null
  return normalized
}

/**
 * A leading `!` runs locally unless the draft contains a valid inline quote
 * block; quote drafts are always prompts sent to the model.
 */
export function isShellCommandDraft(raw: string): boolean {
  const leading = raw.replace(/^\s+/, '')
  return leading.startsWith('!') && !hasInlineQuoteBlock(raw)
}

export function parseUserInput(
  raw: string,
  knownSkills: Iterable<string> = [],
  cwd?: string,
): ParsedUserInput {
  if (isShellCommandDraft(raw)) {
    const command = raw.replace(/^\s+/, '').slice(1).trim()
    return { kind: 'shell', command }
  }
  const cmdMatch = raw.match(COMMAND_LINE_RE)
  if (cmdMatch && cmdMatch[1] && isBuiltin(cmdMatch[1])) {
    return { kind: 'command', name: cmdMatch[1], args: (cmdMatch[2] ?? '').trim() }
  }

  const text = raw.trim()
  const known = new Set(knownSkills)
  const skills: string[] = []
  const files: string[] = []

  for (const m of text.matchAll(SKILL_TOKEN_RE)) {
    const name = m[1]
    if (!name || isBuiltin(name)) continue
    if (known.size > 0 && !known.has(name)) continue
    if (!skills.includes(name)) skills.push(name)
  }

  for (const m of text.matchAll(FILE_TOKEN_RE)) {
    const token = m[1]
    if (!token) continue
    const normalized = normalizeFileToken(token, cwd)
    if (normalized && !files.includes(normalized)) files.push(normalized)
  }

  return { kind: 'prompt', text, skills, files }
}

export function isQuoteTriggerKey(data: string): boolean {
  if (data === '\x0c') return true
  const match = /^\x1b\[108;(\d+)(?::\d+)?u$/.exec(data)
  if (!match) return false
  const modifier = Number.parseInt(match[1] ?? '', 10) - 1
  if (!Number.isFinite(modifier) || modifier < 0) return false
  return (modifier & 4) !== 0 || (modifier & 8) !== 0
}

const KITTY_CSI_U_RE = /^\x1b\[(\d+);(\d+)((?::\d+)*)u$/
const KITTY_MODIFIER_SHIFT = 1
const KITTY_MODIFIER_CTRL = 4
const KITTY_MODIFIER_CAPS_LOCK = 64

/**
 * Some terminals report Ctrl+letter with Caps Lock as an uppercase codepoint
 * plus the Caps Lock modifier bit (e.g. CSI 83;69u for Ctrl+S). pi-tui only
 * lowercases shifted letters, so normalize this form before matching keys.
 */
export function normalizeCapsLockedCtrl(data: string): string {
  const match = KITTY_CSI_U_RE.exec(data)
  if (!match) return data
  const codepoint = Number(match[1])
  const modifierPlusOne = Number(match[2])
  const tail = match[3] ?? ''
  if (!Number.isFinite(codepoint) || !Number.isFinite(modifierPlusOne)) return data
  const modifier = modifierPlusOne - 1
  if ((modifier & KITTY_MODIFIER_CAPS_LOCK) === 0) return data
  if ((modifier & KITTY_MODIFIER_CTRL) === 0) return data
  if ((modifier & KITTY_MODIFIER_SHIFT) !== 0) return data
  if (codepoint < 65 || codepoint > 90) return data
  const loweredCodepoint = codepoint + 32
  const strippedModifierPlusOne = (modifier & ~KITTY_MODIFIER_CAPS_LOCK) + 1
  return `\x1b[${loweredCodepoint};${strippedModifierPlusOne}${tail}u`
}
