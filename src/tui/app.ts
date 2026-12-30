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
  type OverlayHandle,
  type Terminal,
} from '@earendil-works/pi-tui'
import { detectTerminalLocale, type UiLocale } from '../protocol/locale.js'
import { clampModelEffort, resolveModelDefaultEffort } from '../protocol/model-effort.js'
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
  type ModelInputModality,
  type QuoteReference,
  type QuoteSourceKind,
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
  MAX_QUOTE_CAPTURE_CHARS,
  classifyQuoteCapture,
  extractHistorySnippets,
  type HistoryMessage,
  type QuoteCaptureResult,
  readSystemClipboard,
  writeSystemClipboard,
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
  MAX_PENDING_SHELL_CONTEXT,
  MAX_SHELL_RECORDS,
  ShellCommandBlock,
  ShellOutputViewer,
  formatShellContextBlock,
  getShellCopy,
  resolveLocalShellTimeoutMs,
  runLocalShellCommand,
  type LocalShellHandle,
  type ShellCommandRecord,
  type ShellCommandStatus,
} from './local-shell.js'
import {
  appendImageMapBlock,
  extractImageReferenceIndexes,
  imagePlaceholder,
} from '../protocol/image-refs.js'
import { parsePromptMapBlocks } from '../protocol/prompt-maps.js'
import { appendQuoteMapBlock, quotePlaceholder } from '../protocol/quote-refs.js'
import { scanImagePathSpans, type ImagePathRewriteResult } from './image-input.js'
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
import { formatQuoteSourceLabel, getQuoteCopy } from './quote-copy.js'
import {
  appendQuoteBlockToDraft,
  collectInlineQuoteBlockIndexes,
  parseInlineQuoteDraft,
} from './quote-draft.js'
import { DrawerController, drawerWidthFor, isSidebarCloseKey, isSidebarOpenKey } from './sidebar.js'
import {
  computeMutableBandBudget,
  createTurnSummaryView,
  formatThinkingRow,
  formatToolRowLines,
  ProcessRowView,
  renderScrollToEndIndicator,
  TranscriptContainer,
  LiveActivityBar,
  type MutableBandBudget,
  type SteerMessageStatus,
  type UserMessageBlock,
} from './renderers.js'
import { StreamCoalescer } from './stream-coalescer.js'
import { HintBar, McpStatusView, StatusBar, StatusDetailView } from './status-bar.js'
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
import { editorTheme, inferAppearanceFromBackground, semantic, type AppAppearance } from './theme.js'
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
  files: string[]
  images: ImageReference[]
  displayImages: ImageReference[]
  quotes: QuoteReference[]
}

interface SteerRecord {
  state: SteerMessageStatus
  historyEntry: HistoryMessage
  historyIndex: number
  messageId: string
  block?: UserMessageBlock
}

const STEER_TRANSITIONS: Record<SteerMessageStatus, readonly SteerMessageStatus[]> = {
  submitting: ['pending', 'received', 'requeued', 'claimed', 'discarded', 'failed'],
  pending: ['received', 'requeued', 'claimed', 'discarded', 'failed'],
  received: ['requeued', 'claimed', 'discarded'],
  requeued: ['received', 'claimed', 'discarded'],
  failed: ['received', 'requeued', 'claimed', 'discarded'],
  claimed: [],
  discarded: [],
}

const ACTIVE_STEER_STATES: readonly SteerMessageStatus[] = ['submitting', 'pending', 'received', 'requeued']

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
const MAX_HISTORY_QUOTE_BINDINGS = 200

interface LiveProcessEntry {
  view: ProcessRowView
  kind: 'thinking' | 'tool'
}

interface ActiveToolRow {
  view: ProcessRowView
  name: string
  argumentsJson: string
}

interface ActiveThinkingRow {
  view: ProcessRowView
  startedAt: number
  text: string
}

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
  private liveProcessEntries: LiveProcessEntry[] = []
  private committedProcessEntryCount = 0
  private toolRowViews = new Map<string, ActiveToolRow>()
  private activeThinkingRow: ActiveThinkingRow | null = null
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
  private readonly steerRecords: SteerRecord[] = []
  private readonly steerRecordsByMessageId = new Map<string, SteerRecord>()
  private nextAssistantSegmentId = 1
  private activeAssistantSegmentId = 1
  private readonly imageCatalog = new Map<number, string>()
  private readonly draftImageIndexes = new Set<number>()
  private nextImageNumber = 1
  private readonly quoteCatalog = new Map<number, QuoteReference>()
  private nextQuoteNumber = 1
  private readonly activeTurnQuoteIndexes = new Set<number>()
  private draftQuoteOriginalsView: Component | null = null
  private draftQuoteOriginalsSignature = ''
  private imagePathsExpanded = false
  private activeHistoryAssistant: HistoryMessage | null = null
  private readonly drawer: DrawerController
  private readonly terminalProtocols: TerminalProtocolReporter
  private drawerActive = false
  private appearance: AppAppearance = 'dark'
  private readonly unsubscribeColorScheme: () => void
  private lastQuotedClipboard: string | null = null
  private quoteSnippetIdx = -1
  private pendingSnippetQuoteId: number | null = null
  private quoteHint: { kind: 'source' | 'truncated' | 'shell'; text: string } | null = null
  private readonly historyQuoteBindings = new Map<string, QuoteReference[]>()
  private historyDraftQuoteSnapshot: {
    catalog: Map<number, QuoteReference>
    nextQuoteNumber: number
    quoteSnippetIdx: number
    pendingSnippetQuoteId: number | null
  } | null = null
  private aboutView: AboutScreenController | null = null
  private aboutActive = false
  private readonly locale: UiLocale
  private readonly shellEnv: NodeJS.ProcessEnv
  private nextShellId = 1
  private readonly shellRecords: ShellCommandRecord[] = []
  private readonly shellQueue: string[] = []
  private activeShell: { record: ShellCommandRecord; handle: LocalShellHandle } | null = null
  private readonly pendingShellContext: ShellCommandRecord[] = []
  private droppedShellContextCount = 0
  private sessionSwitching = false
  private shellViewer: { viewer: ShellOutputViewer; handle: OverlayHandle } | null = null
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
      scrollToEndIndicator: renderScrollToEndIndicator,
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
      this.drawer.setSurfaceColors(undefined)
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
      onClosed: () => this.handleDrawerClosed(),
      onSubagentPrompt: (record, text) => this.sendSubagentPrompt(record, text),
      onSubagentInterrupt: (record) => this.interruptSubagent(record),
    })
    this.transcript = new TranscriptContainer(this.locale)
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

    if ('history' in initialSession) {
      this.appendResumeHistory(initialSession.history)
    }

    this.editor = new DshEditor(this.tui, editorTheme, {
      paddingX: 1,
      appearance: this.appearance,
      locale: this.locale,
      rewriteImagePaths: (text) => this.rewriteLiveImagePaths(text),
      getQuoteText: (index) => this.quoteCatalog.get(index)?.text,
    })
    this.cardSlot = new InlineCardSlot(this.tui, () => this.focusRestoreTarget())
    this.autocompleteProvider = new DshAutocompleteProvider({
      cwd: this.currentStatus.cwd,
      skills: this.skillsCatalog,
      locale: options.locale ?? detectTerminalLocale(),
      ...(options.presetFiles ? { presetFiles: options.presetFiles } : {}),
    })
    this.editor.setAutocompleteProvider(this.autocompleteProvider)
    this.editor.onChange = (text) => {
      this.handleDraftTextChange(text)
      this.syncBudgetBeforeRender()
    }
    this.editor.onHistoryNavigate = (text, browsing, wasBrowsing) => {
      this.handleHistoryQuoteNavigate(text, browsing, wasBrowsing)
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
    this.insertChordArmedAt = null
    if (this.hintTimer) clearTimeout(this.hintTimer)
    if (this.spinnerTimer) clearInterval(this.spinnerTimer)
    this.streamCoalescer.dispose()
    this.unsubscribeInput()
    this.unsubscribeEvent()
    this.unsubscribeDisconnect()
    this.unsubscribeColorScheme()
    this.activeOverlay?.close()
    const activeShell = this.activeShell
    this.activeShell = null
    this.shellQueue.length = 0
    if (this.shellViewer) {
      this.shellViewer.handle.hide()
      this.shellViewer = null
    }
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
      activeShell.handle.kill()
      await new Promise<void>((resolve) => {
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(finish, 1000)
        void activeShell.handle.promise.then(finish)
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
    this.liveProcessEntries = []
    this.committedProcessEntryCount = 0
    this.toolRowViews.clear()
    this.activeThinkingRow = null
  }

  private updateThinkingRow(text: string): void {
    if (text === '') return
    if (this.activeThinkingRow === null) {
      const view = new ProcessRowView([formatThinkingRow(true, undefined, text)])
      this.activeThinkingRow = { view, startedAt: Date.now(), text }
      this.liveProcessEntries.push({ view, kind: 'thinking' })
      this.dispatchMainOp({ kind: 'process-row', view })
      return
    }
    this.activeThinkingRow.text += text
    this.activeThinkingRow.view.setLines([
      formatThinkingRow(true, undefined, this.activeThinkingRow.text),
    ])
  }

  private finalizeThinkingRow(): void {
    if (this.activeThinkingRow === null) return
    const row = this.activeThinkingRow
    this.activeThinkingRow = null
    row.view.setLines([
      formatThinkingRow(false, Math.max(0, Date.now() - row.startedAt), row.text),
    ])
  }

  private appendToolRow(callId: string, name: string, argumentsJson: string): void {
    if (callId === '' || this.toolRowViews.has(callId)) return
    const view = new ProcessRowView(formatToolRowLines({
      callId,
      name,
      argumentsJson,
      finished: false,
      ok: false,
      summary: '',
    }, { running: true }))
    this.toolRowViews.set(callId, { view, name, argumentsJson })
    this.liveProcessEntries.push({ view, kind: 'tool' })
    this.dispatchMainOp({ kind: 'process-row', view })
  }

  private finishToolRow(event: Extract<BridgeEvent, { kind: 'tool.finished' }>): void {
    if (event.callId === '') return
    let row = this.toolRowViews.get(event.callId)
    if (row === undefined) {
      const view = new ProcessRowView()
      row = { view, name: event.name, argumentsJson: '' }
      this.toolRowViews.set(event.callId, row)
      this.liveProcessEntries.push({ view, kind: 'tool' })
      this.dispatchMainOp({ kind: 'process-row', view })
    }
    const tool: HistoryToolEntry = {
      callId: event.callId,
      name: row.name || event.name,
      ...(row.argumentsJson !== '' ? { argumentsJson: row.argumentsJson } : {}),
      finished: true,
      ok: event.ok,
      summary: event.summary,
      ...(event.diffs !== undefined ? { diffs: event.diffs } : {}),
      ...(event.error !== undefined ? { error: event.error } : {}),
    }
    row.view.setLines(formatToolRowLines(tool))
  }

  private collapseCurrentTurnProcess(): void {
    const entries = this.liveProcessEntries
    this.liveProcessEntries = []
    this.toolRowViews.clear()
    this.activeThinkingRow = null
    if (entries.length === 0) return
    const turn = this.processStore.turns[this.processStore.turns.length - 1]
    if (turn === undefined) {
      for (const entry of entries) this.dispatchMainOp({ kind: 'process-remove', view: entry.view })
      return
    }
    this.dispatchMainOp({
      kind: 'process-collapse',
      views: entries.map((entry) => entry.view),
      replacement: createTurnSummaryView(turn),
    })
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
          this.processStore.appendThinkingDelta(event.text)
          this.updateThinkingRow(event.text)
          this.toolBox.thinkingDelta(event.text)
          this.scheduleRender()
        } else {
          this.finalizeThinkingRow()
          if (!this.activeHistoryAssistant) {
            this.assistantSegmentBaseText = this.assistantTurnText
            const entry: HistoryMessage = { role: 'assistant', text: '' }
            this.sessionHistory.push(entry)
            this.activeHistoryAssistant = entry
          }
          this.assistantTurnText += event.text
          this.activeHistoryAssistant.text = this.assistantTurnText
          this.processStore.appendAssistantDelta(event.text)
          this.toolBox.assistantDelta(event.text)
          this.dispatchMainOp({ kind: 'assistant-delta', text: event.text })
        }
        break
      }

      case 'turn.step-started': {
        if (event.turnId !== this.turnId) break
        this.finalizeThinkingRow()
        this.finishAssistantSegment()
        this.processStore.markStepBoundary()
        this.committedProcessEntryCount = this.liveProcessEntries.length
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
        this.applySteerLifecycle(event.messageId, 'received')
        break
      }

      case 'steer.requeued': {
        this.applySteerLifecycle(event.messageId, 'requeued')
        break
      }

      case 'steer.claimed': {
        this.applySteerLifecycle(event.messageId, 'claimed')
        break
      }

      case 'steer.discarded': {
        this.applySteerLifecycle(event.messageId, 'discarded')
        break
      }

      case 'tool.call.delta': {
        this.processStore.recordToolDelta(event.callId, event.name, event.argumentsDelta)
        this.toolBox.toolCallDelta(event.callId, event.name, event.argumentsDelta)
        this.scheduleRender()
        break
      }

      case 'tool.started': {
        this.finalizeThinkingRow()
        this.toolBox.toolStarted(event.callId, event.name, event.argumentsJson)
        this.processStore.recordToolStarted({
          callId: event.callId,
          name: event.name,
          argumentsJson: event.argumentsJson,
        })
        this.appendToolRow(event.callId, event.name, event.argumentsJson)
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
        this.finishToolRow(event)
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
        )
        const approvalSummary =
          event.displayReason?.trim() || event.reason?.trim() || event.toolName
        this.terminalProtocols.reportStatus({
          state: 'blocked',
          kind: 'permission',
          ...(approvalSummary ? { msg: approvalSummary } : {}),
        })
        this.dispatchMainOp({ kind: 'card', card, hint: '审批待处理 · Esc 取消轮次' })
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
        )
        const firstQuestion = event.questions[0]?.question?.trim()
        this.terminalProtocols.reportStatus({
          state: 'blocked',
          kind: 'question',
          ...(firstQuestion ? { msg: firstQuestion } : {}),
        })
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
        if (event.reason === 'cancelled') this.discardPendingSteers()
        this.settleLocalTurn(event.reason, event.metrics, event.error)
        this.hintBar.setHint(null)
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

      case 'turn.notice': {
        this.processStore.recordTurnNotice(event.turnId, event.text)
        this.dispatchMainOp({ kind: 'notice', text: event.text })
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
        this.terminalProtocols.reportSubagent(event.agentSessionId, {
          state: 'working',
          title: event.label || event.name,
        })
        this.scheduleRender()
        break
      }

      case 'subagent.text': {
        this.processStore.recordSubagentText(event.agentSessionId, event.channel, event.text)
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
        this.scheduleRender()
        break
      }

      case 'subagent.turn.started': {
        // A steer/queue follow-up restarts the child; the node must say running again.
        this.processStore.recordSubagentTurnStarted(event.agentSessionId)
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
    this.finalizeThinkingRow()
    this.processStore.finishTurn('error')
    this.collapseCurrentTurnProcess()
    this.pendingTurnUserText = null
    this.runningState = false
    this.cancellingState = false
    this.activeTurnQuoteIndexes.clear()
    this.followUpQueue.length = 0
    this.pendingShellContext.length = 0
    this.droppedShellContextCount = 0
    this.discardPendingSteers()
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
    this.hintBar.setHint('后端已断开')
    const codePart = info.code !== undefined && info.code !== null ? ` (exit=${info.code}${info.signal ? `, ${info.signal}` : ''})` : ''
    this.dispatchMainOp({ kind: 'error', text: `后端连接已断开: ${info.reason}${codePart}` })
    if (info.logPath) {
      this.dispatchMainOp({ kind: 'notice', text: `日志: ${info.logPath}` })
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
    this.dispatchMainOp({ kind: 'error', text: `操作失败: ${message}` })
    this.scheduleRender()
  }

  private handleKeyPriority(data: string): { consume?: boolean } | undefined {
    if (this.disposed) return { consume: true }
    if (isKeyRelease(data)) return undefined

    const insertShortcut = this.handleInsertShortcut(data)
    if (insertShortcut !== undefined) return insertShortcut

    if (matchesKey(data, 'ctrl+o') || data === '\x0f') {
      this.toggleImagePaths()
      return { consume: true }
    }

    if (isQuoteTriggerKey(data)) {
      this.insertQuoteFromSource()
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
      this.insertQuoteFromHistorySnippet(1)
      return { consume: true }
    }
    if (data === '\x0e' || matchesKey(data, 'ctrl+n')) {
      this.insertQuoteFromHistorySnippet(-1)
      return { consume: true }
    }

    if (matchesKey(data, 'shift+tab')) {
      void this.cyclePermissionPreset()
      return { consume: true }
    }

    if (matchesKey(data, 'escape')) {
      if (this.shellViewer) {
        this.closeShellViewer()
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
      if (this.cancelActiveShellCommand()) {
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
      if (this.activeShell && !this.hasActiveCard() && this.cancelActiveShellCommand()) {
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
      this.hintBar.setHint('再按一次 Ctrl+C 退出')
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
      if (!res.cancelled && this.runningState) {
        this.settleLocalTurn('cancelled')
        this.hintBar.setHint(null)
        this.scheduleRender()
        this.flushNextQueuedTurn()
      }
    } catch (err) {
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
    this.onDraftTextChanged(text)
    this.refreshDraftQuoteOriginalsView()
  }

  private onDraftTextChanged(text: string): void {
    const hint = this.quoteHint
    if (hint === null) return
    if (this.hintBar.getHint() !== hint.text) {
      this.quoteHint = null
      return
    }
    const shouldClear =
      hint.kind === 'source' ||
      (hint.kind === 'shell' && !isShellCommandDraft(text)) ||
      (hint.kind === 'truncated' && collectInlineQuoteBlockIndexes(text).length === 0)
    if (shouldClear) {
      this.quoteHint = null
      this.hintBar.setHint(null)
      this.scheduleRender()
    }
  }

  private showQuoteHint(kind: 'source' | 'truncated' | 'shell', text: string): void {
    this.quoteHint = { kind, text }
    this.hintBar.setHint(text)
    this.scheduleRender()
  }

  private clearQuoteHint(): void {
    const hint = this.quoteHint
    this.quoteHint = null
    if (hint !== null && this.hintBar.getHint() === hint.text) {
      this.hintBar.setHint(null)
    }
  }

  private prepareQuoteInsertion(): void {
    if (this.shellViewer) this.closeShellViewer()
    if (this.activeOverlay) {
      const overlay = this.activeOverlay
      this.activeOverlay = null
      overlay.close()
    }
    if (this.tui.hasOverlay()) this.tui.hideOverlay()
    this.editor.closeAutocomplete()
  }

  private canInsertQuote(): boolean {
    return !this.disposed && !this.drawerActive && !this.aboutActive && !this.hasActiveCard()
  }

  /** Capture selection/clipboard and append an inline [quote-N] block immediately. */
  insertQuoteFromSource(): void {
    if (!this.canInsertQuote()) return
    if (isShellCommandDraft(this.editor.getText())) {
      this.showQuoteHint('shell', getQuoteCopy(this.locale)('shellDraftBlocked'))
      return
    }
    this.prepareQuoteInsertion()
    const copy = getQuoteCopy(this.locale)
    const selectedText = this.tui.readActiveSelectionText()?.trim() ?? ''
    let capture: QuoteCaptureResult
    if (selectedText) {
      capture = { quoteText: selectedText, source: 'session', reusedLastClipboard: false }
      this.tui.resetTextSelection()
    } else {
      capture = classifyQuoteCapture(this.readClipboard(), this.sessionHistory, this.lastQuotedClipboard)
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
      this.scheduleRender()
    }
  }

  /** Insert or cycle an inline quote from the latest assistant paragraphs. */
  insertQuoteFromHistorySnippet(delta: number): void {
    if (this.tui.getFocusedComponent() !== this.editor) return
    if (!this.canInsertQuote()) return
    if (isShellCommandDraft(this.editor.getText())) {
      this.showQuoteHint('shell', getQuoteCopy(this.locale)('shellDraftBlocked'))
      return
    }
    this.prepareQuoteInsertion()
    const copy = getQuoteCopy(this.locale)
    const snippets = extractHistorySnippets(this.sessionHistory)
    if (snippets.length === 0) {
      this.showQuoteHint('source', copy('quoteNoSnippets'))
      return
    }
    this.historyDraftQuoteSnapshot = null
    const blocks = parseInlineQuoteDraft(this.editor.getText()).blocks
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
      this.tui.setFocus(this.editor)
      this.scheduleRender()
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
    this.scheduleRender()
  }

  private insertQuoteDraftBlock(reference: QuoteReference): void {
    const placeholder = quotePlaceholder(reference.index)
    const next = appendQuoteBlockToDraft(this.editor.getText(), placeholder, '')
    this.editor.setText(next.text)
    this.editor.setCursorPosition(next.commentLine, next.commentCol)
    this.tui.setFocus(this.editor)
  }

  private rememberHistoryQuotes(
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

  private handleHistoryQuoteNavigate(text: string, browsing: boolean, wasBrowsing: boolean): void {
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
      this.scheduleRender()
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
      this.scheduleRender()
    }
  }

  openSidebar(): void {
    if (this.disposed || this.aboutActive) return
    if (this.shellViewer) this.closeShellViewer()
    if (this.activeOverlay) {
      const overlay = this.activeOverlay
      this.activeOverlay = null
      overlay.close()
    }
    if (this.drawerActive) {
      if (!this.drawer.isFocused()) {
        this.editor.closeAutocomplete()
        this.drawer.focus()
      }
      return
    }
    this.editor.closeAutocomplete()
    this.flushPendingAssistantStream()
    this.drawerActive = true
    this.drawer.open()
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
    if (this.disposed || this.drawerActive || this.aboutActive) return
    if (this.shellViewer) this.closeShellViewer()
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

  private resetImageCatalog(): void {
    this.imageCatalog.clear()
    this.draftImageIndexes.clear()
    this.nextImageNumber = 1
    this.imagePathsExpanded = false
    this.removeDraftQuoteOriginalsView()
    this.transcript.setImagePathsExpanded(false)
    this.transcript.setQuotePathsExpanded(false)
  }

  private registerImageEntries(entries: readonly ImageReference[] | undefined): void {
    if (entries === undefined) return
    for (const entry of entries) {
      if (!Number.isSafeInteger(entry.index) || entry.index < 1 || entry.path.length === 0) continue
      if (!this.imageCatalog.has(entry.index)) this.imageCatalog.set(entry.index, entry.path)
      if (entry.index >= this.nextImageNumber) this.nextImageNumber = entry.index + 1
    }
  }

  private resetQuoteDraft(): void {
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
    let sourceLine: number | undefined
    const width = Math.max(1, Math.floor(this.scrollView.getContentWidth(this.tui.terminal.columns)) || 1)
    const line = this.transcript.findQuoteLine(text, width)
    if (line >= 0) sourceLine = line + 1
    return {
      index,
      text,
      source,
      ...(sourceLine !== undefined ? { sourceLine } : {}),
    }
  }

  private allocateQuoteReference(text: string, source: QuoteSourceKind): QuoteReference {
    const used = new Set(parseInlineQuoteDraft(this.editor.getText()).blocks.map((block) => block.index))
    let index = Math.max(1, Math.floor(this.nextQuoteNumber))
    while (used.has(index) || this.activeTurnQuoteIndexes.has(index)) index += 1
    this.nextQuoteNumber = index + 1
    const reference = this.buildQuoteReference(index, text, source)
    this.quoteCatalog.set(index, reference)
    return reference
  }

  private removeDraftQuoteOriginalsView(): void {
    if (this.draftQuoteOriginalsView === null) return
    this.transcript.removeLogical(this.draftQuoteOriginalsView)
    this.draftQuoteOriginalsView = null
    this.draftQuoteOriginalsSignature = ''
  }

  private refreshDraftQuoteOriginalsView(): void {
    if (!this.imagePathsExpanded) {
      this.removeDraftQuoteOriginalsView()
      return
    }
    const indexes = collectInlineQuoteBlockIndexes(this.editor.getText()).filter((index) =>
      this.quoteCatalog.has(index),
    )
    const signature = indexes.join(',')
    if (signature === this.draftQuoteOriginalsSignature) return
    this.removeDraftQuoteOriginalsView()
    this.draftQuoteOriginalsSignature = signature
    if (indexes.length === 0) return
    const copy = getQuoteCopy(this.locale)
    const lines: string[] = [semantic.muted(copy('draftQuotesHeader'))]
    for (const index of indexes) {
      const reference = this.quoteCatalog.get(index)
      if (reference === undefined) continue
      lines.push(
        semantic.muted(
          `${quotePlaceholder(index)} · ${formatQuoteSourceLabel(reference, this.locale)}`,
        ),
      )
      for (const textLine of reference.text.split('\n')) {
        lines.push(semantic.muted(`  │ ${textLine}`))
      }
    }
    this.draftQuoteOriginalsView = this.transcript.appendStaticLines(lines)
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
      '请切换到支持图片的模型；若该服务商实际支持图片，可在 settings.json 中为服务商或模型设置 "multimodal": true（高级用法可用 "defaultInput"/"input" 数组），',
      '自定义路由可加 --multimodal（高级用法可用 --default-input text,image 或 --input text,image）。',
    ].join('')
  }

  private notifyImagesBlocked(hint: string): void {
    this.transcript.appendNotice(this.blockedImageNotice())
    this.hintBar.setHint(hint)
    this.scheduleRender()
  }

  private imageScanOptions(): { cwd: string; homeDir?: string } {
    return {
      cwd: this.currentStatus.cwd,
      ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
    }
  }

  private allocateImageReference(imagePath: string): ImageReference {
    const index = this.nextImageNumber
    this.nextImageNumber += 1
    this.imageCatalog.set(index, imagePath)
    this.draftImageIndexes.add(index)
    return { index, path: imagePath }
  }

  private hasDraftImageReference(text: string): boolean {
    return extractImageReferenceIndexes(text).some((index) => this.draftImageIndexes.has(index))
  }

  private imagesBlockedForCurrentModel(text: string, hint = '当前模型不支持图片输入 · 已保留草稿'): boolean {
    if (this.currentModelAcceptsImages()) return false
    if (!this.hasDraftImageReference(text) && scanImagePathSpans(text, this.imageScanOptions()).length === 0) {
      return false
    }
    this.notifyImagesBlocked(hint)
    return true
  }

  private rewriteLiveImagePaths(text: string): ImagePathRewriteResult & { images: ImageReference[] } {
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

  private rewriteDraftImagePaths(text: string): { text: string; images: ImageReference[] } {
    const rewritten = this.rewriteLiveImagePaths(text)
    return { text: rewritten.text, images: rewritten.images }
  }

  private buildFollowUpItem(text: string, files: string[], newImages: readonly ImageReference[]): FollowUpItem {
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
    return {
      text,
      modelText: appendQuoteMapBlock(appendImageMapBlock(text, entries), quoteEntries),
      files,
      images: attachedImages,
      displayImages: entries.map((entry) => ({ index: entry.index, path: entry.path })),
      quotes: quoteEntries,
    }
  }

  private toggleImagePaths(): void {
    const copy = getQuoteCopy(this.locale)
    const hasImages = this.imageCatalog.size > 0
    const hasQuotes = this.transcript.hasQuoteBlocks() || this.quoteCatalog.size > 0
    if (!hasImages && !hasQuotes) {
      this.hintBar.setHint(copy('noQuotesOrImages'))
      this.scheduleRender()
      return
    }
    this.imagePathsExpanded = !this.imagePathsExpanded
    this.transcript.setImagePathsExpanded(this.imagePathsExpanded)
    this.transcript.setQuotePathsExpanded(this.imagePathsExpanded)
    if (this.imagePathsExpanded) {
      const editorDrafts = extractImageReferenceIndexes(this.editor.getText())
        .filter((index) => this.draftImageIndexes.has(index) && this.imageCatalog.has(index))
      if (editorDrafts.length > 0) {
        const draftList = editorDrafts
          .map((index) => `${imagePlaceholder(index)} ${this.imageCatalog.get(index) ?? ''}`)
          .join(' · ')
        this.transcript.appendNotice(`草稿图片原始路径: ${draftList}`)
      }
    }
    this.refreshDraftQuoteOriginalsView()
    const hint = hasQuotes
      ? this.imagePathsExpanded
        ? copy('toggleExpanded')
        : copy('toggleCollapsed')
      : this.imagePathsExpanded
        ? '已展开图片原始路径 · Ctrl+O 收起'
        : '已收起图片原始路径 · Ctrl+O 展开'
    this.hintBar.setHint(hint)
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
      this.hintBar.setHint(`已排队 ${this.followUpQueue.length} 条后续消息`)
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
      this.handleSubmittedShell(parsed.command)
      return
    }

    if (!parsed.text.trim()) return

    if (this.imagesBlockedForCurrentModel(parsed.text)) {
      this.editor.setText(raw)
      return
    }

    const rewritten = this.rewriteDraftImagePaths(parsed.text)
    const item = this.buildFollowUpItem(rewritten.text, parsed.files, rewritten.images)
    const isSteer = source === 'insert' && this.runningState && !this.cancellingState
    if (isSteer) {
      for (const quote of item.quotes ?? []) this.activeTurnQuoteIndexes.add(quote.index)
    }
    this.resetQuoteDraft()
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
    this.rememberHistoryQuotes(item.text, item.quotes)
    this.editor.disableSubmit = false
    this.scheduleRender()
    const shellContext = this.takeShellContext()
    const modelText = shellContext.block
      ? `${shellContext.block}\n\n${item.modelText}`
      : item.modelText
    try {
      await this.engine.sendTurn({
        sessionId: this.currentSessionId,
        text: modelText,
        files: item.files,
        ...(item.images.length > 0 ? { images: item.images } : {}),
        mode: 'followup',
      })
    } catch (err) {
      this.restoreShellContext(shellContext)
      this.pendingTurnUserText = null
      this.settleLocalTurn('error')
      this.appendRpcFailure(err)
      this.flushNextQueuedTurn()
    }
  }

  private createSteerRecord(text: string, messageId: string): SteerRecord {
    const historyEntry: HistoryMessage = { role: 'user', text }
    const record: SteerRecord = {
      state: 'submitting',
      historyEntry,
      historyIndex: this.sessionHistory.length,
      messageId,
    }
    this.steerRecords.push(record)
    this.steerRecordsByMessageId.set(messageId, record)
    this.sessionHistory.push(historyEntry)
    return record
  }

  private updateSteerHint(preferred: SteerMessageStatus): void {
    const active = this.steerRecords.filter((record) => ACTIVE_STEER_STATES.includes(record.state))
    if (active.some((record) => record.state === 'submitting' || record.state === 'pending')) {
      this.hintBar.setHint('已插话 · 当前步骤结束后生效')
    } else if (active.some((record) => record.state === 'requeued')) {
      this.hintBar.setHint('插话已退回队列 · 等待下一步')
    } else if (active.some((record) => record.state === 'received')) {
      this.hintBar.setHint('插话已接收 · 准备进入下一步')
    } else if (preferred === 'claimed') {
      this.hintBar.setHint('插话已读取')
    } else if (preferred === 'discarded') {
      this.hintBar.setHint('插话未读取 · 已取消')
    } else if (preferred === 'failed') {
      this.hintBar.setHint(null)
    }
  }

  private setSteerState(record: SteerRecord, state: SteerMessageStatus): boolean {
    if (!STEER_TRANSITIONS[record.state].includes(state)) return false
    record.state = state
    record.block?.setSteerStatus(state)
    if (state === 'discarded' || state === 'failed') {
      const index = this.sessionHistory.indexOf(record.historyEntry)
      if (index !== -1) this.sessionHistory.splice(index, 1)
    } else if (!this.sessionHistory.includes(record.historyEntry)) {
      this.sessionHistory.splice(Math.min(record.historyIndex, this.sessionHistory.length), 0, record.historyEntry)
    }
    this.updateSteerHint(state)
    this.scheduleRender()
    return true
  }

  private applySteerLifecycle(messageId: string, state: 'received' | 'requeued' | 'claimed' | 'discarded'): void {
    const record = this.steerRecordsByMessageId.get(messageId)
    if (record === undefined) return
    this.setSteerState(record, state)
  }

  private discardPendingSteers(): void {
    for (const record of this.steerRecords) {
      if (ACTIVE_STEER_STATES.includes(record.state)) this.setSteerState(record, 'discarded')
    }
  }

  private resetSteerTracking(): void {
    this.steerRecords.length = 0
    this.steerRecordsByMessageId.clear()
  }

  private async dispatchSteer(item: FollowUpItem): Promise<void> {
    const sessionIdAtSend = this.currentSessionId
    const messageId = randomUUID()
    const record = this.createSteerRecord(item.text, messageId)
    this.dispatchMainOp({
      kind: 'user',
      text: item.text,
      images: item.displayImages,
      quotes: item.quotes,
      steer: record,
    })
    this.editor.addToHistory(item.text)
    this.rememberHistoryQuotes(item.text, item.quotes)
    this.updateSteerHint('submitting')
    this.scheduleRender()
    const shellContext = this.takeShellContext()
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
        files: item.files,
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
      if (record.state === 'submitting') this.setSteerState(record, 'pending')
    } catch (err) {
      if (sessionStale()) return
      if (err instanceof ProtocolError && err.code === 'SESSION_NOT_ACTIVE') {
        this.setSteerState(record, 'discarded')
        this.scheduleRender()
        return
      }
      this.restoreShellContext(shellContext)
      if (err instanceof ProtocolError && err.code === 'TURN_CANCELLED') {
        this.setSteerState(record, 'discarded')
        this.scheduleRender()
        return
      }
      if (record.state === 'submitting' || record.state === 'pending') {
        this.setSteerState(record, 'failed')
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
    this.finalizeThinkingRow()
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
      this.hintBar.setHint(`已排队 ${this.followUpQueue.length} 条后续消息`)
    } else {
      this.hintBar.setHint(null)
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
          effortPreviews === undefined ? undefined : { effortPreviews },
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
          // Subagent child sessions are internal workspaces of a parent turn; hide them from resume.
          const sessions = list.sessions.filter((item) => item.origin !== 'subagent')
          this.activeOverlay = showResumeSelector(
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
      case 'shell': {
        const t = getShellCopy(this.locale)
        const arg = args.trim().toLowerCase()
        let record: ShellCommandRecord | undefined
        if (arg === '' || arg === 'last') {
          record = this.shellRecords[this.shellRecords.length - 1]
        } else {
          const match = /^#?(\d+)$/.exec(arg)
          if (!match?.[1]) {
            this.flushPendingAssistantStream()
            this.transcript.appendNotice(t('viewerUsage'))
            this.scheduleRender()
            return
          }
          const id = Number.parseInt(match[1], 10)
          record = this.shellRecords.find((item) => item.id === id)
          if (!record) {
            this.flushPendingAssistantStream()
            this.transcript.appendNotice(t('viewerNotFound', { id }))
            this.scheduleRender()
            return
          }
        }
        if (!record) {
          this.flushPendingAssistantStream()
          this.transcript.appendNotice(t('viewerEmpty'))
          this.scheduleRender()
          return
        }
        this.openShellViewer(record)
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

  private async applyModelChoice(provider: string, model: string, effort?: string): Promise<void> {
    try {
      const res = await this.engine.setModel({ sessionId: this.currentSessionId, provider, model })
      this.currentStatus = { ...res.status }
      this.lastModelEfforts = { provider, model, efforts: res.efforts }
      if (effort !== undefined && res.efforts.some((e) => e.id === effort)) {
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
      this.terminalProtocols.reportResume(this.currentSessionId, this.currentStatus.cwd)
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
    if (this.activeShell) {
      this.transcript.appendNotice(getShellCopy(this.locale)('shellRunningBlockHint'))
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
    this.sessionSwitching = true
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
      this.resetSteerTracking()
      this.resetImageCatalog()
      this.activeAssistantMd = null
      this.activeAssistantSegmentText = ''
      this.uncommittedAssistantBlocks.length = 0
      this.assistantSegmentBaseText = ''
      this.assistantTurnText = ''
      this.activeHistoryAssistant = null
      this.processStore.clear()
      this.resetTurnProcessViews()
      this.activeTurnQuoteIndexes.clear()
      this.resetQuoteDraft()
      this.clearShellSessionState()
      this.editor.setText('')
      this.hintBar.setHint(null)
      this.statusBar.setStatus(this.currentStatus)
      this.tui.setFocus(this.editor)
      this.flushPendingAssistantStream()
      this.transcript.appendDivider(`切换模式: ${match.name} (${match.id}) · 已创建新会话 ${res.sessionId}`)
      this.terminalProtocols.clearSubagents()
      this.terminalProtocols.reportStatus({ state: 'idle' })
      this.terminalProtocols.reportResume(this.currentSessionId, this.currentStatus.cwd)
      this.applyBudget()
      this.scheduleRender()
    } catch (err) {
      this.appendRpcFailure(err)
    } finally {
      this.sessionSwitching = false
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
    if (this.activeShell) {
      this.transcript.appendNotice(getShellCopy(this.locale)('shellRunningBlockHint'))
      this.scheduleRender()
      return
    }
    this.closeCardAndRestoreFocus()
    this.sessionSwitching = true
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
      this.resetSteerTracking()
      this.resetImageCatalog()
      this.activeAssistantMd = null
      this.activeAssistantSegmentText = ''
      this.uncommittedAssistantBlocks.length = 0
      this.assistantSegmentBaseText = ''
      this.assistantTurnText = ''
      this.activeHistoryAssistant = null
      this.processStore.clear()
      this.resetTurnProcessViews()
      this.activeTurnQuoteIndexes.clear()
      this.resetQuoteDraft()
      this.clearShellSessionState()
      this.editor.setText('')
      this.hintBar.setHint(null)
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
      this.terminalProtocols.clearSubagents()
      this.terminalProtocols.reportStatus({ state: 'idle' })
      this.terminalProtocols.reportResume(this.currentSessionId, this.currentStatus.cwd)
      this.applyBudget()
      this.scheduleRender()
    } catch (err) {
      this.appendRpcFailure(err)
    } finally {
      this.sessionSwitching = false
    }
  }

  private async resumeById(id: string): Promise<void> {
    this.flushPendingAssistantStream()
    if (this.runningState) {
      this.transcript.appendNotice('运行中不可切换会话，请先取消当前轮')
      this.scheduleRender()
      return
    }
    if (this.activeShell) {
      this.transcript.appendNotice(getShellCopy(this.locale)('shellRunningBlockHint'))
      this.scheduleRender()
      return
    }
    this.sessionSwitching = true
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
      this.currentSessionId = res.sessionId
      this.lastFinishedTurnId = null
      this.pendingPlanTarget = null
      this.currentStatus = { ...res.status }
      this.autocompleteProvider.setCwd(this.currentStatus.cwd)
      this.syncSkills(res.skills)
      this.sessionHistory.length = 0
      this.resetSteerTracking()
      this.activeAssistantMd = null
      this.activeAssistantSegmentText = ''
      this.uncommittedAssistantBlocks.length = 0
      this.assistantSegmentBaseText = ''
      this.assistantTurnText = ''
      this.activeHistoryAssistant = null
      this.activeTurnQuoteIndexes.clear()
      this.resetQuoteDraft()
      this.clearShellSessionState()
      this.resetTurnProcessViews()
      this.editor.setText('')
      this.hintBar.setHint(null)
      this.statusBar.setStatus(this.currentStatus)
      this.flushPendingAssistantStream()
      this.transcript.appendDivider(`恢复会话 ${res.sessionId}`)
      this.appendResumeHistory(res.history)
      this.terminalProtocols.clearSubagents()
      this.terminalProtocols.reportStatus({ state: 'idle' })
      this.terminalProtocols.reportResume(this.currentSessionId, this.currentStatus.cwd)
      this.applyBudget()
      this.scheduleRender()
    } catch (err) {
      this.appendRpcFailure(err)
    } finally {
      this.sessionSwitching = false
    }
  }

  private appendResumeHistory(history: SessionResumeResult['history']): void {
    this.flushPendingAssistantStream()
    if (history.omittedTurns > 0) {
      this.transcript.appendNotice(`已省略更早 ${history.omittedTurns} 轮历史（共 ${history.totalTurns} 轮，展示最近 ${history.turns.length} 轮）`)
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
    this.resetImageCatalog()
    this.registerImageEntries(history.images)
    for (const turn of normalizedTurns) this.registerImageEntries(turn.images)
    this.activeTurnQuoteIndexes.clear()
    this.resetQuoteDraft()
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
      for (const notice of turn.notices ?? []) this.transcript.appendNotice(notice)
      if (turn.steps.some((step) => step.kind !== 'assistant')) {
        this.transcript.appendProcessRow(createTurnSummaryView(turn))
      }
      for (const step of turn.steps) {
        if (step.kind !== 'assistant' || step.text === '') continue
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

  private handleSubmittedShell(rawCommand: string): void {
    const t = getShellCopy(this.locale)
    const command = rawCommand.trim()
    if (!command) {
      this.hintBar.setHint(t('usageHint'))
      this.scheduleRender()
      return
    }
    if (this.hasActiveCard()) {
      this.dispatchMainOp({ kind: 'notice', text: t('cardBlockedHint') })
      this.scheduleRender()
      return
    }
    if (this.sessionSwitching) {
      this.dispatchMainOp({ kind: 'notice', text: t('sessionSwitchingHint') })
      this.scheduleRender()
      return
    }
    this.editor.addToHistory(`! ${command}`)
    if (this.activeShell) {
      this.shellQueue.push(command)
      this.hintBar.setHint(t('queuedHint', { count: this.shellQueue.length }))
      this.scheduleRender()
      return
    }
    this.startShellCommand(command)
  }

  private startShellCommand(command: string): void {
    if (this.sessionSwitching) return
    const t = getShellCopy(this.locale)
    const cwd = this.currentStatus.cwd || process.cwd()
    const timeoutMs = resolveLocalShellTimeoutMs(this.shellEnv, this.options.shellTimeoutMs)
    const record: ShellCommandRecord = {
      id: this.nextShellId,
      command,
      cwd,
      startedAt: Date.now(),
      timeoutMs,
      output: '',
      outputTruncated: false,
      revision: 0,
      status: 'running',
      exitCode: null,
      signal: null,
      durationMs: 0,
      timedOut: false,
      cancelled: false,
    }
    this.nextShellId += 1
    this.shellRecords.push(record)
    if (this.shellRecords.length > MAX_SHELL_RECORDS) {
      this.shellRecords.splice(0, this.shellRecords.length - MAX_SHELL_RECORDS)
    }
    const view = new ShellCommandBlock(record, this.locale)
    this.dispatchMainOp({ kind: 'view', view })
    const handle = runLocalShellCommand({
      command,
      cwd,
      env: this.shellEnv,
      timeoutMs,
      ...(this.options.shell !== undefined ? { shell: this.options.shell } : {}),
      onOutput: (snapshot) => {
        if (this.disposed) return
        record.output = snapshot.output
        record.outputTruncated = snapshot.outputTruncated
        record.revision += 1
        this.scheduleRender()
      },
    })
    this.activeShell = { record, handle }
    this.hintBar.setHint(t('runningHint'))
    this.scheduleRender()
    void handle.promise.then((result) => {
      record.output = result.output
      record.outputTruncated = result.outputTruncated
      record.exitCode = result.exitCode
      record.signal = result.signal
      record.durationMs = result.durationMs
      record.timedOut = result.timedOut
      record.cancelled = result.cancelled
      if (result.spawnError !== undefined) record.spawnError = result.spawnError
      const status: ShellCommandStatus = result.cancelled
        ? 'cancelled'
        : result.timedOut
          ? 'timed-out'
          : result.spawnError !== undefined
            ? 'spawn-failed'
            : result.exitCode === 0
              ? 'success'
              : 'failed'
      record.status = status
      record.revision += 1
      if (this.activeShell?.handle === handle) this.activeShell = null
      if (this.disposed) return
      if (status !== 'cancelled' && !this.disconnecting) {
        this.pushPendingShellContext(record)
      }
      if (this.shellQueue.length > 0) {
        const next = this.shellQueue.shift()
        if (next !== undefined) {
          this.startShellCommand(next)
          if (this.shellQueue.length > 0) {
            this.hintBar.setHint(t('queuedHint', { count: this.shellQueue.length }))
          }
        }
      } else if (status !== 'cancelled') {
        this.hintBar.setHint(null)
      }
      this.scheduleRender()
    })
  }

  private cancelActiveShellCommand(): boolean {
    const active = this.activeShell
    if (!active) return false
    if (!active.handle.cancel()) {
      // The shell leader already exited and the process group is still in its
      // bounded cleanup window. Consume the key instead of leaking it to the
      // model turn or exit chord, drop queued shell commands, and explain why.
      this.shellQueue.length = 0
      this.hintBar.setHint(getShellCopy(this.locale)('cleaningUpHint'))
      this.scheduleRender()
      return true
    }
    this.shellQueue.length = 0
    this.hintBar.setHint(getShellCopy(this.locale)('interruptedHint'))
    this.scheduleRender()
    return true
  }

  private clearShellSessionState(): void {
    this.pendingShellContext.length = 0
    this.droppedShellContextCount = 0
    this.shellQueue.length = 0
    if (this.activeShell) {
      const active = this.activeShell
      this.activeShell = null
      active.handle.kill()
    }
  }

  private pushPendingShellContext(record: ShellCommandRecord): void {
    this.pendingShellContext.push(record)
    while (this.pendingShellContext.length > MAX_PENDING_SHELL_CONTEXT) {
      this.pendingShellContext.shift()
      this.droppedShellContextCount += 1
    }
  }

  private takeShellContext(): {
    block: string
    records: ShellCommandRecord[]
    dropped: number
  } {
    if (this.pendingShellContext.length === 0 && this.droppedShellContextCount === 0) {
      return { block: '', records: [], dropped: 0 }
    }
    const records = this.pendingShellContext.splice(0)
    const dropped = this.droppedShellContextCount
    this.droppedShellContextCount = 0
    return { block: formatShellContextBlock(records, dropped), records, dropped }
  }

  private restoreShellContext(context: {
    records: ShellCommandRecord[]
    dropped: number
  }): void {
    if (context.records.length === 0 && context.dropped === 0) return
    this.pendingShellContext.unshift(...context.records)
    this.droppedShellContextCount += context.dropped
    while (this.pendingShellContext.length > MAX_PENDING_SHELL_CONTEXT) {
      this.pendingShellContext.shift()
      this.droppedShellContextCount += 1
    }
  }

  private openShellViewer(record: ShellCommandRecord): void {
    if (this.disposed || this.aboutActive) return
    if (this.shellViewer) this.closeShellViewer()
    if (this.activeOverlay) {
      const overlay = this.activeOverlay
      this.activeOverlay = null
      overlay.close()
    }
    if (this.drawerActive) this.drawer.close()
    this.flushPendingAssistantStream()
    this.editor.closeAutocomplete()
    const viewer = new ShellOutputViewer(record, {
      locale: this.locale,
      getRows: () => this.tui.terminal.rows,
      onClose: () => this.closeShellViewer(),
      requestRender: () => {
        if (!this.disposed) this.tui.requestRender()
      },
    })
    const handle = this.tui.showOverlay(viewer, {
      anchor: 'top-left',
      width: '100%',
      margin: 0,
    })
    handle.focus()
    this.shellViewer = { viewer, handle }
    this.scheduleRender()
  }

  private closeShellViewer(): void {
    const viewer = this.shellViewer
    if (!viewer) return
    this.shellViewer = null
    viewer.handle.hide()
    this.tui.setFocus(this.focusRestoreTarget())
    this.scheduleRender()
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
    this.processStore.discardCurrentAttemptSegment()
    let lastToolIndex = -1
    for (let index = 0; index < this.liveProcessEntries.length; index += 1) {
      if (this.liveProcessEntries[index]?.kind === 'tool') lastToolIndex = index
    }
    const committedToolIndex = Math.max(lastToolIndex, this.committedProcessEntryCount - 1)
    const removeTargets = this.liveProcessEntries.filter(
      (entry, index) => index > committedToolIndex && entry.kind === 'thinking',
    )
    if (removeTargets.length > 0) {
      const removed = new Set(removeTargets)
      for (const target of removeTargets) {
        this.dispatchMainOp({ kind: 'process-remove', view: target.view })
      }
      this.liveProcessEntries = this.liveProcessEntries.filter((entry) => !removed.has(entry))
      if (this.activeThinkingRow !== null && removeTargets.some((entry) => entry.view === this.activeThinkingRow?.view)) {
        this.activeThinkingRow = null
      }
    }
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
        if (this.shellViewer) {
          const viewer = this.shellViewer
          this.shellViewer = null
          viewer.handle.hide()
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
    this.tui.invalidate()
    this.tui.requestRender()
  }

  private probeTerminalAppearance(): void {
    const apply = (colors: {
      background?: { r: number; g: number; b: number }
      foreground?: { r: number; g: number; b: number }
    }): void => {
      if (colors.background || colors.foreground) {
        this.drawer.setSurfaceColors({
          ...(colors.background !== undefined ? { background: colors.background } : {}),
          ...(colors.foreground !== undefined ? { foreground: colors.foreground } : {}),
        })
      }
      const appearance = inferAppearanceFromBackground(colors.background)
      if (appearance && appearance !== this.appearance) {
        this.applyTerminalAppearance(appearance)
      } else if (colors.background || colors.foreground) {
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
