import {
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  SelectList,
  truncateToWidth,
  type Component,
  type Focusable,
  type SelectItem,
} from '@earendil-works/pi-tui'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import { createSettingCopy, type SettingCopy } from './setting-copy.js'
import { selectListTheme, semantic } from './theme.js'

export type NoticeKind = 'info' | 'success' | 'warning' | 'error'

export interface TextInputPromptState {
  title: string
  subtitle?: string
  label: string
  value: string
  placeholder?: string
  masked?: boolean
  allowEmpty?: boolean
  onSubmit: (value: string) => Promise<void> | void
  onCancel: () => void
}

export function formatInlineErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err.trim()) return err
  return fallback
}

export class SettingScreenView implements Component, Focusable {
  focused = false
  private readonly copy: SettingCopy
  private list: SelectList | null = null
  private staticLines: string[] = []
  private headerTitle = 'dsc setting'
  private headerSubtitle = ''
  private footerHint: string
  private notice: { kind: NoticeKind; text: string } | null = null
  private textPrompt: TextInputPromptState | null = null
  private onBackAction: (() => void) | null = null
  private onQuitAction: (() => void) | null = null
  private onRequestRenderAction: (() => void) | null = null

  constructor(copyOrLocale: SettingCopy | UiLocale = detectTerminalLocale()) {
    this.copy = typeof copyOrLocale === 'string' ? createSettingCopy(copyOrLocale) : copyOrLocale
    this.footerHint = this.copy('hint.menuNav')
  }

  setHandlers(handlers: { onBack: () => void; onQuit: () => void; onRequestRender?: () => void }): void {
    this.onBackAction = handlers.onBack
    this.onQuitAction = handlers.onQuit
    this.onRequestRenderAction = handlers.onRequestRender ?? null
  }

  setNotice(kind: NoticeKind, text: string): void {
    this.notice = { kind, text }
  }

  clearNotice(): void {
    this.notice = null
  }

  showMenu(opts: {
    title: string
    subtitle?: string
    items: SelectItem[]
    preselectValue?: string
    maxVisible?: number
    footerHint?: string
    onSelect: (item: SelectItem) => void
  }): void {
    this.textPrompt = null
    this.staticLines = []
    this.headerTitle = opts.title
    this.headerSubtitle = opts.subtitle ?? ''
    this.footerHint = opts.footerHint ?? this.copy('hint.menuNav')
    const list = new SelectList(opts.items, opts.maxVisible ?? 10, selectListTheme)
    if (opts.preselectValue !== undefined) {
      const idx = opts.items.findIndex((item) => item.value === opts.preselectValue)
      if (idx >= 0) list.setSelectedIndex(idx)
    }
    list.onSelect = (item) => opts.onSelect(item)
    list.onCancel = () => this.onBackAction?.()
    this.list = list
  }

  showStatic(opts: {
    title: string
    subtitle?: string
    lines: string[]
    footerHint?: string
  }): void {
    this.textPrompt = null
    this.list = null
    this.headerTitle = opts.title
    this.headerSubtitle = opts.subtitle ?? ''
    this.staticLines = opts.lines
    this.footerHint = opts.footerHint ?? this.copy('hint.staticBack')
  }

  showTextPrompt(prompt: TextInputPromptState): void {
    this.list = null
    this.staticLines = []
    this.headerTitle = prompt.title
    this.headerSubtitle = prompt.subtitle ?? ''
    this.textPrompt = { ...prompt }
    this.footerHint = prompt.allowEmpty
      ? this.copy('hint.textPromptOptional')
      : this.copy('hint.textPrompt')
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return
    if (matchesKey(data, 'ctrl+c')) {
      this.onQuitAction?.()
      return
    }

    if (this.textPrompt) {
      const prompt = this.textPrompt
      if (matchesKey(data, 'escape')) {
        prompt.onCancel()
        return
      }
      if (matchesKey(data, 'enter')) {
        const trimmed = prompt.value.trim()
        if (!trimmed && !prompt.allowEmpty) {
          this.setNotice('error', this.copy('prompt.required', { label: prompt.label }))
          return
        }
        this.clearNotice()
        void Promise.resolve()
          .then(() => prompt.onSubmit(trimmed))
          .catch((err: unknown) => {
            this.setNotice('error', formatInlineErrorMessage(err, this.copy('signIn.unknownError')))
            this.invalidate()
            this.onRequestRenderAction?.()
          })
        return
      }
      if (matchesKey(data, 'backspace')) {
        const chars = Array.from(prompt.value)
        chars.pop()
        prompt.value = chars.join('')
        return
      }
      if (matchesKey(data, 'ctrl+u')) {
        prompt.value = ''
        return
      }
      // Support bracketed paste and regular printable characters
      const pasted = data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~')
        ? data.slice(6, -6).replace(/[\r\n]+/g, '')
        : null
      if (pasted !== null) {
        prompt.value += pasted
        return
      }
      const printable = decodePrintableKey(data)
      if (printable !== undefined && printable.length > 0) {
        prompt.value += printable
        return
      }
      if (!data.startsWith('\x1b') && !/[\x00-\x1f\x7f]/.test(data)) {
        prompt.value += data
      }
      return
    }

    if (data === 'q' || data === 'Q') {
      this.onQuitAction?.()
      return
    }
    if (matchesKey(data, 'escape')) {
      this.onBackAction?.()
      return
    }
    if (this.list) {
      this.list.handleInput(data)
    }
  }

  invalidate(): void {
    this.list?.invalidate()
  }

  render(width: number): string[] {
    const w = Math.max(20, Math.floor(width))
    const rule = semantic.muted('─'.repeat(Math.min(w, 78)))
    const out: string[] = []
    out.push(truncateToWidth(semantic.accentBold(this.headerTitle), w, ''))
    if (this.headerSubtitle) {
      out.push(truncateToWidth(semantic.muted(this.headerSubtitle), w, ''))
    }
    out.push(rule)

    if (this.textPrompt) {
      const p = this.textPrompt
      const displayVal = p.masked
        ? '•'.repeat(Array.from(p.value).length)
        : p.value
      const shown = displayVal.length > 0
        ? `${displayVal}${semantic.accent('▏')}`
        : `${semantic.muted(p.placeholder ?? '')}${semantic.accent('▏')}`
      out.push(truncateToWidth(`${semantic.bold(p.label)}: ${shown}`, w, ''))
      out.push('')
    } else if (this.list) {
      out.push(...this.list.render(w))
    } else {
      for (const line of this.staticLines) {
        out.push(truncateToWidth(line, w, ''))
      }
    }

    if (this.notice) {
      out.push('')
      const styled =
        this.notice.kind === 'error'
          ? semantic.error(`[error] ${this.notice.text}`)
          : this.notice.kind === 'warning'
            ? semantic.warning(`[warn] ${this.notice.text}`)
            : this.notice.kind === 'success'
              ? semantic.success(`[ok] ${this.notice.text}`)
              : semantic.info(this.notice.text)
      out.push(truncateToWidth(styled, w, ''))
    }

    out.push(rule)
    out.push(truncateToWidth(semantic.muted(this.footerHint), w, ''))
    return out.map((line) => truncateToWidth(line, Math.max(1, Math.floor(width) || 1), ''))
  }
}
