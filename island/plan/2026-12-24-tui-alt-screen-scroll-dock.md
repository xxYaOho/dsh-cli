---
date: 2026-12-24
state: 已对齐
dispatch: ~
---

# TUI 主屏切换 Alternate Screen 独立滚动区与固定底栏 Plan

## Problem Statement

1. **内容区与底栏未隔离，上滚历史时底栏滚出视口**（来源：对话）：当前 `dsh-cli` 主屏基于 `@earendil-works/pi-tui` 的 `TuiMainScreen`（Inline Normal Buffer），对话正文与底部交互区（活动浪花、审批/问卷卡片、输入框、2 行状态栏）同处一条连续终端文本流。内容超过一屏后，用户向上滚动查看前文时，底栏会随文本流移出视口下方；任何 Spacer 或高度预算方案都无法在 Normal Buffer 下实现「上方独立滚动 + 底栏物理固定」。
2. **流式载入时的快速视觉跳动与原位闪烁风险**（来源：对话）：用户明确界定两类不可接受的视觉问题——无新信息时的原位闪烁，以及流式 token 高频载入时正文重排与视口频繁跳动。
3. **主屏无法直接划词 Quote**（来源：对话、repo 事实）：Inline 模式下终端原生鼠标拖选属于终端模拟器内部行为，CLI 无法读取选区文本，导致用户必须先按 `Ctrl+L` 切入独立副屏再重新翻找位置拖选。

## Solution

将主对话屏从 `TuiMainScreen`（Inline Normal Buffer）切换为 `@earendil-works/pi-tui` 原生提供的 **`TuiAltScreen`（Alternate Screen 全屏视口模式）**，配合 `VStack` + `ScrollView` 实现「上方独立滚动区 + 下方物理固定 bottom dock」，同时补齐流式合帧节流与主屏划词 Quote 联动（来源：对话、repo 事实）：

- **独立滚动区与物理固定底栏**：使用 `VStack` 将视口分为两段——上方 `ScrollView(transcript, { follow: 'end', primary: true })` 占据剩余全部高度，下方 bottom dock（`toolBox` + `cardSlot` + `editor` + `statusBar`）物理钉在窗口底部，任何滚动操作都不影响底栏位置。
- **零原位闪烁与流式防跳动**：依托 `TuiAltScreen` 内置的 DEC 2026 同步输出（`\x1b[?2026h`…`\x1b[?2026l`）、严格逐行 diff（未变行零写入）与滚动态 `renderCache` 复用，消除无新信息时的原位闪烁；在主屏流式输出链路增加合帧节流（例如 33–50ms 合并高频 `text.delta`）并启用 `ScrollView` 上滚自动暂停跟底 + 回底提示，消除流式跳动与上滚抢视角。
- **主屏应用级选区与 Quote Mode 联动**：利用 `TuiAltScreen` 原生鼠标拖选（字符/双击选词/三击选行/边缘自动滚动）与剪贴板钩子（`writeSystemClipboard` + OSC 52 回退），与 `main` 已合入的底部 Quote Mode（`Ctrl+L`）直接打通：有主屏活跃选区时按 `Ctrl+L` 优先直接带入选区文本，无选区时沿用剪贴板与 `Ctrl+P/N` 历史段落拾取。
- **主屏与双副屏（Sidebar / Process Inspector）无缝衔接**：统一主屏与 `Shift+→` 通用 Sidebar（`Quotes`/`Process`）及 `Ctrl+T` 过程详单的 Alternate Screen 生命周期，共享同一 AltScreen，避免切换副屏时闪回原 shell 画面或遗留鼠标追踪/Kitty 协议状态。

## User Stories

1. **长回复上滚阅读时底栏始终固定**（来源：对话）：用户发送请求并生成超过一屏的长文后，用鼠标滚轮或翻页键向上回看开头内容；整个浏览过程中，输入框与 2 行状态栏始终固定在窗口最底部，不会滚出视口，用户可随时直接输入新消息或查看上下文进度。
2. **后台流式输出时不抢视角、不闪烁**（来源：对话）：AI 正在流式输出长文期间，用户向上滚动停留在前文阅读时，视口停留在用户当前阅读位置不被拉回底部，滚动区底边出现轻量回底提示；同时正文不会出现无新信息时的原位闪烁，跟底状态下文本以平稳帧率顺滑推进而非逐 token 高频抖动。
3. **主屏直接划词复制与一键 Quote**（来源：对话）：用户在主对话屏直接用鼠标拖选任意一段助手回复，松手即可复制到系统剪贴板；在保留选区时按 `Ctrl+L`，无需切屏后重新找位置拖选即可直接把选中文本带入底部 Quote Mode 进行批注；无选区时按 `Ctrl+L` 照常回退至剪贴板与 `Ctrl+P/N` 历史段落拾取，随时可按 `Shift+→` 打开 `Quotes`/`Process` 通用 Sidebar。
4. **副屏往返与终端退出干净可预期**（来源：repo 事实、我方裁量）：用户在主屏与 `Ctrl+T` 过程详单、`Ctrl+L` Quote 工作台之间切换时无闪回 shell 画面、无键盘/鼠标协议残留；退出 `dst` 或异常中断时，鼠标追踪、光标显隐与 Alternate Screen 状态完整恢复。
5. **窄屏/矮屏与弹窗卡片边界**（来源：repo 事实）：终端窗口 resize、弹出 `/model` 等选择浮层、或触发审批/问卷卡片时，上方 `ScrollView` 自动让出高度，底栏按既有高度预算降级（如矮屏 1 行精简状态栏），不出现行宽溢出或内容遮挡错位。

## Decisions

### 已确认方向
- **否决继续留在 Inline Normal Buffer（方案 B）**（来源：对话）：Inline 模式无法提供独立滚动区，无法满足「底栏永远固定在视口底部」的核心诉求，已明确排除。
- **采用 `pi-tui` 原生 `TuiAltScreen` + `VStack` + `ScrollView`**（来源：对话、repo 事实）：不自研整套全屏 diff/选区/滚动引擎，直接复用项目已安装的 `@earendil-works/pi-tui` `TuiAltScreen`（源码已核实具备 DEC 2026、逐行 diff、`renderCache`、鼠标滚轮加速、OSC 52 / 自定义剪贴板、`scrollToEndIndicator` 与应用内搜索）。
- **重改动走完整 `yes-crew` 流程并由 `strict` 审查**（来源：对话）：涉及主屏引擎切换、双副屏生命周期与全套测试门禁重构，进入施工前须经严格评审。
- **退出 `dst` 后保持原 shell 画面干净**（来源：对话）：退出时直接离开 Alternate Screen（`preserveScreen: true` 语义），不把对话文本倾倒回终端主屏。

### 排除的替代方案
- **Ratatui 风格 Inline + DECSTBM 硬件滚动区（如 Codex CLI）**（来源：调研、对话）：虽可缓解 Inline 闪烁，但本质仍共享终端主 scrollback，用户上滚历史时底栏依旧离开视口，不符合「独立滚动区」要求。
- **在 `TuiMainScreen` 上继续叠加 `ViewportSpacer` 高水位补丁**（来源：对话、repo 事实）：仅能解决底栏收缩时的悬空留白，无法解决上滚看历史时底栏移出视口的问题。

## Constraints

- **目录边界（机械校验：`scripts/check-boundaries.mjs`）**（来源：repo 事实）：`src/tui/` 禁止引用 `@deepseek-ai/*`，本次改动不得跨越 `protocol` / `cli` / `bridge` 边界。
- **唯一验证门禁（机械校验：`mise run check`）**（来源：repo 事实）：提交前必须通过 `pnpm run check:static`（构建、typecheck、边界检查、changelog 检查）与全部单测/TUI 回归测试。
- **零原位闪烁与同步输出门禁（须纳入自动化测试校验）**（来源：对话、全局约束）：
  - 静态无变化帧、仅活动浪花跳帧时，上方对话区对应屏幕行不得被重复擦写；
  - 所有帧写入必须严格成对闭合 DEC 2026（`\x1b[?2026h` / `\x1b[?2026l`）；
  - 除首次进入 AltScreen 与终端尺寸变更（resize）外，常规渲染与流式输出过程中 `\x1b[2J` 计数必须为 `0`。
- **架构文档与规则同步**（来源：repo 事实）：由于 `AGENTS.md` 与 `docs/simple-wiki/` 当前登记了 Inline `TuiMainScreen` 架构前提，正式切换落地时必须同步更新 `AGENTS.md`（若需）与 `docs/simple-wiki/`，避免后续会话按旧前提误判。
- **终端状态安全退出**（来源：repo 事实）：任何正常退出、Ctrl+C 退出或异常 `dispose()` 必须成对关闭鼠标追踪、恢复 autowrap、显示光标并退出 Alternate Screen。

## Out of Scope

- 不修改 `src/protocol/`、`src/bridge/`、`src/cli/` 的 RPC 协议或 DSH 后端交互逻辑。
- 不将独立子命令 `dst setting`（`src/tui/setting-app.ts`）一并改为 Alternate Screen（保持其轻量配置页形态）。
- 不在本轮新增复杂的富文本搜索 UI 或自定义主题系统（`TuiAltScreen` 内置能力按需开启即可）。

## Further Notes

- **现状事实（repo 事实）**：
  - `feature/quote`（`2061ee9`）已合并入 `main`：当前 `Ctrl+L` 在主屏底部复用输入框进入 Quote Mode（读取剪贴板 / `Ctrl+P/N` 拾取历史段落），`Shift+→` 打开带 `Quotes`/`Process` Tab 的通用 `SidebarController`（`src/tui/sidebar.ts`），`Ctrl+T` 打开 `ProcessInspectorController`（`src/tui/process-inspector.ts`）；两者目前通过 `tui.stop({ preserveScreen: true })` 接管终端并自行发送 `\x1b[?1049h`/`\x1b[?1049l`。
  - `@earendil-works/pi-tui` 已导出 `TuiAltScreen`、`VStack`、`ScrollView`、`getNativeClipboard`；`TuiAltScreen` 将 `beforeTerminalStart` / `beforeTerminalStop` / `afterTerminalStop` 声明为 `protected`，支持通过子类实现共享 AltScreen 的副屏交接；`getActiveSelectionText()` 在运行时存在但在 `.d.ts` 标为 `private`，需通过受控薄封装读取。
- **已收口参数（来源：对话、我方裁量）**：
  1. **退出 `dst` 后的终端画面**：已拍板保持原 shell 画面干净（`preserveScreen: true`）。
  2. **主屏划词与 Quote 交互**：对齐已合入 `main` 的 `Ctrl+L` 底部 Quote Mode，取词优先级为「主屏活跃选区 > 系统剪贴板 > `Ctrl+P/N` 历史段落」。
  3. **主屏流式输出节流窗口**：默认 `40ms`（约 25fps）合帧节流，状态屏障（工具事件/卡片/回合结束/断连/进副屏）即时同步 flush，确保零丢字与平滑推进。
- **下游流程约定（来源：对话）**：
  - 采用完整 `yes-crew`（配合 `in-rex`），并安排 `critic-strict`（`opus`）对完整计划执行严格审查。

## Draft Plan

- **结构总览**：
  主屏从 `TuiMainScreen` 切换为基于 `TuiAltScreen` 的子类 `DshAltScreenTui`，通过 `VStack` 将视口硬切为「上方独立滚动区 + 下方物理固定底栏」，并由共享基础设施层统一承接选区、剪贴板、流式节流与副屏交接：
  ```text
  DshAltScreenTui (extends TuiAltScreen)
    └── layoutRoot: VStack
         ├── StackEntry { component: ScrollView(transcript, { follow: 'end', primary: true, scrollbar: 'auto' }), grow: 1, shrink: 1, minSize: 1 }
         └── StackEntry { component: BottomDock Container, grow: 0, shrink: 0 }
               ├── WindowedToolBox (LiveActivityBar，活动浪花)
               ├── InlineCardSlot (ApprovalCard / QuestionCard)
               ├── DshEditor (输入框 / Quote Mode 包裹框 / Autocomplete)
               └── StatusBar (2 行自适应底栏，矮屏降级 1 行)
  ```
  - **共享契约层（Wave 1 / M1）**：`DshAltScreenTui`（副屏共享 AltScreen 交接、交接期同步 `process.on('exit')` 兜底、渲染前 `onBeforeRender` 钩子、活跃选区读取、退屏兜底）、`writeSystemClipboard`（系统剪贴板写入 + OSC 52 回退）、`StreamCoalescer`（40ms 流式合帧 + 屏障即时 flush）。
  - **顺序实现轨（Wave 2 / M2 → Wave 3 / M3）**：因本仓库构建产物共享同一 `dist/` 且测试从 `dist/` 加载，采用严格串行检查点以避免并发构建覆盖——先完成副屏共享 AltScreen 协议适配（`SidebarController`、`ProcessInspectorController`），再完成渲染层回底提示与预算适配（`renderers.ts`、`status-bar.ts`）。
  - **汇合与收口（Wave 4 / M4 → Wave 5 / M5）**：`DshTuiApp` 组装 `DshAltScreenTui`、升级全量 TUI 与 E2E 门禁（必跑 `mise run check:integration`），最后收口 `AGENTS.md` / `CHANGELOG.md` / `docs/simple-wiki/`。

- **关键契约**（以下类型片段为原型契约，非实现代码）：
  1. **`DshAltScreenTui`（`src/tui/alt-screen-tui.ts`）**：
     ```ts
     export interface DshAltScreenTuiOptions extends TuiAltScreenOptions {
       onBeforeRender?: () => void
     }
     export class DshAltScreenTui extends TuiAltScreen {
       constructor(terminal: Terminal, showHardwareCursor?: boolean, logDirectory?: string, options?: DshAltScreenTuiOptions)
       suspendForSubscreen(): void
       resumeFromSubscreen(): void
       forceExitAltScreen(): void
       readActiveSelectionText(): string | null
     }
     ```
     - `onBeforeRender`：仅在重写后的 `renderNow(force?)` 进入布局前同步调用（**不在 `doRender()` 内调用**），既确保测试或外部直接调用 `tui.renderNow()` 时同步触发 `StreamCoalescer.flushNow()`，又不让 16ms `TuiBase` 渲染循环反向透支 40ms 合帧窗口。
     - `suspendForSubscreen()`：保持父类 `stop({ preserveScreen: true })` 完整执行（释放输入监听、关闭鼠标追踪），但在交接期拦截写入并剥离 `\x1b[?1049l`，使终端停留在同一 Alternate Screen；同时在 `stop()` 摘除父类 `exitRestoreHandler` 后**立即注册同步 `process.on('exit', subscreenExitHandler)` 兜底**——触发时优先调用 `this.terminal.restoreOnExit(before, after)`（经 `fs.writeSync` 同步落盘，完整关闭 `2004l` 粘贴包裹、`<u` Kitty 协议、`>4;0m` modifyOtherKeys 以及 `before` 中的 `2026l`/`1000l`/`1002l`/`1003l`/`1004l`/`1006l`/`7h`/`25h` 与 `after` 中的 `1049l`/`25h`；若终端未提供 `restoreOnExit` 则回退同步写完整序列至 `terminal.write`），防止副屏打开期间进程直接 `process.exit()` 残留任何终端模式。
     - `resumeFromSubscreen()`：先摘除 `subscreenExitHandler`，再在交接期拦截写入并剥离 `\x1b[?1049h` 与初始化 `\x1b[2J`（连同恢复后首次 `doRender()` 的 `fullRedraw` 清屏 `\x1b[2J`，因为 `TuiAltScreen.doRender()` 已在 DEC 2026 同步帧内对全部 `height` 行执行 `\x1b[r;1H\x1b[2K` 逐行覆写），完整运行父类 `start()` 状态机与整屏重绘，做到**零 `1049h`/`1049l` 闪回且零 `2J` 清屏**。
     - `forceExitAltScreen()`：摘除 `subscreenExitHandler` 并走与 `subscreenExitHandler` 一致的完整退屏清理序列（优先 `terminal.restoreOnExit` 同步写盘，无则写至 `terminal.write`，含 `1004l`、`2004l`、键盘协议与 `1049l`）。
     - `readActiveSelectionText()`：受控读取 `TuiAltScreen` 当前活跃选区文本（若无选区或内部方法不可用则安全返回 `null`，供 `enterOrRefreshQuoteMode()` 优先消费）。
  2. **剪贴板写入（`src/tui/clipboard.ts`）**：
     ```ts
     export type ClipboardExecFn = (cmd: string, args: readonly string[], input: string) => boolean
     export function writeSystemClipboard(text: string, execImpl?: ClipboardExecFn): boolean
     ```
     - macOS 使用 `pbcopy`，Linux 按 `wl-copy` → `xclip -selection clipboard` → `xsel --clipboard --input` 顺序尝试并将 `text` 写入 stdin；成功返回 `true`，失败返回 `false` 由 `copySelection` 回调回退发送 Base64 编码的 OSC 52（`\x1b]52;c;...\x07`）。
  3. **流式合帧节流器（`src/tui/stream-coalescer.ts`）**：
     ```ts
     export class StreamCoalescer {
       constructor(onFlush: (chunk: string) => void, intervalMs?: number)
       push(delta: string): void
       flushNow(): void
       clear(): void
       dispose(): void
     }
     ```
     - `intervalMs` 默认 `40`；首个非空 delta 启动 `.unref?.()` 定时器，窗口内后续 delta 合并为单次 `onFlush`；通过**统一顺序屏障**保序——在 `DshTuiApp` 中，任何非 `assistant-delta` 的主屏/transcript 写入（包括 `dispatchMainOp` 的 `process`/`close-assistant`/`user`/`notice`/`error`/`divider`/`card`、所有直接 `transcript.append*` 如运行中 `/mode`/`/compact`/`/status`/`/context`/`/mcp`、`finishAssistantSegment()`、本地取消/发送失败回退、进入副屏以及 `DshAltScreenTui.onBeforeRender`）进入前一律无条件同步调用 `flushNow()`，彻底替代易遗漏的事件黑名单；`dispose()` 清理 timer 并丢弃未发缓冲。
  4. **副屏共享 AltScreen 选项（`src/tui/sidebar.ts`、`src/tui/process-inspector.ts`）**：
     - 两者 options 新增 `manageAltScreen?: boolean`（默认 `true`，保证既有独立单测零破坏）；为 `false` 时 `open()` **不输出 `\x1b[?1049h` 且不输出 `\x1b[2J`**，直接借助自身 DEC 2026 同步帧逐行 `\x1b[r;1H\x1b[2K` 覆写全部 `rows` 行并开启自身鼠标/隐藏光标；`close()`/`dispose()` 不输出 `\x1b[?1049l`，仅关闭自身鼠标、恢复光标并解绑监听。
  5. **主屏划词 Quote 优先级（`src/tui/app.ts`）**：
     - `enterOrRefreshQuoteMode()` 优先读取 `this.tui.readActiveSelectionText()`；非空时直接作为 `source: 'session'` 进入 Quote Mode 并清除选区（防下次误复用），为空时回退既有 `readClipboard()` + `classifyQuoteCapture()` 链路。
  6. **机械门禁不变量**：
     - `scripts/check-boundaries.mjs` 继续锁死 `src/tui/` 零 `@deepseek-ai/*` 依赖；
     - `tests/tui/ansi-flicker.test.ts` 锁死 AltScreen 下的核心不变量：仅首次 `start()` 进入 AltScreen 与终端 `resize` 允许初始化清屏；运行期所有常规渲染、流式输出、浪花跳帧及**主屏↔副屏共享 AltScreen 交接往返**均严格断言 `clear2J === 0`、DEC 2026 begin/end 严格配对、浪花帧上方滚动区行零写入、上滚后底栏固定在视口末行且后台流式输出不改变 `scrollTop`、副屏往返零 `1049l`/`1049h` 闪回、退出包含 `1049l` 且不向主屏倾倒对话文本；
     - `mise run check:integration` 作为 M4/M5 必跑交付门禁（覆盖升级后的 `tests/e2e/dsh-cli-e2e.test.ts`），缺真实 `dsh` 二进制时显式阻塞，不降级跳过。

- **文件归属**：
  - `src/tui/alt-screen-tui.ts`（新增）：`DshAltScreenTui` 子类（共享 AltScreen 副屏交接、活跃选区读取、异常退屏兜底）。
  - `src/tui/stream-coalescer.ts`（新增）：`StreamCoalescer` 流式合帧节流器。
  - `src/tui/clipboard.ts`（修改）：新增 `writeSystemClipboard()`，与既有 `readSystemClipboard()` 对称。
  - `src/tui/sidebar.ts`（修改）：新增 `manageAltScreen?: boolean` 选项支持共享 AltScreen。
  - `src/tui/process-inspector.ts`（修改）：新增 `manageAltScreen?: boolean` 选项支持共享 AltScreen。
  - `src/tui/renderers.ts`（修改）：新增 `renderScrollToEndIndicator()` 辅助，适配 AltScreen 布局预算，保留 `ViewportSpacer` 兼容导出。
  - `src/tui/status-bar.ts`（修改）：适配 AltScreen 下的底栏表现与提示一致性。
  - `src/tui/app.ts`（修改）：主屏切换为 `DshAltScreenTui` + `VStack` + `ScrollView` + `BottomDock`，接入 `StreamCoalescer`、主屏划词 Quote 优先级、副屏交接与干净退出（`preserveScreen: true`）。
  - `tests/tui/alt-screen-primitives.test.ts`（新增）：覆盖 `DshAltScreenTui`、`StreamCoalescer`、`writeSystemClipboard` 单测。
  - `tests/tui/process-inspector.test.ts`（修改）：补充 `manageAltScreen: false` 共享 AltScreen 断言。
  - `tests/tui/renderers.test.ts`（修改）：补充 `renderScrollToEndIndicator` 与 AltScreen 预算测试。
  - `tests/tui/ansi-flicker.test.ts`（修改）：从 Inline 零清屏断言升级为 AltScreen 零原位闪烁、固定底栏、上滚不抢视角、流式节流与副屏零闪回门禁。
  - `tests/tui/quote.test.ts`（修改）：补充主屏划词直达 Quote Mode、Sidebar 共享 AltScreen 与副屏打开期间 `dispose()` 干净退出用例。
  - `tests/e2e/dsh-cli-e2e.test.ts`（修改）：对齐 AltScreen 下的 E2E 屏幕与退出断言。
  - `AGENTS.md`、`CHANGELOG.md`、`docs/simple-wiki/code/INDEX.md`、`docs/simple-wiki/wiki/inline-tui-alternate-screen-coexistence.md`、`docs/simple-wiki/wiki/INDEX.md`（修改）：同步架构契约与知识库。

- **风险与未决**：
  - **风险 1（`pi-tui` 私有方法耦合）**：`TuiAltScreen.getActiveSelectionText` 在 `.d.ts` 中为 `private`，若未来升级 `@earendil-works/pi-tui` 改名可能失效。缓解：封装集中在 `DshAltScreenTui.readActiveSelectionText()` 单点，做运行时类型守卫，并在 `copySelection` 回调触发时同步缓存最近一次选区文本作为双保险；同时用单测锁定该行为。
  - **风险 2（`TuiAltScreen` 内部 `altScreenActive` 标志位）**：`DshAltScreenTui` 重写 `beforeTerminalStart` / `afterTerminalStop` 时，若完全跳过 `super`，会导致 `TuiAltScreen` 私有字段 `altScreenActive` 未正确维护（进而使 `doRender()` 早退）。缓解：在 `DshAltScreenTui` 中不能跳过 `super` 对状态字段的维护，改为通过拦截交接期间的终端 `write` 过滤器（仅屏蔽本次交接的 `\x1b[?1049h` / `\x1b[?1049l`）让 `super` 完整走完内部状态机！此方案在 Wave 1 单测中直接验证。
  - **风险 3（`MemoryTerminal` 与 `@xterm/headless` 测试适配）**：既有 `ansi-flicker.test.ts` 与 `dsh-cli-e2e.test.ts` 多处直接断言 `clear2J === 0`（含启动阶段）或 `tui.render(width)` 等于文档总行；切到 `TuiAltScreen` 后启动及首帧建立阶段（`beforeTerminalStart()` + 首个 `fullRedraw` `doRender()`）会执行初始化清屏，且 `tui.render(width)` 改为布局帧。缓解：在 Milestone-4 显式以「启动及首帧建立完成」为分界点重置计数，严格断言后续全运行期（含流式输出与副屏交接往返）`clear2J === 0`，不降低零闪烁验收标准。
  - **风险 4（流式节流与测试时序）**：40ms 合帧定时器可能让极速同步测试在 `turn.finished` 前读取未 flush 的中间态。缓解：`turn.finished`、工具/卡片屏障及 `renderNow()` 均立即同步 `flushNow()`，保证确定性。

- **里程碑方向**：
  - Wave 1（M1）：共享基础设施与契约（`DshAltScreenTui`、`StreamCoalescer`、`writeSystemClipboard` 及单测）
  - Wave 2（M2）：副屏（Sidebar & Process Inspector）共享 AltScreen 适配与双方独立测试
  - Wave 3（M3）：渲染层回底提示与 AltScreen 底栏布局预算适配
  - Wave 4（M4）：`DshTuiApp` 主屏切换汇合、主屏划词 Quote 联动与全量 TUI/E2E 门禁升级（含必跑 `check:integration`）
  - Wave 5（M5）：`AGENTS.md`、`CHANGELOG.md` 与 Simple Wiki 架构文档同步与全量双门禁收口

## Implement Plan

- **推进拓扑**：`Milestone-1 → Milestone-2 → Milestone-3 → Milestone-4 → Milestone-5`（严格串行检查点）。
  - 串行理由：本仓库所有测试直接从共享构建目录 `dist/` 加载，单工作区并行执行 `pnpm run build` 会导致产物相互覆盖并产生假绿；串行推进确保每个 Milestone 均为 100% 独立可验证的原子提交基线。
- **验证主题地图**：
  - `Milestone-1`：AltScreen 共享交接（零 `1049h/l` 与交接零 `2J`）、交接期 `process.on('exit')` 同步退屏兜底、`onBeforeRender` 钩子、选区提取、剪贴板写入（含命令/参数/stdin）与流式合帧节流原语的独立契约验证。
  - `Milestone-2`：`SidebarController` 与 `ProcessInspectorController` 在 `manageAltScreen: false` 下的零 `1049h`/`1049l`/零 `2J` 独立验证（双方均配专属测试）。
  - `Milestone-3`：滚动回底提示与 AltScreen 布局预算的渲染单测验证。
  - `Milestone-4`：`DshTuiApp` 主屏固定底栏、上滚不抢视角、零原位闪烁、流式节流+`renderNow()` 顺序完整、主屏划词直达 Quote Mode、剪贴板原生成功与 OSC 52 回退、副屏零闪回/零 `2J`、干净退出的端到端验证（含必跑 `mise run check:integration`）。
  - `Milestone-5`：仓库边界、文档一致性与全量双门禁（`mise run check` + `mise run check:integration`）收口验证。
- **验证与机械门禁约定（repo 事实）**：
  - 构建与静态门禁：`pnpm run check:static`（含 `tsc -p tsconfig.json`、`tsc -p tsconfig.test.json --noEmit`、`node scripts/check-boundaries.mjs`、`node scripts/check-changelog.mjs`）。
  - 单测运行器：`node --test <test-files>`（Node 原生 test runner，依赖 `dist/`，执行前须先 `pnpm run build`）。
  - 日常门禁：`mise run check`（等价 `pnpm check`）；集成与 E2E 必跑门禁：`mise run check:integration`（执行 `tests/smoke/` 与 `tests/e2e/dsh-cli-e2e.test.ts`，缺真实 `dsh` 二进制直接报错阻塞，禁止静默跳过）。
- **提交纪律**：每个 Milestone 必须在干净工作区（或独立 worktree）中执行构建、测试与原子提交，提交前以 `git status --porcelain=v1` 核对工作区仅包含本 Milestone `可动文件范围` 内的变更，验收通过后形成 1 次聚焦的 Conventional Commits 原子提交。

## Milestone-1

AltScreen 共享原语、剪贴板写入与流式合帧节流层

- 验证主题：不修改 `DshTuiApp`，独立验证 `DshAltScreenTui` 的副屏共享 AltScreen 交接（零 `1049h`/`1049l` 闪回、交接恢复零 `2J`、`altScreenActive` 维持）、交接期 `process.on('exit')` 同步退屏恢复、`onBeforeRender` 在 `renderNow()` 前同步触发、活跃选区文本读取、`forceExitAltScreen` 完整退屏（含 `1004l`）、`writeSystemClipboard` 命令/参数/stdin 与失败回退，以及 `StreamCoalescer` 的 40ms 合帧与状态屏障即时 flush。
- 核验基线：运行 `pnpm run build && pnpm run typecheck && node --test tests/tui/alt-screen-primitives.test.ts`；退出码 0 且 `# fail 0`。
- 依赖：无
- 可动文件范围：`src/tui/alt-screen-tui.ts`, `src/tui/stream-coalescer.ts`, `src/tui/clipboard.ts`, `tests/tui/alt-screen-primitives.test.ts`
- 来源：Solution、User Stories 2-4、Decisions、Draft 关键契约 1-3

### Task-1

新增 `DshAltScreenTui` 封装、共享 AltScreen 交接原语与同步退出兜底（来源：Story 3、Story 4、Draft 关键契约 1、风险 1-2）

- 验收标准：
  - `DshAltScreenTui` 继承 `TuiAltScreen`，接收 `onBeforeRender?: () => void`，提供 `suspendForSubscreen()`、`resumeFromSubscreen()`、`forceExitAltScreen()`、`readActiveSelectionText()`。
  - `renderNow(force?)` 进入布局前同步调用 `onBeforeRender?.()`（`doRender()` 内不调用，避免 16ms 渲染循环透支 40ms 流式合帧窗）。
  - `suspendForSubscreen()` 与 `resumeFromSubscreen()` 完整执行父类状态机（保证恢复后 `doRender()` 正常绘制），通过交接期写入过滤剥离 `\x1b[?1049l`、`\x1b[?1049h` 以及恢复初始化和恢复后首帧 `fullRedraw` 的 `\x1b[2J`（因 DEC 2026 同步帧会逐行 `\x1b[r;1H\x1b[2K` 覆写全部 `height` 行），交接往返零闪回且零 `2J`。
  - `suspendForSubscreen()` 后立即注册 `process.on('exit', subscreenExitHandler)`，触发时调用 `terminal.restoreOnExit(before, after)`（经 `fs.writeSync` 同步落盘，完整关闭 `2004l`、`1004l`、鼠标追踪、Kitty/modifyOtherKeys 键盘协议、恢复 autowrap、退出 `1049l` 并显示光标；终端未实现 `restoreOnExit` 时回退写完整序列至 `terminal.write`）；`resumeFromSubscreen()` 与 `forceExitAltScreen()` 均摘除该监听。
  - 正常 `stop({ preserveScreen: true })` 与 `forceExitAltScreen()` 均干净退出 AltScreen 且不向主屏输出历史文档文本。
  - `readActiveSelectionText()` 在存在活跃选区时返回纯文本（已剥离 ANSI），无选区或内部方法不可用时安全返回 `null`，不抛出异常。
- 可动文件范围：`src/tui/alt-screen-tui.ts`, `tests/tui/alt-screen-primitives.test.ts`
- 依赖：无
- 固有风险：若直接跳过 `super.beforeTerminalStart()` / `super.afterTerminalStop()`，会导致 `TuiAltScreen` 私有标志 `altScreenActive` 失步；若 `subscreenExitHandler` 绕开 `terminal.restoreOnExit()`，副屏态直接 `process.exit()` 会遗留 `2004l`/Kitty 键盘协议或在异步 stdout 下丢失退屏序列。

- [ ] 编写 `DshAltScreenTui` 单测（覆盖 `suspendForSubscreen`/`resumeFromSubscreen` 零 `1049l`/`1049h`/零 `2J` 且恢复后正常绘制、交接态 `restoreOnExit` 调用与**真实 Node 子进程直接 `process.exit(0)` 捕获 stdout 同步落盘验证完整清理序列**、`onBeforeRender` 仅随 `renderNow()` 触发而不随 `doRender()` 触发、`readActiveSelectionText` 有/无选区、`forceExitAltScreen` 完整清理序列）并先确认红灯。
- [ ] 实现 `src/tui/alt-screen-tui.ts`，使单测转绿。
- [ ] 运行 `pnpm run build && pnpm run typecheck && node --test tests/tui/alt-screen-primitives.test.ts`。

### Task-2

新增 `writeSystemClipboard` 与 `StreamCoalescer`（来源：Story 2、Story 3、Draft 关键契约 2-3、风险 4）

- 验收标准：
  - `src/tui/clipboard.ts` 导出 `writeSystemClipboard(text: string, execImpl?: ClipboardExecFn): boolean`，支持 macOS (`pbcopy`) 与 Linux (`wl-copy`/`xclip -selection clipboard`/`xsel --clipboard --input`) 按序尝试并将 `text` 传入 stdin；空文本返回 `false`，命令失败/超时不抛异常并返回 `false`。
  - `src/tui/stream-coalescer.ts` 导出 `StreamCoalescer`，默认 `40ms` 合并连续非空 `push(delta)` 为单次 `onFlush(combined)`；`flushNow()` 立即同步清空并投递缓冲（取消待触发 timer）；`clear()` 与 `dispose()` 清理 timer 并丢弃未投递内容，保证进程退出不挂起（timer `.unref?.()`）。
- 可动文件范围：`src/tui/clipboard.ts`, `src/tui/stream-coalescer.ts`, `tests/tui/alt-screen-primitives.test.ts`
- 依赖：无
- 固有风险：未 `.unref()` 的定时器会导致测试或 CLI 退出挂起；空字符串 delta 触发无效 flush 会引入多余渲染帧，须过滤空 delta。

- [ ] 在 `tests/tui/alt-screen-primitives.test.ts` 中补充 `StreamCoalescer`（合并、屏障即时 flush、clear/dispose 防泄漏）与 `writeSystemClipboard`（注入 `execImpl` 断言平台命令、参数、stdin 文本、成功/回退顺序与空输入）单测，先确认红灯。
- [ ] 实现 `src/tui/stream-coalescer.ts` 与 `src/tui/clipboard.ts` 新增导出，使单测转绿。
- [ ] 运行核验基线并完成 Milestone-1 原子提交。

> [!IMPORTANT]
> Milestone-1 闸门：按上方验证主题与基线核验；同 Wave 内所有 Milestone 通过后解锁下游依赖节点。

## Milestone-2

副屏控制器（Sidebar / Process Inspector）共享 AltScreen 协议适配

- 验证主题：`SidebarController` 与 `ProcessInspectorController` 在 `manageAltScreen: false` 模式下均不输出 `\x1b[?1049h`、`\x1b[?1049l` 与 `\x1b[2J`，通过 DEC 2026 同步帧逐行 `\x1b[r;1H\x1b[2K` 覆写全部视口行并完整维护自身鼠标追踪、光标显隐与退出清理；默认 `manageAltScreen: true` 时既有独立行为与单测零回归。
- 核验基线：运行 `pnpm run build && pnpm run typecheck && node --test tests/tui/process-inspector.test.ts tests/tui/quote.test.ts`；退出码 0 且 `# fail 0`。
- 依赖：Milestone-1
- 可动文件范围：`src/tui/sidebar.ts`, `src/tui/process-inspector.ts`, `tests/tui/process-inspector.test.ts`, `tests/tui/quote.test.ts`
- 来源：Solution、User Story 4、Draft 关键契约 4

### Task-1

为 `SidebarController` 与 `ProcessInspectorController` 增加 `manageAltScreen` 选项并补齐双方测试（来源：Story 4、Draft 关键契约 4）

- 验收标准：
  - `SidebarControllerOptions` 与 `ProcessInspectorOptions` 新增可选 `manageAltScreen?: boolean`（默认 `true`）。
  - `manageAltScreen === false` 时，`open()` 不输出 `\x1b[?1049h` 且不输出 `\x1b[2J`，直接由自身 DEC 2026 同步渲染逐行 `\x1b[r;1H\x1b[2K` 覆写全屏全部 `rows` 行并开启自身鼠标/隐藏光标；`close()` 与 `dispose()` 不输出 `\x1b[?1049l`，仅关闭自身鼠标、恢复光标并解绑监听。
  - `manageAltScreen === true`（默认）时与原有行为完全一致，不破坏既有单测。
- 可动文件范围：`src/tui/sidebar.ts`, `src/tui/process-inspector.ts`, `tests/tui/process-inspector.test.ts`, `tests/tui/quote.test.ts`
- 依赖：Milestone-1
- 固有风险：关闭副屏时若漏关 SGR 鼠标追踪或漏掉 DEC 2026 闭合序列，会导致交还主屏后鼠标事件错乱或终端锁屏；`open()` 若少画尾部空行会残留主屏旧字符，必须保证每帧覆写完整 `rows` 行。

- [ ] 在 `tests/tui/process-inspector.test.ts` 与 `tests/tui/quote.test.ts` 中分别为 `ProcessInspectorController` 与 `SidebarController` 新增 `manageAltScreen: false` 用例（断言 `open()`/`close()`/`dispose()` 输出不含 `1049h`/`1049l`/`2J`、DEC 2026 成对、完整覆写 `rows` 行、鼠标与光标正确清理），先确认红灯。
- [ ] 更新 `src/tui/sidebar.ts` 与 `src/tui/process-inspector.ts` 实现 `manageAltScreen` 分支，使双方单测转绿。
- [ ] 运行核验基线并完成 Milestone-2 原子提交。

> [!IMPORTANT]
> Milestone-2 闸门：按上方验证主题与基线核验；同 Wave 内所有 Milestone 通过后解锁下游依赖节点。

## Milestone-3

渲染层回底提示与 AltScreen 底栏布局适配

- 验证主题：提供独立可测的滚动区回底提示渲染辅助，确保 `StatusBar` 与 `computeMutableBandBudget` 在 AltScreen `VStack` 布局（含矮屏/窄屏与卡片态）下保持高度预算不溢出、宽度零超界，且既有导出向后兼容。
- 核验基线：运行 `pnpm run build && pnpm run typecheck && node --test tests/tui/renderers.test.ts`；退出码 0 且 `# fail 0`。
- 依赖：Milestone-2
- 可动文件范围：`src/tui/renderers.ts`, `src/tui/status-bar.ts`, `tests/tui/renderers.test.ts`
- 来源：Solution、User Stories 1-2、User Story 5、Draft 文件归属

### Task-1

新增回底提示渲染辅助并校验 AltScreen 高度预算边界（来源：Story 2、Story 5、Draft 文件归属）

- 验收标准：
  - `src/tui/renderers.ts` 导出 `renderScrollToEndIndicator(): string`（返回克制的纯中文/ASCII 回底标签，如 `↓ 回到最新`，供 `TuiAltScreen` 的 `scrollToEndIndicator` 使用，且不依赖硬编码深色背景以兼容浅色/深色终端）。
  - 保留 `ViewportSpacer` 导出与单测向后兼容（避免外部引用与既有单测破坏）。
  - 确认 `computeMutableBandBudget` 在 `rows = 2..40` 任意高度下预留至少 1 行给上方 `ScrollView`（即 `totalMutableRows <= Math.max(1, rows - 1)`，极矮 `rows <= 6` 时不崩溃），且 `StatusBar` 全部宽度矩阵零超宽。
- 可动文件范围：`src/tui/renderers.ts`, `src/tui/status-bar.ts`, `tests/tui/renderers.test.ts`
- 依赖：Milestone-2
- 固有风险：硬编码深色背景色块会在浅色终端破坏可读性；须沿用 `theme.ts` 语义色或反色高亮。

- [ ] 在 `tests/tui/renderers.test.ts` 中补充 `renderScrollToEndIndicator()`（可读文本、无硬编码深色背景）与 AltScreen `ScrollView` 最小 1 行留白预算断言，先确认红灯。
- [ ] 在 `src/tui/renderers.ts`（及按需 `src/tui/status-bar.ts`）补齐实现，使单测转绿。
- [ ] 运行核验基线并完成 Milestone-3 原子提交。

> [!IMPORTANT]
> Milestone-3 闸门：按上方验证主题与基线核验；同 Wave 内所有 Milestone 通过后解锁下游依赖节点。

## Milestone-4

主屏 `DshTuiApp` 切换 `TuiAltScreen` 汇合与全量回归门禁升级

- 验证主题：`DshTuiApp` 完成 `TuiMainScreen` → `DshAltScreenTui` + `VStack` + `ScrollView` + `BottomDock` 切换；上滚查看历史时底栏物理固定在视口末行且后台流式输出不抢视角；静态/浪花帧上方滚动区零重绘、运行期（含副屏交接往返）`clear2J === 0`、DEC 2026 严格成对；`StreamCoalescer` 与 `renderNow()`/状态屏障无丢字乱序；主屏划词直达 `Ctrl+L` Quote Mode 且 `copySelection` 原生成功与 OSC 52 回退均受测；任意路径退出干净且不回写主屏；E2E 生产链通过 `mise run check:integration`。
- 核验基线：运行 `pnpm run check:static && node --test tests/tui/ansi-flicker.test.ts tests/tui/quote.test.ts tests/tui/alt-screen-primitives.test.ts && mise run check:integration`；退出码 0 且 `# fail 0`（缺真实 `dsh` 二进制时显式阻塞，禁止跳过）。
- 依赖：Milestone-3
- 可动文件范围：`src/tui/app.ts`, `tests/tui/ansi-flicker.test.ts`, `tests/tui/quote.test.ts`, `tests/e2e/dsh-cli-e2e.test.ts`
- 来源：Problem Statement、Solution、User Stories 1-5、Constraints、Draft 关键契约 1-6

### Task-1

主屏切换为 `DshAltScreenTui` 布局并接入流式合帧节流与干净退出（来源：Story 1、Story 2、Story 5、Decisions）

- 验收标准：
  - `DshTuiApp` 改用 `DshAltScreenTui`（`mouse: true`、`wheelScrollLines: 'auto'`、`copyOnSelect: true`、`copySelection` 优先 `writeSystemClipboard` 失败回退写入 Base64 OSC 52、`scrollToEndIndicator: renderScrollToEndIndicator`、`onBeforeRender: () => this.streamCoalescer.flushNow()`）。
  - 根布局改为 `VStack`：第一个 `StackEntry` 为 `{ component: new ScrollView(this.transcript, { follow: 'end', primary: true, scrollbar: 'auto' }), grow: 1, shrink: 1, minSize: 1 }`，第二个 `StackEntry` 为 `{ component: bottomDock, grow: 0, shrink: 0 }`（承载 `toolBox`、`cardSlot`、`editor`、`statusBar`）。
  - 助手 `text.delta` 仅推入 `StreamCoalescer(40ms)`（**不直接调用 `scheduleRender()`**），统一由 `StreamCoalescer.onFlush` 写入活跃 `Markdown` 块并触发单次 `scheduleRender()`，确保真正按 ~25fps 合帧而不被 16ms `TuiBase` 刷新周期提前透支。
  - **统一顺序屏障（取代零散事件黑名单）**：所有非 `assistant-delta` 的主屏写入统一收口至前置屏障 `flushPendingAssistantStream()`（调用 `streamCoalescer.flushNow()`）——包括 `dispatchMainOp` 全部非 `assistant-delta` 分支（`process`、`close-assistant`、`user`、`notice`、`error`、`divider`、`card`）、`finishAssistantSegment()`（覆盖 `requestCancelTurn()` 与 `dispatchTurn()` 失败等本地终结回退）、所有命令直接写入 transcript 的路径（`/mode`、`/compact`、`/status`、`/context`、`/mcp`、RPC 失败提示）、进入副屏以及 `onBeforeRender`（`renderNow()`）；彻底杜绝过程块或运行中命令越过未 flush 正文、或取消后延迟 delta 重建 Markdown 块污染下一轮。
  - `/clear` 重置 `transcript` 后同步调用 `scrollView.scrollToEnd()` 与 `tui.resetTextSelection()`。
  - `dispose()` 正常退出时调用 `this.tui.stop({ preserveScreen: true })`（不向主屏倾倒对话文本）；副屏激活期间 `dispose()` 须先释放副屏再调用 `this.tui.forceExitAltScreen()` 完整退出 AltScreen。
- 可动文件范围：`src/tui/app.ts`
- 依赖：Milestone-3
- 固有风险：若副屏打开期间 `dispose()` 忘记调用 `forceExitAltScreen()`，终端会卡死在 Alternate Screen；若 `onBeforeRender` 未绑定 `flushNow()`，测试或屏障前直接 `renderNow()` 会读到未刷出的流式缺字。

- [ ] 改造 `src/tui/app.ts` 构造函数、根布局、流式节流、`/clear`、`copySelection` 回调与 `dispose()` 链路。
- [ ] 接入 `suspendForSubscreen()` / `resumeFromSubscreen()` 与 `SidebarController`/`ProcessInspectorController`（`manageAltScreen: false`）。

### Task-2

打通主屏划词 → `Ctrl+L` Quote Mode 优先级与剪贴板回退验证（来源：Story 3、Draft 关键契约 2、5）

- 验收标准：
  - `enterOrRefreshQuoteMode()` 优先调用 `this.tui.readActiveSelectionText()`；若返回非空文本，则直接以 `source: 'session'` 进入 Quote Mode 并调用 `this.tui.resetTextSelection()` 清空主屏选区（避免重复触发误复用）。
  - 若主屏无活跃选区，则无损回退至既有 `readClipboard()` + `classifyQuoteCapture()` 与 `Ctrl+P/N` 历史段落拾取流程。
  - `copySelection` 回调在原生剪贴板写入成功时返回 `true` 且不发 OSC 52；原生写入返回 `false` 时写入正确 Base64 编码的 `\x1b]52;c;...\x07` 并返回 `true`。
- 可动文件范围：`src/tui/app.ts`, `tests/tui/quote.test.ts`
- 依赖：Task-1
- 固有风险：划词后若 `copyOnSelect` 同时写入了系统剪贴板，需确保主屏活跃选区优先消费且不会因 `lastQuotedClipboard` 误判把用户刚划的新选区判空。

- [ ] 在 `tests/tui/quote.test.ts` 中新增用例：主屏拖选文本后按 `Ctrl+L` 直接进入 Quote Mode 带入选区文本；`copySelection` 原生成功与 OSC 52 回退输出验证；Sidebar 打开/关闭无 `1049l`/`1049h`/`2J` 闪回；Sidebar 激活期间 `dispose()` 发出 `1049l` 干净退屏。
- [ ] 在 `src/tui/app.ts` 接入选区优先取词并跑通 `tests/tui/quote.test.ts`。

### Task-3

升级 `ansi-flicker.test.ts` 与 `dsh-cli-e2e.test.ts` 为 AltScreen 零闪烁与固定底栏门禁（来源：Story 1-5、Constraints、风险 3）

- 验收标准：
  - `tests/tui/ansi-flicker.test.ts` 覆盖并严格断言：
    1. 首次 `start()` 建立首帧后重置计数，长对话流式输出 + 浪花 80ms 跳帧期间，运行期 `clear2J === 0`、DEC 2026 begin/end 严格配对、且仅浪花跳帧时上方滚动区屏幕行零写入；
    2. 顺序与节流精确门禁：
       - 覆盖 `assistant delta A → thinking T → assistant delta B` 交错序列（`A` 未满 40ms 即到达 `T` 与 `B`），断言 transcript 严格按 `A → 过程块 P → B` 落盘，零乱序；
       - 覆盖本地终结回退（`requestCancelTurn()` 取消与 `dispatchTurn()` 失败）与运行中命令（`/status`、`/mode` 提示）在缓冲未满 40ms 时触发，断言早前正文先落盘、后置提示不越序、且终结后无迟到 delta 重建 Markdown 块；
       - 覆盖连续多周期流式节流（如 120ms 窗口内每 5ms 推送 1 个助手 delta，或使用可控时钟），断言首次 flush 不早于 `40ms` 且总 flush 次数符合 ~40ms 节奏（显著区别于 16ms 刷新），不被 16ms 渲染循环提前透支；
    3. 超过一屏后向上滚动（`scrollBy(-10)`），验证 bottom dock（输入框与 2 行状态栏）物理固定在视口最底部，且后台继续流式输出时 `scrollView.scrollTop` 不被拉回底部，同时出现回底提示；
    4. 副屏（`Shift+→` Sidebar / `Ctrl+T` Process Inspector）往返不产生 `1049l`/`1049h` 闪回且 `clear2J === 0`；
    5. `dispose()` 退出 AltScreen（含 `1049l`）且不向主屏倾倒对话文本；
    6. 保留矮屏（`80x12`/`80x7`/`80x6`）、审批/问卷卡片、overlay、Follow-up 队列、Kitty key release 过滤等全部既有状态机回归测试。
  - `tests/e2e/dsh-cli-e2e.test.ts` 同步更新对 AltScreen 初始化清屏与运行期零清屏/退出干净的断言，并通过 `mise run check:integration` 实测。
- 可动文件范围：`tests/tui/ansi-flicker.test.ts`, `tests/e2e/dsh-cli-e2e.test.ts`
- 依赖：Task-1, Task-2
- 固有风险：切 AltScreen 后绝不可通过放宽断言掩盖真实闪烁；必须在首帧建立后重置 `clear2J` 计数器并严格验证后续全运行期（含副屏往返）`clear2J === 0`。

- [ ] 更新 `tests/tui/ansi-flicker.test.ts` 与 `tests/e2e/dsh-cli-e2e.test.ts`。
- [ ] 运行核验基线（含必跑 `mise run check:integration`）确认全绿，并完成 Milestone-4 原子提交。

> [!IMPORTANT]
> Milestone-4 闸门：按上方验证主题与基线核验；同 Wave 内所有 Milestone 通过后解锁下游依赖节点。

## Milestone-5

架构规则、Changelog 与 Simple Wiki 知识同步

- 验证主题：`AGENTS.md`、`CHANGELOG.md` 与 `docs/simple-wiki/` 与新的 `TuiAltScreen` 独立滚动区架构完全一致，且全量双门禁（`mise run check` 与 `mise run check:integration`）绿灯通过。
- 核验基线：运行 `mise run check && mise run check:integration`；退出码 0 且全量测试 `# fail 0`。
- 依赖：Milestone-4
- 可动文件范围：`AGENTS.md`, `CHANGELOG.md`, `docs/simple-wiki/code/INDEX.md`, `docs/simple-wiki/wiki/inline-tui-alternate-screen-coexistence.md`, `docs/simple-wiki/wiki/INDEX.md`
- 来源：Constraints（架构文档与规则同步）

### Task-1

同步更新架构契约、Changelog 与知识库并跑全量双门禁（来源：Constraints）

- 验收标准：
  - `AGENTS.md` 更新 `src/tui/` 边界说明为 `TuiAltScreen` 独立滚动区与运行期零清屏门禁（`dst setting` 保持 Inline）。
  - `CHANGELOG.md` `## [Unreleased]` 补充本次 `TuiAltScreen` 独立滚动区、固定底栏、流式合帧节流与主屏划词 Quote 联动记录（中文、无 Emoji，通过 `scripts/check-changelog.mjs`）。
  - `docs/simple-wiki/code/INDEX.md`、`docs/simple-wiki/wiki/inline-tui-alternate-screen-coexistence.md`、`docs/simple-wiki/wiki/INDEX.md` 同步反映已取代的 Inline 主屏前提与新 AltScreen 协同架构。
- 可动文件范围：`AGENTS.md`, `CHANGELOG.md`, `docs/simple-wiki/code/INDEX.md`, `docs/simple-wiki/wiki/inline-tui-alternate-screen-coexistence.md`, `docs/simple-wiki/wiki/INDEX.md`
- 依赖：Milestone-4
- 固有风险：`CHANGELOG.md` 中若出现 Emoji 或图形符号会被 `check-changelog.mjs` 拦截；`raw/` 源材料目录不可修改。

- [ ] 更新 `AGENTS.md`、`CHANGELOG.md` 与 `docs/simple-wiki/` 对应条目（不改动 `raw/`）。
- [ ] 运行 `mise run check && mise run check:integration` 确认静态检查、边界检查、Changelog 检查、全量单测与真实 E2E 集成测试通过。
- [ ] 完成 Milestone-5 原子提交。

> [!IMPORTANT]
> Milestone-5 闸门：按上方验证主题与基线核验；全量 Wave 收口完成。
