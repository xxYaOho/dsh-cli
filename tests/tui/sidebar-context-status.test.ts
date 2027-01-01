import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui'
import { MockEngine } from '../../dist/protocol/mock-engine.js'
import type { McpServerStatus, SkillCatalogEntry, StatusSnapshot } from '../../dist/protocol/types.js'
import { DshTuiApp } from '../../dist/tui/app.js'
import { SidebarPanel } from '../../dist/tui/sidebar.js'
import type { UiLocale } from '../../dist/protocol/locale.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

function baseStatus(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    provider: 'deepseek',
    model: 'deepseek-flash',
    effort: 'high',
    routeSource: 'settings (default)',
    mode: 'standard',
    permission: 'workspace-write',
    planMode: false,
    cwd: '/Users/alice/Projects/dsh-cli',
    branch: 'main',
    contextTokens: 68_400,
    contextWindow: 128_000,
    contextPercent: 53.4,
    cacheHitPercent: 78,
    compactThresholdRatio: 0.8,
    compactionCount: 0,
    contextBreakdown: {
      systemTokens: 4_100,
      builtinToolsTokens: 6_400,
      mcpToolsTokens: 4_800,
      skillsTokens: 1_900,
      messageTokens: 49_000,
    },
    tokenUsage: {
      uncachedInputTokens: 58_000,
      cacheReadTokens: 284_000,
      cacheWriteTokens: 22_000,
      outputTokens: 20_400,
    },
    sessionRhythm: {
      turns: 8,
      steps: 23,
      llmMs: 74_000,
      toolMs: 35_000,
      ttftMs: 11_200,
      ttftSteps: 8,
      decodeMs: 10_000,
      decodeTokens: 540,
    },
    ...overrides,
  }
}

const SAMPLE_MCPS: McpServerStatus[] = [
  { name: 'github', status: 'connected', toolCount: 12 },
  { name: 'postgres', status: 'error', toolCount: 0, lastError: 'ECONNREFUSED 5432' },
  { name: 'figma', status: 'connecting', toolCount: 0 },
]

const SAMPLE_SKILLS: SkillCatalogEntry[] = [
  { name: 'code-review', description: 'Review diffs thoroughly' },
  { name: 'yes-wiki', description: 'Maintain project knowledge wiki' },
]

function makePanel(opts: {
  locale?: UiLocale
  status?: StatusSnapshot
  sessionId?: string
  mcpServers?: readonly McpServerStatus[]
  skills?: readonly SkillCatalogEntry[]
  homeDir?: string
  rows?: number
  cols?: number
  onRefreshStatus?: () => Promise<void> | void
  onReconnectMcp?: (serverName: string) => Promise<void> | void
} = {}) {
  const state = {
    status: opts.status ?? baseStatus(),
    sessionId: opts.sessionId ?? 'ses_01JQ8M4W9E2K',
    mcpServers: [...(opts.mcpServers ?? SAMPLE_MCPS)],
    skills: [...(opts.skills ?? SAMPLE_SKILLS)],
    refreshes: 0,
    reconnects: [] as string[],
    closes: 0,
    zooms: 0,
    renders: 0,
  }
  const panel = new SidebarPanel({
    locale: opts.locale ?? 'zh',
    getTurns: () => [],
    isRunning: () => false,
    getRows: () => opts.rows ?? 42,
    getCols: () => opts.cols ?? 120,
    getStatus: () => state.status,
    getSessionId: () => state.sessionId,
    getMcpServers: () => state.mcpServers,
    getSkills: () => state.skills,
    getHomeDir: () => opts.homeDir ?? '/Users/alice',
    requestRender: () => {
      state.renders += 1
    },
    onRequestClose: () => {
      state.closes += 1
    },
    onToggleZoom: () => {
      state.zooms += 1
    },
    onRefreshStatus: () => {
      state.refreshes += 1
      return opts.onRefreshStatus?.()
    },
    onReconnectMcp: (name: string) => {
      state.reconnects.push(name)
      return opts.onReconnectMcp?.(name)
    },
    disableMotion: true,
  })
  return { panel, state }
}

function plain(panel: SidebarPanel, width = 46): string[] {
  return panel.render(width).map((l) => stripTerminalSequences(l))
}

function assertFits(lines: readonly string[], width: number): void {
  for (const line of lines) {
    assert.ok(
      visibleWidth(line) <= width,
      `line width ${visibleWidth(line)} > ${width}: ${JSON.stringify(stripTerminalSequences(line))}`,
    )
  }
}

test('SidebarPanel switches between Process, Context, and Status via keyboard and mouse tab click', () => {
  const { panel } = makePanel({ locale: 'en' })
  panel.open('process')
  assert.equal(panel.activeTab, 'process')

  panel.handleInput('\t')
  assert.equal(panel.activeTab, 'context')
  panel.handleInput('\t')
  assert.equal(panel.activeTab, 'status')
  panel.handleInput('\t')
  assert.equal(panel.activeTab, 'process')

  panel.handleInput('\x1b[Z') // Shift+Tab
  assert.equal(panel.activeTab, 'status')
  panel.handleInput('\x1b[D') // Left
  assert.equal(panel.activeTab, 'context')
  panel.handleInput('\x1b[C') // Right
  assert.equal(panel.activeTab, 'status')

  // Render first to populate tab click hit regions on header row (y = 1).
  const headerLine = plain(panel, 52)[1] ?? ''
  const contextCol = headerLine.indexOf('Context')
  assert.ok(contextCol >= 0, `expected Context tab in header: ${headerLine}`)

  const clickEvent: TuiMouseEvent = {
    type: 'click',
    button: 'left',
    x: contextCol + 1,
    y: 1,
    screenX: contextCol + 1,
    screenY: 1,
    width: 52,
    height: 42,
    shift: false,
    ctrl: false,
    alt: false,
  }
  const result = panel.handleMouse(clickEvent)
  assert.deepEqual(result, { handled: true, render: true })
  assert.equal(panel.activeTab, 'context')
})

test('Context tab renders 5-way breakdown, uppercase K/M/B tok units, continuous bar with sparse reserve, and no compact shortcut', () => {
  const { panel, state } = makePanel({ locale: 'zh', rows: 46 })
  panel.open('context')
  const lines = plain(panel, 46)
  const text = lines.join('\n')

  assert.ok(text.includes('上下文窗口'), text)
  assert.ok(text.includes('68.4K / 128K tok'), text)
  assert.ok(text.includes('距压缩 34K'), text)
  assert.ok(text.includes('⣿'), 'bar uses packed 8-dot Braille')
  assert.ok(text.includes('⢕'), 'auto-compact reserve uses sparse Braille without vertical divider')
  assert.ok(!text.includes('┆'), 'must not draw vertical compact threshold divider')
  assert.ok(!text.includes('自动压缩区'), 'must not include removed threshold caption')
  assert.ok(!text.includes('下轮预计'), 'must not include removed next-turn line')

  // 5-way breakdown rows show estimated token counts without internal share percentages
  assert.ok(text.includes('系统提示'), text)
  assert.ok(text.includes('内置工具'), text)
  assert.ok(text.includes('MCP 工具'), text)
  assert.ok(text.includes('技能'), text)
  assert.ok(text.includes('对话历史'), text)
  const historyRow = lines.find((l) => l.includes('对话历史'))
  assert.ok(historyRow && historyRow.includes('~49K tok') && !historyRow.includes('%'), historyRow)

  // Low-occupancy 1-cell bar prioritizes the largest breakdown segment (messages teal) instead of index 0 (system blue).
  const lowOcc = makePanel({
    locale: 'zh',
    status: baseStatus({
      contextTokens: 38_100,
      contextWindow: 1_050_000,
      contextPercent: 3.6,
      contextBreakdown: {
        systemTokens: 1_300,
        builtinToolsTokens: 6_300,
        mcpToolsTokens: 0,
        skillsTokens: 0,
        messageTokens: 23_800,
      },
    }),
  })
  lowOcc.panel.open('context')
  const lowAnsi = lowOcc.panel.render(42).find((l) => l.includes('⣿') && l.includes('⢕')) ?? ''
  assert.ok(lowAnsi.includes('\x1b[38;2;45;212;191m⣿'), `expected dominant messages color (#2dd4bf) on 1-cell bar: ${JSON.stringify(lowAnsi)}`)
  assert.ok(!lowAnsi.includes('\x1b[38;2;59;130;246m⣿'), `must not color 1-cell bar with smallest system segment (#3b82f6): ${JSON.stringify(lowAnsi)}`)

  // Token Usage + Session Rhythm with aligned 2-col icon gutter
  assert.ok(text.includes('Token 用量'), text)
  assert.ok(text.includes('384K tok'), text)
  assert.ok(text.includes('缓存命中'), text)
  assert.ok(text.includes('未缓存输入'), text)
  assert.ok(text.includes('缓存读取'), text)
  assert.ok(text.includes('缓存写入'), text)
  assert.ok(text.includes('输出'), text)
  assert.ok(text.includes('会话节奏'), text)
  assert.ok(text.includes('生成速度'), text)
  assert.ok(text.includes('首字延迟'), text)
  assert.ok(!text.includes('解码'), 'must not use jargon "解码"')

  // Alignment check: non-dot "输出" label starts at same column as "缓存写入" label text.
  const writeRow = lines.find((l) => l.includes('缓存写入'))
  const outRow = lines.find((l) => l.includes('输出') && l.includes('20.4K tok'))
  assert.ok(writeRow && outRow, `expected writeRow and outRow in:\n${text}`)
  assert.equal(
    writeRow.indexOf('缓存写入'),
    outRow.indexOf('输出'),
    'non-dot KV label must align flush with dotted KV label',
  )

  // Footer keeps refresh (`r`) and omits compact (`c`).
  const footer = lines[lines.length - 1] ?? ''
  assert.ok(footer.includes('刷新'), footer)
  assert.ok(!footer.includes('压缩'), footer)

  // Pressing `r` triggers refresh callback.
  panel.handleInput('r')
  assert.equal(state.refreshes, 1)
})

test('Context tab handles post-compaction header, compaction count, missing threshold, empty state, and 2-col Zoom', () => {
  // Post-compaction delta: shows "↓ XXK 已压缩" right of header.
  const compacted = makePanel({
    locale: 'zh',
    status: baseStatus({
      contextTokens: 102_000,
      projectedContextTokens: 31_000,
      contextPercent: 24.2,
      compactionCount: 1,
    }),
  })
  compacted.panel.open('context')
  const compactedText = plain(compacted.panel, 46).join('\n')
  assert.ok(compactedText.includes('↓ 71K 已压缩'), compactedText)

  // Steady-state prior compaction: shows "已压缩 2 次".
  const steady = makePanel({
    locale: 'zh',
    status: baseStatus({ compactionCount: 2 }),
  })
  steady.panel.open('context')
  assert.ok(plain(steady.panel, 46).join('\n').includes('已压缩 2 次'))

  // Without compactThresholdRatio: no sparse reserve dots and no "距压缩" line.
  const noCompact = makePanel({
    locale: 'zh',
    status: baseStatus({ compactThresholdRatio: undefined }),
  })
  noCompact.panel.open('context')
  const noCompactText = plain(noCompact.panel, 46).join('\n')
  assert.ok(!noCompactText.includes('⢕'), 'no reserve zone when compaction unavailable')
  assert.ok(!noCompactText.includes('距压缩'), 'no distance-to-compact when compaction unavailable')

  // Empty session state
  const empty = makePanel({
    locale: 'zh',
    status: {
      provider: 'deepseek',
      model: 'deepseek-flash',
      routeSource: 'default',
      permission: 'workspace-write',
      planMode: false,
      cwd: '/Users/alice/work',
    },
  })
  empty.panel.open('context')
  assert.ok(plain(empty.panel, 46).join('\n').includes('尚未产生上下文用量'))

  // Zoom 2-column dashboard at width >= 86 renders vertical divider │
  const { panel } = makePanel({ locale: 'zh', rows: 30, cols: 110 })
  panel.open('context')
  panel.setZoomed(true)
  const zoomLines = plain(panel, 110)
  assertFits(panel.render(110), 110)
  assert.ok(zoomLines.some((l) => l.includes('│')), 'Zoom >= 86 uses 2-column dashboard')
})

test('Status tab enforces Provider -> Model -> Reasoning -> Permissions order, circle-only MCP glyphs, focusable MCP reconnect, and Skills toggle', async () => {
  const { panel, state } = makePanel({ locale: 'zh', rows: 42 })
  panel.open('status')
  const lines = plain(panel, 48)
  const text = lines.join('\n')

  // Strict field order: Provider -> Model -> Reasoning -> Permissions
  const iProv = text.indexOf('提供商')
  const iModel = text.indexOf('模型')
  const iReason = text.indexOf('推理')
  const iPerm = text.indexOf('权限')
  assert.ok(iProv >= 0 && iModel > iProv && iReason > iModel && iPerm > iReason, text)
  assert.ok(text.includes('deepseek-flash'), 'model ID must be shown verbatim')
  assert.ok(!text.includes('策略'), 'Permissions label must not say "策略"')
  assert.ok(!text.includes('运行时与能力'), 'low-frequency runtime block must remain removed')

  // Session / Directory / Branch
  assert.ok(text.includes('ses_01JQ8M4W9E2K'), text)
  assert.ok(text.includes('~/Projects/dsh-cli'), text)
  assert.ok(text.includes('main'), text)

  // MCP circle-only glyphs + inline error reason
  assert.ok(text.includes('● github'), text)
  assert.ok(text.includes('○ postgres') && text.includes('ECONNREFUSED 5432'), text)
  assert.ok(text.includes('○ figma'), text)
  assert.ok(!text.includes('✕'), 'must not use cross glyph for errored MCP')

  // Default focus lands on first errored MCP (`postgres`), so Enter reconnects `postgres`.
  panel.handleInput('\r')
  assert.deepEqual(state.reconnects, ['postgres'])
  await new Promise((resolve) => setTimeout(resolve, 10))
  const afterReconnect = plain(panel, 48).join('\n')
  assert.ok(afterReconnect.includes('已重连 postgres'), afterReconnect)

  // Navigate down to `figma` -> `已加载技能`, then press Space to expand skills.
  panel.handleInput('\x1b[B') // figma
  panel.handleInput('\x1b[B') // skills header
  panel.handleInput(' ')
  const expanded = plain(panel, 48).join('\n')
  assert.ok(expanded.includes('code-review') && expanded.includes('yes-wiki'), expanded)
})

test('Status tab MCP reconnect failure surfaces error feedback safely', async () => {
  const { panel } = makePanel({
    locale: 'en',
    onReconnectMcp: async () => {
      throw new Error('dial timeout')
    },
  })
  panel.open('status')
  panel.render(48)
  panel.handleInput('\r')
  await new Promise((resolve) => setTimeout(resolve, 10))
  const text = plain(panel, 48).join('\n')
  assert.ok(text.includes('dial timeout'), text)
})

test('Context and Status tabs satisfy width invariants across 24..140 and emit zero CJK in English locale', () => {
  const cjk = /[\u3400-\u9fff]/
  for (const tab of ['context', 'status'] as const) {
    const { panel } = makePanel({ locale: 'en', rows: 36, cols: 140 })
    panel.open(tab)
    for (const width of [24, 30, 36, 46, 60, 86, 110, 140]) {
      panel.setZoomed(width >= 86)
      const rendered = panel.render(width)
      assertFits(rendered, width)
      const joined = rendered.map((l) => stripTerminalSequences(l)).join('\n')
      assert.ok(!cjk.test(joined), `unexpected CJK in English ${tab} tab at width ${width}:\n${joined}`)
    }
  }
})

test('DshTuiApp routes /context to Context tab, /status to Status tab, and Shift+Right to Process tab', async () => {
  const mt = new MemoryTerminal(120, 36, false)
  const engine = new MockEngine({
    initialStatus: { cwd: process.cwd(), branch: 'main' },
  })
  const init = await engine.init()
  const created = await engine.createSession({ cwd: process.cwd() })
  const app = new DshTuiApp(engine, init, created, {
    version: '0.1.0',
    terminal: mt,
    locale: 'en',
    presetFiles: ['README.md'],
  })
  app.start()
  app.tui.renderNow()
  try {
    const priv = app as unknown as {
      drawer: { panel: SidebarPanel }
    }
    await app.submitPrompt('/context')
    assert.equal(app.isSidebarOpen, true)
    assert.equal(priv.drawer.panel.activeTab, 'context')

    await app.submitPrompt('/status')
    assert.equal(app.isSidebarOpen, true)
    assert.equal(priv.drawer.panel.activeTab, 'status')

    mt.emitInput('\x1b') // Esc closes drawer
    assert.equal(app.isSidebarOpen, false)

    mt.emitInput('\x1b[1;2C') // Shift+Right opens Process tab
    assert.equal(app.isSidebarOpen, true)
    assert.equal(priv.drawer.panel.activeTab, 'process')
  } finally {
    app.tui.stop()
  }
})
