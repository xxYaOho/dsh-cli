import {
  Container,
  isKeyRelease,
  matchesKey,
  ProcessTerminal,
  ScrollView,
  VStack,
  visibleWidth,
  type Markdown,
  type OverlayBounds,
  type Terminal,
} from '@earendil-works/pi-tui'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import {
  ProtocolError,
  type AgentModeEntry,
  type BridgeEvent,
  type ClientEngine,
  type DisconnectInfo,
  type HistoryToolEntry,
  type ImageMapEntry,
  type ImageReference,
  type McpServerStatus,
  type ModelInputModality,
  type ReasoningEffortOption,
  type RuntimeInitResult,
  type SessionCreateResult,
  type SessionResumeResult,
  type SkillCatalogEntry,
  type StatusSnapshot,
} from '../protocol/types.js'
import { DshAltScreenTui } from './alt-screen-tui.js'
import { BannerHeader } from './banner.js'
import { DshAutocompleteProvider, DshEditor } from './autocomplete.js'
import {
  MAX_QUOTE_CAPTURE_CHARS,
  classifyQuoteCapture,
  extractHistorySnippets,
  type QuoteCaptureResult,
  readSystemClipboard,
  writeSystemClipboard,
} from './clipboard.js'
import { isQuoteTriggerKey, parseUserInput, type BuiltinName } from './input-parser.js'
import {
  appendImageMapBlock,
  extractImageReferenceIndexes,
  imagePlaceholder,
  parseImageMapBlock,
} from '../protocol/image-refs.js'
import { scanImagePathSpans } from './image-input.js'
import { ProcessInspectorController } from './process-inspector.js'
import {
  AboutScreenController,
  createAboutAuthAdapter,
  mapAccountStatusToAboutPhase,
} from './about-screen.js'
import {
  foldProcessStepsForDisplay,
  TurnProcessStore,
  type ProcessBlock,
  type ProcessTurnEndReason,
} from './process-store.js'
import { assembleQuotesMarkdown, QuoteStore, type QuoteHistoryMessage } from './quote-store.js'
import { isSidebarOpenKey, SidebarController, type SidebarTab } from './sidebar.js'
import {
  computeMutableBandBudget,
  renderScrollToEndIndicator,
  TranscriptContainer,
  LiveActivityBar,
  type MutableBandBudget,
} from './renderers.js'
import { StreamCoalescer } from './stream-coalescer.js'
import { McpStatusView, StatusBar, StatusDetailView } from './status-bar.js'
import {
  ApprovalCard,
  InlineCardSlot,
  QuestionCard,
  showEffortSelector,
  showModeSelector,
  showModelSelector,
  showPermissionSelector,
  showResumeSelector,
  showWorktreeSelector,
  type SelectOverlayController,
} from './overlays.js'
import { editorTheme } from './theme.js'

export interface SavePrefsPayload {
  provider?: string
  model?: string
  effort?: string
  permission?: string
}

export interface DshTuiAppOptions {
  version: string
  terminal?: Terminal
  locale?: UiLocale
  ephemeral?: boolean
  onSavePrefs?: (prefs: SavePrefsPayload) => Promise<void> | void
  onRequestExit?: () => Promise<void> | void
  homeDir?: string
  presetFiles?: string[]
  readClipboard?: () => string
  writeClipboard?: (text: string) => boolean
  startupNotices?: readonly string[]
}

interface FollowUpItem {
  text: string
  modelText: string
  files: string[]
  images: ImageReference[]
  displayImages: ImageReference[]
}

type DeferredMainOp =
  | { kind: 'process'; block: ProcessBlock }
  | { kind: 'assistant-delta'; text: string }
  | { kind: 'close-assistant' }
  | { kind: 'user'; text: string; images?: ImageReference[] }
  | { kind: 'notice'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'divider'; label: string }
  | { kind: 'card'; card: ApprovalCard | QuestionCard; hint: string }

const DOUBLE_CTRL_C_MS = 1500
const QUOTE_SUBMIT_COOLDOWN_MS = 350

function formatToolSummary(tool: HistoryToolEntry): string {
  const detail = tool.finished === false
    ? tool.error ?? tool.summary ?? 'interrupted/pending'
    : tool.error ?? tool.summary
  const clean = detail.replace(/\s+/g, ' ').trim()
  const compact = clean.length > 180 ? `${clean.slice(0, 179).trimEnd()}…` : clean
  return `${tool.name}: ${compact || (tool.finished === false ? 'interrupted/pending' : 'done')}`
}

export class DshTuiApp {
  readonly tui: DshAltScreenTui
  readonly editor: DshEditor
  readonly transcript: TranscriptContainer
  readonly scrollView: ScrollView
  readonly bottomDock: Container
  readonly toolBox: LiveActivityBar
  readonly statusBar: StatusBar
  readonly quoteStore: QuoteStore = new QuoteStore()

  private readonly engine: ClientEngine
  private readonly initResult: RuntimeInitResult
  private readonly options: DshTuiAppOptions
  private readonly processStore = new TurnProcessStore()
  private readonly cardSlot: InlineCardSlot
  private readonly layoutRoot: VStack
  private readonly streamCoalescer: StreamCoalescer
  private readonly autocompleteProvider: DshAutocompleteProvider

  private currentSessionId: string
  private currentStatus: StatusSnapshot
  private skillsCatalog: SkillCatalogEntry[]
  private mcpServers: McpServerStatus[]
  private runningState = false
  private cancellingState = false
  private disconnecting = false
  private exited = false
  private disposed = false
  private started = false
  private inBudgetSync = false
  private turnId: string | null = null
  private pendingTurnUserText: string | null = null
  private lastFinishedTurnId: string | null = null
  private sawProcessActivityInTurn = false
  private activeAssistantMd: Markdown | null = null
  private activeAssistantSegmentText = ''
  private readonly uncommittedAssistantBlocks: Markdown[] = []
  private assistantSegmentBaseText = ''
  private assistantTurnText = ''
  private pendingPlanTarget: boolean | null = null
  private lastCtrlCAt = 0
  private hintTimer: ReturnType<typeof setTimeout> | null = null
  private spinnerTimer: ReturnType<typeof setInterval> | null = null
  private lastBudget: MutableBandBudget
  private lastModelEfforts: { provider: string; model: string; efforts: ReasoningEffortOption[] } | null = null
  private readonly followUpQueue: FollowUpItem[] = []
  private activeOverlay: SelectOverlayController | null = null
  private readonly sessionHistory: QuoteHistoryMessage[] = []
  private readonly imageCatalog = new Map<number, string>()
  private nextImageNumber = 1
  private imagePathsExpanded = false
  private activeHistoryAssistant: QuoteHistoryMessage | null = null
  private sidebar: SidebarController | null = null
  private splitActive = false
  private lastSidebarTab: SidebarTab = 'quotes'
  private quoteModeActive = false
  private savedDraftBeforeQuote = ''
  private lastQuotedClipboard: string | null = null
  private quoteSnippets: string[] = []
  private quoteSnippetIdx = -1
  private suppressNormalSubmitUntil = 0
  private inspector: ProcessInspectorController | null = null
  private inspectorActive = false
  private aboutView: AboutScreenController | null = null
  private aboutActive = false
  private readonly deferredMainOps: DeferredMainOp[] = []
  private readonly unsubscribeEvent: () => void
  private readonly unsubscribeDisconnect: () => void
  private readonly unsubscribeInput: () => void

  constructor(
    engine: ClientEngine,
    initResult: RuntimeInitResult,
    initialSession: SessionCreateResult | SessionResumeResult,
    options: DshTuiAppOptions,
  ) {
    this.engine = engine
    this.initResult = initResult
    this.options = options
    this.currentSessionId = initialSession.sessionId
    this.currentStatus = { ...initialSession.status }
    this.skillsCatalog = (initialSession.skills ?? initResult.skills).map((s) => ({ ...s }))
    this.mcpServers = initResult.mcpServers.map((s) => ({ ...s }))

    const terminal = options.terminal ?? new ProcessTerminal()
    this.tui = new DshAltScreenTui(terminal, undefined, undefined, {
      mouse: true,
      wheelScrollLines: 'auto',
      copyOnSelect: true,
      scrollToEndIndicator: renderScrollToEndIndicator,
      onBeforeRender: () => this.streamCoalescer.flushNow(),
      copySelection: async (text) => {
        let nativeOk = false
        try {
          nativeOk = (this.options.writeClipboard ?? writeSystemClipboard)(text)
        } catch {
          nativeOk = false
        }
        if (!nativeOk) {
          terminal.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`)
        }
        return true
      },
    })
    this.transcript = new TranscriptContainer()
    this.streamCoalescer = new StreamCoalescer((chunk) => {
      if (this.disposed) return
      this.applyAssistantDeltaText(chunk)
      this.scheduleRender()
    }, 40)
    this.toolBox = new LiveActivityBar()
    this.statusBar = new StatusBar(this.currentStatus)
    this.lastBudget = computeMutableBandBudget(terminal.rows, {})

    this.transcript.appendBanner(
      new BannerHeader({
        version: options.version,
        status: this.currentStatus,
        init: initResult,
        sessionId: this.currentSessionId,
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      }),
    )

    if ('history' in initialSession) {
      this.appendResumeHistory(initialSession.history)
    }

    this.editor = new DshEditor(this.tui, editorTheme, { paddingX: 1 })
    this.quoteStore.onChange = () => {
      this.syncQuoteBadge()
      if (!this.splitActive && !this.disposed) this.scheduleRender()
    }
    this.cardSlot = new InlineCardSlot(this.tui, this.editor)
    this.autocompleteProvider = new DshAutocompleteProvider({
      cwd: this.currentStatus.cwd,
      skills: this.skillsCatalog,
      locale: options.locale ?? detectTerminalLocale(),
      ...(options.presetFiles ? { presetFiles: options.presetFiles } : {}),
    })
    this.editor.setAutocompleteProvider(this.autocompleteProvider)
    this.editor.onChange = () => {
      this.syncBudgetBeforeRender()
    }
    this.editor.onBeforeRender = () => {
      this.syncBudgetBeforeRender()
    }
    this.bottomDock = new Container()
    this.bottomDock.addChild(this.toolBox)
    this.bottomDock.addChild(this.cardSlot)
    this.bottomDock.addChild(this.editor)
    this.bottomDock.addChild(this.statusBar)
    this.scrollView = new ScrollView(this.transcript, { follow: 'end', primary: true, scrollbar: 'auto' })
    this.layoutRoot = new VStack([
      { component: this.scrollView, grow: 1, shrink: 1, minSize: 1 },
      { component: this.bottomDock, grow: 0, shrink: 0 },
    ])
    this.tui.setLayoutRoot(this.layoutRoot)

    this.editor.onSubmit = (text) => {
      void this.handleSubmittedInput(text)
    }

    this.unsubscribeEvent = engine.onEvent((event) => {
      this.handleEvent(event)
    })
    this.unsubscribeDisconnect = engine.onDisconnect((info) => {
      this.handleDisconnect(info)
    })
    this.unsubscribeInput = this.tui.addInputListener((data) => this.handleKeyPriority(data))

    this.tui.setFocus(this.editor)
    this.applyBudget()

    if (options.startupNotices && options.startupNotices.length > 0) {
      for (const text of options.startupNotices) {
        this.transcript.appendNotice(text)
      }
      this.scheduleRender()
    }
  }

  get sessionId(): string {
    return this.currentSessionId
  }

  get status(): StatusSnapshot {
    return { ...this.currentStatus }
  }

  get isRunning(): boolean {
    return this.runningState
  }

  get isCancelling(): boolean {
    return this.cancellingState
  }

  get queuedCount(): number {
    return this.followUpQueue.length
  }

  get isQuoteReviewOpen(): boolean {
    return this.splitActive
  }

  get isSidebarOpen(): boolean {
    return this.splitActive
  }

  get isQuoteModeActive(): boolean {
    return this.quoteModeActive
  }

  get isProcessInspectorOpen(): boolean {
    return this.inspectorActive
  }

  get isAboutOpen(): boolean {
    return this.aboutActive
  }

  getBudget(): MutableBandBudget {
    return this.lastBudget
  }

  hasActiveCard(): boolean {
    return this.cardSlot.activeCard !== null
  }

  getActiveCardKind(): 'approval' | 'question' | null {
    const card = this.cardSlot.activeCard
    if (card instanceof ApprovalCard) return 'approval'
    if (card instanceof QuestionCard) return 'question'
    return null
  }

  getActiveOverlayBounds(): OverlayBounds | undefined {
    return this.activeOverlay?.handle.getBounds()
  }

  renderedCardRows(width: number): number {
    return this.cardSlot.render(width).length
  }

  start(): void {
    if (this.disposed) return
    if (this.started) return
    this.started = true
    this.applyBudget()
    this.tui.startWithoutClear()
    this.tui.setFocus(this.editor)
    this.spinnerTimer = setInterval(() => {
      if (!this.runningState || this.splitActive || this.inspectorActive || this.aboutActive) return
      this.statusBar.advanceSpinner()
      this.toolBox.advanceTick()
      this.tui.requestRender()
    }, 80)
    this.spinnerTimer.unref()
    this.tui.requestRender()
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.hintTimer) clearTimeout(this.hintTimer)
    if (this.spinnerTimer) clearInterval(this.spinnerTimer)
    this.streamCoalescer.dispose()
    this.unsubscribeInput()
    this.unsubscribeEvent()
    this.unsubscribeDisconnect()
    this.activeOverlay?.close()
    const hadSubscreen =
      this.splitActive ||
      this.inspectorActive ||
      this.aboutActive ||
      this.sidebar !== null ||
      this.inspector !== null ||
      this.aboutView !== null
    const inspector = this.inspector
    const sidebar = this.sidebar
    const aboutView = this.aboutView
    this.inspector = null
    this.sidebar = null
    this.aboutView = null
    this.inspectorActive = false
    this.splitActive = false
    this.aboutActive = false
    inspector?.dispose()
    sidebar?.dispose()
    aboutView?.dispose()
    if (hadSubscreen) {
      this.tui.forceExitAltScreen()
    } else {
      this.tui.stop({ preserveScreen: true })
    }
    this.deferredMainOps.length = 0
  }

  async exitGracefully(): Promise<void> {
    if (this.exited) return
    this.exited = true
    await this.dispose()
    await this.options.onRequestExit?.()
  }

  handleEvent(event: BridgeEvent): void {
    if (this.disposed) return
    switch (event.kind) {
      case 'turn.started': {
        if (event.sessionId && event.sessionId !== this.currentSessionId) break
        this.runningState = true
        this.cancellingState = false
        this.turnId = event.turnId
        this.lastFinishedTurnId = null
        const userText = this.pendingTurnUserText ?? ''
        this.pendingTurnUserText = null
        this.activeAssistantMd = null
        this.activeAssistantSegmentText = ''
        this.uncommittedAssistantBlocks.length = 0
        this.assistantSegmentBaseText = ''
        this.activeHistoryAssistant = null
        this.assistantTurnText = ''
        this.processStore.startTurn(event.turnId, userText)
        this.sawProcessActivityInTurn = false
        this.syncProcessDetailsHint()
        this.toolBox.setRunning(true)
        this.statusBar.setRunning(true)
        this.statusBar.setHint(null)
        this.scheduleRender()
        break
      }

      case 'text.delta': {
        if (event.turnId !== this.turnId && this.turnId !== null) break
        if (event.channel === 'thinking') {
          const blocks = this.processStore.appendThinkingDelta(event.text)
          if (event.text !== '') this.sawProcessActivityInTurn = true
          this.flushPendingProcessBlocks(blocks)
          this.toolBox.thinkingDelta(event.text)
          this.syncProcessDetailsHint()
          this.scheduleRender()
        } else {
          if (!this.activeHistoryAssistant) {
            this.assistantSegmentBaseText = this.assistantTurnText
            const entry: QuoteHistoryMessage = { role: 'assistant', text: '' }
            this.sessionHistory.push(entry)
            this.activeHistoryAssistant = entry
          }
          this.assistantTurnText += event.text
          this.activeHistoryAssistant.text = this.assistantTurnText
          const blocks = this.processStore.appendAssistantDelta(event.text)
          if (blocks.length > 0) this.flushPendingProcessBlocks(blocks)
          this.toolBox.assistantDelta(event.text)
          this.dispatchMainOp({ kind: 'assistant-delta', text: event.text })
        }
        break
      }

      case 'turn.stream-reset': {
        if (this.turnId === null || event.turnId !== this.turnId) break
        this.resetActiveStreamAttempt()
        this.scheduleRender()
        break
      }

      case 'tool.call.delta': {
        this.processStore.recordToolDelta(event.callId, event.name, event.argumentsDelta)
        this.toolBox.toolCallDelta(event.callId, event.name, event.argumentsDelta)
        this.sawProcessActivityInTurn = true
        this.syncProcessDetailsHint()
        this.scheduleRender()
        break
      }

      case 'tool.started': {
        this.toolBox.toolStarted(event.callId, event.name, event.argumentsJson)
        const blocks = this.processStore.recordToolStarted({
          callId: event.callId,
          name: event.name,
          argumentsJson: event.argumentsJson,
        })
        this.sawProcessActivityInTurn = true
        this.syncProcessDetailsHint()
        this.flushPendingProcessBlocks(blocks)
        this.scheduleRender()
        break
      }

      case 'tool.finished': {
        this.toolBox.toolFinished(event.callId)
        const blocks = this.processStore.recordToolFinished({
          callId: event.callId,
          name: event.name,
          ok: event.ok,
          summary: event.summary,
          ...(event.diffs !== undefined ? { diffs: event.diffs } : {}),
          ...(event.error !== undefined ? { error: event.error } : {}),
        })
        this.syncProcessDetailsHint()
        this.flushPendingProcessBlocks(blocks)
        this.finishAssistantSegment()
        this.scheduleRender()
        break
      }

      case 'approval.requested': {
        this.flushPendingProcessBlocks()
        const card = new ApprovalCard(
          {
            requestId: event.requestId,
            toolName: event.toolName,
            ...(event.reason !== undefined ? { reason: event.reason } : {}),
            ...(event.displayReason !== undefined ? { displayReason: event.displayReason } : {}),
            ...(event.callId !== undefined ? { callId: event.callId } : {}),
          },
          {
            onRespond: (outcome) => {
              if (this.cardSlot.activeCard === card) this.closeCardAndRestoreFocus()
              void this.engine
                .respondApproval({ requestId: event.requestId, outcome })
                .catch((err: unknown) => this.appendRpcFailure(err))
            },
          },
        )
        this.dispatchMainOp({ kind: 'card', card, hint: '审批待处理 · Esc 取消轮次' })
        this.scheduleRender()
        break
      }

      case 'question.requested': {
        this.flushPendingProcessBlocks()
        const card = new QuestionCard(
          event.requestId,
          event.questions,
          {
            onSubmit: (answer) => {
              if (this.cardSlot.activeCard === card) this.closeCardAndRestoreFocus()
              void this.engine
                .respondQuestion({ requestId: event.requestId, answer })
                .catch((err: unknown) => this.appendRpcFailure(err))
            },
            onCancel: () => {
              this.closeCardAndRestoreFocus()
              void this.requestCancelTurn()
            },
          },
        )
        this.dispatchMainOp({ kind: 'card', card, hint: '问卷待回答 · Esc 取消轮次' })
        this.scheduleRender()
        break
      }

      case 'mcp.updated':
        this.mcpServers = event.servers.map((s) => ({ ...s }))
        this.scheduleRender()
        break

      case 'status.updated':
        this.currentStatus = { ...event.status }
        if (!event.status.planPending) this.pendingPlanTarget = null
        this.statusBar.setStatus(this.currentStatus)
        this.scheduleRender()
        break

      case 'turn.finished': {
        const finishKey = `${this.currentSessionId}:${event.turnId}`
        if (finishKey === this.lastFinishedTurnId) break
        this.lastFinishedTurnId = finishKey
        this.settleLocalTurn(event.reason)
        this.statusBar.setHint(null)
        if (event.reason === 'cancelled') {
          this.dispatchMainOp({ kind: 'notice', text: '本轮已取消' })
        } else if (event.reason === 'error') {
          this.dispatchMainOp({ kind: 'error', text: `本轮出错: ${event.error ?? '未知错误'}` })
        }
        this.applyBudget()
        this.scheduleRender()
        this.flushNextQueuedTurn()
        break
      }

      case 'account.updated':
        break

      default: {
        const _exhaustive: never = event
        void _exhaustive
        break
      }
    }
    this.inspector?.refresh()
    this.sidebar?.refresh()
  }

  private handleDisconnect(info: DisconnectInfo): void {
    if (this.disposed || this.disconnecting) return
    this.disconnecting = true
    this.flushPendingProcessBlocks()
    this.dispatchProcessBlocks(this.processStore.finishTurn('error'))
    this.sawProcessActivityInTurn = false
    this.pendingTurnUserText = null
    this.runningState = false
    this.cancellingState = false
    this.followUpQueue.length = 0
    this.finishAssistantSegment()
    this.toolBox.setRunning(false)
    this.toolBox.clear()
    this.closeCardAndRestoreFocus()
    this.dropDeferredCardOps()
    if (this.tui.hasOverlay()) this.tui.hideOverlay()
    this.statusBar.setRunning(false)
    this.statusBar.setHint('后端已断开')
    this.syncProcessDetailsHint()
    const codePart = info.code !== undefined && info.code !== null ? ` (exit=${info.code}${info.signal ? `, ${info.signal}` : ''})` : ''
    this.dispatchMainOp({ kind: 'error', text: `后端连接已断开: ${info.reason}${codePart}` })
    if (info.logPath) {
      this.dispatchMainOp({ kind: 'notice', text: `日志: ${info.logPath}` })
    }
    this.scheduleRender()
    this.inspector?.refresh()
    this.sidebar?.refresh()
  }

  private appendRpcFailure(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err)
    if (this.disposed) return
    const isTransportError =
      err instanceof ProtocolError && (err.code === 'SOCKET_CLOSED' || err.code === 'SOCKET_WRITE_FAILED')
    if (this.disconnecting || isTransportError) {
      this.handleDisconnect({ reason: message })
      return
    }
    this.dispatchMainOp({ kind: 'error', text: `操作失败: ${message}` })
    this.scheduleRender()
  }

  private handleKeyPriority(data: string): { consume?: boolean } | undefined {
    if (this.disposed) return { consume: true }
    if (isKeyRelease(data)) return undefined

    if (matchesKey(data, 'ctrl+t') || data === '\x14') {
      this.openProcessInspector()
      return { consume: true }
    }

    if (matchesKey(data, 'ctrl+o') || data === '\x0f') {
      this.toggleImagePaths()
      return { consume: true }
    }

    if (isQuoteTriggerKey(data)) {
      this.enterOrRefreshQuoteMode()
      return { consume: true }
    }

    if (isSidebarOpenKey(data)) {
      if (this.quoteModeActive) this.exitQuoteMode(null)
      this.openSidebar()
      return { consume: true }
    }

    if (this.quoteModeActive) {
      if (data === '\x10' || matchesKey(data, 'ctrl+p')) {
        this.cycleQuoteSnippet(1)
        return { consume: true }
      }
      if (data === '\x0e' || matchesKey(data, 'ctrl+n')) {
        this.cycleQuoteSnippet(-1)
        return { consume: true }
      }
    }

    if (matchesKey(data, 'shift+tab')) {
      void this.cyclePermissionPreset()
      return { consume: true }
    }

    if (matchesKey(data, 'escape')) {
      if (this.quoteModeActive) {
        this.exitQuoteMode(null)
        return { consume: true }
      }
      if (this.activeOverlay) {
        const overlay = this.activeOverlay
        this.activeOverlay = null
        overlay.close()
        this.scheduleRender()
        return { consume: true }
      }
      if (this.tui.hasOverlay()) {
        this.tui.hideOverlay()
        this.scheduleRender()
        return { consume: true }
      }
      if (this.editor.isShowingAutocomplete()) return undefined
      if (this.cardSlot.activeCard instanceof QuestionCard && this.cardSlot.activeCard.isEditingCustom) {
        return undefined
      }
      if (this.hasActiveCard()) {
        if (this.runningState) {
          this.closeCardAndRestoreFocus()
          void this.requestCancelTurn()
        } else {
          this.cardSlot.activeCard?.cancel?.()
          this.closeCardAndRestoreFocus()
          this.scheduleRender()
        }
        return { consume: true }
      }
      if (this.runningState) {
        void this.requestCancelTurn()
      }
      return { consume: true }
    }

    if (matchesKey(data, 'ctrl+c')) {
      if (this.runningState) {
        this.lastCtrlCAt = 0
        this.closeCardAndRestoreFocus()
        void this.requestCancelTurn()
        return { consume: true }
      }
      const now = Date.now()
      if (this.lastCtrlCAt > 0 && now - this.lastCtrlCAt <= DOUBLE_CTRL_C_MS) {
        this.lastCtrlCAt = 0
        if (this.hintTimer) clearTimeout(this.hintTimer)
        void this.exitGracefully()
        return { consume: true }
      }
      this.lastCtrlCAt = now
      this.statusBar.setHint('再按一次 Ctrl+C 退出')
      if (this.hintTimer) clearTimeout(this.hintTimer)
      this.hintTimer = setTimeout(() => {
        this.statusBar.setHint(null)
        this.scheduleRender()
      }, DOUBLE_CTRL_C_MS)
      this.hintTimer.unref()
      this.scheduleRender()
      return { consume: true }
    }

    return undefined
  }

  private async requestCancelTurn(): Promise<void> {
    if (this.cancellingState || !this.runningState) return
    this.cancellingState = true
    this.scheduleRender()
    try {
      const res = await this.engine.cancelTurn({ sessionId: this.currentSessionId })
      if (!res.cancelled && this.runningState) {
        this.settleLocalTurn('cancelled')
        this.statusBar.setHint(null)
        this.scheduleRender()
        this.flushNextQueuedTurn()
        this.inspector?.refresh()
      }
    } catch (err) {
      this.cancellingState = false
      this.appendRpcFailure(err)
      this.inspector?.refresh()
    }
  }

  async submitPrompt(raw: string): Promise<void> {
    return this.handleSubmittedInput(raw)
  }

  private readClipboard(): string {
    const reader = this.options.readClipboard ?? readSystemClipboard
    try {
      return reader() ?? ''
    } catch {
      return ''
    }
  }

  enterOrRefreshQuoteMode(): void {
    if (this.disposed || this.splitActive || this.inspectorActive) return
    if (this.hasActiveCard()) return
    if (this.activeOverlay) {
      const overlay = this.activeOverlay
      this.activeOverlay = null
      overlay.close()
    }
    if (this.tui.hasOverlay()) this.tui.hideOverlay()
    this.editor.closeAutocomplete()

    const selectedText = this.tui.readActiveSelectionText()?.trim() ?? ''
    let capture: QuoteCaptureResult
    if (selectedText) {
      capture = { quoteText: selectedText, source: 'session', reusedLastClipboard: false }
      this.tui.resetTextSelection()
    } else {
      capture = classifyQuoteCapture(this.readClipboard(), this.sessionHistory, this.lastQuotedClipboard)
    }
    if (!this.quoteModeActive) {
      this.savedDraftBeforeQuote = this.editor.getText()
      this.editor.setText('')
      this.quoteSnippets = extractHistorySnippets(this.sessionHistory)
      this.quoteSnippetIdx = -1
      this.quoteModeActive = true
    }

    this.editor.setQuoteMode({
      quoteText: capture.quoteText,
      source: capture.source,
      nextId: this.quoteStore.size + 1,
      reusedLastClipboard: capture.reusedLastClipboard,
    })
    this.statusBar.setHint(
      capture.truncated
        ? `剪贴板引用已截断至 ${MAX_QUOTE_CAPTURE_CHARS} 字 · Enter 存入列表 · Esc 退出`
        : capture.quoteText
          ? 'Quote 模式 · Enter 存入列表 · Esc 退出'
          : '请先 ⌘C 复制选中文本后按 Ctrl+L，或按 Ctrl+P 选段落',
    )
    this.tui.setFocus(this.editor)
    this.scheduleRender()
  }

  private cycleQuoteSnippet(delta: number): void {
    if (!this.quoteModeActive) return
    if (this.quoteSnippets.length === 0) {
      this.quoteSnippets = extractHistorySnippets(this.sessionHistory)
    }
    if (this.quoteSnippets.length === 0) {
      this.statusBar.setHint('当前没有可拾取的助手回复段落')
      this.scheduleRender()
      return
    }
    if (this.quoteSnippetIdx < 0) {
      this.quoteSnippetIdx = 0
    } else {
      this.quoteSnippetIdx =
        (this.quoteSnippetIdx + delta + this.quoteSnippets.length) % this.quoteSnippets.length
    }
    const chosen = this.quoteSnippets[this.quoteSnippetIdx] ?? ''
    this.editor.setQuoteMode({
      quoteText: chosen,
      source: 'snippet',
      nextId: this.quoteStore.size + 1,
    })
    this.statusBar.setHint(
      `已拾取段落 (${this.quoteSnippetIdx + 1}/${this.quoteSnippets.length}) · Ctrl+P/N 切换`,
    )
    this.scheduleRender()
  }

  exitQuoteMode(hint: string | null = null): void {
    if (!this.quoteModeActive) return
    this.quoteModeActive = false
    this.editor.setQuoteMode(null)
    this.editor.setText(this.savedDraftBeforeQuote)
    this.savedDraftBeforeQuote = ''
    this.quoteSnippetIdx = -1
    this.statusBar.setHint(hint)
    this.tui.setFocus(this.editor)
    this.scheduleRender()
  }

  openSidebar(tab?: SidebarTab): void {
    if (this.disposed || this.splitActive || this.inspectorActive || this.aboutActive) return
    if (this.activeOverlay) {
      const overlay = this.activeOverlay
      this.activeOverlay = null
      overlay.close()
    }
    if (this.tui.hasOverlay()) this.tui.hideOverlay()
    this.editor.closeAutocomplete()
    this.flushPendingAssistantStream()
    this.freezeActiveAssistantForOverlay()
    const targetTab: SidebarTab =
      tab ?? (this.quoteStore.size > 0 ? 'quotes' : this.lastSidebarTab)
    const sidebar = new SidebarController(this.tui.terminal, this.quoteStore, {
      initialTab: targetTab,
      manageAltScreen: false,
      history: this.sessionHistory.map((m) => ({ ...m })),
      getTurns: () => this.processStore.turns,
      isRunning: () => this.runningState,
      onCancelTurn: () => {
        void this.requestCancelTurn()
      },
      onBack: () => {
        this.lastSidebarTab = sidebar.activeTab
        this.resumeFromSidebar(true)
      },
      onSendQuotes: (items) => {
        this.lastSidebarTab = sidebar.activeTab
        const rawDraft = this.editor.getText()
        let extraText = ''
        let extraFiles: string[] = []
        let extraImages: ImageReference[] = []
        if (rawDraft.trim()) {
          const knownSkills = this.skillsCatalog.map((s) => s.name)
          const parsed = parseUserInput(rawDraft, knownSkills, this.currentStatus.cwd)
          if (parsed.kind !== 'command') {
            if (this.imagesBlockedForCurrentModel(parsed.text)) {
              this.editor.setText(rawDraft)
              this.resumeFromSidebar(false)
              return
            }
            const rewritten = this.rewriteDraftImagePaths(parsed.text)
            extraText = rewritten.text
            extraFiles = parsed.files
            extraImages = rewritten.images
            this.editor.setText('')
          }
        }
        this.resumeFromSidebar(false)
        const markdown = assembleQuotesMarkdown(items, extraText)
        if (markdown) void this.enqueueOrDispatchTurn(this.buildFollowUpItem(markdown, extraFiles, extraImages))
      },
    })
    this.sidebar = sidebar
    this.splitActive = true
    this.tui.suspendForSubscreen()
    sidebar.open(targetTab)
  }

  openQuoteReview(): void {
    this.openSidebar('quotes')
  }

  openProcessInspector(): void {
    if (this.disposed || this.inspectorActive || this.splitActive || this.aboutActive) return
    if (this.activeOverlay) {
      const overlay = this.activeOverlay
      this.activeOverlay = null
      overlay.close()
    }
    if (this.tui.hasOverlay()) this.tui.hideOverlay()
    this.editor.closeAutocomplete()
    this.flushPendingAssistantStream()
    this.freezeActiveAssistantForOverlay()
    this.inspectorActive = true
    this.tui.suspendForSubscreen()
    const inspector = new ProcessInspectorController(this.tui.terminal, {
      manageAltScreen: false,
      getTurns: () => this.processStore.turns,
      isRunning: () => this.runningState,
      onCancelTurn: () => {
        void this.requestCancelTurn()
      },
      onClose: () => {
        this.resumeFromProcessInspector()
      },
    })
    this.inspector = inspector
    inspector.open()
  }

  private resumeFromSidebar(showStashHint: boolean): void {
    this.sidebar = null
    this.splitActive = false
    this.syncQuoteBadge()
    this.replayDeferredMainOps()
    this.applyBudget()
    this.tui.setFocus(this.cardSlot.activeCard ?? this.editor)
    if (showStashHint) {
      const remaining = this.quoteStore.size
      this.statusBar.setHint(remaining > 0 ? `已暂存 ${remaining} 条引用 · ⇧→ 查看` : null)
    } else {
      this.statusBar.setHint(null)
    }
    this.tui.resumeFromSubscreen()
  }

  private resumeFromProcessInspector(): void {
    this.inspector = null
    this.inspectorActive = false
    this.replayDeferredMainOps()
    this.applyBudget()
    this.tui.setFocus(this.cardSlot.activeCard ?? this.editor)
    this.tui.resumeFromSubscreen()
  }

  openAboutScreen(): void {
    if (this.disposed || this.inspectorActive || this.splitActive || this.aboutActive) return
    if (this.activeOverlay) {
      const overlay = this.activeOverlay
      this.activeOverlay = null
      overlay.close()
    }
    if (this.tui.hasOverlay()) this.tui.hideOverlay()
    this.editor.closeAutocomplete()
    this.flushPendingAssistantStream()
    this.freezeActiveAssistantForOverlay()
    this.aboutActive = true
    this.tui.suspendForSubscreen()
    const aboutView = new AboutScreenController(this.tui.terminal, {
      version: this.options.version,
      coreVersion: this.initResult.dshVersion,
      manageAltScreen: false,
      auth: createAboutAuthAdapter({
        getEngine: () => this.engine,
        initialState: 'probing',
        closeLabel: 'Close',
        locale: this.options.locale,
        onLoginSuccess: () => {
          void this.engine.refreshProviders().catch(() => undefined)
        },
        onLogoutSuccess: () => {
          void this.engine.refreshProviders().catch(() => undefined)
        },
      }),
      onClose: () => {
        this.resumeFromAboutScreen()
      },
    })
    this.aboutView = aboutView
    aboutView.open()

    void this.engine
      .accountState({ includeDetails: false })
      .then((state) => {
        if (this.aboutView === aboutView && aboutView.isOpen) {
          aboutView.setAuthState(mapAccountStatusToAboutPhase(state))
        }
      })
      .catch(() => {
        if (this.aboutView === aboutView && aboutView.isOpen) {
          aboutView.setAuthState('unavailable')
        }
      })
  }

  private resumeFromAboutScreen(): void {
    this.aboutView = null
    this.aboutActive = false
    this.replayDeferredMainOps()
    this.applyBudget()
    this.tui.setFocus(this.cardSlot.activeCard ?? this.editor)
    this.tui.resumeFromSubscreen()
  }

  private syncQuoteBadge(): void {
    this.statusBar.setQuoteCount(this.quoteStore.size)
  }

  private resetImageCatalog(): void {
    this.imageCatalog.clear()
    this.nextImageNumber = 1
    this.imagePathsExpanded = false
    this.transcript.setImagePathsExpanded(false)
  }

  private registerImageEntries(entries: readonly ImageReference[] | undefined): void {
    if (entries === undefined) return
    for (const entry of entries) {
      if (!Number.isSafeInteger(entry.index) || entry.index < 1 || entry.path.length === 0) continue
      if (!this.imageCatalog.has(entry.index)) this.imageCatalog.set(entry.index, entry.path)
      if (entry.index >= this.nextImageNumber) this.nextImageNumber = entry.index + 1
    }
  }

  private currentModelInputModalities(): ModelInputModality[] | undefined {
    return this.initResult.providers
      .find((provider) => provider.id === this.currentStatus.provider)
      ?.models.find((model) => model.id === this.currentStatus.model)
      ?.inputModalities
  }

  private currentModelAcceptsImages(): boolean {
    const modalities = this.currentModelInputModalities()
    return modalities === undefined || modalities.includes('image')
  }

  private blockedImageNotice(): string {
    return [
      `当前模型 ${this.currentStatus.provider}/${this.currentStatus.model} 不支持图片输入，已拦截发送并保留草稿。`,
      '请切换到支持图片的模型；若该服务商实际支持图片，可在 settings.json 中为服务商设置 "defaultInput": ["text", "image"] 或为模型设置 "input": ["text", "image"]，',
      '自定义路由可加 --default-input text,image 或 --input text,image。',
    ].join('')
  }

  private notifyImagesBlocked(hint: string): void {
    this.transcript.appendNotice(this.blockedImageNotice())
    this.statusBar.setHint(hint)
    this.scheduleRender()
  }

  private imagesBlockedForCurrentModel(text: string, hint = '当前模型不支持图片输入 · 已保留草稿'): boolean {
    if (this.currentModelAcceptsImages()) return false
    const spans = scanImagePathSpans(text, {
      cwd: this.currentStatus.cwd,
      ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
    })
    if (spans.length === 0) return false
    this.notifyImagesBlocked(hint)
    return true
  }

  private rewriteDraftImagePaths(text: string): { text: string; images: ImageReference[] } {
    const spans = scanImagePathSpans(text, {
      cwd: this.currentStatus.cwd,
      ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
    })
    if (spans.length === 0) return { text, images: [] }
    const images: ImageReference[] = []
    let out = ''
    let cursor = 0
    for (const span of spans) {
      const index = this.nextImageNumber
      this.nextImageNumber += 1
      this.imageCatalog.set(index, span.path)
      images.push({ index, path: span.path })
      out += text.slice(cursor, span.start) + imagePlaceholder(index)
      cursor = span.end
    }
    out += text.slice(cursor)
    return { text: out, images }
  }

  private buildFollowUpItem(text: string, files: string[], newImages: readonly ImageReference[]): FollowUpItem {
    const attached = new Set(newImages.map((image) => image.index))
    const entries: ImageMapEntry[] = []
    const seen = new Set<number>()
    for (const index of extractImageReferenceIndexes(text)) {
      const imagePath = this.imageCatalog.get(index)
      if (imagePath === undefined || seen.has(index)) continue
      seen.add(index)
      entries.push({ index, path: imagePath, attached: attached.has(index) })
    }
    for (const image of newImages) {
      if (seen.has(image.index)) continue
      seen.add(image.index)
      entries.push({ index: image.index, path: image.path, attached: true })
    }
    return {
      text,
      modelText: appendImageMapBlock(text, entries),
      files,
      images: [...newImages],
      displayImages: entries.map((entry) => ({ index: entry.index, path: entry.path })),
    }
  }

  private toggleImagePaths(): void {
    if (this.imageCatalog.size === 0) {
      this.statusBar.setHint('当前会话没有图片')
      this.scheduleRender()
      return
    }
    this.imagePathsExpanded = !this.imagePathsExpanded
    this.transcript.setImagePathsExpanded(this.imagePathsExpanded)
    this.statusBar.setHint(
      this.imagePathsExpanded ? '已展开图片原始路径 · Ctrl+O 收起' : '已收起图片原始路径 · Ctrl+O 展开',
    )
    this.scheduleRender()
  }

  private async enqueueOrDispatchTurn(item: FollowUpItem): Promise<void> {
    if (!item.text) return
    if (item.images.length > 0 && !this.currentModelAcceptsImages()) {
      this.notifyImagesBlocked('当前模型不支持图片输入 · 未发送')
      return
    }
    if (this.runningState || this.cancellingState) {
      this.followUpQueue.push(item)
      this.statusBar.setHint(`已排队 ${this.followUpQueue.length} 条后续消息`)
      this.scheduleRender()
      return
    }
    await this.dispatchTurn(item)
  }

  private async handleSubmittedInput(raw: string): Promise<void> {
    if (this.disposed) return

    if (this.quoteModeActive) {
      const comment = raw.trim()
      if (!comment) {
        this.exitQuoteMode(null)
        return
      }
      const mode = this.editor.getQuoteMode()
      const quoteText = mode?.quoteText.trim() ?? ''
      if (!quoteText) {
        this.editor.setText(raw)
        this.statusBar.setHint('请先 ⌘C 复制选中文本后按 Ctrl+L，或按 Ctrl+P 选段落')
        this.scheduleRender()
        return
      }
      const item = this.quoteStore.add(quoteText, { comment })
      if (mode?.source === 'session' || mode?.source === 'clipboard') {
        this.lastQuotedClipboard = quoteText
      }
      this.suppressNormalSubmitUntil = Date.now() + QUOTE_SUBMIT_COOLDOWN_MS
      this.exitQuoteMode(`已存入 Quote #${item.id} · ⇧→ 查看`)
      return
    }

    if (Date.now() < this.suppressNormalSubmitUntil) {
      return
    }

    const knownSkills = this.skillsCatalog.map((s) => s.name)
    const parsed = parseUserInput(raw, knownSkills, this.currentStatus.cwd)

    if (parsed.kind === 'command') {
      await this.runBuiltinCommand(parsed.name, parsed.args)
      return
    }

    // 空输入绝不自动发走 Quote List，防止连续 Enter 误触
    if (!parsed.text.trim()) {
      if (this.quoteStore.selectedCount > 0) {
        this.statusBar.setHint('⇧→ 打开侧栏确认发送，或输入总评后 Enter')
        this.scheduleRender()
      }
      return
    }

    if (this.imagesBlockedForCurrentModel(parsed.text)) {
      this.editor.setText(raw)
      return
    }

    const rewritten = this.rewriteDraftImagePaths(parsed.text)
    let text = rewritten.text
    if (this.quoteStore.selectedCount > 0) {
      const quotes = this.quoteStore.takeSelected()
      text = assembleQuotesMarkdown(quotes, rewritten.text)
    }
    await this.enqueueOrDispatchTurn(this.buildFollowUpItem(text, parsed.files, rewritten.images))
  }

  private async dispatchTurn(item: FollowUpItem): Promise<void> {
    this.runningState = true
    this.cancellingState = false
    this.statusBar.setRunning(true)
    this.pendingTurnUserText = item.text
    this.dispatchMainOp({ kind: 'user', text: item.text, images: item.displayImages })
    this.sessionHistory.push({ role: 'user', text: item.text })
    this.editor.addToHistory(item.text)
    this.editor.disableSubmit = false
    this.scheduleRender()
    try {
      await this.engine.sendTurn({
        sessionId: this.currentSessionId,
        text: item.modelText,
        files: item.files,
        ...(item.images.length > 0 ? { images: item.images } : {}),
        mode: 'followup',
      })
    } catch (err) {
      this.pendingTurnUserText = null
      this.settleLocalTurn('error')
      this.appendRpcFailure(err)
      this.flushNextQueuedTurn()
      this.inspector?.refresh()
    }
  }

  private settleLocalTurn(reason: ProcessTurnEndReason): void {
    this.flushPendingProcessBlocks()
    this.dispatchProcessBlocks(this.processStore.finishTurn(reason))
    this.sawProcessActivityInTurn = false
    this.runningState = false
    this.cancellingState = false
    this.turnId = null
    this.finishAssistantSegment()
    this.toolBox.setRunning(false)
    this.toolBox.clear()
    this.closeCardAndRestoreFocus()
    this.dropDeferredCardOps()
    this.statusBar.setRunning(false)
    this.syncProcessDetailsHint()
  }

  private flushNextQueuedTurn(): void {
    if (this.runningState || this.disposed || this.disconnecting) return
    const next = this.followUpQueue.shift()
    if (!next) return
    if (this.followUpQueue.length > 0) {
      this.statusBar.setHint(`已排队 ${this.followUpQueue.length} 条后续消息`)
    } else {
      this.statusBar.setHint(null)
    }
    void this.dispatchTurn(next)
  }

  private async runBuiltinCommand(name: BuiltinName, args: string): Promise<void> {
    const locale = this.options.locale ?? detectTerminalLocale()
    switch (name) {
      case 'models': {
        if (args) {
          const [provider, model] = args.includes('/') ? args.split('/', 2) : [this.currentStatus.provider, args]
          if (provider && model) await this.applyModelChoice(provider, model)
          return
        }
        this.activeOverlay = showModelSelector(
          this.tui,
          this.initResult,
          this.currentStatus,
          (choice) => {
            this.activeOverlay = null
            void this.applyModelChoice(choice.provider, choice.model, choice.effort)
          },
          () => {
            this.activeOverlay = null
          },
          locale,
        )
        this.scheduleRender()
        return
      }
      case 'effort': {
        if (args) {
          await this.applyEffortChoice(args)
          return
        }
        const efforts = this.resolveEffortOptions()
        const effortCtrl = showEffortSelector(
          this.tui,
          efforts,
          this.currentStatus.effort,
          (effortId) => {
            this.activeOverlay = null
            void this.applyEffortChoice(effortId)
          },
          () => {
            this.activeOverlay = null
          },
          locale,
        )
        this.activeOverlay = effortCtrl
        this.scheduleRender()
        return
      }
      case 'mode': {
        if (args) {
          await this.switchAgentMode(args.trim())
          return
        }
        this.activeOverlay = showModeSelector(
          this.tui,
          this.resolveModes(),
          this.currentStatus.mode ?? 'standard',
          (modeId) => {
            this.activeOverlay = null
            void this.switchAgentMode(modeId)
          },
          () => {
            this.activeOverlay = null
          },
          locale,
        )
        this.scheduleRender()
        return
      }
      case 'permission': {
        if (args) {
          await this.applyPermissionChoice(args)
          return
        }
        this.activeOverlay = showPermissionSelector(
          this.tui,
          this.initResult.permissions,
          this.currentStatus.permission,
          (preset) => {
            this.activeOverlay = null
            void this.applyPermissionChoice(preset)
          },
          () => {
            this.activeOverlay = null
          },
          locale,
        )
        this.scheduleRender()
        return
      }
      case 'worktree': {
        try {
          const list = await this.engine.listWorktrees({ sessionId: this.currentSessionId })
          this.activeOverlay = showWorktreeSelector(
            this.tui,
            list,
            (action, wtName) => {
              this.activeOverlay = null
              void this.runWorktree(action, wtName)
            },
            () => {
              this.activeOverlay = null
            },
            locale,
          )
          this.scheduleRender()
        } catch (err) {
          this.appendRpcFailure(err)
        }
        return
      }
      case 'resume': {
        if (args) {
          await this.resumeById(args)
          return
        }
        try {
          const list = await this.engine.listSessions()
          this.activeOverlay = showResumeSelector(
            this.tui,
            list.sessions,
            (id) => {
              this.activeOverlay = null
              void this.resumeById(id)
            },
            () => {
              this.activeOverlay = null
            },
            locale,
          )
          this.scheduleRender()
        } catch (err) {
          this.appendRpcFailure(err)
        }
        return
      }
      case 'new':
      case 'clear':
        await this.createFreshSession(name === 'clear')
        return
      case 'compact':
        try {
          const res = await this.engine.compactSession({ sessionId: this.currentSessionId })
          this.flushPendingAssistantStream()
          this.transcript.appendNotice(res.compacted ? '上下文已压缩' : '当前无需压缩上下文')
          this.scheduleRender()
        } catch (err) {
          this.appendRpcFailure(err)
        }
        return
      case 'status':
      case 'context':
        this.flushPendingAssistantStream()
        this.transcript.appendView(new StatusDetailView(this.currentStatus, this.initResult))
        this.scheduleRender()
        return
      case 'mcp':
        try {
          const restartMatch = /^restart\s+(\S+)$/i.exec(args.trim())
          const res = restartMatch?.[1]
            ? await this.engine.getMcpStatus({ restart: restartMatch[1] })
            : await this.engine.getMcpStatus()
          this.mcpServers = res.servers
          this.flushPendingAssistantStream()
          this.transcript.appendView(new McpStatusView(this.mcpServers))
          this.scheduleRender()
        } catch (err) {
          this.appendRpcFailure(err)
        }
        return
      case 'plan':
        await this.togglePlanMode()
        return
      case 'about':
        this.openAboutScreen()
        return

      default: {
        const _exhaustive: never = name
        void _exhaustive
        return
      }
    }
  }

  private resolveEffortOptions(): ReasoningEffortOption[] {
    if (
      this.lastModelEfforts &&
      this.lastModelEfforts.provider === this.currentStatus.provider &&
      this.lastModelEfforts.model === this.currentStatus.model
    ) {
      return this.lastModelEfforts.efforts
    }
    return (
      this.initResult.providers
        .find((p) => p.id === this.currentStatus.provider)
        ?.models.find((m) => m.id === this.currentStatus.model)?.reasoning?.efforts ?? []
    )
  }

  private async applyModelChoice(provider: string, model: string, effort?: string): Promise<void> {
    try {
      const res = await this.engine.setModel({ sessionId: this.currentSessionId, provider, model })
      this.currentStatus = { ...res.status }
      this.lastModelEfforts = { provider, model, efforts: res.efforts }
      if (
        effort !== undefined &&
        effort !== this.currentStatus.effort &&
        res.efforts.some((e) => e.id === effort)
      ) {
        const effRes = await this.engine.setEffort({ sessionId: this.currentSessionId, effort })
        this.currentStatus = { ...effRes.status }
      }
      this.statusBar.setStatus(this.currentStatus)
      this.scheduleRender()
      this.maybeSavePrefs({ provider: this.currentStatus.provider, model: this.currentStatus.model, effort: this.currentStatus.effort })
    } catch (err) {
      this.appendRpcFailure(err)
    }
  }

  private async applyEffortChoice(effort: string): Promise<void> {
    try {
      const res = await this.engine.setEffort({ sessionId: this.currentSessionId, effort })
      this.currentStatus = { ...res.status }
      this.statusBar.setStatus(this.currentStatus)
      this.scheduleRender()
      this.maybeSavePrefs({ effort })
    } catch (err) {
      this.appendRpcFailure(err)
    }
  }

  private async applyPermissionChoice(preset: string): Promise<void> {
    try {
      const res = await this.engine.setPermission({ sessionId: this.currentSessionId, preset })
      this.currentStatus = { ...res.status }
      this.statusBar.setStatus(this.currentStatus)
      this.scheduleRender()
      this.maybeSavePrefs({ permission: preset })
    } catch (err) {
      this.appendRpcFailure(err)
    }
  }

  private maybeSavePrefs(prefs: SavePrefsPayload): void {
    if (this.options.ephemeral || !this.options.onSavePrefs) return
    const onFailure = (err: unknown): void => {
      if (this.disposed) return
      const message = err instanceof Error ? err.message : String(err)
      this.transcript.appendNotice(`保存偏好失败: ${message}`)
      this.scheduleRender()
    }
    try {
      void Promise.resolve(this.options.onSavePrefs(prefs)).catch(onFailure)
    } catch (err) {
      onFailure(err)
    }
  }

  get skills(): readonly SkillCatalogEntry[] {
    return this.skillsCatalog
  }

  private syncSkills(skills?: SkillCatalogEntry[]): void {
    if (skills === undefined) return
    this.skillsCatalog = skills.map((s) => ({ ...s }))
    this.autocompleteProvider.setSkills(this.skillsCatalog)
  }

  private async runWorktree(action: 'enter' | 'create' | 'exit', wtName?: string): Promise<void> {
    try {
      const params =
        action === 'create'
          ? { sessionId: this.currentSessionId, action: 'create' as const, name: wtName ?? `wt-${Date.now().toString(36).slice(-4)}` }
          : action === 'enter'
            ? { sessionId: this.currentSessionId, action: 'enter' as const, name: wtName ?? 'main' }
            : { sessionId: this.currentSessionId, action: 'exit' as const }
      const res = await this.engine.runWorktreeAction(params)
      this.currentStatus = { ...res.status }
      this.autocompleteProvider.setCwd(this.currentStatus.cwd)
      this.syncSkills(res.skills)
      this.statusBar.setStatus(this.currentStatus)
      this.scheduleRender()
    } catch (err) {
      this.appendRpcFailure(err)
    }
  }

  private resolveModes(): AgentModeEntry[] {
    if (this.initResult.modes && this.initResult.modes.length > 0) {
      return this.initResult.modes.filter((m) => m.id !== 'cordis')
    }
    return [
      { id: 'standard', name: '标准模式', description: '默认完整编码套件（文件、终端、技能、Plan）', supportsPlan: true },
      { id: 'chat', name: '聊天模式', description: '纯对话与联网搜索，不读写本地文件', supportsPlan: false },
      { id: 'ptc', name: 'PTC 模式', description: '标准能力 + 批量工具代码编排', supportsPlan: true },
      { id: 'minimal', name: '极简模式', description: '持久终端与读图基础套件', supportsPlan: false },
    ]
  }

  async cyclePermissionPreset(): Promise<void> {
    const safeOrder = ['read-only', 'workspace-write', 'auto']
    const available = new Set(this.initResult.permissions.map((p) => p.name))
    const cycle = available.size > 0 ? safeOrder.filter((name) => available.has(name)) : safeOrder
    if (cycle.length === 0) return
    const idx = cycle.indexOf(this.currentStatus.permission)
    const next = cycle[(idx + 1) % cycle.length] ?? cycle[0]!
    await this.applyPermissionChoice(next)
  }

  async switchAgentMode(targetMode: string): Promise<void> {
    this.flushPendingAssistantStream()
    if (this.runningState || this.cancellingState) {
      this.transcript.appendNotice('运行中不可切换模式，请先等待当前轮结束或取消')
      this.scheduleRender()
      return
    }
    const modes = this.resolveModes()
    const match = modes.find((m) => m.id === targetMode)
    if (!match) {
      this.transcript.appendError(`不支持的模式 "${targetMode}"（可用：${modes.map((m) => m.id).join(', ')}）`)
      this.scheduleRender()
      return
    }
    const currentMode = this.currentStatus.mode ?? 'standard'
    if (currentMode === match.id) {
      this.transcript.appendNotice(`当前已是 ${match.name}（${match.id}）`)
      this.scheduleRender()
      return
    }
    this.closeCardAndRestoreFocus()
    try {
      const res = await this.engine.createSession({
        cwd: this.currentStatus.cwd,
        initialMode: match.id,
        initialSelection: {
          provider: this.currentStatus.provider,
          model: this.currentStatus.model,
          ...(this.currentStatus.effort !== undefined ? { effort: this.currentStatus.effort } : {}),
        },
        initialPermission: this.currentStatus.permission,
      })
      this.currentSessionId = res.sessionId
      this.lastFinishedTurnId = null
      this.pendingPlanTarget = null
      this.currentStatus = { ...res.status }
      this.autocompleteProvider.setCwd(this.currentStatus.cwd)
      this.syncSkills(res.skills)
      this.toolBox.clear()
      this.followUpQueue.length = 0
      this.sessionHistory.length = 0
      this.resetImageCatalog()
      this.activeAssistantMd = null
      this.activeAssistantSegmentText = ''
      this.uncommittedAssistantBlocks.length = 0
      this.assistantSegmentBaseText = ''
      this.assistantTurnText = ''
      this.activeHistoryAssistant = null
      this.processStore.clear()
      this.sawProcessActivityInTurn = false
      this.syncProcessDetailsHint()
      this.quoteStore.clearAll()
      this.editor.setText('')
      this.statusBar.setRunning(false)
      this.statusBar.setHint(null)
      this.statusBar.setStatus(this.currentStatus)
      this.tui.setFocus(this.editor)
      this.flushPendingAssistantStream()
      this.transcript.appendDivider(`切换模式: ${match.name} (${match.id}) · 已创建新会话 ${res.sessionId}`)
      this.applyBudget()
      this.scheduleRender()
    } catch (err) {
      this.appendRpcFailure(err)
    }
  }

  async togglePlanMode(): Promise<void> {
    this.flushPendingAssistantStream()
    const currentMode = this.currentStatus.mode ?? 'standard'
    const modeInfo = this.resolveModes().find((m) => m.id === currentMode)
    if (modeInfo && !modeInfo.supportsPlan) {
      this.transcript.appendNotice(`当前 ${modeInfo.name}（${currentMode}）不支持 Plan 模式，请先使用 /mode standard 或 /mode ptc`)
      this.scheduleRender()
      return
    }
    const baseTarget = this.pendingPlanTarget ?? this.currentStatus.planMode
    const active = !baseTarget
    this.pendingPlanTarget = active
    try {
      const res = await this.engine.setPlanMode({ sessionId: this.currentSessionId, active })
      if (res.result !== 'queued') this.pendingPlanTarget = null
      this.currentStatus = {
        ...res.status,
        planPending: res.result === 'queued' ? true : res.status.planPending,
      }
      this.statusBar.setStatus(this.currentStatus)
      this.scheduleRender()
    } catch (err) {
      this.pendingPlanTarget = null
      this.appendRpcFailure(err)
    }
  }

  private async createFreshSession(clearScreen: boolean): Promise<void> {
    this.flushPendingAssistantStream()
    if (this.runningState || this.cancellingState) {
      this.transcript.appendNotice('请先等待当前轮结束或取消后再新建会话')
      this.scheduleRender()
      return
    }
    this.closeCardAndRestoreFocus()
    try {
      const res = await this.engine.createSession({
        cwd: this.currentStatus.cwd,
        ...(this.currentStatus.mode ? { initialMode: this.currentStatus.mode } : {}),
        initialSelection: {
          provider: this.currentStatus.provider,
          model: this.currentStatus.model,
          ...(this.currentStatus.effort !== undefined ? { effort: this.currentStatus.effort } : {}),
        },
        initialPermission: this.currentStatus.permission,
      })
      this.currentSessionId = res.sessionId
      this.lastFinishedTurnId = null
      this.pendingPlanTarget = null
      this.currentStatus = { ...res.status }
      this.autocompleteProvider.setCwd(this.currentStatus.cwd)
      this.syncSkills(res.skills)
      this.toolBox.clear()
      this.followUpQueue.length = 0
      this.sessionHistory.length = 0
      this.resetImageCatalog()
      this.activeAssistantMd = null
      this.activeAssistantSegmentText = ''
      this.uncommittedAssistantBlocks.length = 0
      this.assistantSegmentBaseText = ''
      this.assistantTurnText = ''
      this.activeHistoryAssistant = null
      this.processStore.clear()
      this.sawProcessActivityInTurn = false
      this.syncProcessDetailsHint()
      this.quoteStore.clearAll()
      this.editor.setText('')
      this.statusBar.setRunning(false)
      this.statusBar.setHint(null)
      this.statusBar.setStatus(this.currentStatus)
      this.tui.setFocus(this.editor)

      if (clearScreen) {
        this.flushPendingAssistantStream()
        const freshBanner = new BannerHeader({
          version: this.options.version,
          status: this.currentStatus,
          init: this.initResult,
          sessionId: this.currentSessionId,
          ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
        })
        this.transcript.resetWithBanner(freshBanner)
        this.scrollView.scrollToEnd()
        this.tui.resetTextSelection()
      } else {
        this.flushPendingAssistantStream()
        this.transcript.appendDivider(`新会话 ${res.sessionId}`)
      }
      this.applyBudget()
      this.scheduleRender()
    } catch (err) {
      this.appendRpcFailure(err)
    }
  }

  private async resumeById(id: string): Promise<void> {
    this.flushPendingAssistantStream()
    if (this.runningState) {
      this.transcript.appendNotice('运行中不可切换会话，请先取消当前轮')
      this.scheduleRender()
      return
    }
    try {
      const res = await this.engine.resumeSession({ sessionId: id })
      this.currentSessionId = res.sessionId
      this.lastFinishedTurnId = null
      this.pendingPlanTarget = null
      this.currentStatus = { ...res.status }
      this.autocompleteProvider.setCwd(this.currentStatus.cwd)
      this.syncSkills(res.skills)
      this.sessionHistory.length = 0
      this.activeAssistantMd = null
      this.activeAssistantSegmentText = ''
      this.uncommittedAssistantBlocks.length = 0
      this.assistantSegmentBaseText = ''
      this.assistantTurnText = ''
      this.activeHistoryAssistant = null
      this.quoteStore.clearAll()
      this.sawProcessActivityInTurn = false
      this.statusBar.setStatus(this.currentStatus)
      this.flushPendingAssistantStream()
      this.transcript.appendDivider(`恢复会话 ${res.sessionId}`)
      this.appendResumeHistory(res.history)
      this.applyBudget()
      this.scheduleRender()
    } catch (err) {
      this.appendRpcFailure(err)
    }
  }

  private appendResumeHistory(history: SessionResumeResult['history']): void {
    this.flushPendingAssistantStream()
    if (history.omittedTurns > 0) {
      this.transcript.appendNotice(`已省略更早 ${history.omittedTurns} 轮历史（共 ${history.totalTurns} 轮，展示最近 ${history.turns.length} 轮）`)
    }
    const normalizedTurns = history.turns.map((turn) => {
      const parsed = parseImageMapBlock(turn.userText)
      const seen = new Set<number>()
      const images: ImageReference[] = []
      for (const entry of turn.images ?? parsed.entries) {
        if (!Number.isSafeInteger(entry.index) || entry.index < 1 || entry.path.length === 0 || seen.has(entry.index)) continue
        seen.add(entry.index)
        images.push({ index: entry.index, path: entry.path })
      }
      return {
        ...turn,
        userText: parsed.text,
        ...(images.length > 0 ? { images } : {}),
      }
    })
    this.resetImageCatalog()
    this.registerImageEntries(history.images)
    for (const turn of normalizedTurns) this.registerImageEntries(turn.images)
    this.processStore.importResumeHistory(normalizedTurns)
    const turns = this.processStore.turns
    for (let index = 0; index < turns.length; index += 1) {
      const turn = turns[index]
      if (turn === undefined) continue
      const source = normalizedTurns[index]
      const userText = source?.userText ?? turn.userText
      const images = source?.images ?? []
      this.transcript.appendUserMessage(userText, images)
      if (userText) this.sessionHistory.push({ role: 'user', text: userText })
      for (const block of foldProcessStepsForDisplay(turn.steps)) {
        if (block.kind === 'phase') {
          this.transcript.appendPhaseSummary(block)
          continue
        }
        this.transcript.appendAssistantMarkdown(block.text)
        if (block.text) this.sessionHistory.push({ role: 'assistant', text: block.text })
      }
    }
    this.syncProcessDetailsHint()
  }

  private syncProcessDetailsHint(): void {
    const hasDetails =
      this.sawProcessActivityInTurn ||
      this.processStore.turns.some((turn) =>
        turn.steps.some((step) => step.kind === 'thinking' || step.kind === 'tool'),
      )
    this.statusBar.setHasProcessDetails(hasDetails)
  }

  private closeCardAndRestoreFocus(): void {
    this.cardSlot.dismiss()
    this.editor.disableSubmit = false
    this.editor.closeAutocomplete()
    this.tui.setFocus(this.editor)
  }

  private estimateEditorOccupiedRows(b: MutableBandBudget, width: number): number {
    if (b.mode === 'tiny') return 0
    if (b.mode === 'card') return 1
    const contentWidth = Math.max(10, width - 4)
    let textLines = 0
    for (const l of this.editor.getLines()) {
      const w = visibleWidth(l)
      textLines += Math.max(1, Math.ceil(w / contentWidth))
    }
    const extraQuotePreview = this.editor.isQuoteMode() ? 1 : 0
    const bodyEst = Math.min(b.editorMaxRows, 2 + extraQuotePreview + Math.min(textLines, b.editorMaxRows))
    const autoEst = this.editor.isShowingAutocomplete() && b.autocompleteMaxRows > 0
      ? b.autocompleteMaxRows
      : 0
    return Math.max(1, bodyEst + autoEst)
  }

  private syncBudgetBeforeRender(): void {
    if (this.inBudgetSync || this.disposed) return
    this.inBudgetSync = true
    try {
      this.applyBudget()
    } finally {
      this.inBudgetSync = false
    }
  }

  applyBudget(): MutableBandBudget {
    const rows = this.tui.terminal.rows
    const width = this.tui.terminal.columns
    const cardActive = this.cardSlot.activeCard !== null
    let b = computeMutableBandBudget(rows, {
      cardActive,
      desiredCardRows: 8,
    })
    if (b.mode === 'normal') {
      b = computeMutableBandBudget(rows, {
        cardActive: false,
        editorOccupiedRows: this.estimateEditorOccupiedRows(b, width),
      })
    }
    this.lastBudget = b

    this.toolBox.setMaxRows(b.toolBoxMaxRows)
    this.statusBar.setMaxRows(b.statusBarRows)
    this.cardSlot.setBandHidden(b.mode === 'tiny')
    const activeCard = this.cardSlot.activeCard as (typeof this.cardSlot.activeCard & { setMaxRows?: (r: number) => void }) | null
    activeCard?.setMaxRows?.(b.cardMaxRows)

    const autoReserve = this.editor.isShowingAutocomplete() && b.autocompleteMaxRows > 0
      ? b.autocompleteMaxRows
      : 0
    const edBodyCap = b.mode === 'normal'
      ? Math.max(1, Math.min(b.editorMaxRows, b.editorOccupiedRows - autoReserve))
      : b.editorMaxRows
    this.editor.setRenderLimits({
      maxEditorRows: edBodyCap,
      maxAutocompleteRows: b.autocompleteMaxRows,
      maxTotalRows: b.editorOccupiedRows,
    })
    return b
  }

  private freezeActiveAssistantForOverlay(): void {
    this.activeAssistantMd = null
    this.activeAssistantSegmentText = ''
  }

  private resetActiveStreamAttempt(): void {
    this.streamCoalescer.clear()
    for (let index = this.deferredMainOps.length - 1; index >= 0; index -= 1) {
      if (this.deferredMainOps[index]?.kind === 'assistant-delta') this.deferredMainOps.splice(index, 1)
    }
    for (const block of this.uncommittedAssistantBlocks.splice(0)) {
      this.transcript.removeAssistantMarkdown(block)
    }
    this.activeAssistantMd = null
    this.activeAssistantSegmentText = ''
    if (this.activeHistoryAssistant !== null) {
      const index = this.sessionHistory.indexOf(this.activeHistoryAssistant)
      if (index !== -1) this.sessionHistory.splice(index, 1)
    }
    this.activeHistoryAssistant = null
    this.assistantTurnText = this.assistantSegmentBaseText
    this.toolBox.discardUnstartedToolDeltas()
    const committedBlocks = this.processStore.discardCurrentAttemptSegment()
    if (committedBlocks.length > 0) this.dispatchProcessBlocks(committedBlocks)
    this.sawProcessActivityInTurn = this.processStore.turns.some((turn) =>
      turn.steps.some((step) => step.kind === 'thinking' || step.kind === 'tool'),
    )
    this.syncProcessDetailsHint()
  }

  private flushPendingAssistantStream(): void {
    this.streamCoalescer.flushNow()
  }

  private applyAssistantDeltaText(text: string): void {
    if (text.length === 0) return
    this.activeAssistantSegmentText += text
    if (!this.activeAssistantMd) {
      this.activeAssistantMd = this.transcript.appendAssistantMarkdown('')
      this.uncommittedAssistantBlocks.push(this.activeAssistantMd)
    }
    this.activeAssistantMd.setText(this.activeAssistantSegmentText)
  }

  private finishAssistantSegment(): void {
    this.flushPendingAssistantStream()
    this.dispatchMainOp({ kind: 'close-assistant' })
    this.uncommittedAssistantBlocks.length = 0
    this.assistantSegmentBaseText = ''
    this.assistantTurnText = ''
    this.activeHistoryAssistant = null
  }

  private flushPendingProcessBlocks(blocks?: readonly ProcessBlock[]): void {
    this.flushPendingAssistantStream()
    if (blocks !== undefined) {
      this.dispatchProcessBlocks(blocks)
      return
    }
    this.dispatchProcessBlocks(this.processStore.flushPhase())
  }

  private dispatchProcessBlocks(blocks: readonly ProcessBlock[]): void {
    for (const block of blocks) this.dispatchMainOp({ kind: 'process', block })
  }

  private dispatchMainOp(op: DeferredMainOp): void {
    if (op.kind === 'assistant-delta') {
      if (this.splitActive || this.inspectorActive || this.aboutActive) {
        this.deferredMainOps.push(op)
        return
      }
      this.streamCoalescer.push(op.text)
      return
    }
    this.flushPendingAssistantStream()
    if (this.splitActive || this.inspectorActive || this.aboutActive) {
      this.deferredMainOps.push(op)
      return
    }
    this.applyMainOp(op)
  }

  private applyMainOp(op: DeferredMainOp): void {
    if (op.kind !== 'assistant-delta') {
      this.activeAssistantMd = null
      this.activeAssistantSegmentText = ''
    }
    switch (op.kind) {
      case 'process':
        this.appendProcessBlock(op.block)
        break
      case 'assistant-delta':
        this.applyAssistantDeltaText(op.text)
        break
      case 'close-assistant':
        this.activeAssistantMd = null
        this.activeAssistantSegmentText = ''
        break
      case 'user':
        this.transcript.appendUserMessage(op.text, op.images ?? [])
        break
      case 'notice':
        this.transcript.appendNotice(op.text)
        break
      case 'error':
        this.transcript.appendError(op.text)
        break
      case 'divider':
        this.transcript.appendDivider(op.label)
        break
      case 'card':
        this.editor.disableSubmit = true
        this.statusBar.setHint(op.hint)
        this.cardSlot.mount(op.card)
        break

      default: {
        const _exhaustive: never = op
        void _exhaustive
        break
      }
    }
  }

  private appendProcessBlock(block: ProcessBlock): void {
    if (block.kind === 'phase') {
      this.transcript.appendPhaseSummary(block)
      return
    }
    if (block.kind === 'thinking') {
      this.transcript.appendThinkingFolded(block.durationMs)
      return
    }
    if (block.kind === 'explore') {
      this.transcript.appendExploreGroup(block)
      return
    }
    if (block.kind === 'edited') {
      this.transcript.appendEditedSummary(block.tool.diffs ?? [])
      return
    }
    this.transcript.appendToolSummary(
      formatToolSummary(block.tool),
      block.tool.finished !== false && block.tool.ok,
      block.tool.diffs,
    )
  }

  private replayDeferredMainOps(): void {
    if (this.deferredMainOps.length === 0) return
    const ops = this.deferredMainOps.splice(0)
    for (const op of ops) this.applyMainOp(op)
  }

  private dropDeferredCardOps(): void {
    for (let index = this.deferredMainOps.length - 1; index >= 0; index -= 1) {
      if (this.deferredMainOps[index]?.kind === 'card') this.deferredMainOps.splice(index, 1)
    }
  }

  private scheduleRender(): void {
    if (this.disposed || this.splitActive || this.inspectorActive || this.aboutActive) return
    this.applyBudget()
    this.tui.requestRender()
  }
}
