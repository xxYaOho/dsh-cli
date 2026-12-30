import type {
  ImageMapEntry,
  ImageReference,
  RuntimeInitResult,
  StatusSnapshot,
} from '../../protocol/types.js'
import { extractImageReferenceIndexes, imagePlaceholder } from '../../protocol/image-refs.js'
import type { TranscriptContainer } from '../renderers.js'
import { getQuoteCopy } from '../quote-copy.js'
import { scanImagePathSpans, type ImagePathRewriteResult } from '../image-input.js'
import type { UiLocale } from '../../protocol/locale.js'
import type { SessionScopedController } from './session-controller.js'

export interface ImageControllerHost {
  locale: UiLocale
  initResult: RuntimeInitResult
  getStatus(): StatusSnapshot
  getHomeDir(): string | undefined
  getTranscript(): TranscriptContainer
  getEditorText(): string
  hasQuoteContent(): boolean
  appendNotice(text: string): void
  setHint(text: string | null): void
  refreshQuoteOriginals(): void
  scheduleRender(): void
}

export class ImageDraftController implements SessionScopedController {
  readonly imageCatalog = new Map<number, string>()
  readonly draftImageIndexes = new Set<number>()
  private nextImageNumber = 1
  private imagePathsExpanded = false
  private readonly host: ImageControllerHost

  constructor(host: ImageControllerHost) {
    this.host = host
  }

  get isImagePathsExpanded(): boolean {
    return this.imagePathsExpanded
  }

  resetForSession(): void {
    this.imageCatalog.clear()
    this.draftImageIndexes.clear()
    this.nextImageNumber = 1
    this.imagePathsExpanded = false
    this.host.getTranscript().setImagePathsExpanded(false)
    this.host.getTranscript().setQuotePathsExpanded(false)
  }

  registerEntries(entries: readonly ImageReference[] | undefined): void {
    if (entries === undefined) return
    for (const entry of entries) {
      if (!Number.isSafeInteger(entry.index) || entry.index < 1 || entry.path.length === 0) continue
      if (!this.imageCatalog.has(entry.index)) this.imageCatalog.set(entry.index, entry.path)
      if (entry.index >= this.nextImageNumber) this.nextImageNumber = entry.index + 1
    }
  }

  currentModelInputModalities() {
    return this.host
      .initResult.providers.find((provider) => provider.id === this.host.getStatus().provider)
      ?.models.find((model) => model.id === this.host.getStatus().model)?.inputModalities
  }

  currentModelAcceptsImages(): boolean {
    const modalities = this.currentModelInputModalities()
    return modalities === undefined || modalities.includes('image')
  }

  blockedImageNotice(): string {
    const status = this.host.getStatus()
    return [
      `当前模型 ${status.provider}/${status.model} 不支持图片输入，已拦截发送并保留草稿。`,
      '请切换到支持图片的模型；若该服务商实际支持图片，可在 settings.json 中为服务商或模型设置 "multimodal": true（高级用法可用 "defaultInput"/"input" 数组），',
      '自定义路由可加 --multimodal（高级用法可用 --default-input text,image 或 --input text,image）。',
    ].join('')
  }

  notifyImagesBlocked(hint: string): void {
    this.host.appendNotice(this.blockedImageNotice())
    this.host.setHint(hint)
    this.host.scheduleRender()
  }

  private imageScanOptions(): { cwd: string; homeDir?: string } {
    const homeDir = this.host.getHomeDir()
    return {
      cwd: this.host.getStatus().cwd,
      ...(homeDir !== undefined ? { homeDir } : {}),
    }
  }

  allocateImageReference(imagePath: string): ImageReference {
    const index = this.nextImageNumber
    this.nextImageNumber += 1
    this.imageCatalog.set(index, imagePath)
    this.draftImageIndexes.add(index)
    return { index, path: imagePath }
  }

  hasDraftImageReference(text: string): boolean {
    return extractImageReferenceIndexes(text).some((index) => this.draftImageIndexes.has(index))
  }

  imagesBlockedForCurrentModel(text: string, hint = '当前模型不支持图片输入 · 已保留草稿'): boolean {
    if (this.currentModelAcceptsImages()) return false
    if (!this.hasDraftImageReference(text) && scanImagePathSpans(text, this.imageScanOptions()).length === 0) {
      return false
    }
    this.notifyImagesBlocked(hint)
    return true
  }

  rewriteLiveImagePaths(text: string): ImagePathRewriteResult & { images: ImageReference[] } {
    if (text.length === 0) return { text, edits: [], images: [] }
    const spans = scanImagePathSpans(text, this.imageScanOptions())
    if (spans.length === 0) return { text, edits: [], images: [] }
    const edits: ImagePathRewriteResult['edits'] = []
    const images: ImageReference[] = []
    let out = ''
    let cursor = 0
    for (const span of spans) {
      const image = this.allocateImageReference(span.path)
      const replacement = imagePlaceholder(image.index)
      images.push(image)
      edits.push({ start: span.start, end: span.end, replacement })
      out += text.slice(cursor, span.start) + replacement
      cursor = span.end
    }
    out += text.slice(cursor)
    return { text: out, edits, images }
  }

  rewriteDraftImagePaths(text: string): { text: string; images: ImageReference[] } {
    const rewritten = this.rewriteLiveImagePaths(text)
    return { text: rewritten.text, images: rewritten.images }
  }

  consumeImageEntries(
    text: string,
    newImages: readonly ImageReference[],
  ): { entries: ImageMapEntry[]; attachedImages: ImageReference[] } {
    const entries: ImageMapEntry[] = []
    const attachedImages: ImageReference[] = []
    const seen = new Set<number>()
    for (const index of extractImageReferenceIndexes(text)) {
      const imagePath = this.imageCatalog.get(index)
      if (imagePath === undefined || seen.has(index)) continue
      seen.add(index)
      const attached = this.draftImageIndexes.delete(index)
      entries.push({ index, path: imagePath, attached })
      if (attached) attachedImages.push({ index, path: imagePath })
    }
    for (const image of newImages) {
      if (seen.has(image.index)) continue
      seen.add(image.index)
      this.draftImageIndexes.delete(image.index)
      entries.push({ index: image.index, path: image.path, attached: true })
      attachedImages.push({ index: image.index, path: image.path })
    }
    return { entries, attachedImages }
  }

  toggleImagePaths(): void {
    const copy = getQuoteCopy(this.host.locale)
    const transcript = this.host.getTranscript()
    const hasImages = this.imageCatalog.size > 0
    const hasQuotes = this.host.hasQuoteContent()
    if (!hasImages && !hasQuotes) {
      this.host.setHint(copy('noQuotesOrImages'))
      this.host.scheduleRender()
      return
    }
    this.imagePathsExpanded = !this.imagePathsExpanded
    transcript.setImagePathsExpanded(this.imagePathsExpanded)
    transcript.setQuotePathsExpanded(this.imagePathsExpanded)
    if (this.imagePathsExpanded) {
      const editorDrafts = extractImageReferenceIndexes(this.host.getEditorText())
        .filter((index) => this.draftImageIndexes.has(index) && this.imageCatalog.has(index))
      if (editorDrafts.length > 0) {
        const draftList = editorDrafts
          .map((index) => `${imagePlaceholder(index)} ${this.imageCatalog.get(index) ?? ''}`)
          .join(' · ')
        this.host.appendNotice(`草稿图片原始路径: ${draftList}`)
      }
    }
    this.host.refreshQuoteOriginals()
    const hint = hasQuotes
      ? this.imagePathsExpanded
        ? copy('toggleExpanded')
        : copy('toggleCollapsed')
      : this.imagePathsExpanded
        ? '已展开图片原始路径 · Ctrl+O 收起'
        : '已收起图片原始路径 · Ctrl+O 展开'
    this.host.setHint(hint)
    this.host.scheduleRender()
  }
}
