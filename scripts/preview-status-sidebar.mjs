#!/usr/bin/env node
/**
 * 交互式预览脚本：Sidebar 三标签架构（Process / Context / Status）
 *
 * 用法：
 *   node scripts/preview-status-sidebar.mjs
 *
 * 静态快照检查：
 *   node scripts/preview-status-sidebar.mjs --dump [--tab=context|status|process] [--cols=136] [--rows=38] [--scenario=1] [--viz=bar|thick|waffle] [--zoom] [--t=1] [--locale=zh|en] [--theme=dark|light]
 *
 * 交互快捷键：
 *   Tab / ← →     切换 Sidebar 标签（Process ↔ Context ↔ Status）
 *   ↑ ↓ / j k     移动焦点 / 滚动（支持鼠标滚轮与点击顶部标签）
 *   Space / ↵     展开/收起 Status 页中的可折叠分组（MCP / Skills）
 *   r             刷新数据并重播载入 Motion（无破坏性操作）
 *   f             切换抽屉模式 ↔ 全窗双栏 Dashboard（Zoom）
 *   v             切换 Context 可视化方案：A 单排 ⣿ 条 / B 双排厚条 / C 点阵盘
 *   1 / 2 / 3 / 4 切换场景：正常(53%) / 高压(86%) / 刚压缩(24%) / 空白新会话(0%)
 *   t             切换暗色 / 亮色终端表面色模拟
 *   e             切换中文 / 英文界面
 *   q / Esc / Ctrl+C 退出预览
 */

import {
  ProcessTerminal,
  TuiAltScreen,
  VStack,
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'

// ---------------------------------------------------------------------------
// Constants & Multi-Color Palette
// ---------------------------------------------------------------------------

const DRAWER_WIDTH_RATIO = 0.3
const DRAWER_MIN_WIDTH = 30
const DRAWER_MAX_WIDTH = 60
const DRAWER_FULL_WIDTH_BELOW_COLS = 72
const ZOOM_TWO_COL_MIN_WIDTH = 86

const MOTION_DURATION_MS = 600
const MOTION_FRAME_MS = 33 // ~30fps, stops immediately once settled

const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'
const NORMAL_INTENSITY = '\x1b[22m'
const FG_DEFAULT = '\x1b[39m'
const BG_DEFAULT = '\x1b[49m'

const ANSI_MUTED = '\x1b[90m'
const ANSI_GREEN = '\x1b[32m'
const ANSI_RED = '\x1b[31m'
const ANSI_YELLOW = '\x1b[33m'
const ANSI_CYAN = '\x1b[36m'

function fgHex(hex) {
  const clean = hex.replace(/^#/, '')
  const r = Number.parseInt(clean.slice(0, 2), 16)
  const g = Number.parseInt(clean.slice(2, 4), 16)
  const b = Number.parseInt(clean.slice(4, 6), 16)
  return `\x1b[38;2;${r};${g};${b}m`
}

function bgRgb(rgb) {
  return `\x1b[48;2;${rgb.r};${rgb.g};${rgb.b}m`
}

function blendRgb(base, overlay, alpha) {
  const t = Math.max(0, Math.min(1, alpha))
  return {
    r: Math.round(base.r * (1 - t) + overlay.r * t),
    g: Math.round(base.g * (1 - t) + overlay.g * t),
    b: Math.round(base.b * (1 - t) + overlay.b * t),
  }
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function easeOutCubic(t) {
  const x = clamp01(t)
  return 1 - (1 - x) ** 3
}

function segmentProgress(globalT, delay, span) {
  if (span <= 0) return 1
  return clamp01((globalT - delay) / span)
}

const PALETTES = {
  dark: {
    brand: '#3377ff',
    litPrimary: '#f1f5f9',   // Crisp LED numeral & primary title white
    system: '#3b82f6',       // Context: System prompt (blue)
    builtinTools: '#c084fc', // Context: Built-in tools (purple)
    mcpTools: '#fb923c',     // Context: MCP tools (warm orange)
    skills: '#f472b6',       // Context: Skills (rose pink)
    messages: '#2dd4bf',     // Context: Conversation history (teal)
    cacheRead: '#34d399',    // Token Usage: Cache read (emerald)
    cacheWrite: '#f0b429',   // Token Usage: Cache write (amber)
    uncached: '#64748b',     // Token Usage: Uncached input (slate)
    modelTime: '#3b82f6',    // Rhythm: Model time (blue)
    toolTime: '#f0b429',     // Rhythm: Tool time (amber)
    shimmer: '#e0f2fe',      // Leading frontier glow during load motion
    pegboard: '#5a6375',     // Legible muted-gray for unused ⣿ track (no DIM)
    bufferDot: '#7c7055',    // Subtle warm muted tone for sparse ⢕ reserved buffer (no DIM)
    amber: '#f0b429',        // Warning / pressure accent
    danger: '#f87171',       // >=80% critical / MCP error
    success: '#34d399',      // Ready / compacted delta
    purple: '#c084fc',       // Plan badge
    surfaceBg: { r: 30, g: 31, b: 34 },
    surfaceFg: { r: 230, g: 230, b: 230 },
    userFg: '#6ea4ff',
  },
  light: {
    brand: '#1b52c4',
    litPrimary: '#181c24',
    system: '#1d4ed8',
    builtinTools: '#7e22ce',
    mcpTools: '#c2410c',
    skills: '#be185d',
    messages: '#0f766e',
    cacheRead: '#15803d',
    cacheWrite: '#b45309',
    uncached: '#64748b',
    modelTime: '#1d4ed8',
    toolTime: '#b45309',
    shimmer: '#1b52c4',
    pegboard: '#b8b3aa',
    bufferDot: '#a38956',
    amber: '#b45309',
    danger: '#dc2626',
    success: '#15803d',
    purple: '#7e22ce',
    surfaceBg: { r: 251, g: 246, b: 238 },
    surfaceFg: { r: 43, g: 42, b: 39 },
    userFg: '#1b52c4',
  },
}

function paintRowBackground(line, bgAnsi) {
  const withBg = line.split(RESET).join(`${RESET}${bgAnsi}`)
  return `${bgAnsi}${withBg}${RESET}`
}

function drawerWidthFor(cols) {
  const c = Math.max(1, Math.floor(Number.isFinite(cols) ? cols : 1))
  if (c < DRAWER_FULL_WIDTH_BELOW_COLS) return c
  return Math.max(DRAWER_MIN_WIDTH, Math.min(DRAWER_MAX_WIDTH, Math.floor(c * DRAWER_WIDTH_RATIO)))
}

// ---------------------------------------------------------------------------
// Layout & Formatting Helpers
// ---------------------------------------------------------------------------

function padVisibleRight(str, width) {
  const w = Math.max(0, Math.floor(width))
  if (w <= 0) return ''
  const clipped = visibleWidth(str) > w ? truncateToWidth(str, w, '') : str
  const pad = Math.max(0, w - visibleWidth(clipped))
  return pad > 0 ? `${clipped}${' '.repeat(pad)}` : clipped
}

function joinLeftRight(left, right, width, minGap = 2) {
  const w = Math.max(0, Math.floor(width))
  if (w <= 0) return ''
  const rw = visibleWidth(right)
  if (rw === 0) return padVisibleRight(truncateToWidth(left, w, '…'), w)
  if (rw + minGap >= w) return padVisibleRight(truncateToWidth(left, w, '…'), w)
  const leftBudget = Math.max(1, w - rw - minGap)
  const clippedLeft = visibleWidth(left) > leftBudget ? truncateToWidth(left, leftBudget, '…') : left
  const gap = Math.max(minGap, w - visibleWidth(clippedLeft) - rw)
  return truncateToWidth(`${clippedLeft}${' '.repeat(gap)}${right}`, w, '')
}

function firstFitting(width, candidates) {
  for (const c of candidates) {
    if (visibleWidth(c) <= width) return c
  }
  return candidates[candidates.length - 1] ?? ''
}

function formatKeyHint(pairs) {
  return pairs
    .map(([key, label]) => (label === '' ? key : `${key} ${ANSI_MUTED}${label}${FG_DEFAULT}`))
    .join(`${DIM} · ${NORMAL_INTENSITY}`)
}

function formatCompactNumber(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '--'
  if (n === 0) return '0'
  if (n < 1000) return `${Math.round(n)}`
  if (n < 100_000) {
    const val = (n / 1000).toFixed(1)
    return `${val.endsWith('.0') ? val.slice(0, -2) : val}K`
  }
  if (n < 1_000_000) return `${Math.round(n / 1000)}K`
  if (n < 100_000_000) {
    const val = (n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')
    return `${val}M`
  }
  if (n < 1_000_000_000) return `${Math.round(n / 1_000_000)}M`
  const bVal = (n / 1_000_000_000).toFixed(2).replace(/\.?0+$/, '')
  return `${bVal}B`
}

function formatCompactTok(n) {
  const num = formatCompactNumber(n)
  return num === '--' ? '--' : `${num} tok`
}

function formatDurationMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '--'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `${m}m ${String(s).padStart(2, '0')}s`
}

function formatPct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '--'
  const clamped = Math.min(100, value)
  if (clamped === 100) return '100%'
  const rounded = Math.round(clamped)
  if (rounded < 100) return `${rounded}%`
  return `${(Math.floor(clamped * 10) / 10).toFixed(1)}%`
}

function truncatePathMiddle(label, maxWidth) {
  const w = Math.max(4, Math.floor(maxWidth))
  if (visibleWidth(label) <= w) return label
  const prefix = label.startsWith('~/') ? '~/' : label.startsWith('/') ? '/' : ''
  const rest = prefix === '' ? label : label.slice(prefix.length)
  const segs = rest.split('/').filter(Boolean)
  for (let count = segs.length - 1; count >= 1; count -= 1) {
    const cand = `${prefix}…/${segs.slice(-count).join('/')}`
    if (visibleWidth(cand) <= w) return cand
  }
  return truncateToWidth(label, w, '…')
}

// ---------------------------------------------------------------------------
// I18n Copy Table
// ---------------------------------------------------------------------------

const COPY = {
  zh: {
    tabProcess: 'Process',
    tabProcessShort: 'Proc',
    tabContext: 'Context',
    tabContextShort: 'Ctx',
    tabStatus: 'Status',
    tabStatusShort: 'Stat',
    sectionContext: '上下文窗口',
    sectionTokens: 'Token 用量',
    sectionRhythm: '会话节奏',
    sectionMcp: 'MCP 服务',
    sectionSkills: '已加载技能',
    toCompact: '距压缩',
    aboveCompact: '超压缩线',
    compactedDrop: '已压缩',
    compactedCount: (n) => `已压缩 ${n} 次`,
    catSystem: '系统提示',
    catBuiltinTools: '内置工具',
    catMcpTools: 'MCP 工具',
    catSkills: '技能',
    catMessages: '对话历史',
    cacheHit: '缓存命中',
    cacheRead: '缓存读取',
    cacheWrite: '缓存写入',
    cacheNew: '未缓存输入',
    outputTokens: '输出',
    genSpeed: '生成速度',
    ttftLabel: '首字延迟',
    modelTime: '模型耗时',
    toolTime: '工具耗时',
    turns: '轮次',
    steps: '步数',
    model: '模型',
    provider: '提供商',
    reasoning: '推理',
    permission: '权限',
    mode: '模式',
    modeDefault: '默认',
    branch: '分支',
    worktree: 'Worktree',
    cwd: '目录',
    session: '会话',
    mcpReady: '就绪',
    mcpConnecting: '连接中…',
    mcpError: '未连接',
    toolsUnit: '工具',
    noUsageTitle: '尚未产生上下文用量',
    noUsageDesc: '发送第一条消息后，这里会实时展示上下文占用、构成与缓存命中。',
    noMcp: '未配置 MCP 服务',
    noSkills: '未加载技能',
    vizBar: 'A:单排点阵',
    vizThick: 'B:双排厚条',
    vizWaffle: 'C:点阵盘',
    refreshToast: '已刷新状态',
    reconnectingToast: (name) => `正在重连 ${name}…`,
    reconnectedToast: (name, count) => `${name} 已重连（${count} 工具）`,
    hintTab: '切换',
    hintRefresh: '刷新',
    hintReconnect: '重连',
    hintViz: '样式',
    hintFull: '全窗',
    hintDrawer: '抽屉',
    hintExpand: '展收',
    hintClose: '退出',
  },
  en: {
    tabProcess: 'Process',
    tabProcessShort: 'Proc',
    tabContext: 'Context',
    tabContextShort: 'Ctx',
    tabStatus: 'Status',
    tabStatusShort: 'Stat',
    sectionContext: 'Context Window',
    sectionTokens: 'Token Usage',
    sectionRhythm: 'Session Rhythm',
    sectionMcp: 'MCP Servers',
    sectionSkills: 'Loaded Skills',
    toCompact: 'to compact',
    aboveCompact: 'over limit',
    compactedDrop: 'compacted',
    compactedCount: (n) => `compacted ×${n}`,
    catSystem: 'System',
    catBuiltinTools: 'Built-in tools',
    catMcpTools: 'MCP tools',
    catSkills: 'Skills',
    catMessages: 'Messages',
    cacheHit: 'Cache hit',
    cacheRead: 'Cache read',
    cacheWrite: 'Cache write',
    cacheNew: 'Uncached input',
    outputTokens: 'Output',
    genSpeed: 'Output speed',
    ttftLabel: 'First token',
    modelTime: 'Model time',
    toolTime: 'Tool time',
    turns: 'Turns',
    steps: 'Steps',
    model: 'Model',
    provider: 'Provider',
    reasoning: 'Reasoning',
    permission: 'Permissions',
    mode: 'Mode',
    modeDefault: 'Default',
    branch: 'Branch',
    worktree: 'Worktree',
    cwd: 'Directory',
    session: 'Session',
    mcpReady: 'ready',
    mcpConnecting: 'connecting…',
    mcpError: 'disconnected',
    toolsUnit: 'tools',
    noUsageTitle: 'No context telemetry yet',
    noUsageDesc: 'Send a prompt to inspect window occupancy, breakdown and cache hit rate.',
    noMcp: 'No MCP servers configured',
    noSkills: 'No skills loaded',
    vizBar: 'A:1-Row',
    vizThick: 'B:2-Row',
    vizWaffle: 'C:Waffle',
    refreshToast: 'Status refreshed',
    reconnectingToast: (name) => `Reconnecting ${name}…`,
    reconnectedToast: (name, count) => `${name} connected (${count} tools)`,
    hintTab: 'tab',
    hintRefresh: 'refresh',
    hintReconnect: 'reconnect',
    hintViz: 'viz',
    hintFull: 'full',
    hintDrawer: 'drawer',
    hintExpand: 'toggle',
    hintClose: 'quit',
  },
}

// ---------------------------------------------------------------------------
// Realistic DSH-Grounded Scenarios
// Breakdown splits tools into Built-in vs MCP (via mcp__* prefix in request/header)
// and Skills (via <available_skills> catalog + loaded <skill_content> blocks).
// ---------------------------------------------------------------------------

function createScenarios() {
  return [
    {
      id: 'healthy',
      badge: '1:Healthy',
      status: {
        provider: 'deepseek',
        model: 'deepseek-flash',
        effort: 'high',
        routeSource: 'settings (default)',
        permission: 'auto',
        mode: 'standard',
        planMode: false,
        cwd: '~/Projects/space_deepseek-harness/dsh-cli',
        branch: 'feat/sidebar-status',
        worktreePath: undefined,
        sessionId: 'ses_01JQ8M4W9E2K',
      },
      context: {
        window: 128_000,
        pressureTokens: 68_400,
        projectedTokens: 68_400,
        compactThresholdRatio: 0.8,
        compactionCount: 0,
        breakdown: {
          systemTokens: 3_600,
          builtinToolsTokens: 5_400,
          mcpToolsTokens: 6_200,
          skillsTokens: 2_900,
          messageTokens: 46_800,
        },
      },
      usage: {
        cacheReadTokens: 284_200,
        cacheWriteTokens: 0, // DeepSeek official route typically omits cacheWrite
        uncachedInputTokens: 57_800,
        outputTokens: 20_400,
      },
      stats: {
        turns: 8,
        steps: 23,
        llmMs: 74_200,
        toolMs: 34_800,
        ttftMs: 31_500,
        ttftSteps: 23,
        decodeMs: 377_000,
        decodeTokens: 20_400,
      },
      runtime: {
        dshVersion: '0.4.0-rc.1',
        capabilities: {
          compaction: true,
          mcp: true,
          worktree: true,
          planMode: true,
          autoReview: false,
        },
        mcpServers: [
          { name: 'github', status: 'ready', toolCount: 14 },
          { name: 'postgres', status: 'ready', toolCount: 4 },
          { name: 'figma', status: 'error', toolCount: 0, lastError: 'startup timeout (10s)' },
        ],
        skills: [
          { name: 'dsc-manual', description: 'Built-in DeepSeek Harness CLI reference' },
          { name: 'go-spec', description: 'Living plans & wave execution' },
          { name: 'yes-wiki', description: 'Project knowledge base & code map' },
          { name: 'yes-garden', description: 'Repo guardrails & closeout audit' },
          { name: 'agent-browser', description: 'Headless browser automation' },
        ],
      },
    },
    {
      id: 'pressure',
      badge: '2:High 86%',
      status: {
        provider: 'deepseek',
        model: 'deepseek-flash',
        effort: 'max',
        routeSource: 'cli (--model)',
        permission: 'workspace-write',
        mode: 'standard',
        planMode: true,
        cwd: '~/Projects/space_deepseek-harness/dsh-cli',
        branch: 'feat/sidebar-status',
        worktreePath: 'wt:status-lab',
        sessionId: 'ses_01JQ8N9X1A7R',
      },
      context: {
        window: 128_000,
        pressureTokens: 110_200,
        projectedTokens: 110_200,
        compactThresholdRatio: 0.8,
        compactionCount: 1,
        breakdown: {
          systemTokens: 4_100,
          builtinToolsTokens: 5_800,
          mcpToolsTokens: 12_600,
          skillsTokens: 7_400,
          messageTokens: 74_800,
        },
      },
      usage: {
        cacheReadTokens: 412_000,
        cacheWriteTokens: 148_000,
        uncachedInputTokens: 445_000,
        outputTokens: 64_800,
      },
      stats: {
        turns: 19,
        steps: 61,
        llmMs: 248_000,
        toolMs: 182_000,
        ttftMs: 134_200,
        ttftSteps: 61,
        decodeMs: 1_542_000,
        decodeTokens: 64_800,
      },
      runtime: {
        dshVersion: '0.4.0-rc.1',
        capabilities: {
          compaction: true,
          mcp: true,
          worktree: true,
          planMode: true,
          autoReview: true,
        },
        mcpServers: [
          { name: 'github', status: 'ready', toolCount: 14 },
          { name: 'linear', status: 'ready', toolCount: 11 },
          { name: 'sentry', status: 'connecting', toolCount: 0 },
          { name: 'figma', status: 'error', toolCount: 0, lastError: 'auth token expired' },
        ],
        skills: [
          { name: 'dsc-manual', description: 'Built-in DeepSeek Harness CLI reference' },
          { name: 'yes-crew', description: 'Multi-agent team orchestration' },
          { name: 'yes-wiki', description: 'Project knowledge base & code map' },
        ],
      },
    },
    {
      id: 'compacted',
      badge: '3:Compacted',
      status: {
        provider: 'anthropic-compat',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        routeSource: 'settings (provider)',
        permission: 'auto',
        mode: 'ptc',
        planMode: false,
        cwd: '~/Projects/space_deepseek-harness/dsh-cli',
        branch: 'main',
        worktreePath: undefined,
        sessionId: 'ses_01JQ7Z2B8F0P',
      },
      context: {
        window: 200_000,
        pressureTokens: 162_000,
        projectedTokens: 48_200,
        compactThresholdRatio: 0.8,
        compactionCount: 2,
        breakdown: {
          systemTokens: 4_600,
          builtinToolsTokens: 5_200,
          mcpToolsTokens: 8_900,
          skillsTokens: 1_800,
          messageTokens: 26_200,
        },
      },
      usage: {
        cacheReadTokens: 1_280_000,
        cacheWriteTokens: 64_000,
        uncachedInputTokens: 62_000,
        outputTokens: 89_300,
      },
      stats: {
        turns: 24,
        steps: 78,
        llmMs: 312_000,
        toolMs: 96_000,
        ttftMs: 70_200,
        ttftSteps: 78,
        decodeMs: 1_240_000,
        decodeTokens: 89_300,
      },
      runtime: {
        dshVersion: '0.4.0-rc.1',
        capabilities: {
          compaction: true,
          mcp: true,
          worktree: true,
          planMode: true,
          autoReview: false,
        },
        mcpServers: [
          { name: 'github', status: 'ready', toolCount: 14 },
        ],
        skills: [
          { name: 'dsc-manual', description: 'Built-in DeepSeek Harness CLI reference' },
          { name: 'go-spec', description: 'Living plans & wave execution' },
        ],
      },
    },
    {
      id: 'fresh',
      badge: '4:Fresh 0%',
      status: {
        provider: 'deepseek',
        model: 'deepseek-chat',
        effort: undefined,
        routeSource: 'settings (default)',
        permission: 'auto',
        mode: 'standard',
        planMode: false,
        cwd: '~/Projects/space_deepseek-harness/dsh-cli',
        branch: 'main',
        worktreePath: undefined,
        sessionId: 'ses_01JQ9A0C3M1Q',
      },
      context: {
        window: 128_000,
        pressureTokens: undefined,
        projectedTokens: undefined,
        compactThresholdRatio: 0.8,
        compactionCount: 0,
        breakdown: undefined,
      },
      usage: {
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        uncachedInputTokens: 0,
        outputTokens: 0,
      },
      stats: {
        turns: 0,
        steps: 0,
        llmMs: 0,
        toolMs: 0,
        ttftMs: 0,
        ttftSteps: 0,
        decodeMs: 0,
        decodeTokens: 0,
      },
      runtime: {
        dshVersion: '0.4.0-rc.1',
        capabilities: {
          compaction: false,
          mcp: false,
          worktree: true,
          planMode: true,
          autoReview: false,
        },
        mcpServers: [],
        skills: [
          { name: 'dsc-manual', description: 'Built-in DeepSeek Harness CLI reference' },
        ],
      },
    },
  ]
}

const SAMPLE_PROCESS_NODES = [
  { turn: 1, kind: 'thinking', title: 'Thought', sub: 'Inspect DSH token-meter & session-stats projections', metric: '2.4s' },
  { turn: 1, kind: 'tool', ok: true, title: 'read_file', sub: 'src/tui/sidebar.ts', metric: '120ms' },
  { turn: 1, kind: 'tool', ok: true, title: 'read_file', sub: 'src/bridge/catalog-adapter.ts', metric: '140ms' },
  { turn: 2, kind: 'subagent', status: 'done', title: 'Subagent · research', sub: 'done · 4 tools', metric: '4 tools' },
  { turn: 2, kind: 'tool', ok: true, title: 'edit_file', sub: 'src/tui/sidebar.ts', metric: `${ANSI_GREEN}+142${FG_DEFAULT} ${ANSI_RED}-18${FG_DEFAULT}` },
  { turn: 2, kind: 'tool', ok: false, title: 'bash', sub: 'pnpm run test:tui', metric: '1.8s' },
]

// ---------------------------------------------------------------------------
// Dot-Matrix Visualization Primitives (Continuous ⣿ Bars + Sparse ⢕ Buffer + LED Numerals)
// ---------------------------------------------------------------------------

const BRAILLE_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
]

const LED_FONT = {
  '0': ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['01110', '10001', '00001', '00110', '00001', '10001', '01110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '10001', '01110'],
  '%': ['11001', '11010', '00100', '00100', '01011', '10011', '00000'],
  '-': ['00000', '00000', '00000', '01110', '00000', '00000', '00000'],
}

function renderLedNumerals(text, colorHex) {
  const grid = Array.from({ length: 8 }, () => [])
  for (let idx = 0; idx < text.length; idx += 1) {
    const glyph = LED_FONT[text[idx]] ?? LED_FONT['-']
    const gap = idx < text.length - 1 ? 3 : 0
    for (let r = 0; r < 7; r += 1) {
      for (const ch of glyph[r]) grid[r].push(ch === '1' ? 1 : 0)
      for (let k = 0; k < gap; k += 1) grid[r].push(0)
    }
    grid[7].push(...Array(5 + gap).fill(0))
  }
  const pixelW = grid[0].length
  const cellCols = Math.ceil(pixelW / 2)
  const lines = []
  for (let br = 0; br < 2; br += 1) {
    let line = ''
    for (let bc = 0; bc < cellCols; bc += 1) {
      let mask = 0
      for (let dy = 0; dy < 4; dy += 1) {
        for (let dx = 0; dx < 2; dx += 1) {
          if (grid[br * 4 + dy]?.[bc * 2 + dx]) mask |= BRAILLE_BITS[dy][dx]
        }
      }
      line += mask === 0
        ? ' '
        : `${fgHex(colorHex)}${String.fromCodePoint(0x2800 + mask)}${FG_DEFAULT}`
    }
    lines.push(line)
  }
  return lines
}

function allocateCells(values, totalCells) {
  const sum = values.reduce((acc, v) => acc + Math.max(0, v), 0)
  if (totalCells <= 0 || sum <= 0) return values.map(() => 0)
  const raw = values.map((v) => (Math.max(0, v) / sum) * totalCells)
  const floors = raw.map((r) => Math.floor(r))
  let used = floors.reduce((a, b) => a + b, 0)
  for (let i = 0; i < values.length; i += 1) {
    if (values[i] > 0 && floors[i] === 0 && used < totalCells) {
      floors[i] = 1
      used += 1
    }
  }
  const remainders = raw
    .map((r, i) => ({ i, rem: r - floors[i] }))
    .sort((a, b) => b.rem - a.rem)
  let left = totalCells - used
  for (const item of remainders) {
    if (left <= 0) break
    floors[item.i] += 1
    left -= 1
  }
  while (left < 0) {
    let maxIdx = 0
    for (let i = 1; i < floors.length; i += 1) {
      if (floors[i] > floors[maxIdx]) maxIdx = i
    }
    if (floors[maxIdx] <= 0) break
    floors[maxIdx] -= 1
    left += 1
  }
  return floors
}

function renderPackedDotBar(width, segments, options = {}) {
  const cellCount = Math.max(8, Math.floor(width))
  const trackColor = options.trackColor
  const thresholdRatio = options.thresholdRatio
  const bufferColor = options.bufferColor ?? trackColor
  const shimmerColor = options.shimmerColor
  const animT = options.animT ?? 1

  const totalCapacity = options.totalCapacity
  const usedSum = segments.reduce((a, s) => a + Math.max(0, s.value), 0)
  const denom = totalCapacity && totalCapacity > 0 ? Math.max(totalCapacity, usedSum) : usedSum
  const targetUsed = denom > 0 ? Math.min(cellCount, Math.round((usedSum / denom) * cellCount)) : 0
  const activeUsed = Math.min(targetUsed, Math.round(targetUsed * easeOutCubic(animT)))

  const segCells = allocateCells(
    segments.map((s) => s.value),
    targetUsed,
  )
  const segColors = []
  for (let i = 0; i < segments.length; i += 1) {
    for (let c = 0; c < segCells[i]; c += 1) segColors.push(segments[i].color)
  }

  const thresholdIdx = typeof thresholdRatio === 'number' && thresholdRatio > 0 && thresholdRatio < 1
    ? Math.max(1, Math.min(cellCount - 1, Math.round(thresholdRatio * cellCount)))
    : -1

  const out = []
  for (let i = 0; i < cellCount; i += 1) {
    if (i < activeUsed) {
      const isFrontier = animT < 0.98 && shimmerColor && i >= activeUsed - 2
      const color = isFrontier ? shimmerColor : (segColors[i] ?? shimmerColor)
      out.push(`${fgHex(color)}⣿${FG_DEFAULT}`)
    } else if (thresholdIdx !== -1 && i >= thresholdIdx) {
      out.push(`${fgHex(bufferColor)}⢕${FG_DEFAULT}`)
    } else {
      out.push(`${fgHex(trackColor)}⣿${FG_DEFAULT}`)
    }
  }
  return out.join('')
}

function renderTwoRowDotStrip(width, segments, windowTokens, thresholdRatio, pal, animT) {
  const cols = Math.max(8, Math.floor(width))
  const rows = 2
  const totalCells = cols * rows

  const usedSum = segments.reduce((a, s) => a + Math.max(0, s.value), 0)
  const denom = Math.max(windowTokens || 1, usedSum)
  const targetUsed = Math.min(totalCells, Math.round((usedSum / denom) * totalCells))
  const activeUsed = Math.min(targetUsed, Math.round(targetUsed * easeOutCubic(animT)))

  const segCells = allocateCells(
    segments.map((s) => s.value),
    targetUsed,
  )
  const segColors = []
  for (let i = 0; i < segments.length; i += 1) {
    for (let c = 0; c < segCells[i]; c += 1) segColors.push(segments[i].color)
  }

  const thresholdCol = typeof thresholdRatio === 'number' && thresholdRatio > 0 && thresholdRatio < 1
    ? Math.max(1, Math.min(cols - 1, Math.round(thresholdRatio * cols)))
    : -1
  const out = []

  for (let r = 0; r < rows; r += 1) {
    let rowStr = ''
    for (let c = 0; c < cols; c += 1) {
      const cellIndex = c * rows + r
      if (cellIndex < activeUsed) {
        const isFrontier = animT < 0.98 && cellIndex >= activeUsed - 2
        const color = isFrontier ? pal.shimmer : (segColors[cellIndex] ?? pal.messages)
        rowStr += `${fgHex(color)}⣿${FG_DEFAULT}`
      } else if (thresholdCol !== -1 && c >= thresholdCol) {
        rowStr += `${fgHex(pal.bufferDot)}⢕${FG_DEFAULT}`
      } else {
        rowStr += `${fgHex(pal.pegboard)}⣿${FG_DEFAULT}`
      }
    }
    out.push(rowStr)
  }
  return out
}

function renderWaffleMatrix(width, segments, windowTokens, thresholdRatio, pal, isZoom, animT) {
  const cols = width >= 40 ? 20 : 10
  const rows = isZoom ? 5 : 4
  const totalCells = cols * rows
  const usedSum = segments.reduce((a, s) => a + Math.max(0, s.value), 0)
  const denom = Math.max(windowTokens || 1, usedSum)
  const targetUsed = Math.min(totalCells, Math.round((usedSum / denom) * totalCells))
  const activeUsed = Math.min(targetUsed, Math.round(targetUsed * easeOutCubic(animT)))
  const segCells = allocateCells(
    segments.map((s) => s.value),
    targetUsed,
  )
  const segColors = []
  for (let i = 0; i < segments.length; i += 1) {
    for (let c = 0; c < segCells[i]; c += 1) segColors.push(segments[i].color)
  }
  const thresholdIndex = typeof thresholdRatio === 'number' && thresholdRatio > 0 && thresholdRatio < 1
    ? Math.round(thresholdRatio * totalCells)
    : -1

  const flat = []
  for (let i = 0; i < totalCells; i += 1) {
    if (i < activeUsed) {
      const isFrontier = animT < 0.98 && i >= activeUsed - 2
      const color = isFrontier ? pal.shimmer : (segColors[i] ?? pal.messages)
      flat.push(`${fgHex(color)}⣿${FG_DEFAULT}`)
    } else if (thresholdIndex !== -1 && i >= thresholdIndex) {
      flat.push(`${fgHex(pal.bufferDot)}⢕${FG_DEFAULT}`)
    } else {
      flat.push(`${fgHex(pal.pegboard)}⣿${FG_DEFAULT}`)
    }
  }

  const lines = []
  const spaced = cols * 2 - 1 <= width
  const sep = spaced ? ' ' : ''
  for (let r = 0; r < rows; r += 1) {
    lines.push(flat.slice(r * cols, (r + 1) * cols).join(sep))
  }
  return { lines, cols, rows }
}

function formatPermissionBadge(permission, pal) {
  switch (permission) {
    case 'auto':
      return `${fgHex(pal.amber)}${BOLD}auto${RESET}`
    case 'workspace-write':
      return `${ANSI_GREEN}${BOLD}workspace-write${RESET}`
    case 'read-only':
      return `${ANSI_CYAN}${BOLD}read-only${RESET}`
    case 'danger-full-access':
      return `${ANSI_RED}${BOLD}danger-full-access${RESET}`
    default:
      return `${ANSI_YELLOW}${BOLD}${permission}${RESET}`
  }
}

function pressureToneHex(pct, pal) {
  if (pct >= 80) return pal.danger
  if (pct >= 65) return pal.amber
  return pal.litPrimary
}

// ---------------------------------------------------------------------------
// Simulated Main Screen (left column behind right-anchored drawer)
// ---------------------------------------------------------------------------

class MockMainTranscript {
  constructor(getState, getRightInset) {
    this.getState = getState
    this.getRightInset = getRightInset
  }

  invalidate() {}

  render(width) {
    const state = this.getState()
    const pal = PALETTES[state.appearance]
    const inset = this.getRightInset()
    const effW = Math.max(10, width - inset)
    const H = state.rows
    const scenario = state.scenarios[state.scenarioIndex]
    const userBg = bgRgb(blendRgb(pal.surfaceBg, pal.surfaceFg, 0.045))
    const userFg = fgHex(pal.userFg)

    const lines = []
    const pushLine = (text) => lines.push(padVisibleRight(text, width))

    pushLine('')
    pushLine(`  ${fgHex(pal.brand)}${BOLD}dsc${RESET} ${ANSI_MUTED}v0.1.9 · sidebar preview (${scenario.badge})${FG_DEFAULT}`)
    pushLine('')

    const activeCmd = state.tab === 'status' ? '/status' : state.tab === 'process' ? 'Shift+→' : '/context'
    const userBand = paintRowBackground(
      padVisibleRight(truncateToWidth(`${userFg}  › ${activeCmd}${FG_DEFAULT}`, effW, '…'), effW),
      userBg,
    )
    pushLine(userBand)
    pushLine('')

    const prose = [
      `${DIM}│${NORMAL_INTENSITY} ${ANSI_MUTED}Thought · 1.8s${FG_DEFAULT}`,
      `${DIM}│${NORMAL_INTENSITY} ${ANSI_MUTED}Read 3 files · Ran 1 command${FG_DEFAULT}`,
      '',
      `  ${BOLD}Sidebar 三页预览（Process / Context / Status）${RESET}`,
      '',
      `  ${ANSI_MUTED}· Context：系统 / 内置工具 / MCP 工具 / 技能 / 对话 5 项拆解${FG_DEFAULT}`,
      `  ${ANSI_MUTED}· Status ：Codex 风格分组（模型/推理/权限 | 会话/目录/分支 | MCP/Skills）${FG_DEFAULT}`,
      `  ${ANSI_MUTED}· MCP 单条可聚焦，按 Enter 尝试重连；去掉低频运行时能力区${FG_DEFAULT}`,
      '',
      `  ${BOLD}Tab / ←→${NORMAL_INTENSITY} ${ANSI_MUTED}切换 Process ↔ Context ↔ Status${FG_DEFAULT}`,
      `  ${BOLD}↑↓ / ↵${NORMAL_INTENSITY}   ${ANSI_MUTED}在 Status 页选中 MCP 单条并按 Enter 重连（Space 展收分组）${FG_DEFAULT}`,
      `  ${BOLD}v${NORMAL_INTENSITY}        ${ANSI_MUTED}切换 Context 可视化（A:单排点阵 / B:双排厚条 / C:点阵盘）${FG_DEFAULT}`,
      `  ${BOLD}1 2 3 4${NORMAL_INTENSITY}  ${ANSI_MUTED}切换场景（正常 53% / 高压 86% / 刚压缩 24% / 空白 0%）${FG_DEFAULT}`,
      `  ${BOLD}t / e${NORMAL_INTENSITY}    ${ANSI_MUTED}切换 暗/亮色 表面 · 中/英文${FG_DEFAULT}`,
      `  ${BOLD}q / Esc${NORMAL_INTENSITY}  ${ANSI_MUTED}退出预览${FG_DEFAULT}`,
    ]
    for (const p of prose) {
      pushLine(truncateToWidth(p, effW, '…'))
    }

    const bottomReserved = 4
    while (lines.length < Math.max(0, H - bottomReserved)) {
      pushLine('')
    }

    const sepW = Math.max(4, effW - 2)
    pushLine(`  ${DIM}${'─'.repeat(sepW)}${NORMAL_INTENSITY}`)
    pushLine(`  ${fgHex(pal.brand)}›${FG_DEFAULT} ${ANSI_MUTED}Ask anything… (sidebar focused)${FG_DEFAULT}`)

    const st = scenario.status
    const eff = st.effort ? ` ${ANSI_MUTED}· ${st.effort}${FG_DEFAULT}` : ''
    const left1 = `  ${BOLD}${st.model}${NORMAL_INTENSITY}${eff}`
    const badgeParts = [formatPermissionBadge(st.permission, pal)]
    if (st.planMode) badgeParts.push(`${fgHex(pal.purple)}${BOLD}plan${RESET}`)
    if (st.mode && st.mode !== 'standard') badgeParts.push(`${ANSI_CYAN}${BOLD}${st.mode}${RESET}`)
    const row1 = joinLeftRight(left1, badgeParts.join(' · '), effW, 2)

    const loc = st.worktreePath ?? st.branch ?? 'no-git'
    const ctxTokens = scenario.context.projectedTokens ?? scenario.context.pressureTokens
    const ctxPct = ctxTokens !== undefined && scenario.context.window > 0
      ? Math.round((ctxTokens / scenario.context.window) * 100)
      : null
    const billedIn = scenario.usage.cacheReadTokens + scenario.usage.cacheWriteTokens + scenario.usage.uncachedInputTokens
    const cachePct = billedIn > 0 ? Math.round((scenario.usage.cacheReadTokens / billedIn) * 100) : null
    const metricsRight = [
      ctxPct !== null ? `ctx ${ctxPct}%` : null,
      cachePct !== null ? `cache ${cachePct}%` : null,
    ].filter(Boolean).join(`${ANSI_MUTED} · ${FG_DEFAULT}`)
    const row2 = joinLeftRight(
      `  ${ANSI_MUTED}${truncateToWidth(`${loc} ${truncatePathMiddle(st.cwd, Math.max(12, effW - 28))}`, Math.max(8, effW - 22), '…')}${FG_DEFAULT}`,
      metricsRight,
      effW,
      2,
    )
    pushLine(row1)
    pushLine(row2)

    return lines.slice(0, H)
  }
}

// ---------------------------------------------------------------------------
// Interactive Sidebar Panel: Process | Context | Status
// ---------------------------------------------------------------------------

const TAB_ORDER = ['process', 'context', 'status']

class PreviewSidebarPanel {
  constructor(state, callbacks) {
    this.state = state
    this.callbacks = callbacks
    this.scroll = 0
    this.maxScroll = 0
    this.revealFocus = false
    this.lastBodyH = 10
    this.focusId = 'mcp'
    this.expanded = new Set(['mcp'])
    this.focusOrder = []
    this.tabHitBoxes = []
    this.headerRowY = 0
    this.toast = ''
    this.toastTimer = null

    this.motionTimer = null
    this.motionStartMs = 0
    this.motionT = state.staticMotionT ?? 1
    this.fromPct = 0
    this.reconnectTimers = new Set()
  }

  invalidate() {}

  getCurrentTargetPct() {
    const sc = this.getScenario()
    const tok = sc.context.projectedTokens ?? sc.context.pressureTokens
    if (typeof tok !== 'number' || sc.context.window <= 0) return 0
    return (tok / sc.context.window) * 100
  }

  triggerMotion(fromPct = 0) {
    if (this.state.staticMotionT !== undefined) {
      this.motionT = this.state.staticMotionT
      return
    }
    this.fromPct = fromPct
    this.motionStartMs = Date.now()
    this.motionT = 0
    if (this.motionTimer) clearInterval(this.motionTimer)
    this.motionTimer = setInterval(() => {
      const elapsed = Date.now() - this.motionStartMs
      this.motionT = clamp01(elapsed / MOTION_DURATION_MS)
      this.callbacks.requestRender()
      if (this.motionT >= 1) {
        clearInterval(this.motionTimer)
        this.motionTimer = null
      }
    }, MOTION_FRAME_MS)
    this.motionTimer.unref?.()
    this.callbacks.requestRender()
  }

  showToast(msg, ms = 1800) {
    this.toast = msg
    if (this.toastTimer) clearTimeout(this.toastTimer)
    this.toastTimer = setTimeout(() => {
      this.toastTimer = null
      this.toast = ''
      this.callbacks.requestRender()
    }, ms)
    this.toastTimer.unref?.()
    this.callbacks.requestRender()
  }

  clearTimers() {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer)
      this.toastTimer = null
    }
    if (this.motionTimer) {
      clearInterval(this.motionTimer)
      this.motionTimer = null
    }
    for (const timer of this.reconnectTimers) clearTimeout(timer)
    this.reconnectTimers.clear()
  }

  getScenario() {
    return this.state.scenarios[this.state.scenarioIndex]
  }

  // ---- Nav Rail Header ----

  renderNavHeader(contentW, pal, t, scenario, padOffset) {
    const ctxTokens = scenario.context.projectedTokens ?? scenario.context.pressureTokens
    const targetPct = ctxTokens !== undefined && scenario.context.window > 0
      ? (ctxTokens / scenario.context.window) * 100
      : null
    const shownPct = targetPct !== null
      ? Math.round(this.fromPct + (targetPct - this.fromPct) * easeOutCubic(this.motionT))
      : null
    const ctxBadge = shownPct !== null ? `${shownPct}%` : ''

    const useShort = contentW < 34
    const tabs = [
      { id: 'process', label: useShort ? t.tabProcessShort : t.tabProcess, count: String(SAMPLE_PROCESS_NODES.length) },
      { id: 'context', label: useShort ? t.tabContextShort : t.tabContext, count: ctxBadge },
      { id: 'status', label: useShort ? t.tabStatusShort : t.tabStatus, count: '' },
    ]
    const gap = contentW < 38 ? 2 : 3
    let cursor = 0
    const parts = []
    let activeStart = 0
    let activeLen = 0
    this.tabHitBoxes = []

    for (let i = 0; i < tabs.length; i += 1) {
      if (i > 0) {
        parts.push(' '.repeat(gap))
        cursor += gap
      }
      const tab = tabs[i]
      const isActive = this.state.tab === tab.id
      const countStr = tab.count ? ` ${tab.count}` : ''
      const plain = `${tab.label}${countStr}`
      const w = visibleWidth(plain)
      this.tabHitBoxes.push({ id: tab.id, x0: padOffset + cursor, x1: padOffset + cursor + w })
      if (isActive) {
        activeStart = cursor
        activeLen = w
        parts.push(`${BOLD}${tab.label}${NORMAL_INTENSITY}${countStr ? `${ANSI_MUTED}${countStr}${FG_DEFAULT}` : ''}`)
      } else {
        parts.push(`${ANSI_MUTED}${tab.label}${countStr}${FG_DEFAULT}`)
      }
      cursor += w
    }

    const tabRow = parts.join('')
    const tabRowW = visibleWidth(tabRow)
    const vizName = this.state.vizMode === 'bar'
      ? t.vizBar
      : this.state.vizMode === 'thick'
        ? t.vizThick
        : t.vizWaffle
    const candidateRight = this.state.tab === 'context'
      ? `${ANSI_MUTED}${this.state.zoomed ? `${scenario.badge} · ${vizName}` : vizName}${FG_DEFAULT}`
      : this.state.tab === 'status'
        ? ''
        : this.state.zoomed
          ? `${ANSI_MUTED}nodes 1/${SAMPLE_PROCESS_NODES.length}${FG_DEFAULT}`
          : ''
    const rightAccessory = candidateRight !== '' && tabRowW + visibleWidth(candidateRight) + 2 <= contentW
      ? candidateRight
      : ''

    const headerLine = rightAccessory === ''
      ? padVisibleRight(truncateToWidth(tabRow, contentW, ''), contentW)
      : joinLeftRight(tabRow, rightAccessory, contentW, 2)

    const pre = Math.max(0, Math.min(contentW, activeStart))
    const mid = Math.max(0, Math.min(contentW - pre, activeLen))
    const post = Math.max(0, contentW - pre - mid)
    const railLine =
      (pre > 0 ? `${DIM}${'─'.repeat(pre)}${NORMAL_INTENSITY}` : '') +
      (mid > 0 ? `${fgHex(pal.brand)}${'━'.repeat(mid)}${FG_DEFAULT}` : '') +
      (post > 0 ? `${DIM}${'─'.repeat(post)}${NORMAL_INTENSITY}` : '')

    return { headerLine, railLine }
  }

  // =========================================================================
  // CONTEXT TAB
  // =========================================================================

  buildContextHeroRows(w, pal, t, scenario, isZoom) {
    const rows = []
    const ctx = scenario.context
    const effectiveTokens = ctx.projectedTokens ?? ctx.pressureTokens
    const hasUsage = typeof effectiveTokens === 'number' && ctx.window > 0
    const thresholdRatio = scenario.runtime.capabilities.compaction ? ctx.compactThresholdRatio : undefined

    if (!hasUsage) {
      rows.push({ text: `${BOLD}${t.sectionContext}${NORMAL_INTENSITY}` })
      rows.push({ text: '' })
      rows.push({
        text: renderPackedDotBar(w, [], {
          totalCapacity: ctx.window,
          thresholdRatio,
          bufferColor: pal.bufferDot,
          trackColor: pal.pegboard,
          animT: this.motionT,
        }),
      })
      rows.push({ text: '' })
      rows.push({ text: `  ${DIM}○${NORMAL_INTENSITY}  ${ANSI_MUTED}${t.noUsageTitle}${FG_DEFAULT}` })
      for (const l of wrapTextWithAnsi(t.noUsageDesc, Math.max(10, w - 5))) {
        rows.push({ text: `     ${DIM}${l}${NORMAL_INTENSITY}` })
      }
      return rows
    }

    const heroT = segmentProgress(this.motionT, 0, 0.8)
    const targetPct = (effectiveTokens / ctx.window) * 100
    const animatedPct = Math.max(0, Math.min(100, Math.round(this.fromPct + (targetPct - this.fromPct) * easeOutCubic(heroT))))
    const toneHex = pressureToneHex(targetPct, pal)
    const compactAt = thresholdRatio !== undefined ? Math.round(ctx.window * thresholdRatio) : ctx.window
    const toCompact = compactAt - effectiveTokens

    // 5-way breakdown: System / Built-in Tools / MCP Tools / Skills / Messages (omit zero items)
    const bd = ctx.breakdown ?? {
      systemTokens: 0,
      builtinToolsTokens: 0,
      mcpToolsTokens: 0,
      skillsTokens: 0,
      messageTokens: effectiveTokens,
    }
    const rawItems = [
      { key: 'system', label: t.catSystem, raw: bd.systemTokens ?? 0, color: pal.system },
      { key: 'builtin', label: t.catBuiltinTools, raw: bd.builtinToolsTokens ?? 0, color: pal.builtinTools },
      { key: 'mcp', label: t.catMcpTools, raw: bd.mcpToolsTokens ?? 0, color: pal.mcpTools },
      { key: 'skills', label: t.catSkills, raw: bd.skillsTokens ?? 0, color: pal.skills },
      { key: 'messages', label: t.catMessages, raw: bd.messageTokens ?? 0, color: pal.messages },
    ].filter((item) => item.raw > 0)

    const bdSum = Math.max(1, rawItems.reduce((acc, item) => acc + item.raw, 0))
    const segments = rawItems.map((item) => ({
      ...item,
      value: (item.raw / bdSum) * effectiveTokens,
    }))

    // Header: right-aligned compacted status ("↓ 114K 已压缩" right after compaction, or "已压缩 N 次")
    const freedTokens =
      typeof ctx.pressureTokens === 'number' &&
      typeof ctx.projectedTokens === 'number' &&
      ctx.pressureTokens - ctx.projectedTokens >= 1000
        ? ctx.pressureTokens - ctx.projectedTokens
        : 0
    const headerRight = freedTokens > 0
      ? `${fgHex(pal.success)}↓ ${formatCompactNumber(freedTokens)} ${t.compactedDrop}${FG_DEFAULT}`
      : (ctx.compactionCount ?? 0) > 0
        ? `${ANSI_MUTED}${t.compactedCount(ctx.compactionCount)}${FG_DEFAULT}`
        : ''
    rows.push({
      text: headerRight === ''
        ? `${BOLD}${t.sectionContext}${NORMAL_INTENSITY}`
        : joinLeftRight(`${BOLD}${t.sectionContext}${NORMAL_INTENSITY}`, headerRight, w, 1),
    })
    rows.push({ text: '' })

    const ledLines = renderLedNumerals(`${animatedPct}%`, toneHex)
    const rightLine1 = `${fgHex(pal.litPrimary)}${formatCompactNumber(effectiveTokens)}${FG_DEFAULT} ${ANSI_MUTED}/ ${formatCompactNumber(ctx.window)} tok${FG_DEFAULT}`
    const rightLine1Short = `${fgHex(pal.litPrimary)}${formatCompactNumber(effectiveTokens)}${FG_DEFAULT} ${ANSI_MUTED}/ ${formatCompactNumber(ctx.window)}${FG_DEFAULT}`
    const line1Value = visibleWidth(ledLines[0]) + visibleWidth(rightLine1) + 2 <= w ? rightLine1 : rightLine1Short
    const rightLine2 = thresholdRatio === undefined
      ? `${ANSI_MUTED}${formatCompactNumber(Math.max(0, ctx.window - effectiveTokens))} free${FG_DEFAULT}`
      : toCompact <= 0
        ? `${fgHex(pal.danger)}⚠ ${t.aboveCompact}${FG_DEFAULT}`
        : `${ANSI_MUTED}${t.toCompact} ${formatCompactNumber(toCompact)}${FG_DEFAULT}`
    rows.push({ text: joinLeftRight(ledLines[0], line1Value, w, 1) })
    rows.push({ text: joinLeftRight(ledLines[1], rightLine2, w, 1) })

    rows.push({ text: '' })

    if (this.state.vizMode === 'waffle') {
      const waffle = renderWaffleMatrix(w, segments, ctx.window, thresholdRatio, pal, isZoom, heroT)
      for (const wl of waffle.lines) rows.push({ text: wl })
    } else if (this.state.vizMode === 'thick') {
      const stripLines = renderTwoRowDotStrip(w, segments, ctx.window, thresholdRatio, pal, heroT)
      for (const sl of stripLines) rows.push({ text: sl })
    } else {
      rows.push({
        text: renderPackedDotBar(w, segments, {
          totalCapacity: ctx.window,
          thresholdRatio,
          bufferColor: pal.bufferDot,
          trackColor: pal.pegboard,
          shimmerColor: pal.shimmer,
          animT: heroT,
        }),
      })
    }

    rows.push({ text: '' })
    for (const seg of segments) {
      const share = Math.round((seg.raw / bdSum) * 100)
      const left = `${fgHex(seg.color)}●${FG_DEFAULT} ${ANSI_MUTED}${seg.label}${FG_DEFAULT}`
      const right = `~${formatCompactTok(seg.raw)} ${ANSI_MUTED}${String(share).padStart(2, ' ')}%${FG_DEFAULT}`
      const rightShort = `~${formatCompactNumber(seg.raw)} ${ANSI_MUTED}${String(share).padStart(2, ' ')}%${FG_DEFAULT}`
      const chosenRight = visibleWidth(left) + visibleWidth(right) + 2 <= w ? right : rightShort
      rows.push({ text: joinLeftRight(left, chosenRight, w, 2) })
    }
    return rows
  }

  buildTokenEconomyRows(w, pal, t, scenario) {
    const rows = []
    const u = scenario.usage
    const billedIn = u.cacheReadTokens + u.cacheWriteTokens + u.uncachedInputTokens
    const grandTotal = billedIn + u.outputTokens
    if (grandTotal <= 0) return rows

    const barT = segmentProgress(this.motionT, 0.14, 0.72)

    rows.push({
      text: joinLeftRight(
        `${BOLD}${t.sectionTokens}${NORMAL_INTENSITY}`,
        `${fgHex(pal.litPrimary)}${BOLD}${formatCompactTok(grandTotal)}${RESET}`,
        w,
        1,
      ),
    })
    rows.push({ text: '' })

    rows.push({
      text: renderPackedDotBar(
        w,
        [
          { value: u.cacheReadTokens, color: pal.cacheRead },
          { value: u.cacheWriteTokens, color: pal.cacheWrite },
          { value: u.uncachedInputTokens, color: pal.uncached },
        ],
        { totalCapacity: billedIn, trackColor: pal.pegboard, shimmerColor: pal.shimmer, animT: barT },
      ),
    })
    rows.push({ text: '' })

    const hitPct = billedIn > 0 ? (u.cacheReadTokens / billedIn) * 100 : 0
    const hitColor = hitPct >= 60 ? pal.cacheRead : hitPct >= 30 ? pal.amber : pal.danger
    rows.push({
      text: joinLeftRight(
        `  ${ANSI_MUTED}${t.cacheHit}${FG_DEFAULT}`,
        `${fgHex(hitColor)}${BOLD}${formatPct(hitPct)}${RESET}`,
        w,
        2,
      ),
    })
    rows.push({
      text: joinLeftRight(
        `${fgHex(pal.uncached)}●${FG_DEFAULT} ${ANSI_MUTED}${t.cacheNew}${FG_DEFAULT}`,
        formatCompactTok(u.uncachedInputTokens),
        w,
        2,
      ),
    })
    rows.push({
      text: joinLeftRight(
        `${fgHex(pal.cacheRead)}●${FG_DEFAULT} ${ANSI_MUTED}${t.cacheRead}${FG_DEFAULT}`,
        formatCompactTok(u.cacheReadTokens),
        w,
        2,
      ),
    })
    if (u.cacheWriteTokens > 0) {
      rows.push({
        text: joinLeftRight(
          `${fgHex(pal.cacheWrite)}●${FG_DEFAULT} ${ANSI_MUTED}${t.cacheWrite}${FG_DEFAULT}`,
          formatCompactTok(u.cacheWriteTokens),
          w,
          2,
        ),
      })
    }
    rows.push({
      text: joinLeftRight(
        `  ${ANSI_MUTED}${t.outputTokens}${FG_DEFAULT}`,
        formatCompactTok(u.outputTokens),
        w,
        2,
      ),
    })
    return rows
  }

  buildRhythmRows(w, pal, t, scenario) {
    const rows = []
    const s = scenario.stats
    if (s.turns <= 0 && s.steps <= 0) return rows

    const barT = segmentProgress(this.motionT, 0.24, 0.72)
    const avgTps = s.decodeMs > 0 && s.decodeTokens > 0
      ? Math.round(s.decodeTokens / (s.decodeMs / 1000))
      : null
    const avgTtft = s.ttftSteps > 0 ? s.ttftMs / s.ttftSteps : null

    rows.push({
      text: joinLeftRight(
        `${BOLD}${t.sectionRhythm}${NORMAL_INTENSITY}`,
        `${ANSI_MUTED}${t.turns} ${s.turns} · ${t.steps} ${s.steps}${FG_DEFAULT}`,
        w,
        1,
      ),
    })

    const totalWall = s.llmMs + s.toolMs
    const textIndent = totalWall > 0 ? '  ' : ''

    if (totalWall > 0) {
      const llmPct = Math.round((s.llmMs / totalWall) * 100)
      const toolPct = 100 - llmPct
      rows.push({ text: '' })
      rows.push({
        text: renderPackedDotBar(
          w,
          [
            { value: s.llmMs, color: pal.modelTime },
            { value: s.toolMs, color: pal.toolTime },
          ],
          { totalCapacity: totalWall, trackColor: pal.pegboard, shimmerColor: pal.shimmer, animT: barT },
        ),
      })
      rows.push({ text: '' })
      rows.push({
        text: joinLeftRight(
          `${fgHex(pal.modelTime)}●${FG_DEFAULT} ${ANSI_MUTED}${t.modelTime}${FG_DEFAULT}`,
          `${formatDurationMs(s.llmMs)} ${ANSI_MUTED}${String(llmPct).padStart(2, ' ')}%${FG_DEFAULT}`,
          w,
          2,
        ),
      })
      rows.push({
        text: joinLeftRight(
          `${fgHex(pal.toolTime)}●${FG_DEFAULT} ${ANSI_MUTED}${t.toolTime}${FG_DEFAULT}`,
          `${formatDurationMs(s.toolMs)} ${ANSI_MUTED}${String(toolPct).padStart(2, ' ')}%${FG_DEFAULT}`,
          w,
          2,
        ),
      })
    }

    if (avgTps !== null) {
      rows.push({
        text: joinLeftRight(`${textIndent}${ANSI_MUTED}${t.genSpeed}${FG_DEFAULT}`, `${avgTps} tok/s`, w, 2),
      })
    }
    if (avgTtft !== null) {
      rows.push({
        text: joinLeftRight(`${textIndent}${ANSI_MUTED}${t.ttftLabel}${FG_DEFAULT}`, formatDurationMs(avgTtft), w, 2),
      })
    }

    return rows
  }

  buildContextDrawerRows(w, pal, t, scenario) {
    const divider = `${DIM}${'─'.repeat(Math.max(4, w))}${NORMAL_INTENSITY}`
    const rows = [{ text: '' }]

    rows.push(...this.buildContextHeroRows(w, pal, t, scenario, false))

    const economy = this.buildTokenEconomyRows(w, pal, t, scenario)
    if (economy.length > 0) {
      rows.push({ text: '' }, { text: divider }, { text: '' }, ...economy)
    }

    const rhythm = this.buildRhythmRows(w, pal, t, scenario)
    if (rhythm.length > 0) {
      rows.push({ text: '' }, { text: divider }, { text: '' }, ...rhythm)
    }

    this.focusOrder = []
    return { rows, ranges: new Map() }
  }

  buildContextZoomRows(w, pal, t, scenario) {
    if (w < ZOOM_TWO_COL_MIN_WIDTH) {
      return this.buildContextDrawerRows(w, pal, t, scenario)
    }

    const gapCols = 5
    const leftW = Math.floor((w - gapCols) * 0.52)
    const rightW = w - gapCols - leftW
    const rightDiv = `${DIM}${'─'.repeat(Math.max(4, rightW))}${NORMAL_INTENSITY}`

    const leftRows = [...this.buildContextHeroRows(leftW, pal, t, scenario, true)]

    const rightRows = []
    const economy = this.buildTokenEconomyRows(rightW, pal, t, scenario)
    if (economy.length > 0) rightRows.push(...economy)
    const rhythm = this.buildRhythmRows(rightW, pal, t, scenario)
    if (rhythm.length > 0) {
      if (rightRows.length > 0) rightRows.push({ text: '' }, { text: rightDiv }, { text: '' })
      rightRows.push(...rhythm)
    }

    const merged = [{ text: '' }]
    const maxLen = Math.max(leftRows.length, rightRows.length)
    const vBar = `  ${DIM}│${NORMAL_INTENSITY}  `
    for (let i = 0; i < maxLen; i += 1) {
      const l = padVisibleRight(leftRows[i]?.text ?? '', leftW)
      const r = padVisibleRight(rightRows[i]?.text ?? '', rightW)
      merged.push({ text: `${l}${vBar}${r}` })
    }
    this.focusOrder = []
    return { rows: merged, ranges: new Map() }
  }

  // =========================================================================
  // STATUS TAB (Codex-inspired: Model/Provider/Reasoning/Permissions --- Session/Dir/Branch --- MCP/Skills)
  // =========================================================================

  buildStatusModelGroupRows(w, pal, t, scenario) {
    const rows = []
    const st = scenario.status
    const kv = (k, v) => ({ text: joinLeftRight(`${ANSI_MUTED}${k}${FG_DEFAULT}`, v, w, 2) })

    rows.push(kv(t.provider, st.provider))
    rows.push(kv(t.model, `${fgHex(pal.litPrimary)}${BOLD}${st.model}${RESET}`))

    if (st.effort) {
      rows.push(kv(t.reasoning, st.effort))
    }

    rows.push(kv(t.permission, formatPermissionBadge(st.permission, pal)))

    const modeParts = []
    if (st.planMode) modeParts.push(`${fgHex(pal.purple)}${BOLD}plan${RESET}`)
    if (st.mode && st.mode !== 'standard') modeParts.push(`${ANSI_CYAN}${st.mode}${FG_DEFAULT}`)
    if (modeParts.length > 0) {
      rows.push(kv(t.mode, modeParts.join(' · ')))
    }
    return rows
  }

  buildStatusSessionGroupRows(w, t, scenario) {
    const rows = []
    const st = scenario.status
    const kv = (k, v) => ({ text: joinLeftRight(`${ANSI_MUTED}${k}${FG_DEFAULT}`, v, w, 2) })

    rows.push(kv(t.session, `${ANSI_MUTED}${st.sessionId}${FG_DEFAULT}`))
    rows.push(kv(t.cwd, truncatePathMiddle(st.cwd, Math.max(10, w - visibleWidth(t.cwd) - 2))))
    const branchVal = st.worktreePath
      ? `${st.branch ?? 'no-git'} ${ANSI_MUTED}·${FG_DEFAULT} ${ANSI_CYAN}${st.worktreePath}${FG_DEFAULT}`
      : (st.branch ?? 'no-git')
    rows.push(kv(t.branch, branchVal))
    return rows
  }

  buildStatusExtensions(w, pal, t, scenario, isZoom) {
    const rows = []
    const ranges = new Map()
    const order = []
    const divider = `${DIM}${'─'.repeat(Math.max(4, w))}${NORMAL_INTENSITY}`

    const servers = scenario.runtime.mcpServers
    const readyCount = servers.filter((s) => s.status === 'ready').length
    const errorCount = servers.filter((s) => s.status === 'error').length
    const mcpBadge = servers.length === 0
      ? `${ANSI_MUTED}0${FG_DEFAULT}`
      : errorCount > 0
        ? `${fgHex(pal.danger)}${readyCount}/${servers.length} ${t.mcpReady}${FG_DEFAULT}`
        : `${fgHex(pal.success)}${readyCount}/${servers.length} ${t.mcpReady}${FG_DEFAULT}`

    // 1. MCP Servers group (header + individually focusable server rows for Enter-to-reconnect!)
    const mcpGroupId = 'group:mcp'
    order.push(mcpGroupId)
    const mcpHeaderFocused = this.focusId === mcpGroupId
    const mcpExpanded = isZoom || this.expanded.has('mcp')
    const mcpHeaderStart = rows.length
    const mcpChevron = mcpExpanded ? '▾' : '▸'
    const mcpChevronStyled = mcpHeaderFocused
      ? `${fgHex(pal.brand)}${mcpChevron}${FG_DEFAULT}`
      : `${ANSI_MUTED}${mcpChevron}${FG_DEFAULT}`
    rows.push({
      text: joinLeftRight(`${mcpChevronStyled} ${BOLD}${t.sectionMcp}${NORMAL_INTENSITY}`, mcpBadge, w, 1),
      highlighted: mcpHeaderFocused,
    })
    ranges.set(mcpGroupId, { start: mcpHeaderStart, end: mcpHeaderStart, headerEnd: mcpHeaderStart })

    if (mcpExpanded) {
      rows.push({ text: '' })
      if (servers.length === 0) {
        rows.push({ text: `  ${ANSI_MUTED}${t.noMcp}${FG_DEFAULT}` })
      } else {
        for (const srv of servers) {
          const itemId = `mcp:${srv.name}`
          order.push(itemId)
          const itemFocused = this.focusId === itemId
          const rowIdx = rows.length

          // Unified circle-only status glyphs:
          // ready -> solid green ●, connecting -> hollow amber ○, error/disconnected -> hollow red ○
          const dot = srv.status === 'ready'
            ? `${fgHex(pal.success)}●${FG_DEFAULT}`
            : srv.status === 'connecting'
              ? `${fgHex(pal.amber)}○${FG_DEFAULT}`
              : `${fgHex(pal.danger)}○${FG_DEFAULT}`

          const nameText = itemFocused ? `${BOLD}${srv.name}${NORMAL_INTENSITY}` : srv.name
          const left = `${dot} ${nameText}`
          let right
          if (srv.status === 'ready') {
            right = `${ANSI_MUTED}${srv.toolCount ?? 0} ${t.toolsUnit}${FG_DEFAULT}`
          } else if (srv.status === 'connecting') {
            right = `${fgHex(pal.amber)}${t.mcpConnecting}${FG_DEFAULT}`
          } else {
            // Inline error message right behind server name (no extra wrapped row)
            const errText = srv.lastError || t.mcpError
            const maxRightW = Math.max(8, w - visibleWidth(left) - 2)
            right = `${fgHex(pal.danger)}${truncateToWidth(errText, maxRightW, '…')}${FG_DEFAULT}`
          }

          rows.push({
            text: joinLeftRight(left, right, w, 2),
            highlighted: itemFocused,
          })
          ranges.set(itemId, { start: rowIdx, end: rowIdx, headerEnd: rowIdx })
        }
      }
    }

    rows.push({ text: '' }, { text: divider }, { text: '' })

    // 2. Skills group
    const skills = scenario.runtime.skills
    const skillsGroupId = 'group:skills'
    order.push(skillsGroupId)
    const skillsHeaderFocused = this.focusId === skillsGroupId
    const skillsExpanded = isZoom || this.expanded.has('skills')
    const skillsHeaderStart = rows.length
    const skChevron = skillsExpanded ? '▾' : '▸'
    const skChevronStyled = skillsHeaderFocused
      ? `${fgHex(pal.brand)}${skChevron}${FG_DEFAULT}`
      : `${ANSI_MUTED}${skChevron}${FG_DEFAULT}`
    rows.push({
      text: joinLeftRight(`${skChevronStyled} ${BOLD}${t.sectionSkills}${NORMAL_INTENSITY}`, `${ANSI_MUTED}${skills.length}${FG_DEFAULT}`, w, 1),
      highlighted: skillsHeaderFocused,
    })
    ranges.set(skillsGroupId, { start: skillsHeaderStart, end: skillsHeaderStart, headerEnd: skillsHeaderStart })

    if (skillsExpanded) {
      rows.push({ text: '' })
      if (skills.length === 0) {
        rows.push({ text: `  ${ANSI_MUTED}${t.noSkills}${FG_DEFAULT}` })
      } else {
        for (const sk of skills) {
          const left = `${fgHex(pal.skills)}●${FG_DEFAULT} ${sk.name}`
          if (isZoom && w >= 40) {
            const descBudget = Math.max(10, w - visibleWidth(left) - 2)
            rows.push({
              text: joinLeftRight(left, `${ANSI_MUTED}${truncateToWidth(sk.description, descBudget, '…')}${FG_DEFAULT}`, w, 2),
            })
          } else {
            rows.push({ text: left })
          }
        }
      }
    }

    return { rows, ranges, order }
  }

  buildStatusDrawerRows(w, pal, t, scenario) {
    const divider = `${DIM}${'─'.repeat(Math.max(4, w))}${NORMAL_INTENSITY}`
    const rows = [{ text: '' }]

    rows.push(...this.buildStatusModelGroupRows(w, pal, t, scenario))
    rows.push({ text: '' }, { text: divider }, { text: '' })
    rows.push(...this.buildStatusSessionGroupRows(w, t, scenario))
    rows.push({ text: '' }, { text: divider }, { text: '' })

    const baseOffset = rows.length
    const groups = this.buildStatusExtensions(w, pal, t, scenario, false)
    rows.push(...groups.rows)

    this.focusOrder = groups.order
    if (!this.focusOrder.includes(this.focusId)) {
      // Default focus onto the first errored MCP item if any, else first MCP item, else group header
      const firstErr = scenario.runtime.mcpServers.find((s) => s.status === 'error')
      const preferred = firstErr ? `mcp:${firstErr.name}` : this.focusOrder[0]
      this.focusId = this.focusOrder.includes(preferred) ? preferred : this.focusOrder[0]
    }
    const ranges = new Map()
    for (const [k, r] of groups.ranges) {
      ranges.set(k, {
        start: baseOffset + r.start,
        end: baseOffset + r.end,
        headerEnd: baseOffset + r.headerEnd,
      })
    }
    return { rows, ranges }
  }

  buildStatusZoomRows(w, pal, t, scenario) {
    if (w < ZOOM_TWO_COL_MIN_WIDTH) {
      return this.buildStatusDrawerRows(w, pal, t, scenario)
    }

    const gapCols = 5
    const leftW = Math.floor((w - gapCols) * 0.44)
    const rightW = w - gapCols - leftW
    const leftDiv = `${DIM}${'─'.repeat(Math.max(4, leftW))}${NORMAL_INTENSITY}`

    const leftRows = [
      ...this.buildStatusModelGroupRows(leftW, pal, t, scenario),
      { text: '' },
      { text: leftDiv },
      { text: '' },
      ...this.buildStatusSessionGroupRows(leftW, t, scenario),
    ]

    const groups = this.buildStatusExtensions(rightW, pal, t, scenario, true)
    const rightRows = groups.rows
    this.focusOrder = groups.order.filter((id) => id.startsWith('mcp:'))
    if (!this.focusOrder.includes(this.focusId)) {
      const firstErr = scenario.runtime.mcpServers.find((s) => s.status === 'error')
      const preferred = firstErr ? `mcp:${firstErr.name}` : this.focusOrder[0]
      this.focusId = this.focusOrder.includes(preferred) ? preferred : this.focusOrder[0]
    }

    const merged = [{ text: '' }]
    const maxLen = Math.max(leftRows.length, rightRows.length)
    const vBar = `  ${DIM}│${NORMAL_INTENSITY}  `
    const selectionBgAnsi = bgRgb(blendRgb(pal.surfaceBg, pal.surfaceFg, 0.11))
    for (let i = 0; i < maxLen; i += 1) {
      const l = padVisibleRight(leftRows[i]?.text ?? '', leftW)
      const rRow = rightRows[i]
      let r = padVisibleRight(rRow?.text ?? '', rightW)
      if (rRow?.highlighted) {
        r = paintRowBackground(r, selectionBgAnsi)
      }
      merged.push({ text: `${l}${vBar}${r}` })
    }
    return { rows: merged, ranges: new Map() }
  }

  // =========================================================================
  // PROCESS TAB
  // =========================================================================

  buildProcessTabRows(w) {
    const rows = [{ text: '' }]
    let lastTurn = -1
    for (let i = 0; i < SAMPLE_PROCESS_NODES.length; i += 1) {
      const n = SAMPLE_PROCESS_NODES[i]
      if (n.turn !== lastTurn) {
        if (lastTurn !== -1) rows.push({ text: '' })
        const count = SAMPLE_PROCESS_NODES.filter((x) => x.turn === n.turn).length
        rows.push({
          text: joinLeftRight(`${ANSI_MUTED}Turn ${n.turn} · inspect sidebar layout${FG_DEFAULT}`, `${DIM}${count}${NORMAL_INTENSITY}`, w, 2),
        })
        lastTurn = n.turn
      }
      const focused = i === SAMPLE_PROCESS_NODES.length - 1
      const gutter = focused ? `${BOLD}›${NORMAL_INTENSITY} ` : '  '
      const glyph = n.kind === 'thinking'
        ? `${ANSI_MUTED}○${FG_DEFAULT}`
        : n.kind === 'subagent'
          ? `${ANSI_CYAN}◇${FG_DEFAULT}`
          : n.ok
            ? `${ANSI_GREEN}✓${FG_DEFAULT}`
            : `${ANSI_RED}✕${FG_DEFAULT}`
      const title = focused ? `${BOLD}${n.title}${NORMAL_INTENSITY}` : n.title
      rows.push({
        text: joinLeftRight(`${gutter}${glyph} ${title}`, `${ANSI_MUTED}${n.metric}${FG_DEFAULT}`, w, 2),
        highlighted: focused,
      })
      rows.push({
        text: `    ${ANSI_MUTED}${truncateToWidth(n.sub, Math.max(4, w - 4), '…')}${FG_DEFAULT}`,
        highlighted: focused,
      })
    }
    this.focusOrder = []
    return { rows, ranges: new Map() }
  }

  // ---- Footer Hints (Clean & Safe: NO destructive compact shortcut, keep safe refresh `r`) ----

  buildFooterHint(contentW, pal, t) {
    if (this.toast !== '') {
      return truncateToWidth(`${fgHex(pal.amber)}${this.toast}${FG_DEFAULT}`, contentW, '…')
    }
    const zoomLabel = this.state.zoomed ? t.hintDrawer : t.hintFull
    if (this.state.tab === 'status') {
      const onMcpItem = typeof this.focusId === 'string' && this.focusId.startsWith('mcp:')
      const primaryAction = onMcpItem
        ? ['↵', t.hintReconnect]
        : !this.state.zoomed
          ? ['space', t.hintExpand]
          : null
      return firstFitting(contentW, [
        formatKeyHint([
          ['tab', t.hintTab],
          ...(primaryAction ? [primaryAction] : []),
          ['r', t.hintRefresh],
          ['f', zoomLabel],
          ['esc', t.hintClose],
        ]),
        formatKeyHint([
          ...(primaryAction ? [primaryAction] : [['tab', t.hintTab]]),
          ['r', t.hintRefresh],
          ['f', zoomLabel],
          ['esc', ''],
        ]),
        formatKeyHint([['tab', ''], ['↵', ''], ['f', ''], ['esc', '']]),
      ])
    }

    return firstFitting(contentW, [
      formatKeyHint([
        ['tab', t.hintTab],
        ['r', t.hintRefresh],
        ['f', zoomLabel],
        ['v', t.hintViz],
        ['esc', t.hintClose],
      ]),
      formatKeyHint([
        ['tab', t.hintTab],
        ['r', t.hintRefresh],
        ['f', zoomLabel],
        ['esc', ''],
      ]),
      formatKeyHint([['tab', ''], ['r', ''], ['f', ''], ['esc', '']]),
    ])
  }

  render(width) {
    const w = Math.max(10, Math.floor(width))
    const H = Math.max(6, Math.floor(this.state.rows))
    const pal = PALETTES[this.state.appearance]
    const t = COPY[this.state.locale]
    const scenario = this.getScenario()
    const selectionBgAnsi = bgRgb(blendRgb(pal.surfaceBg, pal.surfaceFg, 0.11))

    const hasLeftDivider = !this.state.zoomed && w < this.state.cols
    const compact = w < 36
    const padL = compact ? 1 : 2
    const padR = compact ? 1 : 2
    const dividerCols = hasLeftDivider ? 1 : 0
    const leftEdge = hasLeftDivider ? `${DIM}│${NORMAL_INTENSITY}` : ''
    const contentW = Math.max(10, w - dividerCols - padL - padR)
    const bleedL = padL >= 2 ? 1 : 0
    const bleedR = padR >= 2 ? 1 : 0

    const frameRow = (row) => {
      if (typeof row !== 'string' && row.highlighted) {
        const inner = `${' '.repeat(bleedL)}${padVisibleRight(row.text, contentW)}${' '.repeat(bleedR)}`
        const painted = paintRowBackground(inner, selectionBgAnsi)
        const line = `${leftEdge}${' '.repeat(padL - bleedL)}${painted}${' '.repeat(padR - bleedR)}`
        return BG_DEFAULT + truncateToWidth(line, w, '') + RESET
      }
      const text = typeof row === 'string' ? row : row.text
      const line = `${leftEdge}${' '.repeat(padL)}${padVisibleRight(text, contentW)}${' '.repeat(padR)}`
      return BG_DEFAULT + truncateToWidth(line, w, '') + RESET
    }

    const topBreathing = H >= 12 ? 1 : 0
    this.headerRowY = topBreathing
    const { headerLine, railLine } = this.renderNavHeader(contentW, pal, t, scenario, dividerCols + padL)

    let built
    if (this.state.tab === 'process') {
      built = this.buildProcessTabRows(contentW)
    } else if (this.state.tab === 'status') {
      built = this.state.zoomed
        ? this.buildStatusZoomRows(contentW, pal, t, scenario)
        : this.buildStatusDrawerRows(contentW, pal, t, scenario)
    } else {
      built = this.state.zoomed
        ? this.buildContextZoomRows(contentW, pal, t, scenario)
        : this.buildContextDrawerRows(contentW, pal, t, scenario)
    }

    const footerBreathing = H >= 6 ? 1 : 0
    const bodyH = Math.max(1, H - (topBreathing + 2) - (footerBreathing + 1))
    this.lastBodyH = bodyH
    const maxScroll = Math.max(0, built.rows.length - bodyH)
    this.maxScroll = maxScroll

    if (this.revealFocus && this.focusId && built.ranges.has(this.focusId)) {
      const r = built.ranges.get(this.focusId)
      if (r.start < this.scroll) this.scroll = r.start
      else if (r.end >= this.scroll + bodyH) this.scroll = Math.min(maxScroll, r.end - bodyH + 1)
    }
    this.revealFocus = false
    this.scroll = Math.max(0, Math.min(maxScroll, this.scroll))

    const footerLine = this.buildFooterHint(contentW, pal, t)
    const out = []
    if (topBreathing > 0) out.push(frameRow(''))
    out.push(frameRow(headerLine))
    out.push(frameRow(railLine))
    for (let y = 0; y < bodyH; y += 1) {
      out.push(frameRow(built.rows[this.scroll + y] ?? ''))
    }
    if (footerBreathing > 0) out.push(frameRow(''))
    out.push(frameRow(footerLine))
    while (out.length < H) out.push(frameRow(''))
    return out.slice(0, H)
  }

  switchTab(nextTab) {
    if (this.state.tab === nextTab) return
    this.state.tab = nextTab
    this.scroll = 0
    if (nextTab === 'context') this.triggerMotion(0)
    else this.callbacks.requestRender()
  }

  handleMouse(event) {
    if (event.type === 'press' && event.button === 'left') {
      if (event.y === this.headerRowY) {
        for (const box of this.tabHitBoxes) {
          if (event.x >= box.x0 && event.x < box.x1) {
            this.switchTab(box.id)
            return { handled: true, render: true }
          }
        }
      }
      return { handled: true, render: false }
    }
    if (event.type === 'wheel') {
      const raw = event.wheelDelta ?? 0
      if (raw === 0) return undefined
      const delta = raw < 0 ? -3 : 3
      this.scroll = Math.max(0, Math.min(this.maxScroll, this.scroll + delta))
      this.callbacks.requestRender()
      return { handled: true, render: true }
    }
    return undefined
  }

  handleInput(data) {
    if (!data || isKeyRelease(data)) return
    if (data === '\x03' || data === '\x1b' || matchesKey(data, 'escape')) {
      this.callbacks.onQuit()
      return
    }
    const key = decodePrintableKey(data) ?? data

    if (key === 'q' || key === 'Q') {
      this.callbacks.onQuit()
      return
    }
    if (data === '\t' || matchesKey(data, 'tab') || data === '\x1b[C' || matchesKey(data, 'right')) {
      const idx = TAB_ORDER.indexOf(this.state.tab)
      this.switchTab(TAB_ORDER[(idx + 1) % TAB_ORDER.length])
      return
    }
    if (data === '\x1b[Z' || matchesKey(data, 'shift+tab') || data === '\x1b[D' || matchesKey(data, 'left')) {
      const idx = TAB_ORDER.indexOf(this.state.tab)
      this.switchTab(TAB_ORDER[(idx - 1 + TAB_ORDER.length) % TAB_ORDER.length])
      return
    }
    if (key === 'r' || key === 'R') {
      if (this.state.tab === 'context') this.triggerMotion(0)
      this.showToast(COPY[this.state.locale].refreshToast)
      return
    }
    if (key === 'f' || key === 'F') {
      this.callbacks.onToggleZoom()
      if (this.state.tab === 'context') this.triggerMotion(0)
      return
    }
    if (key === 'v' || key === 'V') {
      const order = ['bar', 'thick', 'waffle']
      this.state.vizMode = order[(order.indexOf(this.state.vizMode) + 1) % order.length]
      if (this.state.tab !== 'context') this.state.tab = 'context'
      this.triggerMotion(0)
      return
    }
    if (key === 't' || key === 'T') {
      this.state.appearance = this.state.appearance === 'dark' ? 'light' : 'dark'
      this.showToast(`Theme: ${this.state.appearance}`)
      return
    }
    if (key === 'e' || key === 'E') {
      this.state.locale = this.state.locale === 'zh' ? 'en' : 'zh'
      this.callbacks.requestRender()
      return
    }
    if (key === '1' || key === '2' || key === '3' || key === '4') {
      const prevPct = this.getCurrentTargetPct()
      this.state.scenarioIndex = Number(key) - 1
      this.scroll = 0
      if (this.state.tab === 'context') this.triggerMotion(prevPct)
      else this.callbacks.requestRender()
      return
    }
    if (data === '\x1b[5~' || matchesKey(data, 'pageUp')) {
      this.scroll = Math.max(0, this.scroll - Math.max(1, this.lastBodyH - 2))
      this.callbacks.requestRender()
      return
    }
    if (data === '\x1b[6~' || matchesKey(data, 'pageDown')) {
      this.scroll = Math.min(this.maxScroll, this.scroll + Math.max(1, this.lastBodyH - 2))
      this.callbacks.requestRender()
      return
    }
    if (data === '\x1b[A' || matchesKey(data, 'up') || key === 'k') {
      if (this.focusOrder.length > 0) {
        const idx = this.focusOrder.indexOf(this.focusId)
        if (idx > 0) {
          this.focusId = this.focusOrder[idx - 1]
          this.revealFocus = true
          this.callbacks.requestRender()
          return
        }
      }
      this.scroll = Math.max(0, this.scroll - 2)
      this.callbacks.requestRender()
      return
    }
    if (data === '\x1b[B' || matchesKey(data, 'down') || key === 'j') {
      if (this.focusOrder.length > 0) {
        const idx = this.focusOrder.indexOf(this.focusId)
        if (idx >= 0 && idx < this.focusOrder.length - 1) {
          this.focusId = this.focusOrder[idx + 1]
          this.revealFocus = true
          this.callbacks.requestRender()
          return
        }
      }
      this.scroll = Math.min(this.maxScroll, this.scroll + 2)
      this.callbacks.requestRender()
      return
    }
    if (key === ' ') {
      if (this.focusId === 'group:mcp' || this.focusId === 'group:skills') {
        const k = this.focusId.slice(6)
        if (this.expanded.has(k)) this.expanded.delete(k)
        else this.expanded.add(k)
        this.revealFocus = true
        this.callbacks.requestRender()
      }
      return
    }
    if (data === '\r' || data === '\n' || matchesKey(data, 'enter')) {
      if (typeof this.focusId === 'string' && this.focusId.startsWith('mcp:')) {
        this.simulateMcpReconnect(this.focusId.slice(4))
        return
      }
      if (this.focusId === 'group:mcp' || this.focusId === 'group:skills') {
        const k = this.focusId.slice(6)
        if (this.expanded.has(k)) this.expanded.delete(k)
        else this.expanded.add(k)
        this.revealFocus = true
        this.callbacks.requestRender()
      }
    }
  }

  simulateMcpReconnect(serverName) {
    const t = COPY[this.state.locale]
    const sc = this.getScenario()
    const srv = sc.runtime.mcpServers.find((s) => s.name === serverName)
    if (!srv || srv.status === 'connecting') return
    srv.status = 'connecting'
    delete srv.lastError
    this.showToast(t.reconnectingToast(serverName), 1200)
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(timer)
      srv.status = 'ready'
      if (!srv.toolCount || srv.toolCount <= 0) srv.toolCount = 8
      this.showToast(t.reconnectedToast(serverName, srv.toolCount), 2200)
    }, 850)
    timer.unref?.()
    this.reconnectTimers.add(timer)
  }
}

// ---------------------------------------------------------------------------
// Entrypoint: --dump snapshot vs Live Interactive TuiAltScreen
// ---------------------------------------------------------------------------

function parseFlags(argv) {
  const flags = {
    dump: false,
    cols: 136,
    rows: 38,
    scenario: 1,
    viz: 'bar',
    zoom: false,
    locale: 'zh',
    appearance: 'dark',
    tab: 'context',
    t: undefined,
  }
  for (const arg of argv) {
    if (arg === '--dump') flags.dump = true
    else if (arg === '--zoom') flags.zoom = true
    else if (arg.startsWith('--cols=')) flags.cols = Number(arg.slice(7)) || 136
    else if (arg.startsWith('--rows=')) flags.rows = Number(arg.slice(7)) || 38
    else if (arg.startsWith('--scenario=')) flags.scenario = Number(arg.slice(11)) || 1
    else if (arg.startsWith('--viz=')) flags.viz = arg.slice(6)
    else if (arg.startsWith('--locale=')) flags.locale = arg.slice(9) === 'en' ? 'en' : 'zh'
    else if (arg.startsWith('--theme=')) flags.appearance = arg.slice(8) === 'light' ? 'light' : 'dark'
    else if (arg.startsWith('--tab=')) {
      const v = arg.slice(6)
      if (TAB_ORDER.includes(v)) flags.tab = v
    } else if (arg.startsWith('--t=')) flags.t = clamp01(Number(arg.slice(4)))
  }
  return flags
}

const flags = parseFlags(process.argv.slice(2))

const state = {
  cols: flags.dump ? flags.cols : (process.stdout.columns || 120),
  rows: flags.dump ? flags.rows : (process.stdout.rows || 36),
  tab: flags.tab,
  vizMode: ['bar', 'thick', 'waffle'].includes(flags.viz) ? flags.viz : 'bar',
  zoomed: flags.zoom,
  appearance: flags.appearance,
  locale: flags.locale,
  scenarioIndex: Math.max(0, Math.min(3, flags.scenario - 1)),
  scenarios: createScenarios(),
  staticMotionT: flags.dump ? (flags.t ?? 1) : undefined,
}

if (flags.dump || !process.stdin.isTTY) {
  const panel = new PreviewSidebarPanel(state, {
    requestRender: () => {},
    onToggleZoom: () => {},
    onQuit: () => {},
  })
  const drawerW = state.zoomed ? state.cols : drawerWidthFor(state.cols)
  const panelLines = panel.render(drawerW)
  if (state.zoomed || drawerW >= state.cols) {
    process.stdout.write(`${panelLines.join('\n')}\n`)
  } else {
    const main = new MockMainTranscript(() => state, () => drawerW)
    const mainLines = main.render(state.cols)
    const leftBudget = state.cols - drawerW
    const out = []
    for (let y = 0; y < state.rows; y += 1) {
      const leftPart = padVisibleRight(truncateToWidth(mainLines[y] ?? '', leftBudget, ''), leftBudget)
      out.push(`${leftPart}${panelLines[y] ?? ''}`)
    }
    process.stdout.write(`${out.join('\n')}\n`)
  }
  process.exit(0)
}

const terminal = new ProcessTerminal()
const tui = new TuiAltScreen(terminal)

let overlayHandle = null
let exiting = false

const cleanup = () => {
  if (exiting) return
  exiting = true
  panel.clearTimers()
  overlayHandle?.hide()
  overlayHandle = null
  try {
    tui.stop()
  } catch {
    // best-effort restore
  }
  process.exit(0)
}

const getRightInset = () => (state.zoomed ? 0 : drawerWidthFor(state.cols))
const mainView = new MockMainTranscript(() => state, getRightInset)
const root = new VStack([mainView])
tui.addChild(root)

const panel = new PreviewSidebarPanel(state, {
  requestRender: () => tui.requestRender(),
  onToggleZoom: () => {
    state.zoomed = !state.zoomed
    panel.scroll = 0
    mountOverlay()
    tui.requestRender()
  },
  onQuit: cleanup,
})

function mountOverlay() {
  overlayHandle?.hide()
  const opts = state.zoomed
    ? { anchor: 'top-left', width: '100%', margin: 0, nonCapturing: true }
    : { anchor: 'right-center', width: drawerWidthFor(state.cols), nonCapturing: true }
  overlayHandle = tui.showOverlay(panel, opts)
  overlayHandle.focus()
}

process.stdout.on('resize', () => {
  state.cols = process.stdout.columns || 120
  state.rows = process.stdout.rows || 36
  if (!state.zoomed) mountOverlay()
  tui.requestRender()
})

process.on('SIGINT', cleanup)
process.on('SIGTERM', cleanup)

tui.start()
mountOverlay()
if (state.tab === 'context') panel.triggerMotion(0)
else tui.requestRender()
