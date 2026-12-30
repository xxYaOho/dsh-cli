#!/usr/bin/env node
/**
 * 零后端依赖的 Quote Mode & 通用 Sidebar 交互预览脚本。
 *
 * 用法：
 *   node scripts/preview-quote.mjs
 *
 * 体验要点：
 *   1. 在主屏复制任意一段文字（⌘C），按 Ctrl+L 进入底部 Quote Mode 包裹框
 *      （也可直接按 Ctrl+P / Ctrl+N 拾取历史助手段落，无需复制）
 *   2. 输入评论后按 Enter，引用以 [quote-N] 占位插入输入框并自带一行预览，
 *      评论可继续编辑；可重复 Ctrl+L 添加多条；Enter 发送，Ctrl+O 展开草稿原文
 *   3. 按 Shift+→ 打开仅含 Process 的右侧抽屉，Esc 或 Shift+← 收起返回主屏
 *   4. 双击 Ctrl+C 退出预览
 */

import { MockEngine } from '../dist/protocol/mock-engine.js'
import { DshTuiApp } from '../dist/tui/app.js'

const DEMO_HISTORY = [
  {
    turnId: 'demo-turn-1',
    userText: '帮我梳理一下这次 Quote 交互重构的核心目标',
    thinkingText: '先梳理主屏 Inline 约束与 Alternate Screen 侧栏的分工，再归纳动线闭环。',
    assistantText: [
      '## 1. 主屏零割裂：底部输入框承接 Quote Mode',
      '在主对话中按 Ctrl+L 将底部输入框切换为引用包裹框。系统自动读取剪贴板原文（也支持 Ctrl+P 拾取历史段落），评论后按 Enter 将 [quote-N] 内联引用块插入输入框，不直接进入对话。',
      '',
      '## 2. 防连续 Enter 误触',
      'Quote Mode 下空输入或 Esc 均退出评论并恢复原草稿；插入引用后按 Ctrl+O 可展开原文与来源行，发送后对话流默认折叠原文。',
      '',
      '## 3. 过程抽屉',
      '按 Shift+→ 打开仅含 Process 的右侧抽屉，Shift+← 或 Esc 立即收起。宽屏（>=100 列）贴右分栏，窄终端自动铺满宽度；引用不再出现在侧栏，统一在输入框内编辑。',
    ].join('\n'),
    tools: [
      {
        name: 'read_file',
        argumentsJson: JSON.stringify({ path: 'src/tui/app.ts' }),
        summary: '读取主应用输入与副屏调度逻辑',
        ok: true,
        finished: true,
      },
      {
        name: 'edit_file',
        argumentsJson: JSON.stringify({ path: 'src/tui/sidebar.ts' }),
        summary: '新增通用 Tab Sidebar 与底部焦点动作栏',
        ok: true,
        finished: true,
        diffs: [
          {
            path: 'src/tui/sidebar.ts',
            oldText: 'export const SPLIT_MIN_COLS = 100\n',
            newText: 'export const SIDEBAR_SPLIT_MIN_COLS = 100\nexport const SIDEBAR_MIN_WIDTH = 36\n',
          },
        ],
      },
    ],
  },
]

const engine = new MockEngine({
  initialStatus: {
    cwd: process.cwd(),
    branch: 'feature-quote',
    model: 'deepseek-reasoner',
    effort: 'medium',
    permission: 'auto',
    contextPercent: 28,
  },
  initialHistory: {
    'demo-session': DEMO_HISTORY,
  },
  onTurn: async (ctx) => {
    ctx.emit({
      kind: 'text.delta',
      turnId: ctx.turnId,
      channel: 'thinking',
      text: '正在解析收到的引用与评论内容，准备生成回复…',
    })
    await new Promise((r) => setTimeout(r, 180))
    const incoming = ctx.params?.text ?? ''
    ctx.emit({
      kind: 'text.delta',
      turnId: ctx.turnId,
      channel: 'assistant',
      text: `已收到你的消息（共 ${incoming.length} 字符）：\n\n${incoming.split('\n').slice(0, 6).join('\n')}\n\n你可以继续复制任意片段按 Ctrl+L 体验 Quote Mode，或按 Shift+→ 打开通用 Sidebar。`,
    })
  },
})

const init = await engine.init()
const resumed = await engine.resumeSession({ sessionId: 'demo-session' })

let resolveExit
const exitPromise = new Promise((resolve) => {
  resolveExit = resolve
})

const app = new DshTuiApp(engine, init, resumed, {
  version: '0.1.0-preview',
  onRequestExit: async () => {
    resolveExit?.()
  },
})

app.start()
await exitPromise
process.exit(0)
