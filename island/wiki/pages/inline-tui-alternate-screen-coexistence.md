---
title: 主屏 TuiAltScreen 独立滚动区与共享 Alternate Screen 协同
type: decision
created: 2026-12-23
updated: 2026-12-30
sources: [raw/2026-12-23-tui-quote-review-plan.md]
topic: TUI 架构
tags: [tui, tui-alt-screen, scroll-view, alternate-screen, quote, stream-coalescer]
status: current
context: 3
---

# 主屏 TuiAltScreen 独立滚动区与共享 Alternate Screen 协同

> 2026-12-24 架构更新：本页原决策前提（主屏保持 `TuiMainScreen` Inline Normal Buffer、长文批注必须切入独立 Alternate Screen 分栏）已被取代。当前 `dsc` 主对话屏运行于 `TuiAltScreen` 之上，副屏与主屏共享同一 Alternate Screen；仅独立子命令 `dsc setting` 与首次启动引导继续使用 Inline Normal Buffer。`raw/` 原始材料保持原样不改。

## 为什么放弃 Inline 主屏前提

1. **Inline 下底栏无法物理固定**：`TuiMainScreen` 与终端共享 Normal Buffer 及 scrollback，对话正文与底部交互区（活动浪花、卡片、输入框、状态栏）在同一条终端文本流中。内容超过一屏后向上滚动查看历史时，底栏必然随文本流移出视口；`ViewportSpacer`（已移除）高水位或 DECSTBM 硬件滚动区都无法改变这一物理约束。
2. **Inline 下终端原生拖选 CLI 读不到选区**：终端模拟器的鼠标拖选属于模拟器内部行为，CLI 拿不到选区文本，导致主屏划词 Quote 必须先切副屏重新找位置拖选。

## 当前已采纳架构

### 1. 独立滚动区 + 物理固定底栏（`DshAltScreenTui` + `VStack` + `ScrollView`）

- 主屏实例为 `DshAltScreenTui`（继承 `@earendil-works/pi-tui` `TuiAltScreen`，定义于 `src/tui/alt-screen-tui.ts`），配置 `mouse: true`、`copyOnSelect: true`、`wheelScrollLines: 'auto'` 与 `scrollToEndIndicator`。
- 布局根为 `VStack`（`src/tui/app.ts`）：
  - 上方 `ScrollView(transcript, { follow: 'end', primary: true, scrollbar: 'auto' })`，`grow: 1, shrink: 1, minSize: 1`，占据剩余全部高度；用户向上滚动即自动暂停跟底，底部显示轻量回底提示（`renderScrollToEndIndicator()`），后台流式输出不改动当前 `scrollTop`。
  - 下方 `bottomDock`（`LiveActivityBar` 活动浪花 + `InlineCardSlot` 审批/问卷卡片 + `HintBar` 提示行 + `DshEditor` 输入框（内联引用占位）+ `StatusBar` 固定两层状态栏，窄屏或卡片态降级一行），`grow: 0, shrink: 0`，物理钉在视口末行，任何滚动与上滚阅读都不影响底栏位置；抽屉打开且非 full-window 时底栏经右侧 inset 只占主视图列宽。
- 退出 `dsc` 使用 `tui.stop({ preserveScreen: true })` 直接离开 Alternate Screen（`\x1b[?1049l`），保持原 shell 画面干净，不把对话文本倾倒回主屏 scrollback。

### 2. 40ms 流式合帧节流与统一顺序屏障

- `StreamCoalescer`（`src/tui/stream-coalescer.ts`）默认窗口 `40ms`（约 25fps），合并窗口内 `assistant-delta` 为单次写入，定时器 `unref()` 不阻塞进程退出。
- **统一顺序屏障优于事件黑名单**：在 `DshTuiApp` 中，所有非 `assistant-delta` 的主屏/transcript 写入（`dispatchMainOp` 过程/卡片/通知、`transcript.append*`、回合结束 `finishAssistantSegment`、本地取消或发送失败回退、断连、运行中斜杠命令、进入副屏）以及 `DshAltScreenTui.onBeforeRender`（挂在 `renderNow()` 前，不在 16ms `doRender` 循环内）一律先同步 `streamCoalescer.flushNow()`，保证先后顺序与零丢字。

### 3. 主屏划词复制与 `Ctrl+L` 内联引用直达

- 鼠标拖选由 `TuiAltScreen` 原生处理（字符/双击选词/三击选行/边缘自动滚动），松手通过 `copySelection` 回调调用 `writeSystemClipboard()`（macOS `pbcopy`，Linux `wl-copy` -> `xclip` -> `xsel`），失败时回退 OSC 52（`\x1b]52;c;...\x07`）。
- 按 `Ctrl+L`（含 Kitty `Cmd+L`）调用 `insertQuoteFromSource()`：优先读取 `tui.readActiveSelectionText()`（内部对 `.d.ts` 标为 `private` 的 `getActiveSelectionText` 做单点运行时守卫读取），非空则作为 `source: 'session'` 直接把 `[quote-N]` 占位块追加到输入框末尾、把光标定位到评论行并清除选区防误复用；为空时回退系统剪贴板 `readSystemClipboard()`（与 `lastQuotedClipboard` 去重）；无可用文本时仅显示临时提示。`Ctrl+P`/`Ctrl+N` 经 `insertQuoteFromHistorySnippet()` 直接拾取/切换历史助手段落，不再有独立 Quote Mode 与包裹框。
- 引用统一在输入框内联完成，不再经侧栏查看或批量发送（2026-12-30 起 `Quotes` tab 与 `QuoteStore` 归档）；编号每轮从 1 开始、同轮插话经 `activeTurnQuoteIndexes` 顺延避让并在下一轮重置，历史召回按轮映射恢复。原文与来源行在对话流中按 `Ctrl+O` 展开，`TranscriptContainer.findQuoteLine()` 在创建引用时记录 `sourceLine` 并随 `[quote-map]` 发送。侧栏抽屉经 `Shift+→` 打开：`DrawerController` + `SidebarPanel`（终端原生默认底色、顶部 nav rail `Process <count>` 与品牌蓝激活轨道线、中性混合聚焦行高亮，`src/tui/sidebar.ts`），通过 `tui.showOverlay(..., { anchor: 'right-center', nonCapturing: true })` 合成在主视图之上，满高覆盖右侧一列并延伸到终端底行，不 suspend 主屏、不挤压 layout root；主视图 `StatusBar`/`HintBar` 通过 `getRightInset` 只占左侧主列。`f` 切 full-window（`top-left` + `100%` + margin 0）。触发键判定 `isQuoteTriggerKey()`、Caps Lock Ctrl 归一 `normalizeCapsLockedCtrl()` 与 `!` Shell 草稿拦截 `isShellCommandDraft()` 位于 `src/tui/input-parser.ts`（旧 `quote-review.ts`、`QuoteReviewController` 与独立 `ProcessInspectorController` 均已删除）。

### 4. 抽屉为 overlay，仅 `/about` 副屏共享同一 Alternate Screen

- Sidebar 抽屉已不再自持终端或 suspend 主屏：`DrawerController` 通过 pi-tui overlay 合成（`nonCapturing: true` + 显式 `handle.focus()`），不写 `1049h`/`1049l`/`2J`，打开期间主视图继续流式渲染；审批/问卷卡与选择器浮层按 overlay 栈叠在抽屉之上，关闭后焦点经动态目标回到抽屉或编辑器。
- `/about` 关于屏仍由 `AboutScreenController`（`manageAltScreen: false`）经 `DshAltScreenTui.suspendForSubscreen()` / `resumeFromSubscreen()` 交接同一 Alternate Screen，期间冻结活跃 `Markdown` 并把主屏新增块写入 `deferredMainOps`（`freezeActiveAssistantForOverlay` 仅服务该路径）。
- 主屏交接由 `DshAltScreenTui` 收口：
  - `suspendForSubscreen()`：在 `terminal.write` 临时过滤器下执行父类 `stop({ preserveScreen: true })`（剥离 `1049l`/`1049h` 但保留父类内部状态机完整执行），随后注册同步 `process.on('exit', subscreenExitHandler)`。
  - `resumeFromSubscreen()`：先摘除 `exit` 兜底，再在过滤器下执行 `super.start()` + `renderNow()`（连同恢复首帧的 `\x1b[2J` 一并剥离，因为 `TuiAltScreen.doRender()` 已在 DEC 2026 帧内逐行覆写全部 `height` 行）。
  - `process.on('exit')` 兜底与 `forceExitAltScreen()`：触发时优先调用 `terminal.restoreOnExit(before, after)`（内部经 `fs.writeSync` 同步落盘），无该方法时回退写完整重置序列，覆盖 `2026l`、鼠标追踪 `1000/1002/1003/1006l`、`1004l`、`7h`、`25h`、`2004l`、Kitty `<u`、modifyOtherKeys `>4;0m` 与 `1049l`。防止副屏打开期间 `process.exit()` 或异常退出残留终端模式。
- `/about` 副屏期间后台流式沿用「冻结活跃 `Markdown` 块 + `deferredMainOps` 延迟重放」机制；退出副屏先重放队列、应用预算并恢复焦点，再 `resumeFromSubscreen()`。抽屉打开时不做冻结/延迟，事件直接走现有渲染管线。

## 机械门禁不变量（由 `tests/tui/ansi-flicker.test.ts` 等锁定）

- 启动期（含首次进入 AltScreen 与首帧建立，采用 EL2 逐行擦写）与运行期全程 `clear2J = 0`、`clear3J = 0`。
- 所有渲染帧 `\x1b[?2026h` / `\x1b[?2026l` 严格成对闭合；无新信息或仅浪花 80ms 跳帧时上方 `ScrollView` 可见行零重写。
- 长文上滚后 `bottomDock` 仍在视口末行，后台流式输出不改变用户 `scrollTop`。
- 主屏 <-> 抽屉 / full-window zoom 往返（含 reflow 与 zoom 的 hide+reshow）输出 `1049h = 0`、`1049l = 0`、`2J = 0` 且 DEC 2026 成对、zoom 切换单帧；`/about` 副屏共享 AltScreen 往返同样零 `1049h/1049l/2J`；打开中直接 `dispose()` 退出包含 `1049l` 且不向主屏倾倒对话。
- 边界门禁 `scripts/check-boundaries.mjs` 不变：`src/tui/` 严禁引用 `@deepseek-ai/*`。
- `dsc setting`（`src/tui/setting-app.ts`）与首次启动引导（`src/tui/onboarding.ts`）仍是 `TuiMainScreen` Inline，适用各自的轻量配置页约束。

## 历史背景（2026-12-23 原决策存档）

早期基于 [TUI 引用评论（Quote Split Review）Plan](../raw/2026-12-23-tui-quote-review-plan.md) 的双态协同决策为「主屏纯正 Inline + `Ctrl+L` 切入独立 Alternate Screen 响应式分栏批注工作台（左右 62%/38% 或上下 58%/42%），输入框顶边渲染 `Quote +N` 徽标」。该方案解决了「在 Inline scrollback 中无法原位插框与跨栏拖选」的问题，但主屏 Inline 前提与独立副屏 `1049h`/`1049l` 切换在固定底栏、主屏划词与零闪回目标下不再成立，已由上文架构取代。DEC 2026 序列、Kitty 按键拦截与异常 `dispose()` 清理顺序等终端协议细节仍可参考 [Alternate Screen 切换与终端协议避坑](alternate-screen-terminal-pitfalls.md)（其中涉及 `TuiMainScreen` 主屏与独立副屏切换的描述属旧 Inline 时期背景）。
