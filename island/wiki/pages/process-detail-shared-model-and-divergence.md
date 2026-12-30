---
title: 过程详单并入抽屉双模式决策
type: decision
created: 2026-12-25
updated: 2026-12-30
sources: [raw/2026-12-25-process-detail-shared-model-decision.md]
topic: TUI 架构
tags: [tui, process-inspector, sidebar, process-tree, shared-model, drawer, zoom, overlay]
status: current
context: 2
---

# 过程详单并入抽屉双模式决策

溯源：[过程详单双屏共享纯模型与保留 UX 分化决策记录](../raw/2026-12-25-process-detail-shared-model-decision.md)。原页记录的「两屏 7 组 UX 分化禁止统一」由 2026-12-28 Sidebar 抽屉化设计（草案 revision 7）撤销：`Ctrl+T` 与 `ProcessInspectorController` 已删除，过程详单并入 `SidebarPanel` 的 drawer / zoom 两个尺寸模式；2026-12-30 起 Quotes tab 归档，抽屉只保留 `Process` 单页。`raw/` 原始材料保持原样。相关阅读：[Codex 风格过程折叠、历史保真与连续相位浪花架构](tui-process-folding-and-continuous-wave.md)、[主屏 TuiAltScreen 独立滚动区与共享 Alternate Screen 协同](inline-tui-alternate-screen-coexistence.md)。

## 共享边界：只有无样式纯模型进 `process-tree-model.ts`

- `src/tui/process-tree-model.ts` 仍是过程详单「节点投影与文本规范化」的唯一事实源，导出严格限于 6 个符号：类型 `ProcessTreeNode`，以及 `buildProcessTreeNodes`、`processTreeNodeTitle`、`sanitizeProcessText`、`inlineProcessText`、`computeProcessViewportScroll`。`firstLine`/`formatDuration` 模块私有，不导出其他 helper。
- 模块不拼 ANSI、无实例状态、不 mutate 入参；只依赖 pi-tui 清洗函数、`activity-wave.ts` 的标题/工具活动提取与 type-only 类型。
- 明确不放进 `process-store.ts`（数据层不混入标题文案与视口滚动数学），也不抽带布尔开关矩阵的共享渲染函数。
- `computeProcessViewportScroll` 只返回 `{ scroll, maxScroll }`，不替调用方清 `revealFocus`：调用方写回 `scroll`/`maxScroll` 后自行设 `revealFocus = false`，且保持在焦点校正之后、截取渲染行之前调用。

## 同一 Panel 的 drawer / zoom 两个尺寸模式

- `src/tui/sidebar.ts` 提供 `SidebarPanel`（纯 Component：`render(width)` / `handleInput` / `handleMouse` / `invalidate`，外层 `Box` 铺主题底色，脏标记缓存）与持久的 `DrawerController`（`showOverlay` 管理、开合、焦点接线、zoom 切换与 resize reflow）。`DshTuiApp` 构造时创建一次，开合不重建实例。
- 抽屉挂载：`tui.showOverlay(panel, { anchor: 'right-center', width, nonCapturing: true })`，显式 `handle.focus()` 管理焦点。宽度公式：`cols < 72 → cols`；否则 `max(30, min(60, floor(cols × 0.3)))`。抽屉与 full-window 同为满高 `rows`（不再预留 `margin.bottom`），抽屉列一直延伸到终端底行；`f` 切 full-window：`top-left` + `width: '100%'` + `margin: 0`，覆盖状态栏。非 full-window 抽屉打开时，`DshTuiApp.currentDrawerInset()` 把抽屉列宽传给 `StatusBar`/`HintBar` 的 `getRightInset()`，主列底栏按 `w - inset` 排版并补齐到整宽，关闭或 full-window 时 inset 归 0；渲染缓存键包含 inset。因 pi-tui `OverlayHandle` 无选项更新接口，zoom 切换经 hide + 重新 `showOverlay` 完成，单帧内完成且保持焦点；resize 仅在抽屉模式下按新列宽 reflow，zoom 宽度 `100%` 自动跟随。
- 两种模式共享同一状态：`processFocusId`（失效时统一回退到末尾节点）、`processExpanded`（随抽屉跨开合保留，zoom/抽屉共用）、`processScroll`/`processRevealFocus`、`processNodes`。`Enter`/`Space`/`e`/`c` 均置 `revealFocus = true`；`PgUp`/`PgDn` 按 `max(1, bodyHeight - 1)` 步进；鼠标滚轮 ±3 行并清 `revealFocus`；`↑↓`/`jk` 移焦点并 re-reveal。
- 渲染差异收敛为同一 Panel 的尺寸模式：
  - drawer Process：紧凑速览（只对有节点的 turn 出带 `…` 截断的 Turn 头、节点无状态图标/字段标签、空 thinking/assistant 显示 `(empty)`、diff 截断），保留 `e`/`c` 全展/收。
  - zoom Process：沿用原全屏详单预算（`Process Inspector` 头与提示行、遍历全部 turns 含空 `steps` 的 `(no process nodes)`、字段标签 `status:`/`argumentsJson:`/`summary:`/`error:`/`diff:`、`(未记录)`/`(empty)` 占位、完整 Diff 不截断、子代理输出与工具状态）。
  - 键位统一：`f` 切换 zoom；`Esc`/`Shift+←` 关闭整个抽屉；`q` 与 `Ctrl+T` 均不再绑定；`[`/`]`/`1`/`2` 与左右方向不再用于切页；`Ctrl+C` 交回主屏语义（运行中取消本轮、空闲双击退出），不关闭抽屉。
- 输入路由：`DshTuiApp.handleKeyPriority`（`addInputListener`）先处理 `Shift+→`/`Shift+←`/Esc/Ctrl+C 等全局键，再交给聚焦组件。`Shift+→`：抽屉关闭则打开；已打开未聚焦则聚焦（先关闭选择器浮层）；已聚焦无操作。抽屉只打开 `Process` 单页，`SidebarPanel.open()` 每次重置过程焦点与滚动。Esc 链：选择器浮层（`activeOverlay`）→ 聚焦抽屉 → 其它浮层 → 补全/问卷编辑 → 审批/问卷卡 → 运行中取消；Quote Mode 已移除，Esc 保留内联引用草稿。审批卡到达时照常抢焦点；卡关闭后 `InlineCardSlot` 动态焦点目标把焦点还给打开中的抽屉，否则还编辑器。
- 性能硬约束：pi-tui 每帧对可见 overlay 调 `render(width)`。Panel 用脏标记缓存（键：宽度、高度、zoomed、focused；数据/滚动/焦点变化才重建），未变化时返回缓存行数组；流式期间由 app 末尾 `drawer.markDirty()` 显式失效。

## 视觉与主题

- 抽屉整体铺底色：Panel 内容包一层 pi-tui `Box`，`setBgFn` 调用 `paintDrawerBackground`，在内部每个 `\x1b[0m` 后重新注入背景码并补齐到宽度，保证行内 reset 不打断底色。主题 token 位于 `src/tui/theme.ts`：`drawerBg = { dark: '#23272e', light: '#e9edf2' }`，头部键帽使用 `drawerHeaderTones` 的明暗配色（`badgeBg`/`badgeFg` 已随引用计数徽标删除）。
- 抽屉头部：左侧 `Esc 关闭` 为弱化键帽（muted 键帽底色，不用红色），与 `Process` 单标签之间用竖线分组；`Process` 始终为选中态品牌蓝 `#3377ff` 实底白字胶囊，不再有 `Quotes` Tab、引用计数徽标、Tab 焦点亮线或 `switchTab()`。`renderHeader` 只记录关闭区可见列范围（按宽度裁剪），`handleMouse` 仅在 `y === 0` 命中关闭区时调用 `onRequestClose()`，点击 `Process` 标签或头部空白不触发动作；zoom Process 使用独立头部，不响应这些点击。宽度小于 36 时切换紧凑标签（`Esc 关闭` 无内边距键帽、`Proc`），30 列抽屉不截断，极窄沿用截断。
- 抽屉底栏：抽屉满高后，Process 末行为提示行；文案按可见宽度用 `visibleWidth` 分档（Process 提示 46/34/28 三档），30 列（内容宽 28）不截断。全局 `StatusBar` 常规高度固定两层（`rows >= 10` 且非 `compact`/`card`/`tiny`）：第一行模型加粗 + 有效 effort（省略无效值与 `-`）与权限 + `plan`/模式徽章；第二行分支/路径与仅在有效时显示的 `ctx X%`、`cache X%`（不显示 `cache hit --`）。降级顺序为 effort → `plan`/模式 → `cache` → `ctx` → 路径中点截断保留位置，极端宽度截断模型；行数不足或卡片态保持单行 compact。
- 主 TUI 启动时启用 `setTerminalColorSchemeNotifications(true)`（写入 `CSI ?2031h`），监听 `onTerminalColorSchemeChange`，并用 `queryTerminalColors({ timeoutMs: 200, onLateReply })` 按 OSC 11 背景亮度推导明暗（`inferAppearanceFromBackground`）；切换时更新 Panel 底色并 `tui.invalidate()`。初始回退 `COLORFGBG`，默认 dark。
- 保留 1 列左边框与贴右收口，不做暗化遮罩；开合动画默认不做（pi-tui 无帧调度，需自建 timer 逐帧 requestRender），如需动画另立项。
- 引用来源定位（无侧栏依赖）：侧栏 Quotes 页与 `g` 跳转已归档；`TranscriptContainer.findQuoteLine(quoteText, width)` 仍在创建引用时按 transcript 去空白/去 Markdown 装饰的规范化文本匹配来源行并记录 `sourceLine`，随 `[quote-map]` 发送并在对话流 `Ctrl+O` 展开中展示；查看原文与来源统一留在主对话流。
- 断连时抽屉保持打开，断连 notice 在主视图下方照常渲染；`deferredMainOps` 与 `freezeActiveAssistantForOverlay` 仅保留给 `/about` 全屏副屏。

## 表征测试基线与冻结约束

`tests/tui/sidebar-process.test.ts`（Panel 抽屉输出与脏缓存）、`tests/tui/process-inspector-characterization.test.ts`（Panel zoom 输出）、`tests/tui/process-tree-model.test.ts` 是行为锁；`tests/tui/sidebar-zoom.test.ts` 覆盖 zoom 交互 / 完整 Diff / 滚轮分页 / 键位释放，`tests/tui/overlay-bounds.test.ts` 覆盖宽度三区间、抽屉与 zoom 边框/reflow，`tests/tui/quote.test.ts`、`tests/tui/inline-quotes.test.ts`、`tests/tui/stream-attempt-reset.test.ts`、`tests/tui/ansi-flicker.test.ts` 覆盖抽屉开合帧序列、焦点/Esc 链、内联引用与 `!` Shell 草稿拦截、明暗探测与流式存活。2026-12-30 Quotes tab 归档为有意的产品变更，已同步更新 `sidebar-process.test.ts` / `process-inspector-characterization.test.ts` 的头部与按键期望。后续若需修改这些期望，须先证明是有意的契约/产品变更并回流对应 Milestone，不得为让重构变绿而改期望。原始 ANSI 字节断言注意事项见 [pi-tui 截断 ANSI 收尾与过程详单测试夹具避坑](pi-tui-truncate-and-process-test-pitfalls.md)。
