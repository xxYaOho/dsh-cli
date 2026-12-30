import { truncateToWidth } from '@earendil-works/pi-tui'
import type { UiLocale } from '../protocol/locale.js'
import type { QuoteReference } from '../protocol/types.js'

const EN = {
  modeReady: 'Quote mode · Enter inserts {placeholder} · Esc exits',
  modeTruncated:
    'Clipboard quote truncated to {max} chars · Enter inserts {placeholder} · Esc exits',
  modeNeedClipboard:
    'Copy text first (⌘C), then press Ctrl+L — or Ctrl+P to pick a snippet',
  modeNoSnippets: 'No assistant paragraphs available to quote',
  modeSnippetPicked: 'Snippet picked ({current}/{total}) · Ctrl+P/N cycles',
  modeInsertedHint: 'Inserted {placeholder} · comment below · Enter sends',
  shellDraftBlocked: 'Shell commands do not support quotes; send the command or remove the leading ! first',
  quoteBoxSourceClipboard: ' · clipboard',
  quoteBoxSourceSnippet: ' · snippet',
  quoteBoxSourceEmpty: ' · waiting',
  quoteBoxFooterWide: ' Enter inserts into input · Shift+Enter newline · Esc exits ',
  quoteBoxFooterNarrow: ' Enter insert · Esc exit ',
  quoteBoxEmptyHint: 'Copy text (⌘C) then Ctrl+L, or Ctrl+P to pick a paragraph',
  quoteBoxReusedHint:
    'Clipboard unchanged · copy new text (⌘C) then Ctrl+L, or Ctrl+P to pick a paragraph',
  transcriptCollapsedOne: '1 quote original collapsed · Ctrl+O expand',
  transcriptCollapsedMany: '{count} quote originals collapsed · Ctrl+O expand',
  transcriptExpandedHint: 'Ctrl+O collapse quote originals',
  sourceSessionLine: 'session line {line}',
  sourceSession: 'session',
  sourceClipboardLine: 'clipboard line {line}',
  sourceClipboard: 'clipboard',
  sourceSnippetLine: 'snippet line {line}',
  sourceSnippet: 'snippet',
  toggleExpanded: 'Quote originals expanded · Ctrl+O collapse',
  toggleCollapsed: 'Quote originals collapsed · Ctrl+O expand',
  noQuotesOrImages: 'No images or quotes in this session',
  draftQuotesHeader: 'Draft quote originals:',
} as const

type QuoteCopyKey = keyof typeof EN

const ZH: Record<QuoteCopyKey, string> = {
  modeReady: 'Quote 模式 · Enter 插入 {placeholder} · Esc 退出',
  modeTruncated: '剪贴板引用已截断至 {max} 字 · Enter 插入 {placeholder} · Esc 退出',
  modeNeedClipboard: '请先 ⌘C 复制选中文本后按 Ctrl+L，或按 Ctrl+P 选段落',
  modeNoSnippets: '当前没有可拾取的助手回复段落',
  modeSnippetPicked: '已拾取段落 ({current}/{total}) · Ctrl+P/N 切换',
  modeInsertedHint: '已插入 {placeholder} · 在下方写评论 · Enter 发送',
  shellDraftBlocked: 'Shell 命令不支持引用，请先发送或去掉 ! 前缀',
  quoteBoxSourceClipboard: ' · 剪贴板',
  quoteBoxSourceSnippet: ' · 段落',
  quoteBoxSourceEmpty: ' · 待复制',
  quoteBoxFooterWide: ' Enter 插入输入框 · Shift+Enter 换行 · Esc 退出 ',
  quoteBoxFooterNarrow: ' Enter 插入 · Esc 退出 ',
  quoteBoxEmptyHint: '⌘C 复制选中文本后按 Ctrl+L，或 Ctrl+P 拾取上轮段落',
  quoteBoxReusedHint: '剪贴板未变化 · ⌘C 复制新内容后按 Ctrl+L，或 Ctrl+P 选段落',
  transcriptCollapsedOne: '1 条引用原文已收起 · Ctrl+O 展开',
  transcriptCollapsedMany: '{count} 条引用原文已收起 · Ctrl+O 展开',
  transcriptExpandedHint: 'Ctrl+O 收起引用原文',
  sourceSessionLine: '会话第 {line} 行',
  sourceSession: '当前会话',
  sourceClipboardLine: '剪贴板（第 {line} 行）',
  sourceClipboard: '剪贴板',
  sourceSnippetLine: '历史段落第 {line} 行',
  sourceSnippet: '历史段落',
  toggleExpanded: '已展开引用原文 · Ctrl+O 收起',
  toggleCollapsed: '已收起引用原文 · Ctrl+O 展开',
  noQuotesOrImages: '当前会话没有图片或引用',
  draftQuotesHeader: '草稿引用原文:',
}

export type QuoteCopyKeyName = QuoteCopyKey
export type QuoteCopy = (key: QuoteCopyKey, params?: Record<string, string | number>) => string

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name]
    return value === undefined ? match : String(value)
  })
}

export function getQuoteCopy(locale: UiLocale = 'en'): QuoteCopy {
  const table = locale === 'zh' ? ZH : EN
  return (key, params) => interpolate(table[key] ?? EN[key], params)
}

export function quotePreviewLine(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length === 0) return ''
  return truncateToWidth(compact, Math.floor(maxWidth), '…')
}

export function formatQuoteSourceLabel(reference: QuoteReference, locale: UiLocale = 'en'): string {
  const t = getQuoteCopy(locale)
  const line = reference.sourceLine
  if (reference.source === 'clipboard') {
    return line === undefined ? t('sourceClipboard') : t('sourceClipboardLine', { line })
  }
  if (reference.source === 'snippet') {
    return line === undefined ? t('sourceSnippet') : t('sourceSnippetLine', { line })
  }
  return line === undefined ? t('sourceSession') : t('sourceSessionLine', { line })
}
