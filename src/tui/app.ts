import { randomUUID } from 'node:crypto'
import {
  Container,
  isKeyRelease,
  matchesKey,
  ProcessTerminal,
  ScrollView,
  VStack,
  visibleWidth,
  type Component,
  type Markdown,
  type OverlayBounds,
  type Terminal,
} from '@earendil-works/pi-tui'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import { clampModelEffort, resolveModelDefaultEffort } from '../protocol/model-effort.js'
import { listBuiltinModes } from '../protocol/mode-metadata.js'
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
  type ModelEffortPreviewMap,
  type ModelEffortPreviewTarget,
  type QuoteReference,
  type ReasoningEffortOption,
  type RuntimeInitResult,
  type SessionCreateResult,
  type SessionResumeResult,
  type SkillCatalogEntry,
  type StatusSnapshot,
  type TurnMetrics,
} from '../protocol/types.js'
import { DshAltScreenTui } from './alt-screen-tui.js'
import { BannerHeader } from './banner.js'
import { DshAutocompleteProvider, DshEditor } from './autocomplete.js'
import {
  readSystemClipboard,
  writeSystemClipboard,
  type HistoryMessage,
} from './clipboard.js'
import { stripShellContextBlocks } from '../protocol/shell-context.js'
import {
  isQuoteTriggerKey,
  isShellCommandDraft,
  normalizeCapsLockedCtrl,
  parseUserInput,
  type BuiltinName,
} from './input-parser.js'
import {
  getShellCopy,
  type ShellCommandRecord,
} from './local-shell.js'
import { appendImageMapBlock } from '../protocol/image-refs.js'
import { parsePromptMapBlocks } from '../protocol/prompt-maps.js'
import { appendQuoteMapBlock } from '../protocol/quote-refs.js'
import {
  AboutScreenController,
  createAboutAuthAdapter,
  detectAppearanceFromEnv,
  mapAccountStatusToAboutPhase,
} from './about-screen.js'
import {
  TerminalProtocolReporter,
  TERMINAL_STATUS_APP,
} from './terminal-protocols.js'
import {
  TurnProcessStore,
  type ProcessTurnEndReason,
  type SubagentActivityRecord,
} from './process-store.js'
import { getQuoteCopy } from './quote-copy.js'
import { QuoteDraftController } from './controllers/quote-controller.js'
import { ImageDraftController } from './controllers/image-controller.js'
import { ACTIVE_STEER_STATES, SteerTracker, type SteerRecord } from './controllers/steer-tracker.js'
import { LocalShellController } from './controllers/local-shell-controller.js'
import {
  DrawerController,
  drawerWidthFor,
  isSidebarCloseKey,
  isSidebarOpenKey,
  type SidebarTab,
} from './sidebar.js'
import {
  computeMutableBandBudget,
  renderScrollToEndIndicator,
  splitTurnProcessSteps,
  TranscriptContainer,
  TurnProcessBlock,
  LiveActivityBar,
  type MutableBandBudget,
} from './renderers.js'
import { StreamCoalescer } from './stream-coalescer.js'
import { HintBar, McpStatusView, StatusBar } from './status-bar.js'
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
import {
  editorTheme,
  inferAppearanceFromBackground,
  type AppAppearance,
  type TerminalSurfaceColors,
} from './theme.js'
import { createTuiCopy, resolveBuiltinModeDisplay, type TuiCopy } from './tui-copy.js'
import { resumeSessionWithReclaim } from '../cli/session-lock.js'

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
  dshHome?: string
  presetFiles?: string[]
  readClipboard?: () => string
  writeClipboard?: (text: string) => boolean
  startupNotices?: readonly string[]
  /** Environment for local `!` shell commands; defaults to process.env. */
  shellEnv?: NodeJS.ProcessEnv
  /** Environment for terminal protocols (OSC 7501/7577); defaults to shellEnv ?? process.env. */
  env?: NodeJS.ProcessEnv
  /** Shell binary override for local `!` commands; defaults to $SHELL or /bin/sh. */
  shell?: string
  /** Timeout override for local `!` commands in milliseconds. */
  shellTimeoutMs?: number
}

interface FollowUpItem {
  text: string
  modelText: string
  images: ImageReference[]
  displayImages: ImageReference[]
  quotes: QuoteReference[]
}

type DeferredMainOp =
  | { kind: 'process-row'; view: Component }
  | { kind: 'process-remove'; view: Component }
  | { kind: 'process-collapse'; views: readonly Component[]; replacement: Component }
  | { kind: 'assistant-delta'; text: string; segmentId?: number }
  | { kind: 'close-assistant' }
  | { kind: 'user'; text: string; images?: ImageReference[]; quotes?: QuoteReference[]; steer?: SteerRecord }
  | { kind: 'notice'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'divider'; label: string }
  | { kind: 'view'; view: Component }
  | { kind: 'card'; card: ApprovalCard | QuestionCard; hint: string }

const DOUBLE_CTRL_C_MS = 1500
const INSERT_CHORD_TIMEOUT_MS = 1500

export class DshTuiApp {
  readonly tui: DshAltScreenTui
  readonly editor: DshEditor
  readonly transcript: TranscriptContainer
  readonly scrollView: ScrollView
  readonly bottomDock: Container
  readonly toolBox: LiveActivityBar
  readonly hintBar: HintBar
  readonly statusBar: StatusBar

  private readonly engine: ClientEngine
  private readonly initResult: RuntimeInitResult
  private readonly options: DshTuiAppOptions
  private readonly dshHome: string | undefined
  private readonly processStore = new TurnProcessStore()
  private activeTurnProcessBlock: TurnProcessBlock | null = null
  private readonly activeTurnAssistantBlocks: Markdown[] = []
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
  private activeAssistantMd: Markdown | null = null
  private activeAssistantSegmentText = ''
  private readonly uncommittedAssistantBlocks: Markdown[] = []
  private assistantSegmentBaseText = ''
  private assistantTurnText = ''
  private pendingPlanTarget: boolean | null = null
  private lastCtrlCAt = 0
  private insertChordArmedAt: number | null = null
  private hintTimer: ReturnType<typeof setTimeout> | null = null
  private spinnerTimer: ReturnType<typeof setInterval> | null = null
  private lastBudget: MutableBandBudget
  private lastModelEfforts: { provider: string; model: string; efforts: ReasoningEffortOption[] } | null = null
  private readonly followUpQueue: FollowUpItem[] = []
  private activeOverlay: SelectOverlayController | null = null
  private readonly sessionHistory: HistoryMessage[] = []
  private nextAssistantSegmentId = 1
  private activeAssistantSegmentId = 1
  private readonly activeTurnQuoteIndexes = new Set<number>()
  private activeHistoryAssistant: HistoryMessage | null = null
  private readonly drawer: DrawerController
  private readonly terminalProtocols: TerminalProtocolReporter
  private drawerActive = false
  private appearance: AppAppearance = 'dark'
  private surfaceColors: TerminalSurfaceColors | undefined
  private readonly unsubscribeColorScheme: () => void
  private aboutView: AboutScreenController | null = null
  private aboutActive = false
  private readonly locale: UiLocale
  private readonly shellEnv: NodeJS.ProcessEnv
  private readonly imageController: ImageDraftController
  private readonly quoteController: QuoteDraftController
  private readonly steerTracker: SteerTracker
  private readonly localShell: LocalShellController
  private sessionSwitching = false
  private sessionEpoch = 0
  private overlayRequestSeq = 0
  private readonly t: TuiCopy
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
    this.dshHome = options.dshHome
    this.locale = options.locale ?? detectTerminalLocale()
    this.t = createTuiCopy(this.locale)
    this.shellEnv = options.shellEnv ?? process.env
    this.currentSessionId = initialSession.sessionId
    this.currentStatus = { ...initialSession.status }
    this.skillsCatalog = (initialSession.skills ?? initResult.skills).map((s) => ({ ...s }))
    this.mcpServers = initResult.mcpServers.map((s) => ({ ...s }))

    const terminal = options.terminal ?? new ProcessTerminal()
    this.tui = new DshAltScreenTui(terminal, undefined, undefined, {
      mouse: true,
      wheelScrollLines: 'auto',
      copyOnSelect: true,
      scrollToEndIndicator: () => renderScrollToEndIndicator(this.locale),
      onBeforeRender: () => this.handleBeforeRender(),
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
    this.terminalProtocols = new TerminalProtocolReporter({
      write: (seq) => this.tui.terminal.write(seq),
      app: TERMINAL_STATUS_APP,
      env: options.env ?? options.shellEnv ?? process.env,
    })
    this.unsubscribeColorScheme = this.tui.onTerminalColorSchemeChange((scheme) => {
      this.surfaceColors = undefined
      this.drawer.setSurfaceColors(undefined)
      this.transcript.setSurfaceTheme(scheme, undefined)
      this.applyTerminalAppearance(scheme)
      this.probeTerminalAppearance()
    })
    this.appearance = detectAppearanceFromEnv() ?? 'dark'
    this.drawer = new DrawerController(this.tui, {
      getTurns: () => this.processStore.turns,
      isRunning: () => this.runningState,
      getRows: () => this.tui.terminal.rows,
      getCols: () => this.tui.terminal.columns,
      requestRender: () => this.tui.requestRender(),
      appearance: this.appearance,
      locale: this.locale,
      onClosed: () => this.handleDrawerClosed(),
      onSubagentPrompt: (record, text) => this.sendSubagentPrompt(record, text),
      onSubagentInterrupt: (record) => this.interruptSubagent(record),
      getStatus: () => this.currentStatus,
      getSessionId: () => this.currentSessionId,
      getMcpServers: () => this.mcpServers,
      getSkills: () => this.skillsCatalog,
      getHomeDir: () => options.homeDir,
      onRefreshStatus: () => this.refreshSidebarStatus(),
      onReconnectMcp: (serverName) => this.reconnectSidebarMcp(serverName),
    })
    this.transcript = new TranscriptContainer(this.locale, this.appearance, this.surfaceColors)
    this.streamCoalescer = new StreamCoalescer((chunk) => {
      if (this.disposed) return
      this.applyAssistantDeltaText(chunk)
      this.scheduleRender()
    }, 40)
    this.toolBox = new LiveActivityBar()
    const getRightInset = (): number => this.currentDrawerInset()
    this.hintBar = new HintBar({ getRightInset })
    this.statusBar = new StatusBar(this.currentStatus, {
      getRightInset,
      ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    })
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

    this.imageController = new ImageDraftController({
      locale: this.locale,
      initResult: this.initResult,
      getStatus: () => this.currentStatus,
      getHomeDir: () => options.homeDir,
      getTranscript: () => this.transcript,
      getEditorText: () => this.editor.getText(),
      hasQuoteContent: () => this.transcript.hasQuoteBlocks() || this.quoteController.hasCatalogQuotes(),
      appendNotice: (text) => this.transcript.appendNotice(text),
      setHint: (text) => this.hintBar.setHint(text),
      refreshQuoteOriginals: () => this.quoteController.refreshDraftQuoteOriginalsView(),
      scheduleRender: () => this.scheduleRender(),
    })
    this.quoteController = new QuoteDraftController({
      locale: this.locale,
      activeTurnQuoteIndexes: this.activeTurnQuoteIndexes,
      getEditorText: () => this.editor.getText(),
      applyQuoteDraftEdit: (text, line, col) => {
        this.editor.setText(text)
        this.editor.setCursorPosition(line, col)
        this.tui.setFocus(this.editor)
      },
      getSessionHistory: () => this.sessionHistory,
      readClipboard: () => this.readClipboard(),
      readSelectionText: () => this.tui.readActiveSelectionText(),
      resetTextSelection: () => this.tui.resetTextSelection(),
      findQuoteLine: (text) => {
        const width = Math.max(1, Math.floor(this.scrollView.getContentWidth(this.tui.terminal.columns)) || 1)
        return this.transcript.findQuoteLine(text, width)
      },
      appendStaticLines: (lines) => this.transcript.appendStaticLines(lines),
      removeTranscriptView: (view) => this.transcript.removeLogical(view),
      isImagePathsExpanded: () => this.imageController.isImagePathsExpanded,
      isEditorFocused: () => this.tui.getFocusedComponent() === this.editor,
      focusEditor: () => this.tui.setFocus(this.editor),
      canInsertQuote: () => !this.disposed && !this.drawerActive && !this.aboutActive && !this.hasActiveCard(),
      prepareQuoteInsertion: () => this.prepareQuoteInsertion(),
      getHint: () => this.hintBar.getHint(),
      setHint: (text) => this.hintBar.setHint(text),
      scheduleRender: () => this.scheduleRender(),
    })
    this.steerTracker = new SteerTracker({
      locale: this.locale,
      getSessionHistory: () => this.sessionHistory,
      setHint: (text) => this.hintBar.setHint(text),
      scheduleRender: () => this.scheduleRender(),
    })
    this.localShell = new LocalShellController({
      locale: this.locale,
      shellEnv: this.shellEnv,
      ...(options.shell !== undefined ? { shell: options.shell } : {}),
      ...(options.shellTimeoutMs !== undefined ? { shellTimeoutMs: options.shellTimeoutMs } : {}),
      getCwd: () => this.currentStatus.cwd,
      isSessionSwitching: () => this.sessionSwitching,
      isDisconnected: () => this.disconnecting,
      isDisposed: () => this.disposed,
      isAboutActive: () => this.aboutActive,
      hasActiveCard: () => this.hasActiveCard(),
      getRows: () => this.tui.terminal.rows,
      showViewerOverlay: (viewer) =>
        this.tui.showOverlay(viewer, {
          anchor: 'top-left',
          width: '100%',
          margin: 0,
        }),
      setFocusToRestoreTarget: () => this.tui.setFocus(this.focusRestoreTarget()),
      closeActiveOverlay: () => {
        if (!this.activeOverlay) return
        const overlay = this.activeOverlay
        this.activeOverlay = null
        overlay.close()
      },
      closeDrawerIfOpen: () => {
        if (this.drawerActive) this.drawer.close()
      },
      flushPendingAssistantStream: () => this.flushPendingAssistantStream(),
      closeAutocomplete: () => this.editor.closeAutocomplete(),
      appendTranscriptView: (view) => this.dispatchMainOp({ kind: 'view', view }),
      appendTranscriptNotice: (text) => {
        this.flushPendingAssistantStream()
        this.transcript.appendNotice(text)
        this.scheduleRender()
      },
      addEditorHistory: (text) => this.editor.addToHistory(text),
      setHint: (text) => this.hintBar.setHint(text),
      scheduleRender: () => this.scheduleRender(),
      requestViewerRender: () => this.tui.requestRender(),
    })

    if ('history' in initialSession) {
      this.appendResumeHistory(initialSession.history)
    }

    this.editor = new DshEditor(this.tui, editorTheme, {
      paddingX: 1,
      appearance: this.appearance,
      locale: this.locale,
      rewriteImagePaths: (text) => this.imageController.rewriteLiveImagePaths(text),
      getQuoteText: (index) => this.quoteController.getQuoteText(index),
    })
    this.cardSlot = new InlineCardSlot(this.tui, () => this.focusRestoreTarget())
    this.autocompleteProvider = new DshAutocompleteProvider({
      cwd: this.currentStatus.cwd,
      skills: this.skillsCatalog,
      locale: this.locale,
      ...(options.presetFiles ? { presetFiles: options.presetFiles } : {}),
    })
    this.editor.setAutocompleteProvider(this.autocompleteProvider)
    this.editor.onChange = (text) => {
      this.handleDraftTextChange(text)
      this.syncBudgetBeforeRender()
    }
    this.editor.onHistoryNavigate = (text, browsing, wasBrowsing) => {
      this.quoteController.handleHistoryQuoteNavigate(text, browsing, wasBrowsing)
    }
    this.editor.onBeforeRender = () => {
      this.syncBudgetBeforeRender()
    }
    this.bottomDock = new Container()
    this.bottomDock.addChild(this.cardSlot)
    this.bottomDock.addChild(this.toolBox)
    this.bottomDock.addChild(this.hintBar)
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
    this.unsubscribeInput = this.tui.addInputListener((data) => {
      const normalized = normalizeCapsLockedCtrl(data)
      const result = this.handleKeyPriority(normalized)
      if (result?.consume) return result
      return normalized === data ? undefined : { data: normalized }
    })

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

  private get activeShell(): LocalShellController['activeShell'] {
    return this.localShell.activeShell
  }

  private get pendingShellContext(): readonly ShellCommandRecord[] {
    return this.localShell.pendingShellContext
  }

  private get droppedShellContextCount(): number {
    return this.localShell.droppedShellContextCount
  }

  private get steerRecordsByMessageId(): SteerTracker['recordsByMessageId'] {
    return this.steerTracker.recordsByMessageId
  }

  private pushPendingShellContext(record: ShellCommandRecord): void {
    this.localShell.pushPendingShellContext(record)
  }

  get isSidebarOpen(): boolean {
    return this.drawerActive
  }

  get isDrawerFocused(): boolean {
    return this.drawerActive && this.drawer.isFocused()
  }

  get isDrawerZoomed(): boolean {
    return this.drawerActive && this.drawer.isZoomed
  }

  get isAboutOpen(): boolean {
    return this.aboutActive
  }

  getBudget(): MutableBandBudget {
    return this.lastBudget
  }

  private currentDrawerInset(): number {
    if (!this.drawerActive || this.drawer.isZoomed) return 0
    return drawerWidthFor(this.tui.terminal.columns)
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
    this.terminalProtocols.reportStatus({ state: 'idle' })
    this.terminalProtocols.reportResume(this.currentSessionId, this.currentStatus.cwd)
    this.tui.setTerminalColorSchemeNotifications(true)
    this.probeTerminalAppearance()
    this.tui.setFocus(this.editor)
    this.spinnerTimer = setInterval(() => {
      if (!this.runningState || this.aboutActive) return
      this.toolBox.advanceTick()
      this.tui.requestRender()
    }, 80)
    this.spinnerTimer.unref()
    this.tui.requestRender()
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.sessionEpoch += 1
    this.overlayRequestSeq += 1
    this.insertChordArmedAt = null
    if (this.hintTimer) clearTimeout(this.hintTimer)
    if (this.spinnerTimer) clearInterval(this.spinnerTimer)
    this.streamCoalescer.dispose()
    this.unsubscribeInput()
    this.unsubscribeEvent()
    this.unsubscribeDisconnect()
    this.unsubscribeColorScheme()
    this.activeOverlay?.close()
    this.activeOverlay = null
    const activeShell = this.localShell.detachActiveShellForExit()
    const hadSubscreen = this.aboutActive || this.aboutView !== null
    const aboutView = this.aboutView
    this.aboutView = null
    this.aboutActive = false
    this.drawerActive = false
    this.drawer.dispose()
    aboutView?.dispose()
    this.terminalProtocols.clearStatus()
    this.terminalProtocols.clearResume()
    if (hadSubscreen) {
      this.tui.forceExitAltScreen()
    } else {
      this.tui.stop({ preserveScreen: true })
    }
    this.deferredMainOps.length = 0
    if (activeShell) {
      // Exit path: skip the graceful TERM window so SIGTERM-ignoring groups cannot linger.
      activeShell.kill()
      await new Promise<void>((resolve) => {
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(finish, 1000)
        void activeShell.promise.then(finish)
      })
    }
  }

  async exitGracefully(): Promise<void> {
    if (this.exited) return
    this.exited = true
    await this.dispose()
    await this.options.onRequestExit?.()
  }

  private resetTurnProcessViews(): void {
    this.activeTurnProcessBlock = null
    this.activeTurnAssistantBlocks.length = 0
  }

  private resetSessionRuntimeState(): void {
    this.followUpQueue.length = 0
    this.sessionHistory.length = 0
    this.lastFinishedTurnId = null
    this.pendingPlanTarget = null
    this.pendingTurnUserText = null
    this.turnId = null
    this.streamCoalescer.clear()
    this.activeAssistantMd = null
    this.activeAssistantSegmentText = ''
    this.uncommittedAssistantBlocks.length = 0
    this.assistantSegmentBaseText = ''
    this.assistantTurnText = ''
    this.activeHistoryAssistant = null
    this.activeAssistantSegmentId = ++this.nextAssistantSegmentId
    this.processStore.clear()
    this.resetTurnProcessViews()
    this.activeTurnQuoteIndexes.clear()
    this.imageController.resetForSession()
    this.quoteController.resetForSession()
    this.steerTracker.resetForSession()
    this.localShell.resetForSession()
    this.toolBox.setRunning(false)
    this.toolBox.clear()
    this.editor.setText('')
    this.hintBar.setHint(null)
    this.statusBar.setStatus(this.currentStatus)
    this.closeCardAndRestoreFocus()
    this.tui.setFocus(this.editor)
  }

  private ensureActiveTurnProcessBlock(): TurnProcessBlock | null {
    if (this.activeTurnProcessBlock !== null) return this.activeTurnProcessBlock
    const turn = this.processStore.turns[this.processStore.turns.length - 1]
    if (turn === undefined) return null
    const block = new TurnProcessBlock(turn, this.locale, {
      live: true,
      expanded: true,
      onToggle: () => this.tui.requestRender(),
      getLiveThinking: () => this.processStore.getActiveThinking(turn.turnId),
    })
    this.activeTurnProcessBlock = block
    this.dispatchMainOp({ kind: 'process-row', view: block })
    return block
  }

  /**
   * When new thinking or tool activity starts after an assistant text segment,
   * that prior segment is confirmed as intermediate commentary: remove its standalone
   * block from the main stream so it folds cleanly into the TurnProcessBlock rail.
   */
  private demoteIntermediateAssistantBlocks(): void {
    if (this.activeAssistantMd !== null || this.activeAssistantSegmentText !== '') {
      this.finishAssistantSegment()
    }
    if (this.activeTurnAssistantBlocks.length > 0) {
      for (const block of this.activeTurnAssistantBlocks.splice(0)) {
        this.dispatchMainOp({ kind: 'process-remove', view: block })
      }
    }
    if (this.activeTurnProcessBlock !== null) {
      this.activeTurnProcessBlock.setExcludeTrailingAssistant(false)
      this.activeTurnProcessBlock.markDirty()
    }
  }

  private collapseCurrentTurnProcess(): void {
    const block = this.activeTurnProcessBlock
    this.activeTurnProcessBlock = null
    this.activeTurnAssistantBlocks.length = 0
    if (block === null) return
    const turn = this.processStore.turns[this.processStore.turns.length - 1]
    if (turn === undefined) {
      this.dispatchMainOp({ kind: 'process-remove', view: block })
      return
    }
    const { processSteps } = splitTurnProcessSteps(turn, { live: false })
    if (processSteps.length === 0 && (turn.notices?.length ?? 0) === 0) {
      this.dispatchMainOp({ kind: 'process-remove', view: block })
      return
    }
    block.setLive(false)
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
        this.activeAssistantSegmentId = ++this.nextAssistantSegmentId
        this.processStore.startTurn(event.turnId, userText)
        this.resetTurnProcessViews()
        this.toolBox.setRunning(true)
        this.hintBar.setHint(null)
        this.terminalProtocols.reportStatus({
          state: 'working',
          ...(userText.trim().length > 0 ? { msg: userText } : {}),
        })
        this.scheduleRender()
        break
      }

      case 'text.delta': {
        if (event.turnId !== this.turnId && this.turnId !== null) break
        if (event.channel === 'thinking') {
          if (this.activeAssistantMd !== null || this.activeTurnAssistantBlocks.length > 0) {
            this.demoteIntermediateAssistantBlocks()
          }
          this.processStore.appendThinkingDelta(event.text)
          this.ensureActiveTurnProcessBlock()?.markDirty()
          this.toolBox.thinkingDelta(event.text)
          this.scheduleRender()
        } else {
          if (!this.activeHistoryAssistant) {
            this.assistantSegmentBaseText = this.assistantTurnText
            const entry: HistoryMessage = { role: 'assistant', text: '' }
            this.sessionHistory.push(entry)
            this.activeHistoryAssistant = entry
          }
          this.assistantTurnText += event.text
          this.activeHistoryAssistant.text = this.assistantTurnText
          this.processStore.appendAssistantDelta(event.text)
          if (this.activeTurnProcessBlock !== null) {
            this.activeTurnProcessBlock.setExcludeTrailingAssistant(true)
            this.activeTurnProcessBlock.markDirty()
          }
          this.toolBox.assistantDelta(event.text)
          this.dispatchMainOp({ kind: 'assistant-delta', text: event.text })
        }
        break
      }

      case 'turn.step-started': {
        if (event.turnId !== this.turnId) break
        this.finishAssistantSegment()
        this.processStore.markStepBoundary()
        this.activeTurnProcessBlock?.markDirty()
        this.scheduleRender()
        break
      }

      case 'turn.stream-reset': {
        if (this.turnId === null || event.turnId !== this.turnId) break
        this.resetActiveStreamAttempt()
        this.scheduleRender()
        break
      }

      case 'steer.received': {
        this.steerTracker.applyLifecycle(event.messageId, 'received')
        break
      }

      case 'steer.requeued': {
        this.steerTracker.applyLifecycle(event.messageId, 'requeued')
        break
      }

      case 'steer.claimed': {
        this.steerTracker.applyLifecycle(event.messageId, 'claimed')
        break
      }

      case 'steer.discarded': {
        this.steerTracker.applyLifecycle(event.messageId, 'discarded')
        break
      }

      case 'tool.call.delta': {
        this.processStore.recordToolDelta(event.callId, event.name, event.argumentsDelta)
        this.toolBox.toolCallDelta(event.callId, event.name, event.argumentsDelta)
        this.scheduleRender()
        break
      }

      case 'tool.started': {
        this.demoteIntermediateAssistantBlocks()
        this.toolBox.toolStarted(event.callId, event.name, event.argumentsJson)
        this.processStore.recordToolStarted({
          callId: event.callId,
          name: event.name,
          argumentsJson: event.argumentsJson,
        })
        this.ensureActiveTurnProcessBlock()?.markDirty()
        this.scheduleRender()
        break
      }

      case 'tool.finished': {
        this.toolBox.toolFinished(event.callId)
        this.processStore.recordToolFinished({
          callId: event.callId,
          name: event.name,
          ok: event.ok,
          summary: event.summary,
          ...(event.diffs !== undefined ? { diffs: event.diffs } : {}),
          ...(event.error !== undefined ? { error: event.error } : {}),
        })
        this.ensureActiveTurnProcessBlock()?.markDirty()
        this.finishAssistantSegment()
        this.scheduleRender()
        break
      }

      case 'approval.requested': {
        this.flushPendingAssistantStream()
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
              if (this.runningState && !this.disposed) {
                this.terminalProtocols.reportStatus({ state: 'working' })
              }
              void this.engine
                .respondApproval({ requestId: event.requestId, outcome })
                .catch((err: unknown) => this.appendRpcFailure(err))
            },
          },
          { locale: this.locale },
        )
        const approvalSummary =
          event.displayReason?.trim() || event.reason?.trim() || event.toolName
        this.terminalProtocols.reportStatus({
          state: 'blocked',
          kind: 'permission',
          ...(approvalSummary ? { msg: approvalSummary } : {}),
        })
        this.dispatchMainOp({ kind: 'card', card, hint: this.t('app.approvalPendingHint') })
        this.scheduleRender()
        break
      }

      case 'question.requested': {
        this.flushPendingAssistantStream()
        const card = new QuestionCard(
          event.requestId,
          event.questions,
          {
            onSubmit: (answer) => {
              if (this.cardSlot.activeCard === card) this.closeCardAndRestoreFocus()
              if (this.runningState && !this.disposed) {
                this.terminalProtocols.reportStatus({ state: 'working' })
              }
              void this.engine
                .respondQuestion({ requestId: event.requestId, answer })
                .catch((err: unknown) => this.appendRpcFailure(err))
            },
            onCancel: () => {
              this.closeCardAndRestoreFocus()
              void this.requestCancelTurn()
            },
          },
          { locale: this.locale },
        )
        const firstQuestion = event.questions[0]?.question?.trim()
        this.terminalProtocols.reportStatus({
          state: 'blocked',
          kind: 'question',
          ...(firstQuestion ? { msg: firstQuestion } : {}),
        })
        this.dispatchMainOp({ kind: 'card', card, hint: this.t('app.questionPendingHint') })
        this.scheduleRender()
        break
      }

      case 'mcp.updated':
        this.mcpServers = event.servers.map((s) => ({ ...s }))
        this.drawer.markDirty()
        this.scheduleRender()
        break

      case 'status.updated':
        this.currentStatus = { ...event.status }
        if (!event.status.planPending) this.pendingPlanTarget = null
        this.statusBar.setStatus(this.currentStatus)
        this.drawer.markDirty()
        this.scheduleRender()
        break

      case 'turn.finished': {
        const finishKey = `${this.currentSessionId}:${event.turnId}`
        if (finishKey === this.lastFinishedTurnId) break
        this.lastFinishedTurnId = finishKey
        if (event.reason === 'cancelled') this.steerTracker.discardPending()
        this.settleLocalTurn(event.reason, event.metrics, event.error)
        this.hintBar.setHint(null)
        if (event.reason === 'cancelled') {
          this.dispatchMainOp({ kind: 'notice', text: this.t('app.turnCancelled') })
        } else if (event.reason === 'error') {
          this.dispatchMainOp({
            kind: 'error',
            text: this.t('app.turnError', { message: event.error ?? this.t('app.unknownError') }),
          })
        }
        this.applyBudget()
        this.scheduleRender()
        this.flushNextQueuedTurn()
        break
      }

      case 'account.updated':
        break

      case 'turn.notice': {
        const recorded = this.processStore.recordTurnNotice(event.turnId, event.text)
        if (recorded && this.turnId !== null && event.turnId === this.turnId) {
          this.ensureActiveTurnProcessBlock()?.markDirty()
        } else {
          this.dispatchMainOp({ kind: 'notice', text: event.text })
        }
        this.scheduleRender()
        break
      }

      case 'subagent.started': {
        this.processStore.recordSubagentStarted({
          agentSessionId: event.agentSessionId,
          ...(event.parentCallId === undefined ? {} : { parentCallId: event.parentCallId }),
          name: event.name,
          ...(event.label === undefined ? {} : { label: event.label }),
          depth: event.depth,
          mode: event.mode,
        })
        this.activeTurnProcessBlock?.markDirty()
        this.terminalProtocols.reportSubagent(event.agentSessionId, {
          state: 'working',
          title: event.label || event.name,
        })
        this.scheduleRender()
        break
      }

      case 'subagent.text': {
        this.processStore.recordSubagentText(event.agentSessionId, event.channel, event.text)
        this.activeTurnProcessBlock?.markDirty()
        this.scheduleRender()
        break
      }

      case 'subagent.tool.started': {
        this.processStore.recordSubagentToolStarted({
          agentSessionId: event.agentSessionId,
          callId: event.callId,
          name: event.name,
          argumentsJson: event.argumentsJson,
        })
        this.activeTurnProcessBlock?.markDirty()
        this.scheduleRender()
        break
      }

      case 'subagent.tool.finished': {
        this.processStore.recordSubagentToolFinished({
          agentSessionId: event.agentSessionId,
          callId: event.callId,
          name: event.name,
          ok: event.ok,
          summary: event.summary,
          ...(event.diffs !== undefined ? { diffs: event.diffs } : {}),
          ...(event.error !== undefined ? { error: event.error } : {}),
        })
        this.activeTurnProcessBlock?.markDirty()
        this.scheduleRender()
        break
      }

      case 'subagent.turn.started': {
        // A steer/queue follow-up restarts the child; the node must say running again.
        this.processStore.recordSubagentTurnStarted(event.agentSessionId)
        this.activeTurnProcessBlock?.markDirty()
        this.terminalProtocols.reportSubagent(event.agentSessionId, { state: 'working' })
        this.scheduleRender()
        break
      }

      case 'subagent.turn.finished':
        // Turn boundaries settle through subagent.finished, which maps the stop reason.
        break

      case 'subagent.finished': {
        this.processStore.recordSubagentFinished(event.agentSessionId, {
          ...(event.closingText === undefined ? {} : { closingText: event.closingText }),
          ...(event.stopReason === undefined ? {} : { stopReason: event.stopReason }),
        })
        this.activeTurnProcessBlock?.markDirty()
        this.terminalProtocols.reportSubagent(event.agentSessionId, {
          state: event.stopReason === 'error' ? 'error' : 'done',
          ...(event.closingText ? { msg: event.closingText } : {}),
        })
        this.scheduleRender()
        break
      }

      default: {
        const _exhaustive: never = event
        void _exhaustive
        break
      }
    }
    this.drawer.markDirty()
  }

  private handleDisconnect(info: DisconnectInfo): void {
    if (this.disposed || this.disconnecting) return
    this.disconnecting = true
    this.terminalProtocols.clearSubagents()
    this.terminalProtocols.reportStatus({
      state: 'error',
      ...(info.reason ? { msg: info.reason } : {}),
    })
    this.flushPendingAssistantStream()
    this.processStore.finishTurn('error')
    this.collapseCurrentTurnProcess()
    this.pendingTurnUserText = null
    this.runningState = false
    this.cancellingState = false
    this.activeTurnQuoteIndexes.clear()
    this.followUpQueue.length = 0
    this.localShell.clearPendingContext()
    this.steerTracker.discardPending()
    this.finishAssistantSegment()
    this.toolBox.setRunning(false)
    this.toolBox.clear()
    this.closeCardAndRestoreFocus()
    this.dropDeferredCardOps()
    if (this.activeOverlay) {
      const overlay = this.activeOverlay
      this.activeOverlay = null
      overlay.close()
    }
    this.hintBar.setHint(this.t('app.backendDisconnectedHint'))
    const codePart = info.code !== undefined && info.code !== null ? ` (exit=${info.code}${info.signal ? `, ${info.signal}` : ''})` : ''
    this.dispatchMainOp({
      kind: 'error',
      text: this.t('app.backendDisconnectedError', { reason: info.reason, code: codePart }),
    })
    if (info.logPath) {
      this.dispatchMainOp({ kind: 'notice', text: this.t('app.logPathNotice', { path: info.logPath }) })
    }
    this.drawer.markDirty()
    this.scheduleRender()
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
    this.dispatchMainOp({ kind: 'error', text: this.t('app.rpcFailed', { message }) })
    this.scheduleRender()
  }

  private handleKeyPriority(data: string): { consume?: boolean } | undefined {
    if (this.disposed) return { consume: true }
    if (isKeyRelease(data)) return undefined

    const insertShortcut = this.handleInsertShortcut(data)
    if (insertShortcut !== undefined) return insertShortcut

    if (matchesKey(data, 'ctrl+o') || data === '\x0f') {
      if (this.canUseNonModalShortcut()) {
        this.imageController.toggleImagePaths()
      }
      return { consume: true }
    }

    if (isQuoteTriggerKey(data)) {
      this.quoteController.insertQuoteFromSource()
      return { consume: true }
    }

    if (isSidebarOpenKey(data)) {
      this.openSidebar()
      return { consume: true }
    }

    if (isSidebarCloseKey(data)) {
      if (this.drawerActive && !this.activeOverlay) {
        this.drawer.close()
        return { consume: true }
      }
      return undefined
    }

    if (data === '\x10' || matchesKey(data, 'ctrl+p')) {
      this.quoteController.insertQuoteFromHistorySnippet(1)
      return { consume: true }
    }
    if (data === '\x0e' || matchesKey(data, 'ctrl+n')) {
      this.quoteController.insertQuoteFromHistorySnippet(-1)
      return { consume: true }
    }

    if (matchesKey(data, 'shift+tab')) {
      if (this.canUseNonModalShortcut()) {
        void this.cyclePermissionPreset()
      }
      return { consume: true }
    }

    if (matchesKey(data, 'escape')) {
      if (this.localShell.hasViewer) {
        this.localShell.closeViewer()
        return { consume: true }
      }
      if (this.activeOverlay) {
        const overlay = this.activeOverlay
        this.activeOverlay = null
        overlay.close()
        this.scheduleRender()
        return { consume: true }
      }
      if (this.drawerActive && this.drawer.isFocused()) {
        if (!this.drawer.panelCapturesEscape()) {
          this.drawer.close()
          return { consume: true }
        }
        // A subagent modal (prompt editor / interrupt confirm) owns this Escape;
        // let the focused panel cancel it and keep the drawer open.
        return undefined
      }
      if (!this.drawerActive && this.tui.hasOverlay()) {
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
      if (this.localShell.cancelActiveShellCommand()) {
        return { consume: true }
      }
      if (this.editor.isShellInputMode()) {
        this.editor.setText('')
        this.scheduleRender()
        return { consume: true }
      }
      if (this.runningState) {
        void this.requestCancelTurn()
      }
      return { consume: true }
    }

    if (matchesKey(data, 'ctrl+c')) {
      if (this.activeShell && !this.hasActiveCard() && this.localShell.cancelActiveShellCommand()) {
        this.lastCtrlCAt = 0
        return { consume: true }
      }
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
      this.hintBar.setHint(this.t('app.ctrlCAgainHint'))
      if (this.hintTimer) clearTimeout(this.hintTimer)
      this.hintTimer = setTimeout(() => {
        this.hintBar.setHint(null)
        this.scheduleRender()
      }, DOUBLE_CTRL_C_MS)
      this.hintTimer.unref()
      this.scheduleRender()
      return { consume: true }
    }

    return undefined
  }

  private canUseNonModalShortcut(): boolean {
    return (
      !this.disposed &&
      !this.aboutActive &&
      this.activeOverlay === null &&
      !this.localShell.hasViewer &&
      !this.drawerActive &&
      !this.hasActiveCard()
    )
  }

  private canUseInsertShortcut(): boolean {
    return (
      !this.disposed &&
      !this.drawerActive &&
      !this.aboutActive &&
      this.activeOverlay === null &&
      !this.tui.hasOverlay() &&
      !this.hasActiveCard() &&
      this.tui.getFocusedComponent() === this.editor &&
      !this.editor.isShowingAutocomplete()
    )
  }

  private handleInsertShortcut(data: string): { consume?: boolean } | undefined {
    const armedAt = this.insertChordArmedAt
    if (armedAt !== null) {
      this.insertChordArmedAt = null
      if (
        Date.now() - armedAt <= INSERT_CHORD_TIMEOUT_MS &&
        matchesKey(data, 'ctrl+s') &&
        this.canUseInsertShortcut()
      ) {
        this.submitWithInsertShortcut()
        return { consume: true }
      }
    }

    if (!this.canUseInsertShortcut()) return undefined

    if (matchesKey(data, 'ctrl+enter')) {
      this.submitWithInsertShortcut()
      return { consume: true }
    }

    if (data === '\x13' || matchesKey(data, 'ctrl+s')) {
      this.submitWithInsertShortcut()
      return { consume: true }
    }

    if (data === '\x18' || matchesKey(data, 'ctrl+x')) {
      this.insertChordArmedAt = Date.now()
      return { consume: true }
    }

    return undefined
  }

  private submitWithInsertShortcut(): void {
    const raw = this.editor.getText()
    if (!raw.trim()) return
    void this.handleSubmittedInput(raw, 'insert')
  }

  private async requestCancelTurn(): Promise<void> {
    if (this.cancellingState || !this.runningState) return
    this.cancellingState = true
    this.scheduleRender()
    try {
      const res = await this.engine.cancelTurn({ sessionId: this.currentSessionId })
      if (this.disposed) return
      if (!res.cancelled && this.runningState) {
        this.settleLocalTurn('cancelled')
        this.hintBar.setHint(null)
        this.scheduleRender()
        this.flushNextQueuedTurn()
      }
    } catch (err) {
      if (this.disposed) return
      this.cancellingState = false
      this.appendRpcFailure(err)
    }
  }

  /** Deliver one user message from the drawer to a descendant subagent's inbox. */
  private async sendSubagentPrompt(record: SubagentActivityRecord, text: string): Promise<void> {
    try {
      await this.engine.agentSend({
        sessionId: this.currentSessionId,
        agentSessionId: record.agentSessionId,
        text,
        delivery: 'steer',
      })
    } catch (err) {
      this.appendRpcFailure(err)
      throw err
    }
  }

  /** Ask one descendant subagent to stop its current execution. */
  private async interruptSubagent(record: SubagentActivityRecord): Promise<void> {
    try {
      await this.engine.agentInterrupt({
        sessionId: this.currentSessionId,
        agentSessionId: record.agentSessionId,
      })
    } catch (err) {
      this.appendRpcFailure(err)
      throw err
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

  private handleDraftTextChange(text: string): void {
    this.quoteController.handleDraftTextChanged(text)
  }

  private prepareQuoteInsertion(): void {
    this.localShell.closeViewer()
    if (this.drawerActive) {
      this.drawer.close()
    }
    if (this.activeOverlay) {
      const overlay = this.activeOverlay
      this.activeOverlay = null
      overlay.close()
    }
    if (this.tui.hasOverlay()) this.tui.hideOverlay()
    this.editor.closeAutocomplete()
  }

  private async refreshSidebarStatus(): Promise<void> {
    if (this.disposed || this.sessionSwitching) return
    const expectedEpoch = this.sessionEpoch
    const res = await this.engine.getMcpStatus()
    if (!this.isCurrentSessionOp(expectedEpoch)) return
    this.mcpServers = res.servers.map((s) => ({ ...s }))
    this.drawer.markDirty()
    this.scheduleRender()
  }

  private async reconnectSidebarMcp(serverName: string): Promise<void> {
    if (this.disposed || this.sessionSwitching) return
    const expectedEpoch = this.sessionEpoch
    const res = await this.engine.getMcpStatus({ restart: serverName })
    if (!this.isCurrentSessionOp(expectedEpoch)) return
    this.mcpServers = res.servers.map((s) => ({ ...s }))
    this.drawer.markDirty()
    this.scheduleRender()
  }

  openSidebar(tab?: SidebarTab): void {
    if (this.disposed || this.aboutActive) return
    this.localShell.closeViewer()
    if (this.activeOverlay) {
      const overlay = this.activeOverlay
      this.activeOverlay = null
      overlay.close()
    }
    if (this.drawerActive) {
      this.editor.closeAutocomplete()
      this.flushPendingAssistantStream()
      if (tab !== undefined) {
        this.drawer.open(tab)
        this.scheduleRender()
      } else if (!this.drawer.isFocused()) {
        this.drawer.focus()
      }
      return
    }
    this.editor.closeAutocomplete()
    this.flushPendingAssistantStream()
    this.drawerActive = true
    this.drawer.open(tab)
    this.applyBudget()
    this.scheduleRender()
  }

  private handleDrawerClosed(): void {
    this.drawerActive = false
    this.applyBudget()
    this.tui.setFocus(this.cardSlot.activeCard ?? this.editor)
    this.hintBar.setHint(null)
    this.scheduleRender()
    this.tui.requestRender()
  }

  openAboutScreen(): void {
    if (this.disposed || this.aboutActive) return
    if (this.drawerActive) {
      this.drawer.close()
    }
    this.localShell.closeViewer()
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
      locale: this.locale,
      manageAltScreen: false,
      auth: createAboutAuthAdapter({
        getEngine: () => this.engine,
        initialState: 'probing',
        closeLabel: 'Close',
        locale: this.locale,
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

  private buildFollowUpItem(text: string, newImages: readonly ImageReference[]): FollowUpItem {
    const { entries, attachedImages } = this.imageController.consumeImageEntries(text, newImages)
    const quoteEntries = this.quoteController.collectQuoteEntries(text)
    return {
      text,
      modelText: appendQuoteMapBlock(appendImageMapBlock(text, entries), quoteEntries),
      images: attachedImages,
      displayImages: entries.map((entry) => ({ index: entry.index, path: entry.path })),
      quotes: quoteEntries,
    }
  }

  private async enqueueOrDispatchTurn(item: FollowUpItem): Promise<void> {
    if (!item.text) return
    if (item.images.length > 0 && !this.imageController.currentModelAcceptsImages()) {
      this.imageController.notifyImagesBlocked(this.t('app.imageBlockedUnsentHint'))
      return
    }
    if (this.runningState || this.cancellingState) {
      this.followUpQueue.push(item)
      this.hintBar.setHint(this.t('app.queuedFollowUpsHint', { count: this.followUpQueue.length }))
      this.scheduleRender()
      return
    }
    await this.dispatchTurn(item)
  }

  private async handleSubmittedInput(raw: string, source: 'submit' | 'insert' = 'submit'): Promise<void> {
    if (this.disposed) return

    const knownSkills = this.skillsCatalog.map((s) => s.name)
    const parsed = parseUserInput(raw, knownSkills, this.currentStatus.cwd)

    if (parsed.kind === 'command') {
      if (source === 'insert') this.editor.setText('')
      await this.runBuiltinCommand(parsed.name, parsed.args)
      return
    }

    if (parsed.kind === 'shell') {
      if (source === 'insert') this.editor.setText('')
      this.localShell.handleSubmittedShell(parsed.command)
      return
    }

    if (!parsed.text.trim()) return

    if (this.imageController.imagesBlockedForCurrentModel(parsed.text)) {
      this.editor.setText(raw)
      return
    }

    const rewritten = this.imageController.rewriteDraftImagePaths(parsed.text)
    const item = this.buildFollowUpItem(rewritten.text, rewritten.images)
    const isSteer = source === 'insert' && this.runningState && !this.cancellingState
    if (isSteer) {
      for (const quote of item.quotes ?? []) this.activeTurnQuoteIndexes.add(quote.index)
    }
    this.quoteController.resetForSession()
    if (source === 'insert') {
      this.editor.setText('')
      if (isSteer) {
        await this.dispatchSteer(item)
        return
      }
    }
    await this.enqueueOrDispatchTurn(item)
  }

  private async dispatchTurn(item: FollowUpItem): Promise<void> {
    this.runningState = true
    this.cancellingState = false
    this.activeTurnQuoteIndexes.clear()
    for (const quote of item.quotes ?? []) this.activeTurnQuoteIndexes.add(quote.index)
    this.pendingTurnUserText = item.text
    this.dispatchMainOp({ kind: 'user', text: item.text, images: item.displayImages, quotes: item.quotes })
    this.sessionHistory.push({ role: 'user', text: item.text })
    this.editor.addToHistory(item.text)
    this.quoteController.rememberHistoryQuotes(item.text, item.quotes)
    this.editor.disableSubmit = false
    this.scheduleRender()
    const shellContext = this.localShell.takeShellContext()
    const modelText = shellContext.block
      ? `${shellContext.block}\n\n${item.modelText}`
      : item.modelText
    try {
      await this.engine.sendTurn({
        sessionId: this.currentSessionId,
        text: modelText,
        ...(item.images.length > 0 ? { images: item.images } : {}),
        mode: 'followup',
      })
    } catch (err) {
      this.localShell.restoreShellContext(shellContext)
      this.pendingTurnUserText = null
      this.settleLocalTurn('error')
      this.appendRpcFailure(err)
      this.flushNextQueuedTurn()
    }
  }

  private async dispatchSteer(item: FollowUpItem): Promise<void> {
    const sessionIdAtSend = this.currentSessionId
    const messageId = randomUUID()
    const record = this.steerTracker.createRecord(item.text, messageId)
    // Preserve any assistant text displayed before this mid-turn steer.
    this.activeTurnAssistantBlocks.length = 0
    this.dispatchMainOp({
      kind: 'user',
      text: item.text,
      images: item.displayImages,
      quotes: item.quotes,
      steer: record,
    })
    this.editor.addToHistory(item.text)
    this.quoteController.rememberHistoryQuotes(item.text, item.quotes)
    this.steerTracker.updateHint('submitting')
    this.scheduleRender()
    const shellContext = this.localShell.takeShellContext()
    const modelText = shellContext.block
      ? `${shellContext.block}\n\n${item.modelText}`
      : item.modelText
    const sessionStale = (): boolean =>
      this.disposed ||
      this.currentSessionId !== sessionIdAtSend ||
      this.steerRecordsByMessageId.get(record.messageId) !== record
    const finalizeStaleRecord = (): void => {
      if (!ACTIVE_STEER_STATES.includes(record.state)) return
      record.state = 'discarded'
      record.block?.setSteerStatus('discarded')
    }
    try {
      const result = await this.engine.sendTurn({
        sessionId: sessionIdAtSend,
        text: modelText,
        ...(item.images.length > 0 ? { images: item.images } : {}),
        messageId,
        mode: 'steer',
      })
      if (sessionStale()) return
      if (typeof result.messageId === 'string' && result.messageId !== record.messageId) {
        this.steerRecordsByMessageId.delete(record.messageId)
        record.messageId = result.messageId
        this.steerRecordsByMessageId.set(result.messageId, record)
      }
      if (record.state === 'submitting') this.steerTracker.setState(record, 'pending')
    } catch (err) {
      if (sessionStale()) return
      if (err instanceof ProtocolError && err.code === 'SESSION_NOT_ACTIVE') {
        this.steerTracker.setState(record, 'discarded')
        this.scheduleRender()
        return
      }
      this.localShell.restoreShellContext(shellContext)
      if (err instanceof ProtocolError && err.code === 'TURN_CANCELLED') {
        this.steerTracker.setState(record, 'discarded')
        this.scheduleRender()
        return
      }
      if (record.state === 'submitting' || record.state === 'pending') {
        this.steerTracker.setState(record, 'failed')
      }
      this.appendRpcFailure(err)
      this.scheduleRender()
    } finally {
      if (sessionStale()) finalizeStaleRecord()
    }
  }

  private settleLocalTurn(
    reason: ProcessTurnEndReason,
    metrics?: TurnMetrics,
    errorMessage?: string,
  ): void {
    const assistantSummary = this.assistantTurnText.trim()
    this.flushPendingAssistantStream()
    this.processStore.finishTurn(reason, metrics)
    this.collapseCurrentTurnProcess()
    this.runningState = false
    this.cancellingState = false
    this.activeTurnQuoteIndexes.clear()
    this.turnId = null
    this.finishAssistantSegment()
    if (metrics !== undefined) this.toolBox.calibrateFromMetrics(metrics.outputTokens)
    this.toolBox.setRunning(false)
    this.toolBox.clear()
    this.closeCardAndRestoreFocus()
    this.dropDeferredCardOps()
    this.terminalProtocols.clearSubagents()
    if (reason === 'cancelled') {
      this.terminalProtocols.reportStatus({ state: 'idle' })
    } else if (reason === 'error') {
      this.terminalProtocols.reportStatus({
        state: 'error',
        ...(errorMessage ? { msg: errorMessage } : {}),
      })
    } else {
      this.terminalProtocols.reportStatus({
        state: 'done',
        ...(assistantSummary ? { msg: assistantSummary } : {}),
      })
    }
  }

  private flushNextQueuedTurn(): void {
    if (this.runningState || this.disposed || this.disconnecting) return
    const next = this.followUpQueue.shift()
    if (!next) return
    if (this.followUpQueue.length > 0) {
      this.hintBar.setHint(this.t('app.queuedFollowUpsHint', { count: this.followUpQueue.length }))
    } else {
      this.hintBar.setHint(null)
    }
    void this.dispatchTurn(next)
  }

  private async runBuiltinCommand(name: BuiltinName, args: string): Promise<void> {
    const locale = this.locale
    switch (name) {
      case 'models': {
        if (args) {
          const [provider, model] = args.includes('/') ? args.split('/', 2) : [this.currentStatus.provider, args]
          if (provider && model) await this.applyModelChoice(provider, model)
          return
        }
        if (this.disposed || this.sessionSwitching) return
        const expectedEpoch = this.sessionEpoch
        const expectedReqSeq = ++this.overlayRequestSeq
        const targets: ModelEffortPreviewTarget[] = []
        for (const provider of this.initResult.providers) {
          for (const model of provider.models) {
            const efforts = model.reasoning?.efforts ?? []
            if (efforts.length === 0) continue
            targets.push({
              provider: provider.id,
              model: model.id,
              supported: efforts.map((effort) => effort.id),
            })
          }
        }
        let effortPreviews: ModelEffortPreviewMap | undefined
        if (targets.length > 0) {
          try {
            effortPreviews = (await this.engine.previewModelEfforts({
              sessionId: this.currentSessionId,
              targets,
            })).efforts
          } catch {
            effortPreviews = this.buildFallbackEffortPreviews()
          }
        }
        this.mountActiveOverlay(expectedEpoch, expectedReqSeq, () =>
          showModelSelector(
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
            effortPreviews === undefined ? undefined : { effortPreviews },
          ),
        )
        return
      }
      case 'effort': {
        if (args) {
          await this.applyEffortChoice(args)
          return
        }
        if (this.disposed || this.sessionSwitching) return
        const efforts = this.resolveEffortOptions()
        this.mountActiveOverlay(this.sessionEpoch, ++this.overlayRequestSeq, () =>
          showEffortSelector(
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
          ),
        )
        return
      }
      case 'mode': {
        if (args) {
          await this.switchAgentMode(args.trim())
          return
        }
        if (this.disposed || this.sessionSwitching) return
        this.mountActiveOverlay(this.sessionEpoch, ++this.overlayRequestSeq, () =>
          showModeSelector(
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
          ),
        )
        return
      }
      case 'permission': {
        if (args) {
          await this.applyPermissionChoice(args)
          return
        }
        if (this.disposed || this.sessionSwitching) return
        this.mountActiveOverlay(this.sessionEpoch, ++this.overlayRequestSeq, () =>
          showPermissionSelector(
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
          ),
        )
        return
      }
      case 'worktree': {
        if (this.disposed || this.sessionSwitching) return
        const expectedEpoch = this.sessionEpoch
        const expectedReqSeq = ++this.overlayRequestSeq
        try {
          const list = await this.engine.listWorktrees({ sessionId: this.currentSessionId })
          this.mountActiveOverlay(expectedEpoch, expectedReqSeq, () =>
            showWorktreeSelector(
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
            ),
          )
        } catch (err) {
          if (!this.isCurrentSessionOp(expectedEpoch)) return
          this.appendRpcFailure(err)
        }
        return
      }
      case 'resume': {
        if (args) {
          await this.resumeById(args)
          return
        }
        if (this.disposed || this.sessionSwitching) return
        const expectedEpoch = this.sessionEpoch
        const expectedReqSeq = ++this.overlayRequestSeq
        try {
          const list = await this.engine.listSessions()
          // Subagent child sessions are internal workspaces of a parent turn; hide them from resume.
          const sessions = list.sessions.filter((item) => item.origin !== 'subagent')
          this.mountActiveOverlay(expectedEpoch, expectedReqSeq, () =>
            showResumeSelector(
              this.tui,
              sessions,
              (id) => {
                this.activeOverlay = null
                void this.resumeById(id)
              },
              () => {
                this.activeOverlay = null
              },
              locale,
            ),
          )
        } catch (err) {
          if (!this.isCurrentSessionOp(expectedEpoch)) return
          this.appendRpcFailure(err)
        }
        return
      }
      case 'new':
      case 'clear':
        await this.createFreshSession(name === 'clear')
        return
      case 'compact': {
        if (this.disposed || this.sessionSwitching) return
        const expectedEpoch = this.sessionEpoch
        try {
          const res = await this.engine.compactSession({ sessionId: this.currentSessionId })
          if (!this.isCurrentSessionOp(expectedEpoch)) return
          this.flushPendingAssistantStream()
          this.transcript.appendNotice(res.compacted ? this.t('app.compactDone') : this.t('app.compactNoop'))
          this.scheduleRender()
        } catch (err) {
          if (!this.isCurrentSessionOp(expectedEpoch)) return
          this.appendRpcFailure(err)
        }
        return
      }
      case 'status':
        this.openSidebar('status')
        return
      case 'context':
        this.openSidebar('context')
        return
      case 'mcp': {
        if (this.disposed || this.sessionSwitching) return
        const expectedEpoch = this.sessionEpoch
        try {
          const restartMatch = /^restart\s+(\S+)$/i.exec(args.trim())
          const res = restartMatch?.[1]
            ? await this.engine.getMcpStatus({ restart: restartMatch[1] })
            : await this.engine.getMcpStatus()
          if (!this.isCurrentSessionOp(expectedEpoch)) return
          this.mcpServers = res.servers
          this.flushPendingAssistantStream()
          this.transcript.appendView(new McpStatusView(this.mcpServers, this.locale))
          this.scheduleRender()
        } catch (err) {
          if (!this.isCurrentSessionOp(expectedEpoch)) return
          this.appendRpcFailure(err)
        }
        return
      }
      case 'plan':
        await this.togglePlanMode()
        return
      case 'about':
        this.openAboutScreen()
        return
      case 'shell': {
        this.localShell.runViewerCommand(args)
        return
      }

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

  private buildFallbackEffortPreviews(): ModelEffortPreviewMap {
    const previews: ModelEffortPreviewMap = {}
    for (const provider of this.initResult.providers) {
      for (const model of provider.models) {
        const efforts = model.reasoning?.efforts ?? []
        if (efforts.length === 0) continue
        const supported = efforts.map((effort) => effort.id)
        const isCur = provider.id === this.currentStatus.provider && model.id === this.currentStatus.model
        const resolved = isCur && this.currentStatus.effort !== undefined
          ? clampModelEffort(this.currentStatus.effort, supported)
          : resolveModelDefaultEffort({
              supported,
              ...(this.currentStatus.effort === undefined ? {} : { desired: this.currentStatus.effort }),
            })
        if (resolved === undefined) continue
        const providerPreviews = previews[provider.id] ?? (previews[provider.id] = {})
        providerPreviews[model.id] = resolved
      }
    }
    return previews
  }

  private isCurrentSessionOp(expectedEpoch: number): boolean {
    return !this.disposed && !this.sessionSwitching && expectedEpoch === this.sessionEpoch
  }

  private mountActiveOverlay(
    expectedEpoch: number,
    expectedReqSeq: number,
    factory: () => SelectOverlayController,
  ): boolean {
    if (
      this.disposed ||
      this.aboutActive ||
      this.sessionSwitching ||
      expectedEpoch !== this.sessionEpoch ||
      expectedReqSeq !== this.overlayRequestSeq
    ) {
      return false
    }
    if (this.activeOverlay) {
      const previous = this.activeOverlay
      this.activeOverlay = null
      previous.close()
    }
    this.activeOverlay = factory()
    this.scheduleRender()
    return true
  }

  private async applyModelChoice(provider: string, model: string, effort?: string): Promise<void> {
    if (this.disposed || this.sessionSwitching) return
    const expectedEpoch = this.sessionEpoch
    const sessionId = this.currentSessionId
    try {
      const res = await this.engine.setModel({ sessionId, provider, model })
      if (!this.isCurrentSessionOp(expectedEpoch)) return
      this.currentStatus = { ...res.status }
      this.lastModelEfforts = { provider, model, efforts: res.efforts }
      if (effort !== undefined && res.efforts.some((e) => e.id === effort)) {
        const effRes = await this.engine.setEffort({ sessionId, effort })
        if (!this.isCurrentSessionOp(expectedEpoch)) return
        this.currentStatus = { ...effRes.status }
      }
      this.statusBar.setStatus(this.currentStatus)
      this.scheduleRender()
      this.maybeSavePrefs({ provider: this.currentStatus.provider, model: this.currentStatus.model, effort: this.currentStatus.effort })
    } catch (err) {
      if (!this.isCurrentSessionOp(expectedEpoch)) return
      this.appendRpcFailure(err)
    }
  }

  private async applyEffortChoice(effort: string): Promise<void> {
    if (this.disposed || this.sessionSwitching) return
    const expectedEpoch = this.sessionEpoch
    try {
      const res = await this.engine.setEffort({ sessionId: this.currentSessionId, effort })
      if (!this.isCurrentSessionOp(expectedEpoch)) return
      this.currentStatus = { ...res.status }
      this.statusBar.setStatus(this.currentStatus)
      this.scheduleRender()
      this.maybeSavePrefs({ effort })
    } catch (err) {
      if (!this.isCurrentSessionOp(expectedEpoch)) return
      this.appendRpcFailure(err)
    }
  }

  private async applyPermissionChoice(preset: string): Promise<void> {
    if (this.disposed || this.sessionSwitching) return
    const expectedEpoch = this.sessionEpoch
    try {
      const res = await this.engine.setPermission({ sessionId: this.currentSessionId, preset })
      if (!this.isCurrentSessionOp(expectedEpoch)) return
      this.currentStatus = { ...res.status }
      this.statusBar.setStatus(this.currentStatus)
      this.scheduleRender()
      this.maybeSavePrefs({ permission: preset })
    } catch (err) {
      if (!this.isCurrentSessionOp(expectedEpoch)) return
      this.appendRpcFailure(err)
    }
  }

  private maybeSavePrefs(prefs: SavePrefsPayload): void {
    if (this.options.ephemeral || !this.options.onSavePrefs) return
    const onFailure = (err: unknown): void => {
      if (this.disposed) return
      const message = err instanceof Error ? err.message : String(err)
      this.transcript.appendNotice(this.t('app.savePrefsFailed', { message }))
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
    if (this.disposed || this.sessionSwitching) return
    const expectedEpoch = this.sessionEpoch
    try {
      const params =
        action === 'create'
          ? { sessionId: this.currentSessionId, action: 'create' as const, name: wtName ?? `wt-${Date.now().toString(36).slice(-4)}` }
          : action === 'enter'
            ? { sessionId: this.currentSessionId, action: 'enter' as const, name: wtName ?? 'main' }
            : { sessionId: this.currentSessionId, action: 'exit' as const }
      const res = await this.engine.runWorktreeAction(params)
      if (!this.isCurrentSessionOp(expectedEpoch)) return
      this.currentStatus = { ...res.status }
      this.autocompleteProvider.setCwd(this.currentStatus.cwd)
      this.syncSkills(res.skills)
      this.statusBar.setStatus(this.currentStatus)
      this.terminalProtocols.reportResume(this.currentSessionId, this.currentStatus.cwd)
      this.scheduleRender()
    } catch (err) {
      if (!this.isCurrentSessionOp(expectedEpoch)) return
      this.appendRpcFailure(err)
    }
  }

  private resolveModes(): AgentModeEntry[] {
    if (this.initResult.modes && this.initResult.modes.length > 0) {
      return this.initResult.modes.filter((m) => m.id !== 'cordis')
    }
    return listBuiltinModes(this.locale)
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

  canSwitchSession(): boolean {
    return (
      !this.disposed &&
      !this.runningState &&
      !this.cancellingState &&
      !this.activeShell &&
      !this.sessionSwitching
    )
  }

  beginSessionSwitch(): number {
    this.sessionSwitching = true
    this.sessionEpoch += 1
    this.overlayRequestSeq += 1
    this.drawer.resetForSessionSwitch()
    if (this.activeOverlay) {
      const overlay = this.activeOverlay
      this.activeOverlay = null
      overlay.close()
    }
    return this.sessionEpoch
  }

  private guardSessionSwitchEntry(runningNotice: string): boolean {
    if (this.disposed) return false
    this.flushPendingAssistantStream()
    if (this.sessionSwitching) {
      this.transcript.appendNotice(this.t('app.sessionSwitchingNotice'))
      this.scheduleRender()
      return false
    }
    if (this.runningState || this.cancellingState) {
      this.transcript.appendNotice(runningNotice)
      this.scheduleRender()
      return false
    }
    if (this.activeShell) {
      this.transcript.appendNotice(getShellCopy(this.locale)('shellRunningBlockHint'))
      this.scheduleRender()
      return false
    }
    return this.canSwitchSession()
  }

  async switchAgentMode(targetMode: string): Promise<void> {
    if (!this.guardSessionSwitchEntry(this.t('app.modeSwitchRunning'))) return
    const modes = this.resolveModes()
    const match = modes.find((m) => m.id === targetMode)
    if (!match) {
      this.transcript.appendError(
        this.t('app.modeUnsupported', { target: targetMode, available: modes.map((m) => m.id).join(', ') }),
      )
      this.scheduleRender()
      return
    }
    const currentMode = this.currentStatus.mode ?? 'standard'
    if (currentMode === match.id) {
      this.transcript.appendNotice(
        this.t('app.modeAlreadyActive', { name: resolveBuiltinModeDisplay(match, this.locale).name, id: match.id }),
      )
      this.scheduleRender()
      return
    }
    const switchEpoch = this.beginSessionSwitch()
    const modeName = resolveBuiltinModeDisplay(match, this.locale).name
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
      if (this.disposed || this.sessionEpoch !== switchEpoch) return
      this.currentSessionId = res.sessionId
      this.currentStatus = { ...res.status }
      this.autocompleteProvider.setCwd(this.currentStatus.cwd)
      this.syncSkills(res.skills)
      this.resetSessionRuntimeState()
      this.flushPendingAssistantStream()
      this.transcript.appendDivider(
        this.t('app.modeSwitchedDivider', { name: modeName, id: match.id, sessionId: res.sessionId }),
      )
      this.terminalProtocols.clearSubagents()
      this.terminalProtocols.reportStatus({ state: 'idle' })
      this.terminalProtocols.reportResume(this.currentSessionId, this.currentStatus.cwd)
      this.applyBudget()
      this.scheduleRender()
    } catch (err) {
      if (this.disposed || this.sessionEpoch !== switchEpoch) return
      this.appendRpcFailure(err)
    } finally {
      if (this.sessionEpoch === switchEpoch) {
        this.sessionSwitching = false
      }
    }
  }

  async togglePlanMode(): Promise<void> {
    this.flushPendingAssistantStream()
    if (this.disposed || this.sessionSwitching) return
    const expectedEpoch = this.sessionEpoch
    const currentMode = this.currentStatus.mode ?? 'standard'
    const modeInfo = this.resolveModes().find((m) => m.id === currentMode)
    if (modeInfo && !modeInfo.supportsPlan) {
      this.transcript.appendNotice(
        this.t('app.planUnsupported', { name: resolveBuiltinModeDisplay(modeInfo, this.locale).name, id: currentMode }),
      )
      this.scheduleRender()
      return
    }
    const baseTarget = this.pendingPlanTarget ?? this.currentStatus.planMode
    const active = !baseTarget
    this.pendingPlanTarget = active
    try {
      const res = await this.engine.setPlanMode({ sessionId: this.currentSessionId, active })
      if (!this.isCurrentSessionOp(expectedEpoch)) return
      if (res.result !== 'queued') this.pendingPlanTarget = null
      this.currentStatus = {
        ...res.status,
        planPending: res.result === 'queued' ? true : res.status.planPending,
      }
      this.statusBar.setStatus(this.currentStatus)
      this.scheduleRender()
    } catch (err) {
      if (!this.isCurrentSessionOp(expectedEpoch)) return
      this.pendingPlanTarget = null
      this.appendRpcFailure(err)
    }
  }

  private async createFreshSession(clearScreen: boolean): Promise<void> {
    if (!this.guardSessionSwitchEntry(this.t('app.newSessionRunning'))) return
    const switchEpoch = this.beginSessionSwitch()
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
      if (this.disposed || this.sessionEpoch !== switchEpoch) return
      this.currentSessionId = res.sessionId
      this.currentStatus = { ...res.status }
      this.autocompleteProvider.setCwd(this.currentStatus.cwd)
      this.syncSkills(res.skills)
      this.resetSessionRuntimeState()
      this.flushPendingAssistantStream()

      if (clearScreen) {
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
        this.transcript.appendDivider(this.t('app.newSessionDivider', { sessionId: res.sessionId }))
      }
      this.terminalProtocols.clearSubagents()
      this.terminalProtocols.reportStatus({ state: 'idle' })
      this.terminalProtocols.reportResume(this.currentSessionId, this.currentStatus.cwd)
      this.applyBudget()
      this.scheduleRender()
    } catch (err) {
      if (this.disposed || this.sessionEpoch !== switchEpoch) return
      this.appendRpcFailure(err)
    } finally {
      if (this.sessionEpoch === switchEpoch) {
        this.sessionSwitching = false
      }
    }
  }

  private async resumeById(id: string): Promise<void> {
    if (!this.guardSessionSwitchEntry(this.t('app.resumeRunning'))) return
    const switchEpoch = this.beginSessionSwitch()
    try {
      const { result: res } = await resumeSessionWithReclaim(
        this.engine,
        { sessionId: id },
        {
          ...(this.dshHome !== undefined ? { dshHome: this.dshHome } : {}),
          cwd: this.currentStatus.cwd,
          locale: this.locale,
        },
      )
      if (this.disposed || this.sessionEpoch !== switchEpoch) return
      this.currentSessionId = res.sessionId
      this.currentStatus = { ...res.status }
      this.autocompleteProvider.setCwd(this.currentStatus.cwd)
      this.syncSkills(res.skills)
      this.resetSessionRuntimeState()
      this.flushPendingAssistantStream()
      this.transcript.appendDivider(this.t('app.resumeDivider', { sessionId: res.sessionId }))
      this.appendResumeHistory(res.history)
      this.terminalProtocols.clearSubagents()
      this.terminalProtocols.reportStatus({ state: 'idle' })
      this.terminalProtocols.reportResume(this.currentSessionId, this.currentStatus.cwd)
      this.applyBudget()
      this.scheduleRender()
    } catch (err) {
      if (this.disposed || this.sessionEpoch !== switchEpoch) return
      this.appendRpcFailure(err)
    } finally {
      if (this.sessionEpoch === switchEpoch) {
        this.sessionSwitching = false
      }
    }
  }

  private appendResumeHistory(history: SessionResumeResult['history']): void {
    this.flushPendingAssistantStream()
    if (history.omittedTurns > 0) {
      this.transcript.appendNotice(
        this.t('app.historyOmittedNotice', {
          omitted: history.omittedTurns,
          total: history.totalTurns,
          shown: history.turns.length,
        }),
      )
    }
    const normalizedTurns = history.turns.map((turn) => {
      const parsed = parsePromptMapBlocks(stripShellContextBlocks(turn.userText))
      const seenImages = new Set<number>()
      const images: ImageReference[] = []
      for (const entry of turn.images ?? parsed.images) {
        if (!Number.isSafeInteger(entry.index) || entry.index < 1 || entry.path.length === 0 || seenImages.has(entry.index)) continue
        seenImages.add(entry.index)
        images.push({ index: entry.index, path: entry.path })
      }
      const seenQuotes = new Set<number>()
      const quotes: QuoteReference[] = []
      for (const entry of turn.quotes ?? parsed.quotes) {
        if (
          !Number.isSafeInteger(entry.index) ||
          entry.index < 1 ||
          entry.text.length === 0 ||
          !['session', 'clipboard', 'snippet'].includes(entry.source) ||
          (entry.sourceLine !== undefined && (!Number.isSafeInteger(entry.sourceLine) || entry.sourceLine < 1)) ||
          seenQuotes.has(entry.index)
        ) {
          continue
        }
        seenQuotes.add(entry.index)
        quotes.push({
          index: entry.index,
          text: entry.text,
          source: entry.source,
          ...(entry.sourceLine !== undefined ? { sourceLine: entry.sourceLine } : {}),
        })
      }
      return {
        ...turn,
        userText: parsed.text,
        ...(images.length > 0 ? { images } : {}),
        ...(quotes.length > 0 ? { quotes } : {}),
      }
    })
    this.imageController.resetForSession()
    this.quoteController.resetForSession()
    this.imageController.registerEntries(history.images)
    for (const turn of normalizedTurns) this.imageController.registerEntries(turn.images)
    this.activeTurnQuoteIndexes.clear()
    this.processStore.importResumeHistory(normalizedTurns)
    const turns = this.processStore.turns
    for (let index = 0; index < turns.length; index += 1) {
      const turn = turns[index]
      if (turn === undefined) continue
      const source = normalizedTurns[index]
      const userText = source?.userText ?? turn.userText
      const images = source?.images ?? []
      const quotes = source?.quotes ?? []
      if (userText || images.length > 0 || quotes.length > 0) {
        this.transcript.appendUserMessage(userText, images, quotes)
      }
      if (userText) this.sessionHistory.push({ role: 'user', text: userText })
      const { processSteps, finalAssistantSteps } = splitTurnProcessSteps(turn, { live: false })
      if (processSteps.length > 0 || (turn.notices?.length ?? 0) > 0) {
        this.transcript.appendProcessRow(
          new TurnProcessBlock(turn, this.locale, {
            live: false,
            expanded: false,
            onToggle: () => this.tui.requestRender(),
          }),
        )
      }
      for (const step of finalAssistantSteps) {
        this.transcript.appendAssistantMarkdown(step.text)
        this.sessionHistory.push({ role: 'assistant', text: step.text })
      }
    }
  }

  private focusRestoreTarget(): Component {
    if (this.cardSlot.activeCard) return this.cardSlot.activeCard
    if (this.drawerActive) return this.drawer.panel
    return this.editor
  }

  private closeCardAndRestoreFocus(): void {
    this.cardSlot.dismiss()
    this.editor.disableSubmit = false
    this.editor.closeAutocomplete()
    this.tui.setFocus(this.focusRestoreTarget())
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
    const bodyEst = Math.min(b.editorMaxRows, 2 + Math.min(textLines, b.editorMaxRows))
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
    this.hintBar.setMaxRows(b.mode === 'normal' ? 1 : 0)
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
      const op = this.deferredMainOps[index]
      if (op?.kind === 'assistant-delta' && op.segmentId === this.activeAssistantSegmentId) {
        this.deferredMainOps.splice(index, 1)
      }
    }
    const removedSet = new Set(this.uncommittedAssistantBlocks.splice(0))
    for (const block of removedSet) {
      this.transcript.removeAssistantMarkdown(block)
    }
    if (removedSet.size > 0) {
      for (let i = this.activeTurnAssistantBlocks.length - 1; i >= 0; i -= 1) {
        if (removedSet.has(this.activeTurnAssistantBlocks[i]!)) {
          this.activeTurnAssistantBlocks.splice(i, 1)
        }
      }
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
    this.processStore.discardCurrentAttemptSegment()
    this.activeTurnProcessBlock?.setExcludeTrailingAssistant(false)
    this.activeTurnProcessBlock?.markDirty()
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
      this.activeTurnAssistantBlocks.push(this.activeAssistantMd)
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
    this.activeAssistantSegmentId = ++this.nextAssistantSegmentId
  }

  private dispatchMainOp(op: DeferredMainOp): void {
    if (op.kind === 'assistant-delta') {
      if (this.aboutActive) {
        this.deferredMainOps.push({ ...op, segmentId: this.activeAssistantSegmentId })
        return
      }
      this.streamCoalescer.push(op.text)
      return
    }
    this.flushPendingAssistantStream()
    if (this.aboutActive) {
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
      case 'process-row':
        this.transcript.appendProcessRow(op.view)
        break
      case 'process-remove':
        this.transcript.removeLogical(op.view)
        break
      case 'process-collapse':
        this.transcript.collapseProcessViews(op.views, op.replacement)
        break
      case 'assistant-delta':
        this.applyAssistantDeltaText(op.text)
        break
      case 'close-assistant':
        this.activeAssistantMd = null
        this.activeAssistantSegmentText = ''
        break
      case 'user': {
        const block = this.transcript.appendUserMessage(op.text, op.images ?? [], op.quotes ?? [])
        if (op.steer !== undefined) {
          op.steer.block = block
          block.setSteerStatus(op.steer.state)
        }
        break
      }
      case 'notice':
        this.transcript.appendNotice(op.text)
        break
      case 'error':
        this.transcript.appendError(op.text)
        break
      case 'divider':
        this.transcript.appendDivider(op.label)
        break
      case 'view':
        this.transcript.appendView(op.view)
        break
      case 'card': {
        if (this.localShell.hasViewer) {
          this.localShell.closeViewer()
        }
        this.editor.disableSubmit = true
        this.hintBar.setHint(op.hint)
        this.cardSlot.mount(op.card)
        break
      }

      default: {
        const _exhaustive: never = op
        void _exhaustive
        break
      }
    }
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

  private handleBeforeRender(): void {
    this.streamCoalescer.flushNow()
    this.drawer.reflow()
  }

  private applyTerminalAppearance(appearance: AppAppearance): void {
    if (this.appearance === appearance) return
    this.appearance = appearance
    this.drawer.setAppearance(appearance)
    this.editor.setAppearance(appearance)
    this.transcript.setSurfaceTheme(appearance, this.surfaceColors)
    this.tui.invalidate()
    this.tui.requestRender()
  }

  private probeTerminalAppearance(): void {
    const apply = (colors: {
      background?: { r: number; g: number; b: number }
      foreground?: { r: number; g: number; b: number }
    }): void => {
      if (this.disposed) return
      if (colors.background || colors.foreground) {
        this.surfaceColors = {
          ...(colors.background !== undefined ? { background: colors.background } : {}),
          ...(colors.foreground !== undefined ? { foreground: colors.foreground } : {}),
        }
        this.drawer.setSurfaceColors(this.surfaceColors)
      }
      const appearance = inferAppearanceFromBackground(colors.background)
      if (appearance && appearance !== this.appearance) {
        this.applyTerminalAppearance(appearance)
      } else if (colors.background || colors.foreground) {
        this.transcript.setSurfaceTheme(this.appearance, this.surfaceColors)
        this.tui.invalidate()
        this.tui.requestRender()
      }
    }
    void this.tui
      .queryTerminalColors({ timeoutMs: 200, onLateReply: apply })
      .then(apply)
      .catch(() => undefined)
  }

  private scheduleRender(): void {
    if (this.disposed || this.aboutActive) return
    this.applyBudget()
    this.tui.requestRender()
  }
}
