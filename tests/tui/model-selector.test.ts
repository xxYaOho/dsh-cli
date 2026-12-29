import assert from 'node:assert/strict'
import test from 'node:test'
import {
  stripTerminalSequences,
  TuiAltScreen,
  visibleWidth,
  type TuiMouseEvent,
} from '@earendil-works/pi-tui'
import { showModelSelector, type SelectListLike } from '../../dist/tui/overlays.js'
import type { ProviderCatalogEntry, RuntimeInitResult } from '../../dist/protocol/types.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const CURRENT = { provider: 'deepseek', model: 'deepseek-reasoner', effort: 'high' }

function buildInit(): RuntimeInitResult {
  const providers: ProviderCatalogEntry[] = [
    {
      id: 'deepseek',
      displayName: 'DeepSeek',
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
        {
          id: 'deepseek-reasoner',
          name: 'DeepSeek Reasoner',
          reasoning: {
            efforts: [
              { id: 'low', name: 'low' },
              { id: 'high', name: 'high' },
              { id: 'max', name: 'max' },
            ],
            defaultEffort: 'high',
          },
        },
        { id: 'deepseek-vl', name: 'DeepSeek VL' },
      ],
    },
    {
      id: 'kimi',
      displayName: 'Kimi Code',
      models: [
        { id: 'k2.7-code', name: 'K2.7 Code Highspeed' },
        { id: 'k3.1-pro', name: 'K3.1 Pro Highspeed' },
      ],
    },
    {
      id: 'moonshot',
      displayName: 'Moonshot CN',
      models: [
        { id: 'kimi-k2', name: 'Kimi K2' },
        { id: 'moonshot-v1', name: 'Moonshot V1' },
      ],
    },
  ]
  return {
    dshVersion: '0.4.0',
    routeSource: 'cli',
    providers,
    permissions: [],
    skills: [],
    mcpServers: [],
    capabilities: { autoReview: true, worktree: true, mcp: true, planMode: true, compaction: true },
  }
}

function buildLongInit(): RuntimeInitResult {
  return {
    ...buildInit(),
    providers: [
      {
        id: 'long',
        displayName: 'Long',
        models: Array.from({ length: 12 }, (_, i) => ({
          id: `model-${String(i + 1).padStart(2, '0')}`,
          name: `Model ${i + 1}`,
        })),
      },
    ],
  }
}

function mountSelector(
  init: RuntimeInitResult,
  current: { provider: string; model: string; effort?: string },
  locale: 'zh' | 'en',
  columns = 80,
  options?: Parameters<typeof showModelSelector>[6],
): {
  list: SelectListLike
  close: () => void
  picked: () => { provider: string; model: string; effort?: string } | null
  cancelled: () => number
} {
  let captured: SelectListLike | null = null
  let choice: { provider: string; model: string; effort?: string } | null = null
  let cancelCount = 0
  const fakeTui = {
    terminal: { columns, rows: 30 },
    showOverlay: (component: SelectListLike) => {
      captured = component
      return { hide() {} }
    },
  } as unknown as Parameters<typeof showModelSelector>[0]
  const ctrl = showModelSelector(
    fakeTui,
    init,
    current,
    (picked) => {
      choice = picked
    },
    () => {
      cancelCount += 1
    },
    locale,
    options,
  )
  if (!captured) throw new Error('model selector overlay was not mounted')
  const list: SelectListLike = captured
  return {
    list,
    close: () => ctrl.close(),
    picked: () => choice,
    cancelled: () => cancelCount,
  }
}

function plainLines(list: SelectListLike, width: number): string[] {
  return list.render(width).map((line) => stripTerminalSequences(line))
}

function typeText(list: SelectListLike, text: string): void {
  for (const ch of text) list.handleInput(ch)
}

function findLine(lines: readonly string[], needle: string): string {
  const line = lines.find((candidate) => candidate.includes(needle))
  assert.ok(line, `expected a line containing ${JSON.stringify(needle)} in:\n${lines.join('\n')}`)
  return line
}

function mouseEvent(type: TuiMouseEvent['type'], x: number, y: number, width = 80, height = 30): TuiMouseEvent {
  return {
    type,
    button: 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
  }
}

test('model selector search filters by model and provider, updates count, handles empty state and backspace', () => {
  const init = buildInit()
  const mounted = mountSelector(init, CURRENT, 'zh')
  const { list } = mounted
  try {
    const initial = plainLines(list, 80)
    assert.ok(findLine(initial, '选择模型'))
    const tabs = findLine(initial, 'All')
    for (const label of ['All', 'DeepSeek', 'Kimi Code', 'Moonshot CN']) assert.ok(tabs.includes(label), tabs)
    const search = findLine(initial, '检索:')
    assert.ok(search.includes('输入关键词筛选'), search)
    const currentRow = findLine(initial, 'deepseek-reasoner')
    assert.ok(currentRow.includes('❯ deepseek-reasoner'), currentRow)
    assert.ok(currentRow.includes('← current'), currentRow)
    assert.ok(findLine(initial, '(2/7)'))
    assert.ok(findLine(initial, '推理强度'))

    // Plain "k" is search input, not vim navigation: selection stays on the current model.
    list.handleInput('k')
    const afterK = plainLines(list, 80)
    assert.ok(findLine(afterK, '检索: k').includes('k'), 'typed query is visible')
    assert.ok(findLine(afterK, '❯ deepseek-reasoner').includes('← current'))
    list.handleInput('\x7f')
    assert.ok(findLine(plainLines(list, 80), '(2/7)'))

    typeText(list, 'deepseek')
    const matched = plainLines(list, 80)
    assert.ok(findLine(matched, '检索: deepseek'))
    assert.ok(findLine(matched, '(2/3)'), 'selection stays on deepseek-reasoner while it still matches')
    assert.ok(findLine(matched, '❯ deepseek-reasoner'))
    assert.ok(!matched.some((line) => line.includes('k2.7-code')))
    assert.ok(!matched.some((line) => line.includes('moonshot-v1')))

    typeText(list, 'x')
    const empty = plainLines(list, 80)
    assert.equal(list.getSelectedItem(), null)
    assert.ok(findLine(empty, '没有匹配的模型'))
    assert.ok(findLine(empty, '按退格键修改检索词'))
    const linesBeforeEnter = list.render(80).length
    list.handleInput('\r')
    assert.equal(mounted.picked(), null, 'Enter on empty results does nothing')
    assert.equal(list.render(80).length, linesBeforeEnter)

    list.handleInput('\x7f')
    const restored = plainLines(list, 80)
    assert.ok(findLine(restored, '检索: deepseek'))
    assert.ok(findLine(restored, '❯ deepseek-chat'), 'selection falls back to the first match')
    assert.ok(findLine(restored, '(1/3)'))

    for (let i = 0; i < 'deepseek'.length; i += 1) list.handleInput('\x7f')
    const cleared = plainLines(list, 80)
    assert.ok(findLine(cleared, '检索:').includes('输入关键词筛选'))
    assert.ok(findLine(cleared, '(1/7)'))
    assert.ok(findLine(cleared, 'moonshot-v1'))

    list.handleInput('\x1b')
    assert.equal(mounted.cancelled(), 1)

    // Provider names and multi-token queries both match.
    const searchMount = mountSelector(init, CURRENT, 'zh')
    typeText(searchMount.list, 'kimi')
    const providerMatch = plainLines(searchMount.list, 80)
    assert.ok(findLine(providerMatch, '(1/3)'))
    assert.ok(findLine(providerMatch, 'k2.7-code'))
    assert.ok(findLine(providerMatch, 'k3.1-pro'))
    assert.ok(findLine(providerMatch, 'kimi-k2'), 'model id match is included alongside provider match')
    assert.ok(!providerMatch.some((line) => line.includes('deepseek-chat')))
    assert.ok(!providerMatch.some((line) => line.includes('moonshot-v1')))

    typeText(searchMount.list, ' k2')
    const multiToken = plainLines(searchMount.list, 80)
    assert.ok(findLine(multiToken, '(1/2)'))
    assert.ok(findLine(multiToken, 'k2.7-code'))
    assert.ok(findLine(multiToken, 'kimi-k2'))
    assert.ok(!multiToken.some((line) => line.includes('k3.1-pro')))
    searchMount.close()
  } finally {
    mounted.close()
  }
})

test('model selector provider tabs cycle with Tab, combine with search and preserve selection by model', () => {
  const mounted = mountSelector(buildInit(), CURRENT, 'zh')
  const { list } = mounted
  try {
    list.handleInput('\t')
    let lines = plainLines(list, 80)
    assert.equal(list.getSelectedItem()?.value, 'deepseek/deepseek-reasoner')
    assert.ok(findLine(lines, '(2/3)'))
    assert.ok(!lines.some((line) => line.includes('k2.7-code')), 'DeepSeek tab hides other providers')

    list.handleInput('\t')
    lines = plainLines(list, 80)
    assert.equal(list.getSelectedItem()?.value, 'kimi/k2.7-code')
    assert.ok(findLine(lines, '(1/2)'))
    assert.ok(findLine(lines, 'k2.7-code'))
    assert.ok(findLine(lines, 'k3.1-pro'))
    assert.ok(!lines.some((line) => line.includes('deepseek-chat')))

    typeText(list, 'k3')
    lines = plainLines(list, 80)
    assert.ok(findLine(lines, '检索: k3'))
    assert.ok(findLine(lines, '(1/1)'))
    assert.equal(list.getSelectedItem()?.value, 'kimi/k3.1-pro')

    list.handleInput('\t')
    lines = plainLines(list, 80)
    assert.equal(list.getSelectedItem(), null)
    assert.ok(findLine(lines, '没有匹配的模型'))
    assert.ok(findLine(lines, '检索: k3'), 'search query survives tab switching')

    list.handleInput('\t')
    lines = plainLines(list, 80)
    assert.equal(list.getSelectedItem()?.value, 'kimi/k3.1-pro')
    assert.ok(findLine(lines, '(1/1)'))

    list.handleInput('\x7f')
    lines = plainLines(list, 80)
    assert.ok(findLine(lines, '检索: k'))
    assert.equal(list.getSelectedItem()?.value, 'kimi/k3.1-pro')
    assert.ok(findLine(lines, '(5/6)'))

    list.handleInput('\x7f')
    lines = plainLines(list, 80)
    assert.ok(findLine(lines, '检索:').includes('输入关键词筛选'))
    assert.equal(list.getSelectedItem()?.value, 'kimi/k3.1-pro')
    assert.ok(findLine(lines, '(5/7)'), 'selection stays on the same model when the query clears')
  } finally {
    mounted.close()
  }
})

test('model selector tabs support mouse clicks and narrow-window arrows', () => {
  const init = buildInit()
  const mounted = mountSelector(init, CURRENT, 'zh', 80)
  const { list } = mounted
  try {
    let lines = plainLines(list, 80)
    const tabLineIndex = lines.findIndex((line) => line.includes('All') && line.includes('Moonshot CN'))
    assert.ok(tabLineIndex >= 0)
    const moonshotX = lines[tabLineIndex]!.indexOf('Moonshot CN') + 2

    const press = list.handleMouse?.(mouseEvent('press', moonshotX, tabLineIndex))
    assert.deepEqual(press, { handled: true, render: false })
    assert.equal(list.getSelectedItem()?.value, 'deepseek/deepseek-reasoner', 'press does not switch before click')

    const click = list.handleMouse?.(mouseEvent('click', moonshotX, tabLineIndex))
    assert.deepEqual(click, { handled: true, render: true })
    assert.equal(list.getSelectedItem()?.value, 'moonshot/kimi-k2')
    lines = plainLines(list, 80)
    assert.ok(findLine(lines, '(1/2)'))
    assert.ok(findLine(lines, 'moonshot-v1'))
    assert.ok(!lines.some((line) => line.includes('deepseek-chat')))

    assert.equal(list.handleMouse?.(mouseEvent('click', 3, tabLineIndex + 4)), undefined)
    assert.equal(list.getSelectedItem()?.value, 'moonshot/kimi-k2')

    // Clicking All, then typing a query, then clicking a provider tab keeps the query.
    const allX = lines[tabLineIndex]!.indexOf('All') + 1
    list.handleMouse?.(mouseEvent('click', allX, tabLineIndex))
    assert.equal(list.getSelectedItem()?.value, 'moonshot/kimi-k2')
    typeText(list, 'kimi')
    lines = plainLines(list, 80)
    assert.ok(findLine(lines, '检索: kimi'))
    assert.equal(list.getSelectedItem()?.value, 'moonshot/kimi-k2')
    assert.ok(findLine(lines, '(3/3)'), 'selection stays on kimi-k2 while it still matches')
    const kimiX = lines[tabLineIndex]!.indexOf('Kimi Code') + 2
    list.handleMouse?.(mouseEvent('press', kimiX, tabLineIndex))
    list.handleMouse?.(mouseEvent('click', kimiX, tabLineIndex))
    lines = plainLines(list, 80)
    assert.ok(findLine(lines, '检索: kimi'))
    assert.ok(findLine(lines, '(1/2)'))
    assert.equal(list.getSelectedItem()?.value, 'kimi/k2.7-code')
    assert.ok(!lines.some((line) => line.includes('kimi-k2')), 'Moonshot provider tab filters out kimi-k2')
  } finally {
    mounted.close()
  }

  // Narrow layout collapses tabs into a window with clickable prev/next arrows.
  const narrow = mountSelector(init, CURRENT, 'zh', 24)
  try {
    let lines = plainLines(narrow.list, 24)
    let tabLine = findLine(lines, 'All')
    assert.ok(tabLine.includes('›'), tabLine)
    assert.ok(!tabLine.includes('Kimi Code'), tabLine)
    assert.equal(narrow.list.handleMouse?.(mouseEvent('click', 0, lines.indexOf(tabLine), 24, 30)), undefined)
    const nextX = tabLine.indexOf('›')
    assert.deepEqual(narrow.list.handleMouse?.(mouseEvent('press', nextX, lines.indexOf(tabLine), 24, 30)), {
      handled: true,
      render: false,
    })
    assert.deepEqual(narrow.list.handleMouse?.(mouseEvent('click', nextX, lines.indexOf(tabLine), 24, 30)), {
      handled: true,
      render: true,
    })
    assert.equal(narrow.list.getSelectedItem()?.value, 'deepseek/deepseek-reasoner')
    lines = plainLines(narrow.list, 24)
    assert.ok(!lines.some((line) => line.includes('k2.7-code')), 'next arrow switched to the DeepSeek tab')

    tabLine = findLine(lines, '›')
    narrow.list.handleMouse?.(mouseEvent('press', tabLine.indexOf('›'), lines.indexOf(tabLine), 24, 30))
    narrow.list.handleMouse?.(mouseEvent('click', tabLine.indexOf('›'), lines.indexOf(tabLine), 24, 30))
    assert.equal(narrow.list.getSelectedItem()?.value, 'kimi/k2.7-code')
    lines = plainLines(narrow.list, 24)
    assert.ok(findLine(lines, '(1/2)'))
  } finally {
    narrow.close()
  }
})

test('model selector switches provider tab from a real TuiAltScreen mouse click', () => {
  const mt = new MemoryTerminal(80, 30, false)
  const tui = new TuiAltScreen(mt, false, undefined, { mouse: true })
  tui.addChild({
    invalidate() {},
    render(width: number) {
      return Array.from({ length: 30 }, (_, row) => `MAIN-${row}`.padEnd(width, ' '))
    },
  })
  tui.start()
  const ctrl = showModelSelector(tui, buildInit(), CURRENT, () => {}, undefined, 'zh')
  try {
    tui.renderNow()
    const screen = tui.getScreenLines().map((line) => stripTerminalSequences(line))
    const tabRow = screen.findIndex((line) => line.includes('All') && line.includes('Kimi Code'))
    assert.ok(tabRow >= 0, `tab row missing:\n${screen.join('\n')}`)
    const labelCol = screen[tabRow]!.indexOf('Kimi Code')
    const sgrCol = labelCol + 2
    const sgrRow = tabRow + 1
    mt.emitInput(`\x1b[<0;${sgrCol};${sgrRow}M`)
    mt.emitInput(`\x1b[<0;${sgrCol};${sgrRow}m`)
    tui.renderNow()
    assert.equal(ctrl.list.getSelectedItem()?.value, 'kimi/k2.7-code')
    const after = tui.getScreenLines().map((line) => stripTerminalSequences(line))
    assert.ok(after.some((line) => line.includes('k2.7-code')))
    assert.ok(!after.some((line) => line.includes('deepseek-chat')))
  } finally {
    ctrl.close()
    tui.stop({ preserveScreen: true })
  }
})

test('model selector localizes title, search, empty state and hints for zh and en', () => {
  const init = buildInit()
  const en = mountSelector(init, CURRENT, 'en', 80)
  try {
    const lines = plainLines(en.list, 80)
    assert.ok(findLine(lines, 'Select a model'))
    assert.ok(findLine(lines, 'Search:').includes('Type to filter'))
    assert.ok(findLine(lines, 'Tab switch provider'))
    assert.ok(findLine(lines, 'Enter select'))
    assert.ok(findLine(lines, 'Esc cancel'))
    assert.ok(findLine(lines, 'Effort  (←→ to adjust)'))
    assert.ok(!lines.some((line) => line.includes('选择模型')))
    typeText(en.list, 'no-such-model')
    const empty = plainLines(en.list, 80)
    assert.ok(findLine(empty, 'No matching models'))
    assert.ok(findLine(empty, 'Backspace to edit the search'))
    assert.ok(!empty.some((line) => line.includes('没有匹配的模型')))
  } finally {
    en.close()
  }

  const zh = mountSelector(init, CURRENT, 'zh', 80)
  try {
    const lines = plainLines(zh.list, 80)
    assert.ok(findLine(lines, '选择模型'))
    assert.ok(findLine(lines, '检索:').includes('输入关键词筛选'))
    assert.ok(findLine(lines, 'Tab 切换提供商'))
    assert.ok(findLine(lines, 'Enter 确认'))
    assert.ok(findLine(lines, 'Esc 取消'))
    assert.ok(!lines.some((line) => line.includes('Select a model')))
    typeText(zh.list, 'no-such-model')
    const empty = plainLines(zh.list, 80)
    assert.ok(findLine(empty, '没有匹配的模型'))
    assert.ok(findLine(empty, '按退格键修改检索词'))
  } finally {
    zh.close()
  }
})

test('model selector keeps arrow navigation, effort adjustment, Enter selection and long-list scrolling', () => {
  const init = buildInit()
  const mounted = mountSelector(init, CURRENT, 'zh', 80)
  const { list } = mounted
  try {
    // Left/right adjust effort on the active model; Enter submits model + effort together.
    list.handleInput('\x1b[D') // high -> low
    list.handleInput('\x1b[C') // low -> high
    list.handleInput('\x1b[C') // high -> max
    list.handleInput('\r')
    assert.deepEqual(mounted.picked(), { provider: 'deepseek', model: 'deepseek-reasoner', effort: 'max' })
  } finally {
    mounted.close()
  }

  const filteredNav = mountSelector(init, CURRENT, 'zh', 80)
  try {
    typeText(filteredNav.list, 'deepseek')
    filteredNav.list.handleInput('\x1b[B')
    let lines = plainLines(filteredNav.list, 80)
    assert.ok(findLine(lines, '❯ deepseek-vl'))
    assert.ok(findLine(lines, '(3/3)'))
    filteredNav.list.handleInput('\x1b[B')
    lines = plainLines(filteredNav.list, 80)
    assert.ok(findLine(lines, '❯ deepseek-chat'))
    assert.ok(findLine(lines, '(1/3)'))
    filteredNav.list.handleInput('\x1b[A')
    assert.ok(findLine(plainLines(filteredNav.list, 80), '❯ deepseek-vl'))
    filteredNav.list.handleInput('\r')
    assert.deepEqual(filteredNav.picked(), { provider: 'deepseek', model: 'deepseek-vl' })
  } finally {
    filteredNav.close()
  }

  const long = mountSelector(buildLongInit(), { provider: 'long', model: 'model-01' }, 'zh', 80)
  try {
    let lines = plainLines(long.list, 80)
    assert.ok(findLine(lines, '❯ model-01'))
    assert.ok(findLine(lines, '(1/12)'))
    assert.ok(!lines.some((line) => line.includes('model-09')), 'long list only shows the first window')
    for (let i = 0; i < 10; i += 1) long.list.handleInput('\x1b[B')
    lines = plainLines(long.list, 80)
    assert.ok(findLine(lines, '❯ model-11'))
    assert.ok(findLine(lines, '(11/12)'))
    assert.ok(!lines.some((line) => line.includes('model-04')), 'scrolled window moves with selection')
    assert.ok(findLine(lines, 'model-12'))

    typeText(long.list, 'model-12')
    lines = plainLines(long.list, 80)
    assert.ok(findLine(lines, '检索: model-12'))
    assert.ok(findLine(lines, '(1/1)'))
    assert.ok(findLine(lines, '❯ model-12'))
    long.list.handleInput('\r')
    assert.deepEqual(long.picked(), { provider: 'long', model: 'model-12' })
  } finally {
    long.close()
  }
})

test('model selector previews inherited, clamped and off-isolated default efforts', () => {
  const level = (id: string) => ({ id, name: id })
  const init: RuntimeInitResult = {
    ...buildInit(),
    providers: [
      {
        id: 'gw',
        displayName: 'Gateway',
        models: [
          { id: 'sonnet', name: 'Sonnet', reasoning: { efforts: [level('low'), level('medium'), level('high')] } },
          { id: 'other', name: 'Other', reasoning: { efforts: [level('low'), level('medium'), level('high')] } },
          { id: 'gapped', name: 'Gapped', reasoning: { efforts: [level('low'), level('medium'), level('xhigh')] } },
          { id: 'off-mixed', name: 'Off Mixed', reasoning: { efforts: [level('off'), level('low'), level('high')], defaultEffort: 'off' } },
        ],
      },
    ],
  }
  const currentHigh = { provider: 'gw', model: 'sonnet', effort: 'high' }

  // Inherited high: row 2 ("other") previews high; left then Enter submits medium.
  const inherited = mountSelector(init, currentHigh, 'zh')
  try {
    inherited.list.handleInput('\x1b[B')
    inherited.list.handleInput('\x1b[D')
    inherited.list.handleInput('\r')
    assert.deepEqual(inherited.picked(), { provider: 'gw', model: 'other', effort: 'medium' })
  } finally {
    inherited.close()
  }

  // Clamped preview: high on low/medium/xhigh model previews medium; right submits xhigh.
  const clamped = mountSelector(init, currentHigh, 'zh')
  try {
    clamped.list.handleInput('\x1b[B')
    clamped.list.handleInput('\x1b[B')
    clamped.list.handleInput('\x1b[C')
    clamped.list.handleInput('\r')
    assert.deepEqual(clamped.picked(), { provider: 'gw', model: 'gapped', effort: 'xhigh' })
  } finally {
    clamped.close()
  }

  // Off isolation: target exposing off with catalog defaultEffort off still previews inherited high.
  const offIsolated = mountSelector(init, currentHigh, 'zh')
  try {
    offIsolated.list.handleInput('\x1b[B')
    offIsolated.list.handleInput('\x1b[B')
    offIsolated.list.handleInput('\x1b[B')
    offIsolated.list.handleInput('\x1b[D')
    offIsolated.list.handleInput('\r')
    assert.deepEqual(offIsolated.picked(), { provider: 'gw', model: 'off-mixed', effort: 'low' })
  } finally {
    offIsolated.close()
  }

  // No obtainable effort falls back to low when supported; left from low stays low.
  const fallback = mountSelector(init, { provider: 'gw', model: 'sonnet' }, 'zh')
  try {
    fallback.list.handleInput('\x1b[B')
    fallback.list.handleInput('\x1b[D')
    fallback.list.handleInput('\r')
    assert.deepEqual(fallback.picked(), { provider: 'gw', model: 'other', effort: 'low' })
  } finally {
    fallback.close()
  }

  // Engine preview values drive the selector exactly (session resolved defaults).
  const previewed = mountSelector(init, currentHigh, 'zh', 80, {
    effortPreviews: { gw: { other: 'medium', 'off-mixed': 'low' } },
  })
  try {
    previewed.list.handleInput('\x1b[B')
    previewed.list.handleInput('\x1b[D')
    previewed.list.handleInput('\r')
    assert.deepEqual(previewed.picked(), { provider: 'gw', model: 'other', effort: 'low' })

    const remembered = mountSelector(init, currentHigh, 'zh', 80, {
      effortPreviews: { gw: { 'off-mixed': 'low' } },
    })
    try {
      remembered.list.handleInput('\x1b[B')
      remembered.list.handleInput('\x1b[B')
      remembered.list.handleInput('\x1b[B')
      remembered.list.handleInput('\x1b[D')
      remembered.list.handleInput('\r')
      assert.deepEqual(remembered.picked(), { provider: 'gw', model: 'off-mixed', effort: 'off' })
    } finally {
      remembered.close()
    }
  } finally {
    previewed.close()
  }
})

test('model selector degrades search row and provider tabs safely on narrow terminals', () => {
  const init = buildInit()
  for (const locale of ['zh', 'en'] as const) {
    for (const width of [1, 2, 4, 10, 19, 20, 24, 40, 80]) {
      const mounted = mountSelector(init, CURRENT, locale, width)
      try {
        mounted.list.render(width)
        typeText(mounted.list, 'deepseek-reasoner-long-extra')
        const rendered = mounted.list.render(width)
        for (const line of rendered) {
          assert.ok(
            visibleWidth(line) <= width,
            `${locale}@${width}: line width ${visibleWidth(line)} > ${width}: ${JSON.stringify(stripTerminalSequences(line))}`,
          )
        }
      } finally {
        mounted.close()
      }
    }
  }

  const narrow = mountSelector(init, CURRENT, 'zh', 10)
  try {
    typeText(narrow.list, 'deepseek-reasoner-tail')
    const lines = plainLines(narrow.list, 10)
    const searchLine = findLine(lines, '>')
    assert.ok(searchLine.includes('…tail'), searchLine)
    assert.ok(!searchLine.includes('检索:'), 'label is dropped in compact search mode')
    const tabLine = findLine(lines, 'All')
    assert.ok(tabLine.includes('›'), tabLine)
    assert.ok(!tabLine.includes('Moonshot'), tabLine)
  } finally {
    narrow.close()
  }

  const mid = mountSelector(init, CURRENT, 'zh', 24)
  try {
    const lines = plainLines(mid.list, 24)
    const searchLine = findLine(lines, '>')
    assert.ok(!searchLine.includes('检索:'), searchLine)
    const tabLine = findLine(lines, 'All')
    assert.ok(tabLine.includes('DeepSeek') && tabLine.includes('›'), tabLine)
    assert.ok(!tabLine.includes('Kimi Code'), 'windowed tabs hide providers outside the window')
    const currentLine = findLine(lines, '← current')
    assert.ok(currentLine.includes('← current'), 'current badge stays complete in compact rows')
    assert.ok(currentLine.includes('deepseek-'), currentLine)
  } finally {
    mid.close()
  }

  const wide = mountSelector(init, CURRENT, 'zh', 80)
  try {
    const lines = plainLines(wide.list, 80)
    assert.ok(findLine(lines, '检索:').includes('输入关键词筛选'))
    const tabLine = findLine(lines, 'All')
    for (const label of ['DeepSeek', 'Kimi Code', 'Moonshot CN']) assert.ok(tabLine.includes(label), tabLine)
  } finally {
    wide.close()
  }
})
