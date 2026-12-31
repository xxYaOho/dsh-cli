import assert from 'node:assert/strict'
import test from 'node:test'
import {
  Markdown,
  sliceByColumn,
  stripTerminalSequences,
  TuiMainScreen,
  visibleWidth,
} from '@earendil-works/pi-tui'
import {
  AssistantMarkdownBlock,
  LiveActivityBar,
  ProcessRowView,
  computeLineChanges,
  computeMutableBandBudget,
  createTranscriptGrid,
  formatDurationCompact,
  renderScrollToEndIndicator,
  splitTurnProcessSteps,
  TranscriptContainer,
  TurnProcessBlock,
  WAITING_HOLD_MS,
  type MutableBandBudget,
} from '../../dist/tui/renderers.js'
import { USER_MESSAGE_FG_HEX, userMessageBgAnsi, userMessageFgAnsi } from '../../dist/tui/theme.js'
import { computeLineChanges as computeDiffLinesRef } from '../../dist/tui/diff-lines.js'
import {
  classifyToolActivity,
  renderBeachSurfWaveAtPhase,
} from '../../dist/tui/activity-wave.js'
import { BannerHeader } from '../../dist/tui/banner.js'
import {
  StatusBar,
  HintBar,
  StatusDetailView,
  McpStatusView,
  formatContextLabel,
  formatPlanLabel,
  formatHomeRelativePath,
  formatCacheHitLabel,
  truncatePathLabel,
} from '../../dist/tui/status-bar.js'
import {
  ApprovalCard,
  QuestionCard,
  InlineCardSlot,
  showEffortSelector,
  showModelSelector,
  showPermissionSelector,
  showResumeSelector,
  showWorktreeSelector,
} from '../../dist/tui/overlays.js'
import { DshEditor } from '../../dist/tui/autocomplete.js'
import type {
  RuntimeInitResult,
  StatusSnapshot,
} from '../../dist/protocol/types.js'
import { editorTheme } from '../../dist/tui/theme.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const status: StatusSnapshot = {
  provider: 'mock-provider',
  model: 'mock-pro',
  effort: 'medium',
  routeSource: 'cli-override',
  permission: 'workspace-write',
  planMode: false,
  cwd: '/tmp/mock-repo',
  branch: 'main',
}

const init: RuntimeInitResult = {
  dshVersion: '0.3.0-rc.2',
  routeSource: 'cli-override',
  providers: [
    {
      id: 'mock-provider',
      displayName: 'Mock',
      models: [
        { id: 'mock-pro', name: 'Mock Pro', reasoning: { efforts: [{ id: 'e-xhigh', name: 'XHigh Opaque', description: 'opaque id' }] } },
        { id: 'mock-lite', name: 'Mock Lite' },
      ],
    },
  ],
  permissions: [
    { name: 'workspace-write', label: 'Workspace Write' },
    { name: 'auto', label: 'Auto Review', description: 'auto preset' },
  ],
  skills: [],
  mcpServers: [{ name: 'm1', status: 'error', toolCount: 0, lastError: 'credential not ready' }],
  capabilities: { autoReview: true, worktree: true, mcp: true, planMode: true, compaction: true },
}

function assertWidths(lines: readonly string[], width: number, label: string): void {
  for (const l of lines) {
    assert.ok(visibleWidth(l) <= width, `${label}: visibleWidth ${visibleWidth(l)} > ${width} :: ${stripTerminalSequences(l)}`)
  }
}

function assertBudgetInvariant(b: MutableBandBudget, rows: number): void {
  assert.ok(
    b.totalMutableRows <= Math.max(1, rows - 1),
    `budget exceeded at rows=${rows}: total=${b.totalMutableRows} mode=${b.mode}`,
  )
  assert.ok(b.toolBoxMaxRows >= 0 && b.autocompleteMaxRows >= 0 && b.editorMaxRows >= 0)
  assert.equal(b.statusBarRows, b.mode === 'normal' && rows >= 10 ? 2 : 1, `statusBarRows at rows=${rows} mode=${b.mode}`)
  if (rows <= 6) {
    assert.equal(b.mode, 'tiny')
    assert.equal(b.toolBoxMaxRows, 0)
    assert.equal(b.cardMaxRows, 0)
    assert.equal(b.autocompleteMaxRows, 0)
  } else if (b.mode === 'card') {
    assert.equal(b.toolBoxMaxRows, 0)
    assert.equal(b.autocompleteMaxRows, 0)
    assert.equal(b.editorMaxRows, 1)
  }
}

test('computeMutableBandBudget exhaustive terminalRows 2..40 across card/editor/occupancy states', () => {
  let count = 0
  for (let rows = 2; rows <= 40; rows++) {
    for (const cardActive of [false, true]) {
      for (const desiredCardRows of [0, 1, 2, 3, 4, 6, 12, 30]) {
        for (const editorOccupiedRows of [undefined, 1, 3, 8, 20]) {
          const b = computeMutableBandBudget(rows, {
            cardActive,
            desiredCardRows,
            ...(editorOccupiedRows !== undefined ? { editorOccupiedRows } : {}),
          })
          assertBudgetInvariant(b, rows)
          count++
        }
      }
    }
  }
  assert.equal(count, 39 * 2 * 8 * 5)
})

test('renderScrollToEndIndicator returns a compact themed label without hardcoded dark background', () => {
  const raw = renderScrollToEndIndicator('en')
  assert.equal(typeof raw, 'string')
  assert.ok(!raw.includes('\n') && !raw.includes('\r'), 'indicator is a single-line label')
  const plain = stripTerminalSequences(raw)
  assert.ok(plain.includes('↓') && plain.includes('To latest'), `readable jump-to-end label: ${plain}`)
  assert.ok(stripTerminalSequences(renderScrollToEndIndicator('zh')).includes('回到最新'))
  assert.ok(visibleWidth(raw) > 0 && visibleWidth(raw) <= 16, `compact indicator width: ${visibleWidth(raw)}`)
  assert.ok(raw.includes('\x1b['), 'uses theme semantic/inverse styling')
  assert.ok(!raw.includes('\x1b[48;'), `no explicit background color block: ${JSON.stringify(raw)}`)
  assert.ok(
    !/\x1b\[(?:40|41|42|43|44|45|46|47|100|101|102|103|104|105|106|107)m/.test(raw),
    `no hardcoded SGR background color: ${JSON.stringify(raw)}`,
  )
})

test('AltScreen budget reserves >=1 ScrollView row for rows 2..40 and StatusBar fits 20/32/40/80/120 matrix', () => {
  const widths = [20, 32, 40, 80, 120]
  for (let rows = 2; rows <= 40; rows++) {
    for (const cardActive of [false, true]) {
      for (const desiredCardRows of [0, 2, 6, 18]) {
        for (const editorOccupiedRows of [0, 3, 16]) {
          const b = computeMutableBandBudget(rows, { cardActive, desiredCardRows, editorOccupiedRows })
          assertBudgetInvariant(b, rows)
          assert.ok(b.totalMutableRows <= rows - 1, `at least 1 row left for ScrollView at rows=${rows}`)
          if (rows <= 6) assert.equal(b.mode, 'tiny')

          const bar = new StatusBar({
            ...status,
            permission: 'danger-full-access',
            planPending: true,
            planMode: true,
            mode: 'ptc',
            contextPercent: 85,
            cacheHitPercent: 86,
          })
          bar.setMaxRows(b.statusBarRows)
          for (const w of widths) {
            for (const compact of [false, true]) {
              bar.setCompact(compact)
              const lines = bar.render(w)
              assert.ok(lines.length <= b.statusBarRows, `rows=${rows} w=${w} compact=${compact} exceeds statusBarRows`)
              assertWidths(lines, w, `statusbar rows=${rows} w=${w} compact=${compact}`)
            }
          }
        }
      }
    }
  }
})

test('width matrix 20/32/40/80/120 with CJK+emoji: BannerHeader, LiveActivityBar, ProcessRowView, StatusBar, cards all fit', () => {
  const banner = new BannerHeader({ version: '0.1.0', status, init })
  const toolbox = new LiveActivityBar()
  toolbox.toolStarted('c1', 'edit_工具🔧', '{"path":"很长的中文路径/文件名称/子目录/file-name-with-very-long-token.ts"}')
  toolbox.toolCallDelta('c2', 'bash_执行🚀', '{"command":"echo 中文与emoji👋🏽混合输出测试很长的命令参数"}')

  const toolRow = new ProcessRowView(['• Edited src/超长目录名称/组件渲染器🚀.ts +2 -1'])
  const sbar = new StatusBar({ ...status, contextPercent: undefined, contextWindow: undefined, contextTokens: undefined })

  const cardSlotTest = (rows: number) => {
    const mt = new MemoryTerminal(80, rows)
    const tui = new TuiMainScreen(mt)
    const card = new ApprovalCard({ requestId: 'a1', toolName: 'bash_危险命令🔥', reason: '需要执行一个很长的命令理由与中文说明文本内容'.repeat(3) }, { onRespond() {} }, { locale: 'zh' })
    card.setMaxRows(Math.max(2, rows - 3))
    return { card, tui }
  }
  const qCard = new QuestionCard('q1', [
    { id: 'q1', question: '这是一个包含 emoji 🚀 与较长中文描述的问题标题用来验证多行折行不越界', options: [{ label: '选项 A 中文与 emoji 🧪' }, { label: 'B' }] },
  ], { onSubmit() {}, onCancel() {} }, { locale: 'zh' })

  for (const w of [20, 32, 40, 80, 120]) {
    assertWidths(banner.render(w), w, 'banner')
    assertWidths(toolbox.render(w), w, 'toolbox')
    assertWidths(toolRow.render(w), w, 'process-row')
    assertWidths(sbar.render(w), w, 'statusbar')
    qCard.setMaxRows(8)
    assertWidths(qCard.render(w), w, 'qcard')
    for (const r of [2, 3, 4, 7]) {
      const { card, tui } = cardSlotTest(r)
      card.setMaxRows(r)
      assertWidths(card.render(w), w, `approval card maxRows=${r}`)
      assert.ok(card.render(w).length <= r)
      tui.stop()
    }
  }
})

test('LiveActivityBar maxRows setting, activeCount and clear semantics', () => {
  const box = new LiveActivityBar()
  assert.ok(box instanceof LiveActivityBar)
  for (let i = 0; i < 20; i++) box.toolCallDelta(`t${i}`, `tool_${i}`, `{"arg":${i}}`)
  box.setMaxRows(5)
  assert.equal(box.getMaxRows(), 5)
  assert.equal(box.render(80).length, 1)
  box.setMaxRows(0)
  assert.equal(box.getMaxRows(), 0)
  assert.equal(box.render(80).length, 0)
  assert.equal(box.activeCount, 20)
  box.toolFinished('t0')
  assert.equal(box.activeCount, 19)
  box.clear()
  assert.equal(box.activeCount, 0)
  assert.equal(box.render(80).length, 0)
})

test('StatusBar stays two rows, hides unavailable usage, degrades by priority and respects the right inset', () => {
  const home = '/Users/tester'
  const base: StatusSnapshot = {
    ...status,
    model: 'deepseek-chat',
    effort: 'high',
    permission: 'auto',
    mode: 'standard',
    planMode: false,
    branch: 'main',
    cwd: '/Users/tester/projects/dsh-cli',
    cacheHitPercent: 86.4,
    contextPercent: 42,
  }
  const bar = new StatusBar(base, { homeDir: home })
  const wide = bar.render(120)
  assert.equal(wide.length, 2, 'wide status bar stays two fixed rows')
  for (const line of wide) assert.equal(visibleWidth(line), 120, 'status rows fill the terminal width')
  const row1 = stripTerminalSequences(wide[0] ?? '')
  const row2 = stripTerminalSequences(wide[1] ?? '')
  assert.ok(row1.startsWith('  deepseek-chat · high'), row1)
  assert.ok(row1.trimEnd().endsWith('auto'), row1)
  assert.ok(row2.startsWith('  main ~/projects/dsh-cli'), row2)
  assert.ok(row2.includes('ctx 42% · cache 86%'), row2)
  assert.ok(row2.trimEnd().endsWith('cache 86%'), row2)
  assert.ok(!row1.includes('ctx') && !row1.includes('cache'), 'usage stays on row two only')
  assert.ok(!row1.includes('~/projects'), 'branch/path stays on row two only')

  // Unavailable context/cache items disappear as a whole instead of showing `--` placeholders.
  bar.setStatus({ ...base, cacheHitPercent: undefined, contextPercent: undefined })
  const unavailable = bar.render(120).map((line) => stripTerminalSequences(line))
  assert.equal(unavailable.length, 2)
  assert.ok(!unavailable.join('\n').includes('cache'), unavailable.join('\n'))
  assert.ok(!unavailable.join('\n').includes('ctx'), unavailable.join('\n'))
  assert.ok(!unavailable.join('\n').includes('--'), unavailable.join('\n'))
  assert.equal(formatCacheHitLabel(undefined), 'cache hit --')
  assert.equal(formatCacheHitLabel({ ...base, cacheHitPercent: 86 }), 'cache hit 86%')
  assert.equal(formatCacheHitLabel({ ...base, cacheHitPercent: 99.99 }), 'cache hit 99.9%')
  // Context falls back to tokens / window when contextPercent is absent.
  bar.setStatus({ ...base, contextPercent: undefined, contextTokens: 420, contextWindow: 1000, cacheHitPercent: undefined })
  const tokensRow = stripTerminalSequences(bar.render(120)[1] ?? '')
  assert.ok(tokensRow.includes('ctx 42%'), tokensRow)
  assert.ok(!tokensRow.includes('cache'), tokensRow)
  bar.setStatus(base)

  // Narrow width drops effort first, then plan/mode badges, then truncates the model.
  bar.setStatus({ ...base, planMode: true, mode: 'ptc' })
  const at41 = stripTerminalSequences(bar.render(41)[0] ?? '')
  assert.ok(at41.includes('high') && at41.includes('auto · plan · ptc'), at41)
  const at40 = stripTerminalSequences(bar.render(40)[0] ?? '')
  assert.ok(at40.includes('deepseek-chat') && !at40.includes('high'), at40)
  assert.ok(at40.includes('auto · plan · ptc'), at40)
  const at33 = stripTerminalSequences(bar.render(33)[0] ?? '')
  assert.ok(at33.includes('deepseek-chat') && at33.includes('auto'), at33)
  assert.ok(!at33.includes('plan') && !at33.includes('ptc'), at33)
  assert.ok(!at33.includes('high'), at33)
  const at18 = stripTerminalSequences(bar.render(18)[0] ?? '')
  assert.ok(at18.includes('deepseek-chat') && !at18.includes('auto'), at18)
  const at10 = stripTerminalSequences(bar.render(10)[0] ?? '')
  assert.ok(at10.includes('…'), `extreme narrow truncates the model: ${at10}`)
  bar.setStatus(base)

  // Row two drops cache first, then context, then truncates the branch/path while keeping the location.
  const row2At40 = stripTerminalSequences(bar.render(40)[1] ?? '')
  assert.ok(row2At40.includes('ctx 42%') && !row2At40.includes('cache'), row2At40)
  assert.ok(row2At40.startsWith('  main ~/projects/dsh-cli'), row2At40)
  const row2At32 = stripTerminalSequences(bar.render(32)[1] ?? '')
  assert.ok(!row2At32.includes('ctx') && !row2At32.includes('cache'), row2At32)
  assert.ok(row2At32.includes('main ~/projects/dsh-cli'), row2At32)
  const row2At24 = stripTerminalSequences(bar.render(24)[1] ?? '').trimEnd()
  assert.ok(row2At24.startsWith('  main ~/'), row2At24)
  assert.ok(row2At24.includes('…/') && row2At24.endsWith('dsh-cli'), row2At24)

  // Very long paths truncate from the middle preserving ~/ and the tail directory.
  bar.setStatus({ ...base, cwd: '/Users/tester/very/long/nested/deep/inside/directory/repo' })
  for (const w of [1, 2, 3, 20, 32, 40, 52, 80, 120]) {
    const lines = bar.render(w)
    assert.equal(lines.length, 2)
    assertWidths(lines, w, `statusbar 2-row w=${w}`)
    const plain = lines.map(stripTerminalSequences).join('\n')
    assert.ok(!plain.includes('context'), 'no context label at any width')
    assert.ok(!plain.includes('ctrl+t'), 'no hints in bottom bar')
    assert.ok(!plain.includes('tok/s'), 'tok/s stays out of bottom bar')
  }
  bar.setStatus({ ...base, cwd: '/Users/tester/very/long/nested/deep/inside/directory/repo' })
  const truncatedRow = stripTerminalSequences(bar.render(40)[1] ?? '')
  assert.ok(truncatedRow.startsWith('  main ~/'), truncatedRow)
  assert.ok(truncatedRow.includes('…/'), truncatedRow)
  assert.ok(truncatedRow.includes('repo'), truncatedRow)

  // Worktree marker is preserved ahead of the home-relative path on row two.
  bar.setStatus({
    ...base,
    worktreePath: '/Users/tester/worktrees/dsh-cli-feature',
    cwd: '/Users/tester/worktrees/dsh-cli-feature',
  })
  const wt = stripTerminalSequences(bar.render(120)[1] ?? '')
  assert.ok(wt.includes('wt:dsh-cli-feature ~/worktrees/dsh-cli-feature'), wt)

  // Permission/plan/mode badge colors remain.
  bar.setStatus({ ...base, permission: 'auto', planMode: true, mode: 'ptc' })
  const badgeRaw = bar.render(120)[0] ?? ''
  const badgeText = stripTerminalSequences(badgeRaw)
  assert.ok(badgeText.includes('auto · plan · ptc'), badgeText)
  assert.ok(badgeRaw.includes('38;2;192;132;252'), 'plan badge uses purple truecolor highlight')
  assert.ok(!badgeText.includes('queued'))
  assert.equal(formatPlanLabel({ ...base, planMode: false, planPending: true }), 'plan(queued)')

  // Right inset shifts status content into the main column and pads the full row width.
  let inset = 36
  const insetBar = new StatusBar(base, { homeDir: home, getRightInset: () => inset })
  const insetRaw = insetBar.render(120)
  const insetPlain = insetRaw.map((line) => stripTerminalSequences(line))
  assert.equal(insetPlain.length, 2)
  for (const line of insetRaw) assert.equal(visibleWidth(line), 120)
  for (const line of insetPlain) assert.equal(line.slice(84).trim(), '', `right inset stays blank: ${JSON.stringify(line)}`)
  assert.ok(insetPlain[0]?.slice(0, 84).includes('auto'), insetPlain[0])
  assert.ok(insetPlain[1]?.slice(0, 84).includes('cache 86%'), insetPlain[1])
  assert.ok(insetPlain[1]?.slice(0, 84).includes('ctx 42%'), insetPlain[1])
  inset = 0
  const unscoped = stripTerminalSequences(insetBar.render(120)[0] ?? '')
  assert.ok(unscoped.trimEnd().endsWith('auto'), 'inset change invalidates the cached rows')

  // HintBar honours the same inset.
  let hintInset = 30
  const hintInsetBar = new HintBar({ getRightInset: () => hintInset })
  hintInsetBar.setHint('主列提示')
  const hintRaw = hintInsetBar.render(80)[0] ?? ''
  const hintPlain = stripTerminalSequences(hintRaw)
  assert.equal(visibleWidth(hintRaw), 80)
  assert.ok(hintPlain.slice(0, 50).includes('主列提示'), hintPlain)
  assert.equal(hintPlain.slice(50).trim(), '', 'hint stays inside the main column')
  hintInset = 0
  assert.ok(stripTerminalSequences(hintInsetBar.render(80)[0] ?? '').includes('主列提示'))

  // Compact one-row fallback follows model -> badges -> path priority and drops cache usage whole.
  const compact = new StatusBar({ ...base, cwd: '/Users/tester/very/long/nested/repo' }, { homeDir: home })
  compact.setMaxRows(1)
  const compactWide = stripTerminalSequences(compact.render(120)[0] ?? '')
  assert.ok(compactWide.includes('deepseek-chat'), compactWide)
  assert.ok(compactWide.includes('auto'), compactWide)
  assert.ok(compactWide.includes('~/very/long/nested/repo'), compactWide)
  assert.ok(compactWide.includes('cache 86%'), compactWide)
  assert.equal(compact.render(44).length, 1)
  const compactNarrow = stripTerminalSequences(compact.render(44)[0] ?? '')
  assert.ok(compactNarrow.includes('deepseek-chat'), compactNarrow)
  assert.ok(compactNarrow.includes('auto'), compactNarrow)
  assert.ok(!compactNarrow.includes('cache'), 'narrow compact drops cache usage as a whole item')
  assert.ok(!/cache \d*…/.test(compactNarrow))
  const tiny = stripTerminalSequences(compact.render(18)[0] ?? '')
  assert.ok(tiny.includes('deepseek-chat'), tiny)
  assert.ok(visibleWidth(tiny) <= 18)
  compact.setMaxRows(2)
  compact.setCompact(true)
  assert.equal(compact.render(80).length, 1, 'explicit compact stays one row')
  compact.setCompact(false)
  for (const w of [1, 2, 3, 20, 32, 40, 80, 120]) {
    compact.setMaxRows(2)
    assertWidths(compact.render(w), w, `statusbar wrap w=${w}`)
    compact.setMaxRows(1)
    assertWidths(compact.render(w), w, `statusbar compact w=${w}`)
  }

  // Path helpers: home boundary, exact home, absolute paths elsewhere, middle truncation.
  assert.equal(formatHomeRelativePath('/Users/tester', home), '~')
  assert.equal(formatHomeRelativePath('/Users/tester/a/b', home), '~/a/b')
  assert.equal(formatHomeRelativePath('/Users/tester2/a', home), '/Users/tester2/a')
  assert.equal(formatHomeRelativePath('/tmp/work', home), '/tmp/work')
  assert.equal(truncatePathLabel('~/work/very-long-directory/repo', 18), '~/…/repo')
  assert.ok(visibleWidth(truncatePathLabel('~/超长目录名称/末尾目录', 12)) <= 12)
  assert.equal(formatContextLabel(status), 'ctx --')
  assert.equal(formatPlanLabel({ ...status, planMode: false }), '')

  assertWidths(new StatusDetailView(status, init, 'en').render(40), 40, 'statusDetail')
  const mcpLines = new McpStatusView(init.mcpServers, 'en').render(120).map(stripTerminalSequences).join('\n')
  assert.ok(mcpLines.includes('credential not ready'), 'MCP lastError surfaced')
})

test('HintBar renders contextual and transient hints outside the bottom bar', () => {
  const hint = new HintBar()
  assert.deepEqual(hint.render(80), [''], 'empty hint row keeps its single reserved row to avoid layout jumps')
  hint.setHint('再按一次 Ctrl+C 退出')
  const line = stripTerminalSequences(hint.render(80)[0] ?? '')
  assert.ok(line.includes('再按一次 Ctrl+C 退出'))
  hint.setHint(null)
  assert.deepEqual(hint.render(80), [''], 'clearing the hint returns to the reserved blank row')
  hint.setMaxRows(0)
  assert.deepEqual(hint.render(80), [])
  hint.setMaxRows(1)
  for (const w of [1, 2, 3, 20, 40, 80, 120]) {
    assertWidths(hint.render(w), w, `hint bar w=${w}`)
  }
})

test('ApprovalCard safely renders localized displayReason and reason objects', () => {
  const localized = new ApprovalCard(
    {
      requestId: 'ap-loc',
      toolName: 'bash',
      displayReason: { en: 'Run shell command?', zh: '是否执行命令？' },
    },
    { onRespond() {} },
  )
  localized.setMaxRows(6)
  const localizedText = localized.render(80).map(stripTerminalSequences).join('\n')
  assert.ok(localizedText.includes('是否执行命令？') || localizedText.includes('Run shell command?'), localizedText)
  assertWidths(localized.render(80), 80, 'localized approval')

  const fallback = new ApprovalCard(
    {
      requestId: 'ap-loc-fallback',
      toolName: 'edit',
      reason: { en: '', zh: '原因对象' },
      displayReason: { en: '   ' },
    },
    { onRespond() {} },
  )
  fallback.setMaxRows(6)
  const fallbackText = fallback.render(80).map(stripTerminalSequences).join('\n')
  assert.ok(fallbackText.includes('原因对象'), fallbackText)

  const nonString = new ApprovalCard(
    {
      requestId: 'ap-loc-nonstring',
      toolName: 'bash',
      displayReason: { en: 42 } as unknown as Record<string, string>,
    },
    { onRespond() {} },
  )
  assert.doesNotThrow(() => nonString.render(80))
})

test('bottom-left overlays: /models, /effort (opaque + unsupported), /worktree, /permission (auto risk), /resume', () => {
  const mt = new MemoryTerminal(100, 30)
  const tui = new TuiMainScreen(mt)
  tui.start()
  const seenOptions: Array<{ anchor?: string } | undefined> = []
  const origShow = tui.showOverlay.bind(tui)
  tui.showOverlay = ((comp, opts) => {
    seenOptions.push(opts)
    return origShow(comp, opts)
  }) as typeof tui.showOverlay

  try {
    const ctrls = [
      showModelSelector(tui, init, status, () => {}),
      showPermissionSelector(tui, init.permissions, status.permission, () => {}),
      showWorktreeSelector(tui, { isGitRepo: true, currentPath: status.cwd, items: [{ path: '/tmp/wt1', branch: 'feat-x', active: true, managed: false }] }, () => {}),
      showResumeSelector(tui, [{ id: 's1', title: '历史会话 1' }], () => {}),
    ]
    for (const c of ctrls) c.close()

    const effortRes = showEffortSelector(tui, init.providers[0]?.models[0]?.reasoning?.efforts ?? [], 'e-xhigh', () => {}, undefined, 'zh')
    assert.equal(effortRes.supported, true)
    assert.equal(effortRes.list.getSelectedItem()?.label, 'XHigh Opaque')
    const effortLines = renderPlainTree(effortRes.list)
    assert.ok(effortLines.some((l) => l.includes('▲')), `expected slider triangle in effort overlay:\n${effortLines.join('\n')}`)
    assert.ok(effortLines.some((l) => l.includes('Faster') && l.includes('Smarter')))
    effortRes.close()

    const unsupported = showEffortSelector(tui, [], undefined, () => {}, undefined, 'zh')
    assert.equal(unsupported.supported, false)
    assert.ok(renderPlainTree(unsupported.list).some((l) => l.includes('不支持')))
    unsupported.close()

    assert.equal(seenOptions.length, 6)
    for (const o of seenOptions) {
      assert.equal(o?.anchor, 'bottom-left')
    }

    // Geometry check: full-width overlay covers col=0..termWidth without exposing editor border lines
    let pickedModel: { provider: string; model: string; effort?: string } | null = null
    const multiInit: RuntimeInitResult = {
      ...init,
      providers: [
        {
          id: 'p-a',
          displayName: 'Provider A',
          models: [
            {
              id: 'model-a',
              name: 'Model A',
              reasoning: {
                efforts: [
                  { id: 'low', name: 'low' },
                  { id: 'high', name: 'high' },
                  { id: 'max', name: 'max' },
                ],
                defaultEffort: 'low',
              },
            },
          ],
        },
        {
          id: 'p-b',
          displayName: 'Provider B',
          models: [{ id: 'model-b', name: 'Model B' }],
        },
      ],
    }
    const geom = showModelSelector(
      tui,
      multiInit,
      { provider: 'p-a', model: 'model-a', effort: 'low' },
      (c) => {
        pickedModel = c
      },
      undefined,
      'en',
    )
    tui.renderNow()
    const bounds = geom.handle.getBounds()
    assert.ok(bounds)
    assert.equal(bounds.col, 0, `expected full-width col=0, got ${bounds.col}`)
    assert.equal(bounds.width, tui.terminal.columns, `expected full-width overlay=${tui.terminal.columns}, got ${bounds.width}`)
    const modelLines = geom.list.render(tui.terminal.columns).map((l) => stripTerminalSequences(l))
    for (const line of modelLines) {
      assert.equal(visibleWidth(line), tui.terminal.columns, `every overlay line must pad to full width to mask editor borders: "${line}"`)
    }
    // Right arrow advances inline effort slider from low -> high, Enter submits both model and effort
    geom.list.handleInput('\x1b[C')
    geom.list.handleInput('\r')
    assert.deepEqual(pickedModel, { provider: 'p-a', model: 'model-a', effort: 'high' })
    geom.close()
    tui.renderNow()
    assert.equal(seenOptions[6]?.anchor, 'bottom-left')

  } finally {
    tui.stop()
  }
})

test('ApprovalCard & QuestionCard: keys/numbers, pagination, custom input, maxRows and focus restore via InlineCardSlot', () => {
  const mt = new MemoryTerminal(80, 24)
  const tui = new TuiMainScreen(mt)
  const editor = new DshEditor(tui, editorTheme)
  tui.addChild(editor)
  tui.setFocus(editor)
  tui.start()

  try {
    const slot = new InlineCardSlot(tui, () => editor)
    tui.addChild(slot)

    let approvalOutcome: string | null = null
    const approval = new ApprovalCard(
      { requestId: 'ap-1', toolName: 'bash', reason: 'rm tmp' },
      { onRespond: (o) => { approvalOutcome = o } },
    )
    slot.mount(approval)
    assert.equal(tui.getFocusedComponent(), approval)
    slot.dismiss()
    // mount again via new card to test focus return after closing
    approvalOutcome = null
    const approval2 = new ApprovalCard({ requestId: 'ap-2', toolName: 'bash' }, { onRespond: (o) => { approvalOutcome = o } })
    slot.mount(approval2)
    tui['handleTerminalInput']('2')
    assert.equal(approvalOutcome, 'rejected')
    assert.equal(tui.getFocusedComponent(), approval2, 'card still mounted until app/slot dismisses')

    slot.dismiss()
    assert.equal(tui.getFocusedComponent(), editor)

    const answers: unknown[] = []
    const qCard = new QuestionCard(
      'q-req-1',
      [
        { id: 'q1', question: '单选?', options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'q2', question: '多选?', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
        { id: 'q3', question: '自由输入?', options: [] },
      ],
      { onSubmit: (a) => answers.push(a), onCancel() {} },
    )
    qCard.setMaxRows(4)
    slot.mount(qCard)

    qCard.handleInput('2') // selects B and advances to q2
    assert.equal(qCard.currentQuestionIndex, 1)
    qCard.handleInput('1') // toggles X
    qCard.handleInput('2') // toggles Y
    qCard.handleInput('\r') // confirms q2 -> advances to q3 (free text -> editingCustom)
    assert.equal(qCard.currentQuestionIndex, 2)
    for (const ch of '自定义中文答案') qCard.handleInput(ch)
    qCard.setMaxRows(6)
    assertWidths(qCard.render(40), 40, 'question custom editing')
    qCard.handleInput('\r') // commits q3 -> submits

    assert.equal(answers.length, 1)
    const ans = (answers[0] as { answers: Array<{ id: string; selected: string[]; custom?: string }> }).answers
    assert.deepEqual(ans[0], { id: 'q1', selected: ['B'] })
    assert.deepEqual(ans[1]?.selected, ['X', 'Y'])
    assert.equal(ans[2]?.custom, '自定义中文答案')

    slot.dismiss()
    assert.equal(tui.getFocusedComponent(), editor)
    assert.equal(qCard.render(20).length <= 6, true)
  } finally {
    tui.stop()
  }
})

test('TranscriptContainer append-only helpers preserve references, insert 1-row breathing gap and keep blockCount semantics', () => {
  const t = new TranscriptContainer()
  const banner = new BannerHeader({ version: '0.1.0', status, init })
  t.appendBanner(banner)
  assert.equal(t.children[0], banner)
  assert.equal(t.blockCount, 1)
  const md = t.appendAssistantMarkdown('hello')
  t.appendUserMessage('user 中文')
  t.appendProcessRow(new ProcessRowView(['• Edited README.md +1 -1']))
  t.appendDivider('新会话')
  assert.equal(t.blockCount, 5)
  assert.equal(t.children[0], banner)
  const spacerLines = t.children[1]?.render(80) ?? []
  assert.equal(spacerLines.length, 1)
  assert.equal(stripTerminalSequences(spacerLines[0] ?? ''), '')
  assert.equal(t.children[2], md)
  // banner + 4 subsequent logical blocks * (1 spacer + 1 component) = 1 + 8 = 9 children
  assert.equal(t.children.length, 9)
  const beforeChildren = [...t.children]
  md.setText('hello world')
  const rendered = t.render(80)
  assertWidths(rendered, 80, 'transcript')
  assert.equal(t.children[0], beforeChildren[0])
  assert.equal(t.children.length, beforeChildren.length)
  t.appendStaticLines(['detail line'])
  assert.equal(t.children.length, beforeChildren.length + 2)
  assert.equal(t.blockCount, 6)

  t.resetWithBanner(banner)
  assert.equal(t.children.length, 1)
  assert.equal(t.children[0], banner)
  assert.equal(t.blockCount, 1)
})

test('renderers re-exports computeLineChanges from diff-lines', () => {
  assert.equal(computeLineChanges, computeDiffLinesRef)
})

test('TranscriptContainer keeps adjacent process blocks gap-free while preserving content boundaries and blockCount', () => {
  const t = new TranscriptContainer()
  const banner = new BannerHeader({ version: '0.1.0', status, init })
  t.appendBanner(banner)
  const firstProcess = t.appendProcessRow(new ProcessRowView(['▸ Thought 6s']))
  const secondProcess = t.appendProcessRow(new ProcessRowView(['• Edited src/tui/app.ts +3 -2', '  context line']))
  const thirdProcess = t.appendProcessRow(new ProcessRowView(['✗ bash exit 1']))
  const assistant = t.appendAssistantMarkdown('回答正文')
  assert.equal(t.children[0], banner)
  assert.equal(t.children[2], firstProcess)
  assert.equal(t.children[3], secondProcess)
  assert.equal(t.children[4], thirdProcess)
  assert.equal(t.children[4]?.render(80).length, 1, 'process rows stay directly adjacent to prior process blocks')
  assert.equal(stripTerminalSequences(t.children[5]?.render(80)[0] ?? ''), '')
  assert.equal(t.children[6], assistant)
  assert.equal(t.blockCount, 5)
  for (const w of [10, 20, 40, 80, 120]) assertWidths(t.render(w), w, `gap-free process transcript w=${w}`)
})

test('Transcript layout blocks: aligned horizontal grid, subtle adaptive user band, clean AssistantMarkdownBlock', () => {
  const t = new TranscriptContainer('zh', 'light', {
    background: { r: 251, g: 246, b: 238 },
    foreground: { r: 43, g: 42, b: 39 },
  })
  const banner = new BannerHeader({ version: '0.1.0', status, init })
  t.appendBanner(banner)

  const userBlock = t.appendUserMessage('你好世界🚀 第一行提问内容\n第二行补充说明与路径 src/tui/renderers.ts')
  for (const w of [1, 2, 3, 20, 40, 80, 120]) {
    const lines = userBlock.render(w)
    assertWidths(lines, w, `userBlock w=${w}`)
    assert.ok(lines.length >= 2, `expected multi-line or wrapped user lines at w=${w}`)
  }
  const user80Raw = userBlock.render(80)
  const expectedLightBg = userMessageBgAnsi('light', {
    background: { r: 251, g: 246, b: 238 },
    foreground: { r: 43, g: 42, b: 39 },
  })
  const expectedLightFg = userMessageFgAnsi('light')
  assert.equal(USER_MESSAGE_FG_HEX.light, '#1b52c4')
  assert.equal(USER_MESSAGE_FG_HEX.dark, '#6ea4ff')
  assert.ok(user80Raw.every((l) => l.includes(expectedLightBg)), 'all user rows share subtle 0.045 neutral band')
  assert.ok(user80Raw.some((l) => l.includes(expectedLightFg)), 'user text uses appearance-tuned brand blue')
  // Symmetric bleed=1 inside padX=2 leaves 1 transparent space on left and right edges at w=80.
  assert.ok(user80Raw.every((l) => l.startsWith(' \x1b[48;2;') && l.endsWith('\x1b[0m ')), 'symmetric 1-col outer margin')
  const userPlain = user80Raw.map(stripTerminalSequences)
  assert.equal(userPlain[0]?.trim(), '', 'top breathing row inside subtle band')
  assert.equal(userPlain[userPlain.length - 1]?.trim(), '', 'bottom breathing row inside subtle band')
  assert.ok(userPlain[1]?.startsWith('  › 你好世界🚀'), userPlain[1])
  assert.ok(userPlain[2]?.startsWith('    第二行补充说明'), userPlain[2])

  // Switching appearance dynamically updates user text blue and neutral surface band.
  t.setSurfaceTheme('dark', {
    background: { r: 24, g: 26, b: 31 },
    foreground: { r: 230, g: 230, b: 230 },
  })
  const userDarkRaw = userBlock.render(80)
  assert.ok(userDarkRaw.some((l) => l.includes(userMessageFgAnsi('dark'))), 'switches to dark-surface brand blue')

  const md = t.appendAssistantMarkdown('第一段中文与 English 混排文本用于验证统一网格对齐与自动折行行为。\n\n第二段 **加粗** 内容。')
  assert.ok(md instanceof Markdown)
  assert.ok(md instanceof AssistantMarkdownBlock)
  const md80 = md.render(80)
  assert.ok(md80.length > 2, `expected wrapped multi-line markdown: ${md80.length}`)
  assert.ok(stripTerminalSequences(md80[0] ?? '').startsWith('  第一段中文'), stripTerminalSequences(md80[0] ?? ''))
  assert.ok(!stripTerminalSequences(md80[0] ?? '').includes('• '), 'final assistant reply drops bullet prefix')
  for (const w of [1, 2, 3, 20, 40, 80, 120]) {
    assertWidths(md.render(w), w, `AssistantMarkdownBlock w=${w}`)
  }
  for (const text of ['', '   ']) {
    const emptyMd = new AssistantMarkdownBlock(text)
    for (const w of [1, 2, 3, 20, 40]) assertWidths(emptyMd.render(w), w, `empty md w=${w}`)
  }

  // Subsequent user turns get 2 blank separator lines for clear turn grouping.
  t.appendUserMessage('第二轮提问')
  const secondUserSep = t.children[t.children.length - 2]
  assert.equal(secondUserSep?.render(80).length, 2, 'subsequent user turn gets 2-line turn breathing gap')

  t.appendProcessRow(new ProcessRowView(['▸ Thought 6s']))
  t.appendProcessRow(new ProcessRowView(['• Edited src/tui/renderers.ts +3 -2']))

  for (const w of [1, 2, 3, 20, 40, 80, 120]) assertWidths(t.render(w), w, `transcript full w=${w}`)
})

test('TurnProcessBlock: live │-rail, commentary folding, click-only summary toggle, and human duration formatting', () => {
  assert.equal(formatDurationCompact(500), '<1s')
  assert.equal(formatDurationCompact(45_000), '45s')
  assert.equal(formatDurationCompact(197_000), '3m 17s')
  assert.equal(formatDurationCompact(62_091_000), '17h 14m')

  const grid = createTranscriptGrid(80)
  assert.equal(grid.padX, 2)
  assert.equal(grid.bleed, 1)
  assert.equal(grid.innerWidth, 76)

  const turn = {
    turnId: 't-proc',
    userText: '检查架构',
    status: 'completed' as const,
    startedAt: 1_000,
    endedAt: 198_000,
    metrics: { tokensPerSecond: 215, outputTokens: 1200, decodeMs: 5580 },
    notices: ['Background subagent librarian finished.'],
    steps: [
      { kind: 'thinking' as const, text: '## 核对边界\n先看源码', durationMs: 3200 },
      { kind: 'assistant' as const, text: '中间播报：先核对核心模块。' },
      {
        kind: 'tool' as const,
        durationMs: 420,
        tool: {
          callId: 'c1',
          name: 'read',
          argumentsJson: '{"path":"src/tui/app.ts"}',
          finished: true,
          ok: true,
          summary: 'ok',
        },
      },
      { kind: 'assistant' as const, text: '最终答复：架构边界清晰。' },
    ],
  }

  const split = splitTurnProcessSteps(turn, { live: false })
  assert.equal(split.processSteps.length, 3, 'thinking + commentary + tool belong to process layer')
  assert.equal(split.finalAssistantSteps.length, 1, 'trailing assistant step stays as final answer')
  assert.equal(split.finalAssistantSteps[0]?.text, '最终答复：架构边界清晰。')

  let toggled = 0
  const block = new TurnProcessBlock(turn, 'zh', {
    live: false,
    expanded: false,
    onToggle: () => {
      toggled += 1
    },
  })

  const collapsedLines = block.render(100).map(stripTerminalSequences)
  assert.equal(collapsedLines.length, 1)
  assert.ok(collapsedLines[0]?.includes('▸ Worked 3m 17s · 215 tok/s · 1 step · 1 update'), collapsedLines[0])
  assert.ok(collapsedLines[0]?.includes('点击展开 · ⇧→ 过程'), collapsedLines[0])

  // Click on summary row (y=0) expands in-place with sidebar-aligned │ rail.
  const mouseBase = {
    button: 'left' as const,
    x: 5,
    y: 0,
    screenX: 5,
    screenY: 0,
    width: 100,
    height: 1,
    shift: false,
    alt: false,
    ctrl: false,
  }
  assert.equal(block.handleMouse({ ...mouseBase, type: 'press' })?.handled, true)
  assert.equal(block.handleMouse({ ...mouseBase, type: 'click' })?.render, true)
  assert.equal(block.isExpanded, true)
  assert.equal(toggled, 1)

  const expandedLines = block.render(100).map(stripTerminalSequences)
  assert.ok(expandedLines[0]?.includes('▾ Worked 3m 17s'), expandedLines[0])
  assert.ok(expandedLines.some((l) => l.includes('│ ○ Thought · 核对边界')), expandedLines.join('\n'))
  assert.ok(expandedLines.some((l) => l.includes('│ · 中间播报：先核对核心模块。')), expandedLines.join('\n'))
  assert.ok(expandedLines.some((l) => l.includes('│ ✓ read · src/tui/app.ts')), expandedLines.join('\n'))
  assert.ok(expandedLines.some((l) => l.includes('│ ℹ Background subagent librarian finished.')), expandedLines.join('\n'))
  assert.ok(!expandedLines.some((l) => l.includes('最终答复')), 'final answer never duplicates inside process rail')

  // Body lines (y > 0) must NOT intercept mouse events so text selection keeps working.
  assert.equal(block.handleMouse({ ...mouseBase, y: 2, type: 'press' }), undefined)
  assert.equal(block.handleMouse({ ...mouseBase, y: 2, type: 'click' }), undefined)

  for (const w of [10, 20, 40, 80, 120]) assertWidths(block.render(w), w, `TurnProcessBlock w=${w}`)
})

test('LiveActivityBar: B1 6-cell wave, 4 semantic rhythms, thinking headline, parallel A/B out-of-order recency, clock timer and 0-row gates', () => {
  let clock = 1_000_000
  const bar = new LiveActivityBar({ now: () => clock })
  assert.equal(bar.render(80).length, 0, 'idle renders 0 rows')

  // Thinking rhythm (DSH blue) + headline extraction + injected clock timer
  bar.thinkingDelta('## 分析排版层级\n逐行检查细节')
  const thinkRaw = bar.render(80)[0] ?? ''
  const thinkPlain = stripTerminalSequences(thinkRaw)
  assert.equal(bar.render(80).length, 1)
  assert.ok(thinkPlain.includes('Thinking'), thinkPlain)
  assert.ok(thinkPlain.includes('分析排版层级'), thinkPlain)
  assert.ok(thinkPlain.includes('(0s · esc to interrupt)'), thinkPlain)
  assert.equal(visibleWidth(sliceByColumn(thinkRaw, 0, 6)), 6, 'wave occupies exactly 6 visible columns')
  const firstWave = stripTerminalSequences(sliceByColumn(thinkRaw, 0, 6))
  bar.advanceTick()
  const nextThinkRaw = bar.render(80)[0] ?? ''
  const nextWave = stripTerminalSequences(sliceByColumn(nextThinkRaw, 0, 6))
  assert.notEqual(nextWave, firstWave, 'advanceTick advances the continuous phase wave')
  assert.equal(visibleWidth(sliceByColumn(nextThinkRaw, 0, 6)), 6)
  clock += 6500
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('(6s · esc to interrupt)'), 'timer advances with injected clock')

  // Exploring rhythm (clear cyan, Reading)
  bar.toolStarted('A', 'read', '{"file_path":"src/tui/renderers.ts"}')
  const exploreRaw = bar.render(80)[0] ?? ''
  const explorePlain = stripTerminalSequences(exploreRaw)
  assert.ok(explorePlain.includes('Reading'), explorePlain)
  assert.ok(explorePlain.includes('renderers.ts'), explorePlain)
  assert.ok(!explorePlain.includes('Thinking'), 'tool activity supersedes thinking')

  // Acting rhythm (warm amber, Running) + parallel (+1) — B started after A is newest
  bar.toolStarted('B', 'bash', '{"command":"pnpm run test"}')
  assert.equal(bar.activeCount, 2)
  const actingRaw = bar.render(80)[0] ?? ''
  const actingPlain = stripTerminalSequences(actingRaw)
  assert.ok(actingPlain.includes('Running') && actingPlain.includes('pnpm run test'), actingPlain)
  assert.ok(actingPlain.includes('(+1)'), actingPlain)
  assert.notEqual(extractTruecolorCodes(exploreRaw).join(','), extractTruecolorCodes(actingRaw).join(','), 'exploring vs acting color palettes differ')

  // Out-of-order delta on A brings A back to main display even at identical clock timestamp
  bar.toolCallDelta('A', undefined, ' ')
  const backToA = stripTerminalSequences(bar.render(80)[0] ?? '')
  assert.ok(backToA.includes('renderers.ts') || backToA.includes('Reading'), backToA)
  assert.ok(backToA.includes('(+1)'), backToA)

  // B finishes first (out-of-order result) -> A remains, no (+N)
  bar.toolFinished('B')
  assert.equal(bar.activeCount, 1)
  const afterBFinish = stripTerminalSequences(bar.render(80)[0] ?? '')
  assert.ok(!afterBFinish.includes('(+1)'), afterBFinish)
  assert.ok(afterBFinish.includes('Reading'), afterBFinish)
  bar.toolFinished('A')
  assert.equal(bar.activeCount, 0)
  // thinking was superseded by tool and no active tool -> idle without assistant output renders 0 rows unless thinking resumes
  bar.thinkingDelta('继续分析')
  assert.equal(bar.render(80).length, 1)

  // Waiting rhythm (calm cyan swell, Waiting)
  bar.toolStarted('W', 'wait_agent', '{"ids":["agent-1"]}')
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('Waiting'))
  bar.toolFinished('W')

  // Searching & Browsing & Editing & Calling & Delegating verbs
  bar.toolStarted('G', 'grep', '{"pattern":"TODO"}')
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('Searching'))
  bar.toolFinished('G')
  bar.toolStarted('S', 'web_search', '{"queries":["tui wave"]}')
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('Browsing'))
  bar.toolFinished('S')
  bar.toolStarted('E', 'edit', '{"path":"src/x.ts"}')
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('Editing'))
  bar.toolFinished('E')

  // Assistant body output with no active tools renders 0 rows
  bar.thinkingDelta('tail thinking')
  bar.assistantDelta('正式回答开始')
  assert.equal(bar.render(80).length, 0, 'assistant output with no active tools renders 0 rows')

  // maxRows <= 0 hides even with active tools
  bar.toolStarted('X', 'bash', '{"command":"sleep 1"}')
  bar.setMaxRows(0)
  assert.equal(bar.render(80).length, 0)
  bar.setMaxRows(3)
  assert.equal(bar.render(80).length, 1)
  assertWidths(bar.render(20), 20, 'activity w=20')

  for (const w of [1, 2, 3, 20, 40, 80, 120]) {
    assertWidths(bar.render(w), w, `activity w=${w}`)
  }
  bar.clear()
  assert.equal(bar.activeCount, 0)
  assert.equal(bar.render(80).length, 0)
})

test('LiveActivityBar holds the last activity for 3s before Waiting… and switches directly on new activity', () => {
  let clock = 2_000_000
  const bar = new LiveActivityBar({ now: () => clock })

  bar.setRunning(true)
  const initial = bar.render(80)
  assert.equal(initial.length, 1, 'running turn shows one row before first activity')
  assert.ok(stripTerminalSequences(initial[0] ?? '').includes('Waiting…'), initial[0])

  bar.toolStarted('gap-1', 'read', '{"path":"src/a.ts"}')
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('Reading'))
  bar.toolFinished('gap-1')
  const gapStart = clock

  const renderAt = (offset: number): string => {
    clock = gapStart + offset
    const lines = bar.render(80)
    assert.equal(lines.length, 1, 'gap between sub-actions stays visible instead of collapsing')
    return stripTerminalSequences(lines[0] ?? '')
  }

  const at1000 = renderAt(1000)
  assert.ok(at1000.includes('Reading') && at1000.includes('src/a.ts'), at1000)
  assert.ok(!at1000.includes('Waiting…'), 'no Waiting flash during the 3s hold window')
  const at2900 = renderAt(2900)
  assert.ok(at2900.includes('Reading'), at2900)
  assert.ok(!at2900.includes('Waiting…'), 'still holds the last tool at 2900ms')
  const at3000 = renderAt(WAITING_HOLD_MS)
  assert.ok(at3000.includes('Waiting…'), at3000)
  assert.ok(!at3000.includes('Reading'), 'last tool releases to Waiting… at 3000ms')
  assert.ok(at3000.includes('(3s · esc to interrupt)'), 'waiting timer continues from turn start')

  // A new tool within the hold window switches directly without passing through Waiting….
  clock = 3_000_000
  const direct = new LiveActivityBar({ now: () => clock })
  direct.setRunning(true)
  direct.toolStarted('direct-1', 'bash', '{"command":"echo ok"}')
  direct.toolFinished('direct-1')
  const directStart = clock
  clock = directStart + 1500
  assert.ok(stripTerminalSequences(direct.render(80)[0] ?? '').includes('Running'))
  direct.toolStarted('direct-2', 'edit', '{"path":"src/b.ts"}')
  const afterSwitch = stripTerminalSequences(direct.render(80)[0] ?? '')
  assert.ok(afterSwitch.includes('Editing') && afterSwitch.includes('src/b.ts'), afterSwitch)
  assert.ok(!afterSwitch.includes('Waiting'), 'direct switch never flashes Waiting')
  direct.toolFinished('direct-2')
  clock = directStart + 1500 + 1500
  assert.ok(stripTerminalSequences(direct.render(80)[0] ?? '').includes('Editing'))
  clock = directStart + 1500 + WAITING_HOLD_MS
  assert.ok(stripTerminalSequences(direct.render(80)[0] ?? '').includes('Waiting…'))

  // Thinking silence also expires into Waiting…, while a fresh delta resumes Thinking immediately.
  bar.thinkingDelta('继续分析')
  const thinkingPlain = stripTerminalSequences(bar.render(80)[0] ?? '')
  assert.ok(thinkingPlain.includes('Thinking'), thinkingPlain)
  assert.ok(!thinkingPlain.includes('Waiting…'), 'next thinking switches away from waiting')
  clock += WAITING_HOLD_MS - 1
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('Thinking'), 'thinking holds for just under 3s')
  clock += 1
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('Waiting…'), 'thinking pause expires into Waiting…')
  bar.thinkingDelta('再续一段')
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('Thinking'), 'resumed thinking leaves Waiting immediately')

  bar.setMaxRows(0)
  assert.equal(bar.render(80).length, 0, 'maxRows=0 still hides waiting in tiny/card budget')
  bar.setMaxRows(10)

  bar.assistantDelta('正式回答开始')
  const responding = stripTerminalSequences(bar.render(80)[0] ?? '')
  assert.ok(responding.includes('Responding'), responding)
  assert.ok(responding.includes('~') && responding.includes('tok/s'), `live generation estimate shown: ${responding}`)
  bar.setRunning(false)
  assert.equal(bar.render(80).length, 0, 'turn.finished hides the activity row')
  bar.setRunning(true)
  const freshLines = bar.render(80)
  assert.equal(freshLines.length, 1, 'a fresh running turn starts waiting again')
  assert.ok(stripTerminalSequences(freshLines[0] ?? '').includes('Waiting…'))
  bar.setRunning(false)
  assert.equal(bar.render(80).length, 0, 'turn.finished hides the activity row')
})

test('LiveActivityBar accumulates continuous phase across thinking -> acting and blends calm swell while waiting', () => {
  let clock = 5_000_000
  const bar = new LiveActivityBar({ now: () => clock })

  bar.setRunning(true)
  const freshWave = stripTerminalSequences(sliceByColumn(bar.render(80)[0] ?? '', 0, 6))
  assert.equal(
    freshWave,
    stripTerminalSequences(renderBeachSurfWaveAtPhase(0, 'waiting', { calmMix: 0 })),
    'fresh waiting starts at phase 0 before the first tick',
  )
  for (let i = 0; i < 6; i += 1) bar.advanceTick()
  const waitingRaw = bar.render(80)[0] ?? ''
  assert.equal(visibleWidth(sliceByColumn(waitingRaw, 0, 6)), 6)
  assert.equal(
    stripTerminalSequences(sliceByColumn(waitingRaw, 0, 6)),
    stripTerminalSequences(renderBeachSurfWaveAtPhase((6 * 0.65) / 34, 'waiting', { calmMix: 1 })),
    'waiting reaches calm swell after stepped calmMix frames',
  )
  assert.ok(stripTerminalSequences(waitingRaw).includes('Waiting…'))

  clock = 6_000_000
  const switched = new LiveActivityBar({ now: () => clock })
  switched.setRunning(true)
  switched.thinkingDelta('定位改动点')
  for (let i = 0; i < 15; i += 1) switched.advanceTick()
  const phaseBeforeSwitch = (15 * 1.0) / 34
  switched.toolStarted('switch-1', 'bash', '{"command":"pnpm test"}')
  switched.advanceTick()
  const actingRaw = switched.render(80)[0] ?? ''
  const actingWaveRaw = sliceByColumn(actingRaw, 0, 6)
  assert.equal(visibleWidth(actingWaveRaw), 6)
  const expectedPhase = (phaseBeforeSwitch + 1.55 / 34) % 1
  assert.equal(
    stripTerminalSequences(actingWaveRaw),
    stripTerminalSequences(renderBeachSurfWaveAtPhase(expectedPhase, 'acting', { calmMix: 0 })),
    'phase keeps advancing monotonically across thinking -> acting while the palette switches',
  )
  const rgb = extractTruecolorCodes(actingWaveRaw).map((code) => code.split(';').map(Number))
  assert.ok(rgb.length > 0, 'acting wave renders truecolor cells')
  for (const parsed of rgb) {
    const red = parsed[2] ?? 0
    const blue = parsed[4] ?? 0
    assert.ok(red > blue, `acting wave switches immediately to amber palette: ${parsed.join(';')}`)
  }
})

test('skill activity extracts its readable name for the activity bar without exposing raw skill content', () => {
  assert.equal(classifyToolActivity('skill', '{"name":"yes-wiki"}').target, 'yes-wiki')
  assert.equal(classifyToolActivity('skill', '{"skill":"yes-wiki"}').target, 'yes-wiki')
  assert.equal(classifyToolActivity('skill', '{"name":"yes-wiki').target, 'yes-wiki')
  assert.equal(classifyToolActivity('skill', '{"content":"<skill_content>raw</skill_content>"}').target, undefined)

  const bar = new LiveActivityBar({ now: () => 1_000_000 })
  bar.setRunning(true)
  bar.toolStarted('skill-1', 'skill', '{"name":"yes-wiki","content":"<skill_content>raw</skill_content>"}')
  const plain = stripTerminalSequences(bar.render(80)[0] ?? '')
  assert.ok(plain.includes('skill · yes-wiki'), plain)
  assert.ok(!plain.includes('<skill_content'), plain)
})

function extractTruecolorCodes(line: string): string[] {
  return line.match(/38;2;\d+;\d+;\d+/g) ?? []
}

function renderPlainTree(list: { render(w: number): readonly string[] }): string[] {
  return list.render(80).map(stripTerminalSequences)
}

test('TranscriptContainer.removeAssistantMarkdown removes the block and its separators without leaving blank blocks', () => {
  const transcript = new TranscriptContainer()
  const user = transcript.appendUserMessage('question')
  const first = transcript.appendAssistantMarkdown('old attempt')
  const second = transcript.appendAssistantMarkdown('new attempt')
  assert.equal(transcript.blockCount, 3)
  assert.equal(transcript.children.length, 5)

  assert.equal(transcript.removeAssistantMarkdown(first), true)
  assert.equal(transcript.blockCount, 2)
  assert.equal(transcript.children.length, 3)
  assert.equal(transcript.children[0], user)
  assert.equal(transcript.children[2], second)
  assert.deepEqual(transcript.children[1]?.render(40), [''])
  assert.equal(transcript.removeAssistantMarkdown(first), false)
  assert.equal(transcript.removeAssistantMarkdown(user), true)
  assert.equal(transcript.blockCount, 1)
  assert.equal(transcript.children.length, 1)
  assert.equal(transcript.children[0], second)

  const phased = new TranscriptContainer()
  const processOne = phased.appendProcessRow(new ProcessRowView(['• read a.ts']))
  const middle = phased.appendAssistantMarkdown('middle')
  const processTwo = phased.appendProcessRow(new ProcessRowView(['• read b.ts']))
  assert.equal(phased.blockCount, 3)
  assert.equal(phased.children.length, 5)

  assert.equal(phased.removeAssistantMarkdown(middle), true)
  assert.equal(phased.blockCount, 2)
  assert.equal(phased.children.length, 2, 'process blocks become adjacent without a separator blank')
  assert.equal(phased.children[0], processOne)
  assert.equal(phased.children[1], processTwo)
  const processThree = phased.appendProcessRow(new ProcessRowView(['• read c.ts']))
  assert.equal(phased.blockCount, 3)
  assert.equal(phased.children.length, 3)
  assert.equal(phased.children[2], processThree)
})

test('LiveActivityBar.discardUnstartedToolDeltas clears attempt residue but keeps started tools, running timer and running flag', () => {
  let clock = 1_000_000
  const bar = new LiveActivityBar({ now: () => clock })
  bar.setRunning(true)
  bar.toolCallDelta('delta-hidden', 'bash', '{"command":"stale')
  const internal = bar as unknown as {
    active: Map<string, { started: boolean }>
    heldActivity: unknown
    thinkingActive: boolean
    thinkingText: string
    assistantOutputSeen: boolean
    running: boolean
    turnStartedAt: number
  }
  assert.equal(internal.active.get('delta-hidden')?.started, false)
  bar.discardUnstartedToolDeltas()
  assert.equal(bar.activeCount, 0)
  assert.equal(internal.heldActivity, null, 'held activity pointing to a removed delta is reset')
  const waiting = stripTerminalSequences(bar.render(80)[0] ?? '')
  assert.ok(waiting.includes('Waiting…'), waiting)
  assert.ok(!waiting.includes('stale'), waiting)
  assert.equal(internal.running, true)
  assert.equal(internal.turnStartedAt, 1_000_000)

  bar.thinkingDelta('obsolete thinking residue')
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('Thinking'))
  bar.discardUnstartedToolDeltas()
  assert.equal(internal.thinkingActive, false)
  assert.equal(internal.thinkingText, '')
  const afterThinking = stripTerminalSequences(bar.render(80)[0] ?? '')
  assert.ok(afterThinking.includes('Waiting…'), afterThinking)
  assert.ok(!afterThinking.includes('obsolete'), afterThinking)

  bar.assistantDelta('old assistant output')
  assert.equal(bar.render(80).length, 1)
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('Responding'))
  bar.discardUnstartedToolDeltas()
  assert.equal(internal.assistantOutputSeen, false)
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('Waiting…'))

  clock += 100
  bar.toolCallDelta('started-delta', 'read', '{"path":"a')
  assert.equal(internal.active.get('started-delta')?.started, false)
  bar.toolStarted('started-delta', 'read', '{"path":"a.ts"}')
  assert.equal(internal.active.get('started-delta')?.started, true)
  bar.toolCallDelta('started-delta', undefined, ' ')
  assert.equal(internal.active.get('started-delta')?.started, true, 'toolCallDelta inherits started from previous state')
  bar.toolStarted('live-tool', 'bash', '{"command":"sleep 1"}')
  bar.toolCallDelta('unstarted-other', 'bash', '{"command":"rm')
  bar.discardUnstartedToolDeltas()
  assert.equal(bar.activeCount, 2)
  assert.equal(internal.active.has('unstarted-other'), false)
  assert.equal(internal.active.get('started-delta')?.started, true)
  assert.equal(internal.running, true)
  assert.equal(internal.turnStartedAt, 1_000_000)
  const rendered = stripTerminalSequences(bar.render(80)[0] ?? '')
  assert.ok(rendered.includes('Running') && rendered.includes('sleep 1'), rendered)
  assert.ok(rendered.includes('(+1)'), rendered)
})
