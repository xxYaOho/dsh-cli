/**
 * Single source of built-in agent mode metadata in both supported locales.
 * Shared by Bridge, MockEngine and the TUI; unknown upstream presets stay untouched.
 */

import type { UiLocale } from './locale.js'

export const BUILTIN_MODE_IDS = ['standard', 'chat', 'ptc', 'minimal'] as const

export type BuiltinModeId = (typeof BUILTIN_MODE_IDS)[number]

export interface BuiltinModeCopy {
  readonly name: string
  readonly description: string
}

export interface BuiltinModeMetadata {
  readonly id: BuiltinModeId
  readonly supportsPlan: boolean
  readonly en: BuiltinModeCopy
  readonly zh: BuiltinModeCopy
}

export interface BuiltinModeEntry extends BuiltinModeCopy {
  readonly id: BuiltinModeId
  readonly supportsPlan: boolean
}

export const BUILTIN_MODES: Readonly<Record<BuiltinModeId, BuiltinModeMetadata>> = {
  standard: {
    id: 'standard',
    supportsPlan: true,
    en: {
      name: 'Standard',
      description: 'Default full coding toolkit (files, terminal, skills, Plan)',
    },
    zh: {
      name: '标准模式',
      description: '默认完整编码套件（文件、终端、技能、Plan）',
    },
  },
  chat: {
    id: 'chat',
    supportsPlan: false,
    en: {
      name: 'Chat',
      description: 'Chat and web search only; no local file access',
    },
    zh: {
      name: '聊天模式',
      description: '纯对话与联网搜索，不读写本地文件',
    },
  },
  ptc: {
    id: 'ptc',
    supportsPlan: true,
    en: {
      name: 'PTC',
      description: 'Standard capabilities + batch tool orchestration',
    },
    zh: {
      name: 'PTC 模式',
      description: '标准能力 + 批量工具代码编排',
    },
  },
  minimal: {
    id: 'minimal',
    supportsPlan: false,
    en: {
      name: 'Minimal',
      description: 'Persistent terminal and image input basics',
    },
    zh: {
      name: '极简模式',
      description: '持久终端与读图基础套件',
    },
  },
}

export function isBuiltinModeId(modeId: string): modeId is BuiltinModeId {
  return (BUILTIN_MODE_IDS as readonly string[]).includes(modeId)
}

export function resolveBuiltinModeMetadata(modeId: string): BuiltinModeMetadata | undefined {
  return isBuiltinModeId(modeId) ? BUILTIN_MODES[modeId] : undefined
}

export function resolveBuiltinModeCopy(modeId: string, locale: UiLocale): BuiltinModeCopy | undefined {
  const metadata = resolveBuiltinModeMetadata(modeId)
  if (metadata === undefined) return undefined
  return locale === 'zh' ? metadata.zh : metadata.en
}

export function resolveBuiltinModeEntry(modeId: string, locale: UiLocale): BuiltinModeEntry | undefined {
  const metadata = resolveBuiltinModeMetadata(modeId)
  if (metadata === undefined) return undefined
  const copy = locale === 'zh' ? metadata.zh : metadata.en
  return {
    id: metadata.id,
    name: copy.name,
    description: copy.description,
    supportsPlan: metadata.supportsPlan,
  }
}

export function listBuiltinModes(locale: UiLocale): BuiltinModeEntry[] {
  return BUILTIN_MODE_IDS.map((id) => {
    const metadata = BUILTIN_MODES[id]
    const copy = locale === 'zh' ? metadata.zh : metadata.en
    return {
      id: metadata.id,
      name: copy.name,
      description: copy.description,
      supportsPlan: metadata.supportsPlan,
    }
  })
}
