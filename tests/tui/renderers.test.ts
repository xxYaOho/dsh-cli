import assert from 'node:assert/strict'
import test from 'node:test'
import {
  stripTerminalSequences,
  TuiMainScreen,
  visibleWidth,
} from '@earendil-works/pi-tui'
import {
  computeMutableBandBudget,
  FileDiffComponent,
  TranscriptContainer,
  WindowedToolBox,
  type MutableBandBudget,
} from '../../dist/tui/renderers.js'
import { BannerHeader } from '../../dist/tui/banner.js'
import { StatusBar, StatusDetailView, McpStatusView, formatContextLabel, formatPlanLabel } from '../../dist/tui/status-bar.js'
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

test('width matrix 20/40/80/120 with CJK+emoji: BannerHeader, WindowedToolBox, FileDiff, StatusBar, cards all fit', () => {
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

  for (const w of [20, 40, 80, 120]) {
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

test('WindowedToolBox obeys toolBoxMaxRows and exposes active tools, clears on finish', () => {
  const box = new WindowedToolBox()
  for (let i = 0; i < 20; i++) box.toolCallDelta(`t${i}`, `tool_${i}`, `{"arg":${i}}`)
  box.setMaxRows(5)
  assert.equal(box.render(80).length, 5)
  box.setMaxRows(0)
  assert.equal(box.render(80).length, 0)
  assert.equal(box.activeCount, 20)
  box.toolFinished('t0')
  assert.equal(box.activeCount, 19)
  box.clear()
  assert.equal(box.activeCount, 0)
  assert.equal(box.render(80).length, 0)
})

test('FileDiffComponent renders path header and +/- colored lines', () => {
  const comp = new FileDiffComponent([{ path: 'README.md', oldText: 'old line', newText: 'new line' }])
  const lines = comp.render(80).map(stripTerminalSequences)
  assert.ok(lines.some((l) => l.includes('README.md')))
  assert.ok(lines.some((l) => l.startsWith('- ') || l.includes('- old line')))
  assert.ok(lines.some((l) => l.includes('+ new line')))
  assert.ok(comp.render(80).some((l) => l.includes('\x1b[38;5;2m')))
})

test('StatusBar shows ctx -- when context missing, hides plan when off and highlights purple plan beside permission when on, hides default standard mode', () => {
  const bar = new StatusBar({ ...status, permission: 'auto', mode: 'standard', planMode: false })
  const rawIdle = bar.render(120)[0] ?? ''
  const text = stripTerminalSequences(rawIdle)
  assert.ok(text.includes('ctx --'), text)
  assert.ok(!text.includes('ctx 0%'), text)
  assert.ok(text.includes('▶▶ auto'), text)
  assert.ok(!text.includes('plan'), 'plan label must be hidden when planMode is off')
  assert.ok(!text.includes('standard'), 'default standard mode must not show a mode badge')
  assert.equal(formatContextLabel(status), 'ctx --')
  assert.equal(formatPlanLabel({ ...status, planMode: false }), '')

  // Non-standard mode shows badge
  bar.setStatus({ ...status, permission: 'auto', mode: 'ptc', planMode: false })
  assert.ok(stripTerminalSequences(bar.render(120)[0] ?? '').includes('ptc'))

  // Plan queued / active renders side-by-side with permission in purple (#c084fc -> 38;2;192;132;252)
  bar.setStatus({ ...status, permission: 'auto', mode: 'standard', planMode: false, planPending: true })
  assert.equal(formatPlanLabel({ ...status, planMode: false, planPending: true }), 'plan(queued)')
  const queuedRaw = bar.render(120)[0] ?? ''
  assert.ok(stripTerminalSequences(queuedRaw).includes('plan(queued)'))
  assert.ok(queuedRaw.includes('38;2;192;132;252'), 'plan badge uses purple truecolor highlight')

  bar.setStatus({ ...status, permission: 'auto', mode: 'standard', planMode: true, planPending: false })
  const committedRaw = bar.render(120)[0] ?? ''
  const committedText = stripTerminalSequences(committedRaw)
  assert.ok(!committedText.includes('queued'))
  assert.ok(committedText.includes('▶▶ auto · plan'), committedText)
  assert.ok(committedRaw.includes('38;2;192;132;252'), 'active plan badge uses purple truecolor highlight')

  assertWidths(new StatusDetailView(status, init).render(40), 40, 'statusDetail')
  const mcpLines = new McpStatusView(init.mcpServers).render(120).map(stripTerminalSequences).join('\n')
  assert.ok(mcpLines.includes('credential not ready'), 'MCP lastError surfaced')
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

test('TranscriptContainer append-only helpers preserve references and append immutable blocks', () => {
  const t = new TranscriptContainer()
  const banner = new BannerHeader({ version: '0.1.0', status, init })
  t.appendBanner(banner)
  const md = t.appendAssistantMarkdown('hello')
  t.appendUserMessage('user 中文')
  t.appendToolSummary('edit README', true, [{ path: 'README.md', oldText: 'a', newText: 'b' }])
  t.appendDivider('新会话')
  assert.equal(t.blockCount, 5)
  assert.equal(t.children[0], banner)
  assert.equal(t.children[1], md)
  const beforeChildren = [...t.children]
  md.setText('hello world')
  const rendered = t.render(80)
  assertWidths(rendered, 80, 'transcript')
  assert.equal(t.children[0], beforeChildren[0])
  assert.equal(t.children.length, beforeChildren.length)
  t.appendStaticLines(['detail line'])
  assert.equal(t.children.length, beforeChildren.length + 1)
})

function renderPlainTree(list: { render(w: number): readonly string[] }): string[] {
  return list.render(80).map(stripTerminalSequences)
}
