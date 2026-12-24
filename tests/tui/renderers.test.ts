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
  computeLineChanges,
  computeMutableBandBudget,
  renderScrollToEndIndicator,
  FileDiffComponent,
  TranscriptContainer,
  ViewportSpacer,
  WAITING_HOLD_MS,
  WindowedToolBox,
  type MutableBandBudget,
} from '../../dist/tui/renderers.js'
import { computeLineChanges as computeDiffLinesRef } from '../../dist/tui/diff-lines.js'
import {
  classifyToolActivity,
  renderBeachSurfWave,
  renderBeachSurfWaveAtPhase,
} from '../../dist/tui/activity-wave.js'
import { BannerHeader } from '../../dist/tui/banner.js'
import type { ProcessPhaseBlock } from '../../dist/tui/process-store.js'
import {
  StatusBar,
  StatusDetailView,
  McpStatusView,
  formatContextLabel,
  formatPlanLabel,
  renderContextProgressBar,
} from '../../dist/tui/status-bar.js'
import {
  ApprovalCard,
  QuestionCard,
  buildEffortItems,
  buildPermissionItems,
  InlineCardSlot,
  showEffortSelector,
  showModelSelector,
  showPermissionSelector,
  showResumeSelector,
  showWorktreeSelector,
} from '../../dist/tui/overlays.js'
import { DshEditor } from '../../dist/tui/autocomplete.js'
import type {
  FileDiff,
  ReasoningEffortOption,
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
  const raw = renderScrollToEndIndicator()
  assert.equal(typeof raw, 'string')
  assert.ok(!raw.includes('\n') && !raw.includes('\r'), 'indicator is a single-line label')
  const plain = stripTerminalSequences(raw)
  assert.ok(plain.includes('↓') && plain.includes('回到最新'), `readable jump-to-end label: ${plain}`)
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
          })
          bar.setMaxRows(b.statusBarRows)
          bar.setRunning(true)
          bar.setHasProcessDetails(true)
          bar.setQuoteCount(2)
          for (const w of widths) {
            for (const compact of [false, true]) {
              bar.setCompact(compact)
              bar.setHint('再按一次 Ctrl+C 退出 · 已排队 2 条后续消息')
              const withHint = bar.render(w)
              assert.ok(withHint.length <= b.statusBarRows, `rows=${rows} w=${w} compact=${compact} exceeds statusBarRows`)
              assertWidths(withHint, w, `statusbar rows=${rows} w=${w} compact=${compact}`)
              bar.setHint(null)
              assertWidths(bar.render(w), w, `statusbar idle rows=${rows} w=${w}`)
            }
          }
        }
      }
    }
  }
})

test('width matrix 20/32/40/80/120 with CJK+emoji: BannerHeader, WindowedToolBox, FileDiff, StatusBar, cards all fit', () => {
  const banner = new BannerHeader({ version: '0.1.0', status, init })
  const toolbox = new WindowedToolBox()
  toolbox.toolStarted('c1', 'edit_工具🔧', '{"path":"很长的中文路径/文件名称/子目录/file-name-with-very-long-token.ts"}')
  toolbox.toolCallDelta('c2', 'bash_执行🚀', '{"command":"echo 中文与emoji👋🏽混合输出测试很长的命令参数"}')

  const diffs: FileDiff[] = [
    {
      path: 'src/超长目录名称/组件渲染器🚀.ts',
      oldText: 'const a = 1\n删除的旧行内容很长很长\n',
      newText: 'const a = 2\n新增的🚀中文行内容同样很长很长用于测试宽度\n+emoji\n',
    },
  ]
  const diffComp = new FileDiffComponent(diffs)
  const sbar = new StatusBar({ ...status, contextPercent: undefined, contextWindow: undefined, contextTokens: undefined })

  const cardSlotTest = (rows: number) => {
    const mt = new MemoryTerminal(80, rows)
    const tui = new TuiMainScreen(mt)
    const card = new ApprovalCard({ requestId: 'a1', toolName: 'bash_危险命令🔥', reason: '需要执行一个很长的命令理由与中文说明文本内容'.repeat(3) }, { onRespond() {} })
    card.setMaxRows(Math.max(2, rows - 3))
    return { card, tui }
  }
  const qCard = new QuestionCard('q1', [
    { id: 'q1', question: '这是一个包含 emoji 🚀 与较长中文描述的问题标题用来验证多行折行不越界', options: [{ label: '选项 A 中文与 emoji 🧪' }, { label: 'B' }] },
  ], { onSubmit() {}, onCancel() {} })

  for (const w of [20, 32, 40, 80, 120]) {
    assertWidths(banner.render(w), w, 'banner')
    assertWidths(toolbox.render(w), w, 'toolbox')
    assertWidths(diffComp.render(w), w, 'diff')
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

test('WindowedToolBox compatibility export obeys maxRows 0/positive, caps at 1 row, exposes activeCount and clears on finish', () => {
  const box = new WindowedToolBox()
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

test('StatusBar 2-row layout, permission/plan/mode badges, adaptive context bar and compact fallback', () => {
  const bar = new StatusBar({ ...status, permission: 'auto', mode: 'standard', planMode: false })
  assert.equal(bar.render(120).length, 2)
  const idleLines = bar.render(120)
  const idleRow1 = stripTerminalSequences(idleLines[0] ?? '')
  const idleRow2 = stripTerminalSequences(idleLines[1] ?? '')
  assert.ok(idleRow1.startsWith('  mock-pro · medium · main mock-repo'), idleRow1)
  assert.ok(!idleRow1.includes('▶▶'), `permission badge must not have double arrow: ${idleRow1}`)
  assert.ok(/(^|\s)auto(\s|$)/.test(idleRow1), `auto permission label visible: ${idleRow1}`)
  for (const perm of ['workspace-write', 'read-only', 'danger-full-access'] as const) {
    bar.setStatus({ ...status, permission: perm })
    const permRow1 = stripTerminalSequences(bar.render(120)[0] ?? '')
    assert.ok(!permRow1.includes('▶▶'), `no double arrow for ${perm}: ${permRow1}`)
    assert.ok(permRow1.includes(perm), `${perm} label present: ${permRow1}`)
  }
  bar.setStatus({ ...status, permission: 'auto' })
  assert.ok(stripTerminalSequences(bar.render(120)[0] ?? '').endsWith('auto  '), 'wide row 1 keeps 2-space right safety margin')
  assert.ok(stripTerminalSequences(bar.render(120)[1] ?? '').endsWith('  '), 'wide row 2 keeps 2-space right safety margin')
  assert.ok(!idleRow1.includes('plan'), 'plan label must be hidden when planMode is off')
  assert.ok(!idleRow1.includes('standard'), 'default standard mode must not show a mode badge')
  assert.ok(!idleRow2.includes('ctrl+t 展开过程'), `blank session hides the ctrl+t hint: ${idleRow2}`)
  assert.ok(/context [▯]{10}/.test(idleRow2), idleRow2)
  bar.setHasProcessDetails(true)
  const processRow2 = stripTerminalSequences(bar.render(120)[1] ?? '')
  assert.ok(processRow2.includes('ctrl+t 展开过程'), `process details show the ctrl+t hint: ${processRow2}`)
  assert.ok(/context [▯]{10}/.test(processRow2), processRow2)
  assert.equal(formatContextLabel(status), 'ctx --')
  assert.equal(formatPlanLabel({ ...status, planMode: false }), '')

  // Non-standard mode shows badge on row 1 right
  bar.setStatus({ ...status, permission: 'auto', mode: 'ptc', planMode: false })
  assert.ok(stripTerminalSequences(bar.render(120)[0] ?? '').includes('ptc'))

  // Plan queued / active renders side-by-side with permission in purple (#c084fc -> 38;2;192;132;252)
  bar.setStatus({ ...status, permission: 'auto', mode: 'standard', planMode: false, planPending: true })
  assert.equal(formatPlanLabel({ ...status, planMode: false, planPending: true }), 'plan(queued)')
  const queuedRaw = bar.render(120)[0] ?? ''
  assert.ok(stripTerminalSequences(queuedRaw).includes('plan(queued)'))
  assert.ok(queuedRaw.includes('38;2;192;132;252'), 'plan badge uses purple truecolor highlight')

  bar.setStatus({ ...status, permission: 'auto', mode: 'ptc', planMode: true, planPending: false })
  const committedLines = bar.render(120)
  const committedRow1 = committedLines[0] ?? ''
  const committedText = stripTerminalSequences(committedRow1)
  assert.ok(!committedText.includes('queued'))
  assert.ok(!committedText.includes('▶▶'), committedText)
  assert.ok(committedText.includes('auto · plan · ptc'), committedText)
  assert.ok(committedRow1.includes('38;2;192;132;252'), 'active plan badge uses purple truecolor highlight')
  assert.equal(committedLines.length, 2)

  // CTX tiers
  const unknownBar = renderContextProgressBar({ ...status, contextPercent: undefined, contextWindow: undefined, contextTokens: undefined })
  assert.equal(stripTerminalSequences(unknownBar), '▯'.repeat(10))
  const lowBar = renderContextProgressBar({ ...status, contextPercent: 40 })
  assert.equal(stripTerminalSequences(lowBar), '▮'.repeat(4) + '▯'.repeat(6))
  assert.ok(lowBar.includes('\x1b['), 'low tier colored')
  const midBar = renderContextProgressBar({ ...status, contextPercent: 80 })
  assert.equal(stripTerminalSegmentsCount(midBar, '▮'), 8)
  assert.ok(midBar.includes('38;5;3m'), '70-89% warm amber')
  const highBar = renderContextProgressBar({ ...status, contextPercent: 95 })
  assert.ok(highBar.includes('38;5;1m'), '>= 90% alert red')
  const tokenPctBar = renderContextProgressBar({ ...status, contextPercent: undefined, contextTokens: 50, contextWindow: 100 })
  assert.equal(stripTerminalSegmentsCount(tokenPctBar, '▮'), 5)

  // Instant hint replaces row 2 left without squeezing right context bar
  bar.setStatus({ ...status, contextPercent: 40 })
  bar.setHint('再按一次 Ctrl+C 退出')
  const hintRow2 = stripTerminalSequences(bar.render(120)[1] ?? '')
  assert.ok(hintRow2.includes('再按一次 Ctrl+C 退出'), hintRow2)
  assert.ok(/context [▮]{4}[▯]{6}/.test(hintRow2), hintRow2)
  assert.ok(!hintRow2.includes('ctrl+t 展开过程'), 'hint temporarily replaces the left ctrl+t hint')
  bar.setHint(null)

  // Wide viewport shows full context label, narrow degrades to ctx while keeping the bar intact
  const wideRow2 = stripTerminalSequences(bar.render(120)[1] ?? '')
  assert.ok(wideRow2.includes('ctrl+t 展开过程'), wideRow2)
  assert.ok(/context [▮]{4}[▯]{6}/.test(wideRow2), wideRow2)
  const narrowRow2 = stripTerminalSequences(bar.render(32)[1] ?? '')
  assert.ok(narrowRow2.includes('ctrl+t 展开过程'), narrowRow2)
  assert.ok(narrowRow2.includes('ctx '), narrowRow2)
  assert.ok(!narrowRow2.includes('context'), narrowRow2)
  assert.ok(/[▮]{4}[▯]{6}/.test(narrowRow2), `narrow right bar never clipped: ${narrowRow2}`)
  bar.setHint('再按一次 Ctrl+C 退出')
  const narrowHintRow2 = stripTerminalSequences(bar.render(32)[1] ?? '')
  assert.ok(narrowHintRow2.includes('ctx '), narrowHintRow2)
  assert.ok(/[▮]{4}[▯]{6}/.test(narrowHintRow2), 'hint never squeezes the right progress bar')
  assert.ok(!narrowHintRow2.includes('ctrl+t 展开过程'))
  bar.setHint(null)
  bar.setCompact(true)
  assert.equal(bar.render(80).length, 1)
  assert.ok(stripTerminalSequences(bar.render(80)[0] ?? '').includes('mock-pro'))
  bar.setCompact(false)
  assert.equal(bar.render(80).length, 2)
  bar.setHasProcessDetails(false)
  const clearedRow2 = stripTerminalSequences(bar.render(120)[1] ?? '')
  assert.ok(!clearedRow2.includes('ctrl+t 展开过程'), 'hint hides again when process details are cleared')
  assert.ok(/context [▮]{4}[▯]{6}/.test(clearedRow2), 'context bar still renders without the ctrl+t hint')
  bar.setMaxRows(1)
  assert.equal(bar.render(80).length, 1)
  bar.setMaxRows(2)
  assert.equal(bar.render(80).length, 2)

  const narrow = new StatusBar({
    ...status,
    model: 'super-long-model-name-超长模型',
    cwd: '/Users/teatao/Projects/very-long-directory-name/deepseek-harness',
    branch: 'feat/very-long-branch-name-分支',
    permission: 'danger-full-access',
    planMode: true,
    mode: 'ptc',
    contextPercent: 92,
  })
  narrow.setHint('已排队 3 条后续消息 · 再按一次 Ctrl+C 退出')
  for (const w of [1, 2, 3, 20, 32, 40, 80, 120]) {
    assertWidths(narrow.render(w), w, `statusbar 2-row w=${w}`)
    assert.equal(narrow.render(w).length, 2)
    narrow.setCompact(true)
    assertWidths(narrow.render(w), w, `statusbar compact w=${w}`)
    assert.equal(narrow.render(w).length, 1)
    narrow.setCompact(false)
    narrow.setMaxRows(1)
    assertWidths(narrow.render(w), w, `statusbar maxRows=1 w=${w}`)
    narrow.setMaxRows(2)
  }
  assertWidths(new StatusDetailView(status, init).render(40), 40, 'statusDetail')
  const mcpLines = new McpStatusView(init.mcpServers).render(120).map(stripTerminalSequences).join('\n')
  assert.ok(mcpLines.includes('credential not ready'), 'MCP lastError surfaced')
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

function stripTerminalSegmentsCount(ansiLine: string, ch: string): number {
  return (stripTerminalSequences(ansiLine).match(new RegExp(ch, 'g')) ?? []).length
}

test('FileDiffComponent renders path header and +/- colored lines', () => {
  const comp = new FileDiffComponent([{ path: 'README.md', oldText: 'old line', newText: 'new line' }])
  const lines = comp.render(80).map(stripTerminalSequences)
  assert.ok(lines.some((l) => l.includes('README.md')))
  assert.ok(lines.some((l) => l.startsWith('- ') || l.includes('- old line')))
  assert.ok(lines.some((l) => l.includes('+ new line')))
  assert.ok(comp.render(80).some((l) => l.includes('\x1b[38;5;2m')))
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

    const permItems = buildPermissionItems(init.permissions)
    assert.ok(permItems.some((i) => i.description?.includes('风险')))
    const effortItems = buildEffortItems([{ id: 'opaque-xyz-123', name: '定制档' } as ReasoningEffortOption])
    assert.equal(effortItems[0]?.value, 'opaque-xyz-123')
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
    const slot = new InlineCardSlot(tui, editor)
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
  t.appendToolSummary('edit README', true, [{ path: 'README.md', oldText: 'a', newText: 'b' }])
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

test('renderers re-exports computeLineChanges from diff-lines and FileDiffComponent keeps 120-line cap', () => {
  assert.equal(computeLineChanges, computeDiffLinesRef)
  const many = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n')
  const comp = new FileDiffComponent([{ path: 'big.txt', oldText: 'old', newText: many }])
  assert.ok(comp.render(80).length <= 125)
})

test('TranscriptContainer keeps adjacent process blocks gap-free while preserving content boundaries and blockCount', () => {
  const thoughtOnly = new TranscriptContainer()
  const thoughtPhase = thoughtOnly.appendPhaseSummary({
    kind: 'phase',
    durationMs: 6200,
    hadThinking: true,
    counts: { commands: 0, reads: 0, searches: 0, skills: 0, tools: 0 },
    edits: [],
    failures: [],
  })
  assert.equal(
    stripTerminalSequences(thoughtPhase.render(80)[0] ?? ''),
    '▸ Thought for 6s',
    'thinking-only phases stay minimal',
  )

  const t = new TranscriptContainer()
  const banner = new BannerHeader({ version: '0.1.0', status, init })
  t.appendBanner(banner)
  const thought = t.appendThinkingFolded(6200)
  const phase = t.appendPhaseSummary({
    kind: 'phase',
    durationMs: 18_400,
    hadThinking: true,
    counts: { commands: 10, reads: 2, searches: 0, skills: 1, tools: 0 },
    edits: [{
      callId: 'edit-1',
      name: 'edit',
      ok: true,
      summary: 'edited',
      diffs: [{ path: 'src/tui/app.ts', oldText: 'a\nb\nc', newText: 'a\nx\nc\nnew' }],
    }],
    failures: [{
      callId: 'skill-fail',
      name: 'skill',
      argumentsJson: '{"name":"yes-wiki"}',
      ok: false,
      summary: '<skill_content>' + 'x'.repeat(200),
      error: 'permission denied',
    }],
  })
  const edited = t.appendEditedSummary([{ path: 'src/tui/app.ts', oldText: 'a', newText: 'b' }])
  t.appendToolSummary('bash false: exit 1', false)
  const assistant = t.appendAssistantMarkdown('回答正文')
  assert.equal(t.children[0], banner)
  assert.equal(t.children[2], thought)
  assert.equal(t.children[3], phase)
  assert.equal(t.children[4], edited)
  assert.equal(t.children[5]?.render(80).length, 1, 'tool summary stays directly adjacent to prior process blocks')
  assert.equal(stripTerminalSequences(t.children[6]?.render(80)[0] ?? ''), '')
  assert.equal(t.children[7], assistant)
  assert.equal(t.blockCount, 6)
  const phasePlain = phase.render(120).map(stripTerminalSequences)
  assert.deepEqual(phasePlain, [
    '▸ Worked for 18s · 10 commands · 2 reads · 1 skill',
    '• Edited src/tui/app.ts +3 -2',
    '✗ skill · yes-wiki: permission denied',
  ])
  assert.ok(!phasePlain.join('\n').includes('<skill_content'), 'raw skill content is never surfaced')
  assert.ok(!phasePlain.some((line) => line === ''), 'phase block has zero internal blank lines')
  for (const w of [10, 20, 40, 80, 120]) assertWidths(t.render(w), w, `gap-free process transcript w=${w}`)
})

test('Codex layout blocks: user bg band + › anchor, AssistantMarkdownBlock hanging indent, folded thinking, explore & edited summaries', () => {
  const t = new TranscriptContainer()
  const banner = new BannerHeader({ version: '0.1.0', status, init })
  t.appendBanner(banner)

  const userBlock = t.appendUserMessage('你好世界🚀 第一行提问内容\n第二行补充说明与路径 src/tui/renderers.ts')
  for (const w of [1, 2, 3, 20, 40, 80, 120]) {
    const lines = userBlock.render(w)
    assertWidths(lines, w, `userBlock w=${w}`)
    assert.ok(lines.length >= 2, `expected multi-line or wrapped user lines at w=${w}`)
    for (const l of lines) assert.ok(!l.includes('\x1b[48'), `user block must not hardcode dark bg: ${JSON.stringify(l)}`)
  }
  const userPlain = userBlock.render(80).map(stripTerminalSequences)
  assert.ok(userPlain[0]?.startsWith('› 你好世界🚀'), userPlain[0])
  assert.ok(userPlain.slice(1).every((l) => l.startsWith('  ')), `hanging continuation indent: ${userPlain.join('|')}`)

  const md = t.appendAssistantMarkdown('第一段中文与 English 混排文本用于验证圆点挂缩进与自动折行行为。\n\n第二段 **加粗** 内容。')
  assert.ok(md instanceof Markdown)
  assert.ok(md instanceof AssistantMarkdownBlock)
  const md80 = md.render(80)
  assert.ok(md80.length > 2, `expected wrapped multi-line markdown: ${md80.length}`)
  assert.ok(stripTerminalSequences(md80[0] ?? '').startsWith('• '), stripTerminalSequences(md80[0] ?? ''))
  for (const l of md80.slice(1)) assert.ok(stripTerminalSequences(l).startsWith('  '), `hanging 2-space indent: ${stripTerminalSequences(l)}`)
  for (const w of [1, 2, 3, 20, 40, 80, 120]) {
    assertWidths(md.render(w), w, `AssistantMarkdownBlock w=${w}`)
  }
  for (const text of ['', '   ']) {
    const emptyMd = new AssistantMarkdownBlock(text)
    for (const w of [1, 2, 3, 20, 40]) assertWidths(emptyMd.render(w), w, `empty md w=${w}`)
  }
  const narrowMd = new AssistantMarkdownBlock('ab')
  for (const w of [1, 2]) {
    const lines = narrowMd.render(w)
    assertWidths(lines, w, `narrow md w=${w}`)
    assert.ok(!stripTerminalSequences(lines.join('')).includes('•'), 'width<=2 must not force bullet prefix')
  }

  const thought = t.appendThinkingFolded(6200)
  const thoughtLines = thought.render(80)
  assert.equal(thoughtLines.length, 1)
  assert.ok(stripTerminalSequences(thoughtLines[0] ?? '').includes('▸ Thought for 6s'))
  assertWidths(thought.render(3), 3, 'thought w=3')

  const exploreTools = [
    { callId: '1', name: 'read', ok: true, summary: 'ok', argumentsJson: '{"file_path":"src/a.ts"}' },
    { callId: '2', name: 'read', ok: true, summary: 'ok', argumentsJson: '{"file_path":"src/b.ts"}' },
    { callId: '3', name: 'read_image', ok: true, summary: 'ok', argumentsJson: '{"file_path":"img/图.png"}' },
    { callId: '4', name: 'grep', ok: true, summary: 'ok', argumentsJson: '{"pattern":"foo"}' },
    { callId: '5', name: 'glob', ok: true, summary: 'ok', argumentsJson: '{"pattern":"**/*.ts"}' },
  ]
  const explore = t.appendExploreGroup({ kind: 'explore', tools: exploreTools })
  const expLines = explore.render(120).map(stripTerminalSequences)
  assert.equal(expLines.length, 2)
  assert.ok(expLines[0]?.includes('Explored 3 files, 2 searches'), expLines[0])
  assert.ok((expLines[1] ?? '').trim().length > 0, 'second line is compact sub-summary')
  for (const w of [1, 2, 3, 20, 40, 80, 120]) assertWidths(explore.render(w), w, `explore w=${w}`)
  const exploreArr = t.appendExploreGroup(exploreTools)
  assert.equal(exploreArr.render(80).length, 2)

  const edited = t.appendEditedSummary([
    { path: 'src/tui/renderers.ts', oldText: 'a\nb\nc', newText: 'a\nx\nc\nnew' },
    { path: '中文/路径🚀.ts', oldText: '1\n2', newText: '1' },
  ])
  const edLines = edited.render(120).map(stripTerminalSequences)
  assert.equal(edLines.length, 2)
  assert.ok(edLines[0]?.includes('• Edited src/tui/renderers.ts +3 -2'), edLines[0])
  assert.ok(edLines[1]?.includes('• Edited 中文/路径🚀.ts +0 -1'), edLines[1])
  for (const w of [1, 2, 3, 20, 40, 80, 120]) assertWidths(edited.render(w), w, `edited w=${w}`)

  const beforeCount = t.blockCount
  t.appendToolSummary('bash: ok\nsecond line with  extra   spaces', true)
  assert.equal(t.blockCount, beforeCount + 1)
  assert.equal(t.children[t.children.length - 1]?.render(20).length, 1)
  assertWidths(t.children[t.children.length - 1]?.render(20) ?? [], 20, 'tool summary compact 1 line')
  t.appendToolSummary('read failed: 权限不足', false)
  const errLine = stripTerminalSequences(t.children[t.children.length - 1]?.render(80)[0] ?? '')
  assert.ok(errLine.includes('✗') && errLine.includes('权限不足'), errLine)

  for (const w of [1, 2, 3, 20, 40, 80, 120]) assertWidths(t.render(w), w, `transcript full w=${w}`)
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
  assert.ok(thinkPlain.includes(renderBeachSurfWave(Math.floor(clock / 80), 'thinking').replace(/\x1b\[[0-9;]*m/g, '')) || visibleWidth(sliceByColumn(thinkRaw, 0, 6)) === 6)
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
  assert.equal(bar.render(80).length, 0, 'assistant body output collapses the waiting row')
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

test('ViewportSpacer high-water pinning: initial bottom fill, shrink refill, growth swallow, resize reset and manual reset()', () => {
  let rows = 20
  let top = 4
  let bottom = 4
  const spacer = new ViewportSpacer(
    () => rows,
    () => top,
    () => bottom,
  )

  // Initial short content pads to terminal rows so bottom dock lands on last row
  let pad = spacer.render(80).length
  assert.equal(top + pad + bottom, 20)

  // Shrink below one screen also pads to terminal rows
  top = 6
  bottom = 3
  pad = spacer.render(80).length
  assert.equal(top + pad + bottom, 20)

  // Content exceeds screen: high water rises and spacer vanishes (or shrinks inside fixed total)
  top = 40
  bottom = 8
  assert.equal(spacer.render(80).length, 0) // total = 48 high water
  bottom = 3 // bottom band shrinks from 8 to 3
  pad = spacer.render(80).length
  assert.equal(pad, 5, 'bottom shrink refills spacer so total stays at high water 48')
  assert.equal(top + pad + bottom, 48)

  // Growth swallows spacer first instead of pushing extra blank lines into scrollback
  top = 44
  bottom = 3 // contentTotal = 47 < 48 -> pad = 1
  assert.equal(spacer.render(80).length, 1)
  top = 46
  bottom = 3 // contentTotal = 49 > 48 -> pad = 0, high water = 49
  assert.equal(spacer.render(80).length, 0)

  // Width resize resets high water to current terminal rows
  top = 10
  bottom = 4
  pad = spacer.render(100).length
  assert.equal(pad, 20 - 14, `width resize resets high water to rows: got pad ${pad}`)

  // Height resize resets high water to new rows
  rows = 30
  pad = spacer.render(100).length
  assert.equal(top + pad + bottom, 30)
  rows = 20
  top = 8
  bottom = 4
  pad = spacer.render(100).length
  assert.equal(top + pad + bottom, 20)

  // reset() clears high water for /clear session reset
  top = 30
  bottom = 4
  assert.equal(spacer.render(100).length, 0) // high water -> 34
  spacer.reset()
  top = 3
  bottom = 4
  pad = spacer.render(100).length
  assert.equal(pad, 20 - 7, `manual reset() restores viewport-only padding: got ${pad}`)
  assert.deepEqual([...spacer.render(100)], Array<string>(13).fill(''))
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
  const phaseBlock: ProcessPhaseBlock = {
    kind: 'phase',
    hadThinking: true,
    counts: { commands: 0, reads: 1, searches: 0, skills: 0, tools: 0 },
    edits: [],
    failures: [],
  }
  const processOne = phased.appendPhaseSummary(phaseBlock)
  const middle = phased.appendAssistantMarkdown('middle')
  const processTwo = phased.appendPhaseSummary(phaseBlock)
  assert.equal(phased.blockCount, 3)
  assert.equal(phased.children.length, 5)

  assert.equal(phased.removeAssistantMarkdown(middle), true)
  assert.equal(phased.blockCount, 2)
  assert.equal(phased.children.length, 2, 'process blocks become adjacent without a separator blank')
  assert.equal(phased.children[0], processOne)
  assert.equal(phased.children[1], processTwo)
  const processThree = phased.appendPhaseSummary(phaseBlock)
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
  assert.equal(bar.render(80).length, 0)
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
