import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui'
import type {
  AgentModeEntry,
  McpServerStatus,
  RuntimeInitResult,
  StatusSnapshot,
} from '../../dist/protocol/types.js'
import {
  ApprovalCard,
  PanelListComponent,
  QuestionCard,
  showEffortSelector,
  showModeSelector,
  showModelSelector,
} from '../../dist/tui/overlays.js'
import { McpStatusView, StatusDetailView } from '../../dist/tui/status-bar.js'
import { getQuoteCopy } from '../../dist/tui/quote-copy.js'
import { getShellCopy } from '../../dist/tui/local-shell.js'

const HAN_RE = /\p{Script=Han}/u

function plain(lines: readonly string[]): string {
  return lines.map((l) => stripTerminalSequences(l)).join('\n')
}

function fakeTui(columns = 80) {
  return {
    terminal: { columns, rows: 30 },
    showOverlay: () => ({ hide() {} }),
  } as never
}

function runtimeInit(modes: AgentModeEntry[]): RuntimeInitResult {
  return {
    dshVersion: '0.4.0',
    routeSource: 'test',
    providers: [],
    permissions: [],
    modes,
    skills: [],
    mcpServers: [],
    capabilities: { autoReview: true, worktree: true, mcp: true, planMode: true, compaction: true },
  }
}

const BUILTIN_MODES: AgentModeEntry[] = [
  { id: 'standard', name: '标准模式', description: '默认完整编码套件（文件、终端、技能、Plan）', supportsPlan: true },
  { id: 'chat', name: '聊天模式', description: '纯对话与联网搜索，不读写本地文件', supportsPlan: false },
  { id: 'ptc', name: 'PTC 模式', description: '标准能力 + 批量工具代码编排', supportsPlan: true },
  { id: 'minimal', name: '极简模式', description: '持久终端与读图基础套件', supportsPlan: true },
]

function mouseClick(x: number, y: number): TuiMouseEvent {
  return { type: 'click', button: 'left', x, y, screenX: x, screenY: y, width: 80, height: 30, shift: false, alt: false, ctrl: false }
}

test('mode selector maps builtin AgentModeEntry from RuntimeInitResult into English and Chinese copy', () => {
  const init = runtimeInit(BUILTIN_MODES)
  const en = showModeSelector(fakeTui(), init.modes ?? [], 'standard', () => {}, undefined, 'en')
  try {
    const text = plain(en.list.render(100))
    assert.ok(!HAN_RE.test(text), `en mode selector must not contain CJK for builtin modes:\n${text}`)
    assert.ok(text.includes('Select agent mode'))
    assert.ok(text.includes('standard (Standard)'))
    assert.ok(text.includes('chat (Chat)'))
    assert.ok(text.includes('ptc (PTC)'))
    assert.ok(text.includes('minimal (Minimal)'))
    assert.ok(text.includes('Default full coding toolkit'))
    assert.ok(!text.includes('标准模式') && !text.includes('聊天模式'))
  } finally {
    en.close()
  }

  const zh = showModeSelector(fakeTui(), init.modes ?? [], 'chat', () => {}, undefined, 'zh')
  try {
    const text = plain(zh.list.render(100))
    assert.ok(text.includes('切换预设模式'), text)
    assert.ok(text.includes('标准模式') && text.includes('聊天模式'), text)
  } finally {
    zh.close()
  }

  const custom: AgentModeEntry = { id: 'custom-x', name: '自定义预设X', description: '团队自定义说明', supportsPlan: false }
  const customSel = showModeSelector(fakeTui(), [custom], 'custom-x', () => {}, undefined, 'en')
  try {
    const text = plain(customSel.list.render(100))
    assert.ok(text.includes('自定义预设X'), 'unknown custom preset name falls back verbatim')
    assert.ok(text.includes('团队自定义说明'), 'unknown custom preset description falls back verbatim')
    assert.ok(text.includes('Select agent mode'), 'chrome copy stays localized even with custom preset')
  } finally {
    customSel.close()
  }
})

test('PanelListComponent supports stacked and compact variants with shared keyboard contract', () => {
  const picked: string[] = []
  let cancelled = 0
  const items = Array.from({ length: 10 }, (_, i) => ({
    value: `v${i}`,
    label: `Item ${i}`,
    description: `Desc ${i}`,
    meta: `meta-${i}`,
    current: i === 2,
    warning: i === 0 ? 'careful' : undefined,
  }))
  const stacked = new PanelListComponent('Title', 'Hint', items, 'v2', {
    onSelect: (item) => picked.push(item.value),
    onCancel: () => { cancelled += 1 },
  }, { variant: 'stacked', warning: 'Panel warning' })
  const sText = plain(stacked.render(60))
  assert.ok(sText.includes('Title') && sText.includes('Panel warning') && sText.includes('Desc 2') && sText.includes('careful'))
  assert.equal(stacked.getSelectedItem()?.value, 'v2')
  stacked.handleInput('\x1b[B')
  assert.equal(stacked.getSelectedItem()?.value, 'v3')
  stacked.handleInput('\r')
  assert.deepEqual(picked, ['v3'])
  stacked.handleInput('\x1b')
  assert.equal(cancelled, 1)

  const compact = new PanelListComponent('Compact', 'Hint', items, 'v0', {
    onSelect: (item) => picked.push(item.value),
    onCancel: () => { cancelled += 1 },
  }, { variant: 'compact', maxVisible: 4 })
  const cText = plain(compact.render(50))
  assert.ok(cText.includes('meta-0') && cText.includes('(1/10)') && !cText.includes('Desc 0'))
  for (const line of compact.render(20)) assert.ok(visibleWidth(line) <= 20)
})

test('EffortSliderComponent clamps symmetrically at both left and right boundaries', () => {
  const efforts = [
    { id: 'low', name: 'low' },
    { id: 'medium', name: 'medium' },
    { id: 'high', name: 'high' },
  ]
  let chosen: string | null = null
  const sel = showEffortSelector(fakeTui(), efforts, 'low', (id) => { chosen = id }, undefined, 'en')
  try {
    assert.equal(sel.list.getSelectedItem()?.value, 'low')
    for (let i = 0; i < 4; i += 1) sel.list.handleInput('\x1b[D')
    assert.equal(sel.list.getSelectedItem()?.value, 'low', 'left at index 0 stays at index 0')

    for (let i = 0; i < 5; i += 1) sel.list.handleInput('\x1b[C')
    assert.equal(sel.list.getSelectedItem()?.value, 'high', 'right at last index stays at last index (no wrap-around)')
    const text = plain(sel.list.render(80))
    assert.ok(!HAN_RE.test(text), text)
    sel.list.handleInput('\r')
    assert.equal(chosen, 'high')
  } finally {
    sel.close()
  }

  const zhSel = showEffortSelector(fakeTui(), efforts, 'medium', () => {}, undefined, 'zh')
  try {
    assert.ok(plain(zhSel.list.render(80)).includes('推理强度 (Effort)'))
  } finally {
    zhSel.close()
  }
})

test('ModelSelectorComponent hit row tracks rendered tab row across states and widths', () => {
  const init: RuntimeInitResult = {
    ...runtimeInit([]),
    providers: [
      { id: 'pa', displayName: 'ProviderA', models: [{ id: 'm-a', name: 'm-a' }] },
      { id: 'pb', displayName: 'ProviderB', models: [{ id: 'm-b', name: 'm-b' }] },
    ],
  }
  for (const width of [80, 24, 10]) {
    const sel = showModelSelector(fakeTui(width), init, { provider: 'pa', model: 'm-a' }, () => {}, undefined, 'en')
    try {
      for (const query of ['', 'zzz-no-match']) {
        for (let i = 0; i < 16; i += 1) sel.list.handleInput('\x7f')
        for (const ch of query) sel.list.handleInput(ch)
        const lines = sel.list.render(width).map((l) => stripTerminalSequences(l))
        const tabLineIdx = lines.findIndex((l) => l.includes('All'))
        assert.ok(tabLineIdx >= 0, `tab row rendered at width ${width}`)
        assert.equal(sel.list.handleMouse?.(mouseClick(3, tabLineIdx - 1)), undefined)
        assert.equal(sel.list.handleMouse?.(mouseClick(3, tabLineIdx + 1)), undefined)
      }

      for (let i = 0; i < 16; i += 1) sel.list.handleInput('\x7f')
      const cleanLines = sel.list.render(width).map((l) => stripTerminalSequences(l))
      const tabLineIdx = cleanLines.findIndex((l) => l.includes('All'))
      const providerBX = cleanLines[tabLineIdx]!.indexOf('ProviderB')
      if (providerBX >= 0) {
        assert.deepEqual(sel.list.handleMouse?.(mouseClick(providerBX + 1, tabLineIdx)), { handled: true, render: true })
        assert.equal(sel.list.getSelectedItem()?.value, 'pb/m-b')
        assert.equal(sel.list.handleMouse?.(mouseClick(providerBX + 1, tabLineIdx + 1)), undefined)
      }
    } finally {
      sel.close()
    }
  }
})

test('StatusDetailView and McpStatusView localize chrome without CJK in English', () => {
  const status = {
    provider: 'deepseek', model: 'm', cwd: '/tmp', permission: 'auto', routeSource: 'test',
    planMode: false, planPending: false,
  } as unknown as StatusSnapshot
  const init = runtimeInit([])
  const sdEn = plain(new StatusDetailView(status, init, 'en').render(120))
  assert.ok(sdEn.includes('Session status') && !HAN_RE.test(sdEn), sdEn)
  const sdZh = plain(new StatusDetailView(status, init, 'zh').render(120))
  assert.ok(sdZh.includes('会话状态'), sdZh)

  const emptyEn = plain(new McpStatusView([], 'en').render(120))
  assert.ok(emptyEn.includes('MCP servers') && emptyEn.includes('(No MCP servers configured)') && !HAN_RE.test(emptyEn), emptyEn)
  const servers: McpServerStatus[] = [{ name: 'fs', status: 'ready', toolCount: 3 }]
  const listEn = plain(new McpStatusView(servers, 'en').render(120))
  assert.ok(listEn.includes('fs: ready (3 tools)') && !HAN_RE.test(listEn), listEn)
  assert.ok(plain(new McpStatusView([], 'zh').render(120)).includes('MCP 服务状态'))
})

test('QuestionCard handles Esc in non-editing state and renders CJK-free English chrome', () => {
  let cancelled = 0
  let submitted = 0
  const q = new QuestionCard(
    'q-esc',
    [{ id: 'q1', question: 'Pick one', options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
    { onSubmit: () => { submitted += 1 }, onCancel: () => { cancelled += 1 } },
    { locale: 'en' },
  )
  const text = plain(q.render(80))
  assert.ok(text.includes('Question 1/1') && text.includes('Custom input…'), text)
  assert.ok(!HAN_RE.test(text), text)

  q.handleInput('\x1b')
  assert.equal(cancelled, 1, 'Esc in non-editing state cancels card')
  q.handleInput('\r')
  q.handleInput('1')
  assert.equal(submitted, 0, 'settled card ignores further input')

  // Custom editing: first Esc leaves custom edit mode, second Esc cancels.
  let cancel2 = 0
  const q2 = new QuestionCard(
    'q-esc-2',
    [{ id: 'q1', question: 'Custom only', options: [] }],
    { onSubmit: () => {}, onCancel: () => { cancel2 += 1 } },
    { locale: 'en' },
  )
  assert.equal(q2.isEditingCustom, true)
  q2.handleInput('\x1b')
  assert.equal(q2.isEditingCustom, false)
  assert.equal(cancel2, 0)
  q2.handleInput('\x1b')
  assert.equal(cancel2, 1)

  // Multi-question navigation Esc cancels without advancing or submitting.
  let cancel3 = 0
  const q3 = new QuestionCard(
    'q-esc-3',
    [
      { id: 'a', question: 'One', options: [{ label: 'A' }] },
      { id: 'b', question: 'Two', multiSelect: true, options: [{ label: 'B' }] },
    ],
    { onSubmit: () => { throw new Error('unexpected submit') }, onCancel: () => { cancel3 += 1 } },
    { locale: 'en' },
  )
  q3.handleInput('\x1b[B')
  assert.equal(q3.currentQuestionIndex, 0)
  q3.handleInput('\x1b')
  assert.equal(cancel3, 1)
  assert.equal(plain(q3.render(80)).includes('multi-select'), false)
})

test('ApprovalCard localizes chrome and prefers reason matching its locale', () => {
  const req = {
    requestId: 'r1',
    toolName: 'bash',
    displayReason: { en: 'Run shell command?', zh: '是否执行命令？' },
  }
  const en = new ApprovalCard(req, { onRespond: () => {} }, { locale: 'en' })
  const enText = plain(en.render(100))
  assert.ok(enText.includes('Approval: bash') && enText.includes('Run shell command?'), enText)
  assert.ok(enText.includes('Allow once') && enText.includes('Esc'), enText)
  assert.ok(!HAN_RE.test(enText), enText)

  const zh = new ApprovalCard(req, { onRespond: () => {} }, { locale: 'zh' })
  const zhText = plain(zh.render(100))
  assert.ok(zhText.includes('审批请求: bash') && zhText.includes('是否执行命令？'), zhText)
})

test('quote and shell copy translators share createCopyTranslator semantics', () => {
  const qEn = getQuoteCopy('en')
  assert.equal(qEn('transcriptCollapsedMany', { count: 3 }), '3 quote originals collapsed · Ctrl+O expand')
  assert.ok(!HAN_RE.test(qEn('quoteNeedClipboard')))
  const sEn = getShellCopy('en')
  assert.equal(sEn('exitCode', { code: 7 }), 'exit 7')
  assert.ok(!HAN_RE.test(sEn('foldedFooter', { count: 2, id: 4 })))
  assert.ok(getShellCopy('zh')('exitCode', { code: 0 }).includes('退出码 0'))
})
