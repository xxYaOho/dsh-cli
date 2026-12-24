export interface QuoteItem {
  id: number
  quoteText: string
  comment: string
  selected: boolean
}

export interface QuoteHistoryMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface AddQuoteOptions {
  comment?: string
  selected?: boolean
}

export class QuoteStore {
  private list: QuoteItem[] = []
  private nextId = 1
  onChange?: () => void

  get items(): readonly QuoteItem[] {
    return this.list
  }

  get size(): number {
    return this.list.length
  }

  get selectedCount(): number {
    return this.list.reduce((acc, q) => acc + (q.selected ? 1 : 0), 0)
  }

  get unselectedCount(): number {
    return this.list.length - this.selectedCount
  }

  get(id: number): QuoteItem | undefined {
    return this.list.find((q) => q.id === id)
  }

  add(quoteText: string, options: AddQuoteOptions = {}): QuoteItem {
    const item: QuoteItem = {
      id: this.nextId++,
      quoteText,
      comment: options.comment ?? '',
      selected: options.selected ?? true,
    }
    this.list.push(item)
    this.notify()
    return item
  }

  updateComment(id: number, comment: string): boolean {
    const item = this.get(id)
    if (!item) return false
    item.comment = comment
    this.notify()
    return true
  }

  setSelected(id: number, selected: boolean): boolean {
    const item = this.get(id)
    if (!item) return false
    item.selected = selected
    this.notify()
    return true
  }

  toggle(id: number): boolean {
    const item = this.get(id)
    if (!item) return false
    item.selected = !item.selected
    this.notify()
    return true
  }

  remove(id: number): QuoteItem | undefined {
    const idx = this.list.findIndex((q) => q.id === id)
    if (idx === -1) return undefined
    const [removed] = this.list.splice(idx, 1)
    this.notify()
    return removed
  }

  removeMany(ids: Iterable<number>): QuoteItem[] {
    const idSet = new Set(ids)
    const removed = this.list.filter((q) => idSet.has(q.id))
    if (removed.length === 0) return removed
    this.list = this.list.filter((q) => !idSet.has(q.id))
    this.notify()
    return removed
  }

  selectedItems(): QuoteItem[] {
    return this.list.filter((q) => q.selected)
  }

  unselectedItems(): QuoteItem[] {
    return this.list.filter((q) => !q.selected)
  }

  takeSelected(): QuoteItem[] {
    const taken = this.list.filter((q) => q.selected)
    if (taken.length === 0) return taken
    this.list = this.list.filter((q) => !q.selected)
    this.notify()
    return taken
  }

  takeAll(): QuoteItem[] {
    const taken = [...this.list]
    if (taken.length === 0) return taken
    this.list = []
    this.notify()
    return taken
  }

  clearAll(): number {
    const count = this.list.length
    if (count === 0) return 0
    this.list = []
    this.notify()
    return count
  }

  clearUnselected(): number {
    const count = this.list.filter((q) => !q.selected).length
    if (count === 0) return 0
    this.list = this.list.filter((q) => q.selected)
    this.notify()
    return count
  }

  private notify(): void {
    this.onChange?.()
  }
}

export function assembleQuotesMarkdown(quotes: readonly QuoteItem[], extraText = ''): string {
  const blocks = quotes.map((q) => {
    const quoted = q.quoteText
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')
    const comment = q.comment.trim()
    return comment ? `${quoted}\n\n${comment}` : quoted
  })
  const extra = extraText.trim()
  if (blocks.length === 0) return extra
  if (!extra) return blocks.join('\n\n')
  return `${blocks.join('\n\n')}\n\n---\n\n${extra}`
}
