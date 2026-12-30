#!/usr/bin/env node
/**
 * 零后端依赖的内联引用 & Process 抽屉交互预览脚本。
 *
 * 用法：
 *   node scripts/preview-quote.mjs
 *
 * 体验要点：
 *   1. 在主屏复制任意一段文字（⌘C），按 Ctrl+L 直接把 [quote-N] 占位追加到输入框
 *      （也可直接按 Ctrl+P / Ctrl+N 拾取或切换历史助手段落，无需复制）
 *   2. 光标自动落在引用块下方的评论行，输入评论即可；可重复 Ctrl+L 添加多条；
 *      Enter 发送，Ctrl+O 展开草稿原文与来源
 *   3. 按 Shift+→ 打开仅含 Process 的右侧抽屉（f 切换全窗过程详单），
 *      Esc 或 Shift+← 收起返回主屏
 *   4. 双击 Ctrl+C 退出预览
 */

import { MockEngine } from '../dist/protocol/mock-engine.js'
import { DshTuiApp } from '../dist/tui/app.js'

const DEMO_HISTORY = [
  {
    turnId: 'demo-turn-1',
    userText: '帮我梳理一下这次内联引用交互的核心目标',
    thinkingText: '先梳理主屏 Inline 约束与 Alternate Screen 侧栏的分工，再归纳动线闭环。',
    assistantText: [
      '## 1. 主屏零割裂：引用直接进入输入框',
      '在主对话中按 Ctrl+L 直接把 [quote-N] 占位追加到输入框并定位到评论行。系统自动读取选区或剪贴板原文（也支持 Ctrl+P 拾取历史段落），可连续添加多条后直接发送。',
      '',
      '## 2. 编号与提示',
      '引用编号每轮从 1 开始、同轮内插话顺延并在下一轮重置；成功插入不显示常驻提示，编辑草稿后临时提示自动清除；按 Ctrl+O 可展开草稿原文与来源行，发送后对话流默认折叠原文。',
      '',
      '## 3. 过程抽屉',
      '按 Shift+→ 打开仅含 Process 的右侧抽屉，f 可切全窗过程详单，Shift+← 或 Esc 立即收起；宽终端按比例收窄贴右，窄终端自动铺满宽度；引用不再出现在侧栏，统一在输入框内编辑。',
    ].join('\n'),
    tools: [
      {
        callId: 'call-demo-1',
        name: 'read_file',
        argumentsJson: JSON.stringify({ path: 'src/tui/app.ts' }),
        summary: '读取主应用输入与副屏调度逻辑',
        ok: true,
        finished: true,
      },
      {
        callId: 'call-demo-2',
        name: 'edit_file',
        argumentsJson: JSON.stringify({ path: 'src/tui/sidebar.ts' }),
        summary: '新增 Process 抽屉与底部焦点动作栏',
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
      text: `已收到你的消息（共 ${incoming.length} 字符）：\n\n${incoming.split('\n').slice(0, 6).join('\n')}\n\n你可以继续复制任意片段按 Ctrl+L 内联引用，或按 Shift+→ 打开 Process 抽屉。`,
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
