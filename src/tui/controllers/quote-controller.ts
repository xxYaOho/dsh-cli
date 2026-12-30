import type { Component } from '@earendil-works/pi-tui'
import type { UiLocale } from '../../protocol/locale.js'
import type { QuoteReference, QuoteSourceKind } from '../../protocol/types.js'
import { quotePlaceholder } from '../../protocol/quote-refs.js'
import {
  MAX_QUOTE_CAPTURE_CHARS,
  classifyQuoteCapture,
  extractHistorySnippets,
  type HistoryMessage,
  type QuoteCaptureResult,
} from '../clipboard.js'
import { isShellCommandDraft } from '../input-parser.js'
import { formatQuoteSourceLabel, getQuoteCopy } from '../quote-copy.js'
import {
  appendQuoteBlockToDraft,
  collectInlineQuoteBlockIndexes,
  parseInlineQuoteDraft,
} from '../quote-draft.js'
import { semantic } from '../theme.js'
import type { SessionScopedController } from './session-controller.js'

const MAX_HISTORY_QUOTE_BINDINGS = 200

export interface QuoteControllerHost {
  locale: UiLocale
  activeTurnQuoteIndexes: ReadonlySet<number>
  getEditorText(): string
  applyQuoteDraftEdit(text: string, cursorLine: number, cursorCol: number): void
  getSessionHistory(): readonly HistoryMessage[]
  readClipboard(): string
  readSelectionText(): string | null | undefined
  resetTextSelection(): void
  findQuoteLine(text: string): number
  appendStaticLines(lines: readonly string[]): Component
  removeTranscriptView(view: Component): void
  isImagePathsExpanded(): boolean
  isEditorFocused(): boolean
  focusEditor(): void
  canInsertQuote(): boolean
  prepareQuoteInsertion(): void
  getHint(): string | null
  setHint(text: string | null): void
  scheduleRender(): void
}

export class QuoteDraftController implements SessionScopedController {
  readonly quoteCatalog = new Map<number, QuoteReference>()
  private nextQuoteNumber = 1
  private quoteSnippetIdx = -1
  private pendingSnippetQuoteId: number | null = null
  private lastQuotedClipboard: string | null = null
  private readonly historyQuoteBindings = new Map<string, QuoteReference[]>()
  private historyDraftQuoteSnapshot: {
    catalog: Map<number, QuoteReference>
    nextQuoteNumber: number
    quoteSnippetIdx: number
    pendingSnippetQuoteId: number | null
  } | null = null
  private draftQuoteOriginalsView: Component | null = null
  private draftQuoteOriginalsSignature = ''
  private quoteHint: { kind: 'source' | 'truncated' | 'shell'; text: string } | null = null
  private readonly host: QuoteControllerHost

  constructor(host: QuoteControllerHost) {
    this.host = host
  }

  getQuoteText(index: number): string | undefined {
    return this.quoteCatalog.get(index)?.text
  }

  handleDraftTextChanged(text: string): void {
    this.onDraftTextChanged(text)
    this.refreshDraftQuoteOriginalsView()
  }

  private onDraftTextChanged(text: string): void {
    const hint = this.quoteHint
    if (hint === null) return
    if (this.host.getHint() !== hint.text) {
      this.quoteHint = null
      return
    }
    const shouldClear =
      hint.kind === 'source' ||
      (hint.kind === 'shell' && !isShellCommandDraft(text)) ||
      (hint.kind === 'truncated' && collectInlineQuoteBlockIndexes(text).length === 0)
    if (shouldClear) {
      this.quoteHint = null
      this.host.setHint(null)
      this.host.scheduleRender()
    }
  }

  private showQuoteHint(kind: 'source' | 'truncated' | 'shell', text: string): void {
    this.quoteHint = { kind, text }
    this.host.setHint(text)
    this.host.scheduleRender()
  }

  clearQuoteHint(): void {
    const hint = this.quoteHint
    this.quoteHint = null
    if (hint !== null && this.host.getHint() === hint.text) {
      this.host.setHint(null)
    }
  }

  insertQuoteFromSource(): void {
    if (!this.host.canInsertQuote()) return
    if (isShellCommandDraft(this.host.getEditorText())) {
      this.showQuoteHint('shell', getQuoteCopy(this.host.locale)('shellDraftBlocked'))
      return
    }
    this.host.prepareQuoteInsertion()
    const copy = getQuoteCopy(this.host.locale)
    const selectedText = this.host.readSelectionText()?.trim() ?? ''
    let capture: QuoteCaptureResult
    if (selectedText) {
      capture = { quoteText: selectedText, source: 'session', reusedLastClipboard: false }
      this.host.resetTextSelection()
    } else {
      capture = classifyQuoteCapture(
        this.host.readClipboard(),
        this.host.getSessionHistory(),
        this.lastQuotedClipboard,
      )
    }
    if (!capture.quoteText) {
      this.showQuoteHint(
        'source',
        copy(capture.reusedLastClipboard ? 'quoteClipboardReused' : 'quoteNeedClipboard'),
      )
      return
    }
    const source: QuoteSourceKind =
      capture.source === 'snippet' ? 'snippet' : capture.source === 'clipboard' ? 'clipboard' : 'session'
    this.historyDraftQuoteSnapshot = null
    const reference = this.allocateQuoteReference(capture.quoteText, source)
    if (source === 'session' || source === 'clipboard') {
      this.lastQuotedClipboard = capture.quoteText
    }
    this.quoteSnippetIdx = -1
    this.pendingSnippetQuoteId = null
    this.clearQuoteHint()
    this.insertQuoteDraftBlock(reference)
    if (capture.truncated) {
      this.showQuoteHint(
        'truncated',
        copy('quoteClipboardTruncated', { max: MAX_QUOTE_CAPTURE_CHARS }),
      )
    } else {
      this.host.scheduleRender()
    }
  }

  insertQuoteFromHistorySnippet(delta: number): void {
    if (!this.host.isEditorFocused()) return
    if (!this.host.canInsertQuote()) return
    if (isShellCommandDraft(this.host.getEditorText())) {
      this.showQuoteHint('shell', getQuoteCopy(this.host.locale)('shellDraftBlocked'))
      return
    }
    this.host.prepareQuoteInsertion()
    const copy = getQuoteCopy(this.host.locale)
    const snippets = extractHistorySnippets(this.host.getSessionHistory())
    if (snippets.length === 0) {
      this.showQuoteHint('source', copy('quoteNoSnippets'))
      return
    }
    this.historyDraftQuoteSnapshot = null
    const blocks = parseInlineQuoteDraft(this.host.getEditorText()).blocks
    const pendingRef =
      this.pendingSnippetQuoteId === null ? undefined : this.quoteCatalog.get(this.pendingSnippetQuoteId)
    const pendingBlock =
      pendingRef !== undefined &&
      pendingRef.source === 'snippet' &&
      blocks.some((block) => block.index === pendingRef.index && block.comment.trim() === '')
        ? pendingRef
        : undefined

    if (pendingBlock !== undefined) {
      const current = this.quoteSnippetIdx < 0 ? 0 : this.quoteSnippetIdx
      this.quoteSnippetIdx = (current + delta + snippets.length) % snippets.length
      const chosen = snippets[this.quoteSnippetIdx] ?? ''
      const updated = this.buildQuoteReference(pendingBlock.index, chosen, 'snippet')
      this.quoteCatalog.set(updated.index, updated)
      this.draftQuoteOriginalsSignature = ''
      this.clearQuoteHint()
      this.refreshDraftQuoteOriginalsView()
      this.host.focusEditor()
      this.host.scheduleRender()
      return
    }

    this.pendingSnippetQuoteId = null
    if (this.quoteSnippetIdx < 0) {
      this.quoteSnippetIdx = 0
    } else {
      this.quoteSnippetIdx = (this.quoteSnippetIdx + delta + snippets.length) % snippets.length
    }
    const chosen = snippets[this.quoteSnippetIdx] ?? ''
    const reference = this.allocateQuoteReference(chosen, 'snippet')
    this.pendingSnippetQuoteId = reference.index
    this.clearQuoteHint()
    this.insertQuoteDraftBlock(reference)
    this.host.scheduleRender()
  }

  private insertQuoteDraftBlock(reference: QuoteReference): void {
    const placeholder = quotePlaceholder(reference.index)
    const next = appendQuoteBlockToDraft(this.host.getEditorText(), placeholder, '')
    this.host.applyQuoteDraftEdit(next.text, next.commentLine, next.commentCol)
  }

  rememberHistoryQuotes(
    text: string,
    quotes: readonly QuoteReference[] | undefined,
  ): void {
    const key = text.trim()
    if (key === '') return
    this.historyQuoteBindings.set(key, (quotes ?? []).map((quote) => ({ ...quote })))
    while (this.historyQuoteBindings.size > MAX_HISTORY_QUOTE_BINDINGS) {
      const oldest = this.historyQuoteBindings.keys().next().value
      if (oldest === undefined) break
      this.historyQuoteBindings.delete(oldest)
    }
  }

  handleHistoryQuoteNavigate(text: string, browsing: boolean, wasBrowsing: boolean): void {
    if (browsing) {
      if (!wasBrowsing) {
        this.historyDraftQuoteSnapshot = {
          catalog: new Map(this.quoteCatalog),
          nextQuoteNumber: this.nextQuoteNumber,
          quoteSnippetIdx: this.quoteSnippetIdx,
          pendingSnippetQuoteId: this.pendingSnippetQuoteId,
        }
      }
      const refs = this.historyQuoteBindings.get(text.trim()) ?? []
      this.quoteCatalog.clear()
      for (const ref of refs) this.quoteCatalog.set(ref.index, { ...ref })
      this.nextQuoteNumber = 1
      this.quoteSnippetIdx = -1
      this.pendingSnippetQuoteId = null
      this.draftQuoteOriginalsSignature = ''
      this.refreshDraftQuoteOriginalsView()
      this.host.scheduleRender()
      return
    }
    if (wasBrowsing) {
      const snapshot = this.historyDraftQuoteSnapshot
      this.historyDraftQuoteSnapshot = null
      this.quoteCatalog.clear()
      if (snapshot !== null) {
        for (const [index, ref] of snapshot.catalog) this.quoteCatalog.set(index, ref)
        this.nextQuoteNumber = snapshot.nextQuoteNumber
        this.quoteSnippetIdx = snapshot.quoteSnippetIdx
        this.pendingSnippetQuoteId = snapshot.pendingSnippetQuoteId
      } else {
        this.nextQuoteNumber = 1
        this.quoteSnippetIdx = -1
        this.pendingSnippetQuoteId = null
      }
      this.draftQuoteOriginalsSignature = ''
      this.refreshDraftQuoteOriginalsView()
      this.host.scheduleRender()
    }
  }

  collectQuoteEntries(text: string): QuoteReference[] {
    const quoteEntries: QuoteReference[] = []
    for (const index of collectInlineQuoteBlockIndexes(text)) {
      const quote = this.quoteCatalog.get(index)
      if (quote === undefined) continue
      quoteEntries.push({
        index: quote.index,
        text: quote.text,
        source: quote.source,
        ...(quote.sourceLine !== undefined ? { sourceLine: quote.sourceLine } : {}),
      })
    }
    return quoteEntries
  }

  hasCatalogQuotes(): boolean {
    return this.quoteCatalog.size > 0
  }

  resetForSession(): void {
    this.quoteCatalog.clear()
    this.nextQuoteNumber = 1
    this.quoteSnippetIdx = -1
    this.pendingSnippetQuoteId = null
    this.lastQuotedClipboard = null
    this.historyDraftQuoteSnapshot = null
    this.removeDraftQuoteOriginalsView()
    this.clearQuoteHint()
  }

  private buildQuoteReference(index: number, text: string, source: QuoteSourceKind): QuoteReference {
    const line = this.host.findQuoteLine(text)
    const sourceLine = line >= 0 ? line + 1 : undefined
    return {
      index,
      text,
      source,
      ...(sourceLine !== undefined ? { sourceLine } : {}),
    }
  }

  private allocateQuoteReference(text: string, source: QuoteSourceKind): QuoteReference {
    const used = new Set(parseInlineQuoteDraft(this.host.getEditorText()).blocks.map((block) => block.index))
    let index = Math.max(1, Math.floor(this.nextQuoteNumber))
    while (used.has(index) || this.host.activeTurnQuoteIndexes.has(index)) index += 1
    this.nextQuoteNumber = index + 1
    const reference = this.buildQuoteReference(index, text, source)
    this.quoteCatalog.set(index, reference)
    return reference
  }

  private removeDraftQuoteOriginalsView(): void {
    if (this.draftQuoteOriginalsView === null) return
    this.host.removeTranscriptView(this.draftQuoteOriginalsView)
    this.draftQuoteOriginalsView = null
    this.draftQuoteOriginalsSignature = ''
  }

  refreshDraftQuoteOriginalsView(): void {
    if (!this.host.isImagePathsExpanded()) {
      this.removeDraftQuoteOriginalsView()
      return
    }
    const indexes = collectInlineQuoteBlockIndexes(this.host.getEditorText()).filter((index) =>
      this.quoteCatalog.has(index),
    )
    const signature = indexes.join(',')
    if (signature === this.draftQuoteOriginalsSignature) return
    this.removeDraftQuoteOriginalsView()
    this.draftQuoteOriginalsSignature = signature
    if (indexes.length === 0) return
    const copy = getQuoteCopy(this.host.locale)
    const lines: string[] = [semantic.muted(copy('draftQuotesHeader'))]
    for (const index of indexes) {
      const reference = this.quoteCatalog.get(index)
      if (reference === undefined) continue
      lines.push(
        semantic.muted(
          `${quotePlaceholder(index)} · ${formatQuoteSourceLabel(reference, this.host.locale)}`,
        ),
      )
      for (const textLine of reference.text.split('\n')) {
        lines.push(semantic.muted(`  │ ${textLine}`))
      }
    }
    this.draftQuoteOriginalsView = this.host.appendStaticLines(lines)
  }
}
