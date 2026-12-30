---
title: 过程详单并入抽屉双模式决策
type: decision
created: 2026-12-25
updated: 2026-12-30
sources: [raw/2026-12-25-process-detail-shared-model-decision.md]
topic: TUI 架构
tags: [tui, process-inspector, sidebar, process-tree, shared-model, drawer, zoom, overlay]
status: current
context: 3
---

# 过程详单并入抽屉双模式决策

溯源：[过程详单双屏共享纯模型与保留 UX 分化决策记录](../raw/2026-12-25-process-detail-shared-model-decision.md)。原页记录的「两屏 7 组 UX 分化禁止统一」由 2026-12-28 Sidebar 抽屉化设计（草案 revision 7）撤销：`Ctrl+T` 与 `ProcessInspectorController` 已删除，过程详单并入 `SidebarPanel` 的 drawer / zoom 两个尺寸模式；2026-12-30 起 Quotes tab 归档，抽屉只保留 `Process` 单页。`raw/` 原始材料保持原样。相关阅读：[Codex 风格过程折叠、历史保真与连续相位浪花架构](tui-process-folding-and-continuous-wave.md)、[主屏 TuiAltScreen 独立滚动区与共享 Alternate Screen 协同](inline-tui-alternate-screen-coexistence.md)。

## 共享边界：只有无样式纯模型进 `process-tree-model.ts`

- `src/tui/process-tree-model.ts` 仍是过程详单「节点投影与文本规范化」的唯一事实源，导出严格限于 6 个符号：类型 `ProcessTreeNode`，以及 `buildProcessTreeNodes`、`processTreeNodeTitle`、`sanitizeProcessText`、`inlineProcessText`、`computeProcessViewportScroll`。`firstLine`/`formatDuration` 模块私有，不导出其他 helper。
- 模块不拼 ANSI、无实例状态、不 mutate 入参；只依赖 pi-tui 清洗函数、`activity-wave.ts` 的标题/工具活动提取与 type-only 类型。
- 明确不放进 `process-store.ts`（数据层不混入标题文案与视口滚动数学），也不抽带布尔开关矩阵的共享渲染函数。
- `computeProcessViewportScroll` 只返回 `{ scroll, maxScroll }`，不替调用方清 `revealFocus`：调用方写回 `scroll`/`maxScroll` 后自行设 `revealFocus = false`，且保持在焦点校正之后、截取渲染行之前调用。

## 同一 Panel 的 drawer / zoom 两个尺寸模式

- `src/tui/sidebar.ts` 提供 `SidebarPanel`（纯 Component：`render(width)` / `handleInput` / `handleMouse` / `invalidate`，终端原生默认底色与脏标记缓存）与持久的 `DrawerController`（`showOverlay` 管理、开合、焦点接线、zoom 切换与 resize reflow）。`DshTuiApp` 构造时创建一次，开合不重建实例。
- 抽屉挂载：`tui.showOverlay(panel, { anchor: 'right-center', width, nonCapturing: true })`，显式 `handle.focus()` 管理焦点。宽度公式：`cols < 72 → cols`；否则 `max(30, min(60, floor(cols × 0.3)))`。抽屉与 full-window 同为满高 `rows`（不再预留 `margin.bottom`），抽屉列一直延伸到终端底行；`f` 切 full-window：`top-left` + `width: '100%'` + `margin: 0`，覆盖状态栏。非 full-window 抽屉打开时，`DshTuiApp.currentDrawerInset()` 把抽屉列宽传给 `StatusBar`/`HintBar` 的 `getRightInset()`，主列底栏按 `w - inset` 排版并补齐到整宽，关闭或 full-window 时 inset 归 0；渲染缓存键包含 inset。因 pi-tui `OverlayHandle` 无选项更新接口，zoom 切换经 hide + 重新 `showOverlay` 完成，单帧内完成且保持焦点；resize 仅在抽屉模式下按新列宽 reflow，zoom 宽度 `100%` 自动跟随。
- 两种模式共享同一状态：`processFocusId`（失效时统一回退到末尾节点）、`processExpanded`（随抽屉跨开合保留，zoom/抽屉共用）、`processScroll`/`processRevealFocus`、`processNodes`。`Space` 切换展开并置 `revealFocus = true`；`PgUp`/`PgDn` 按 `max(1, bodyHeight - 1)` 步进；鼠标滚轮 ±3 行并清 `revealFocus`；`↑↓`/`jk` 移焦点并 re-reveal（双行焦点对保证一并留在视口内）。
- 渲染差异收敛为同一 Panel 的尺寸模式：
  - drawer Process：两行结构化速览（只对有节点的 turn 出 `Turn N · <preview>` 与右侧节点数计数，节点含 ANSI 16 色状态符 `○`/`·`/`◇`/`✓`/`✕`/`◌`、主标题、次行副标题与右对齐指标 `+A -D`/耗时/工具数，展开后以 `│` 导轨呈现正文/summary/error/diff）。
  - zoom Process：沿用全屏详单预算（同套 nav rail 顶栏并在右侧附 `nodes i/n`、遍历全部 turns 含空 `steps` 的 `(no process nodes)`、字段标签 `status:`/`argumentsJson:`/`summary:`/`error:`/`diff:`、`(未记录)`/`(empty)` 占位、完整 Diff 不截断、子代理输出与工具状态）。
  - 键位统一：`f` 切换 zoom；`Esc`/`Shift+←` 关闭整个抽屉；`Space` 展收；聚焦子代理节点时支持 `i`（仅 `continuable` 模式）发消息与双击 `x`（仅 `running` 状态）确认中断，`capturesEscape()` 在子代理模态激活时优先接管 `Esc`；`q`/`Ctrl+T`/`e`/`c` 与左右方向均不再绑定；`Ctrl+C` 交回主屏语义（运行中取消本轮、空闲双击退出），不关闭抽屉。
- 输入路由：`DshTuiApp.handleKeyPriority`（`addInputListener`，先经 `normalizeCapsLockedCtrl()` 归一 Caps Lock 下的 Kitty CSI-u Ctrl 组合键）先处理 `Shift+→`/`Shift+←`/Esc/Ctrl+C 等全局键，再交给聚焦组件。`Shift+→`：抽屉关闭则打开；已打开未聚焦则聚焦（先关闭选择器浮层）；已聚焦无操作。抽屉只打开 `Process` 单页，`SidebarPanel.open()` 每次重置过程焦点与滚动。Esc 链：选择器浮层（`activeOverlay`）→ 聚焦抽屉（先交 `panelCapturesEscape()` 取消子代理模态，否则关闭抽屉）→ 其它浮层 → 补全/问卷编辑 → 审批/问卷卡 → 运行中取消；Quote Mode 已移除，Esc 保留内联引用草稿。审批卡到达时照常抢焦点；卡关闭后 `InlineCardSlot` 动态焦点目标把焦点还给打开中的抽屉，否则还编辑器。
- 性能硬约束：pi-tui 每帧对可见 overlay 调 `render(width)`。Panel 用脏标记缓存（键：宽度、高度、zoomed、focused、`selectionBgAnsi`；数据/滚动/焦点/主题变化才重建），未变化时返回缓存行数组；流式期间由 app 末尾 `drawer.markDirty()` 显式失效。

## 视觉与主题

- 终端原生底色与中性行高亮：2026-12-30 起抽屉移除整面 `Box` 铺底色（`drawerBg`/`drawerHeaderTones`/`paintDrawerBackground` 已从 `src/tui/theme.ts` 删除），改用终端默认背景（`\x1b[49m`）与 1 列淡色左分隔线 `│`（zoom 或窄屏全宽时隐藏）。仅聚焦节点行铺设中性高亮：由 `drawerSelectionBgAnsi(appearance, surfaceColors)` 将终端前景色按 `DRAWER_SELECTION_BLEND_ALPHA = 0.11` 混入终端背景色，经 `paintRowBackground` 在内部每个 `\x1b[0m` 后重新注入背景码并左右各 1 列 bleed（`pad >= 2` 时），保证适配任意终端配色。
- 抽屉头部（nav rail）：采用顶部呼吸空行（`H >= 12` 时 1 行）+ 标签行 + 轨道线两行结构。标签行渲染 `Process <count>`（加粗标签 + 弱化计数，zoom 右侧附 `nodes i/n`，不再保留 `Esc 关闭` 键帽与蓝底胶囊）；轨道线在激活标签下方绘制品牌蓝 `#3377ff` 粗线 `━`，其余为淡色 `─`。`renderNavHeader` 记录 tab 列范围供 `handleMouse` 在 `y === headerRowY` 命中切换（单标签时无副作用），不设点击关闭按钮。宽度 `< 36` 时切紧凑内边距（左右 1 列），多标签时回退 `shortLabel`。
- 抽屉底栏：抽屉满高后，末行为提示行（`H >= 6` 时上方留 1 行呼吸空行）；文案按 `visibleWidth` 由 `firstFitting` 分档（普通节点、空状态与子代理控制各自提供宽/中/窄候选，30 列不截断）。全局 `StatusBar` 常规高度固定两层（`rows >= 10` 且非 `compact`/`card`/`tiny`）：第一行模型加粗 + 有效 effort（省略无效值与 `-`）与权限 + `plan`/模式徽章；第二行分支/路径与仅在有效时显示的 `ctx X%`、`cache X%`（不显示 `cache hit --`）。降级顺序为 effort → `plan`/模式 → `cache` → `ctx` → 路径中点截断保留位置，极端宽度截断模型；行数不足或卡片态保持单行 compact。
- 主 TUI 启动时启用 `setTerminalColorSchemeNotifications(true)`（写入 `CSI ?2031h`），监听 `onTerminalColorSchemeChange`（变更时清空缓存 surfaceColors 并重新探测），并用 `queryTerminalColors({ timeoutMs: 200, onLateReply })` 同时采集背景与前景 RGB 写入 `drawer.setSurfaceColors(...)`，同时按背景亮度推导明暗（`inferAppearanceFromBackground`）并 `tui.invalidate()`。初始回退 `COLORFGBG` 与默认暗/亮表面色，默认 dark。
- 保留 1 列左边框与贴右收口，不做暗化遮罩；开合动画默认不做（pi-tui 无帧调度，需自建 timer 逐帧 requestRender），如需动画另立项。
- 引用来源定位（无侧栏依赖）：侧栏 Quotes 页与 `g` 跳转已归档；`TranscriptContainer.findQuoteLine(quoteText, width)` 仍在创建引用时按 transcript 去空白/去 Markdown 装饰的规范化文本匹配来源行并记录 `sourceLine`，随 `[quote-map]` 发送并在对话流 `Ctrl+O` 展开中展示；查看原文与来源统一留在主对话流。
- 断连时抽屉保持打开，断连 notice 在主视图下方照常渲染；`deferredMainOps` 与 `freezeActiveAssistantForOverlay` 仅保留给 `/about` 全屏副屏。

## 表征测试基线与冻结约束

`tests/tui/sidebar-process.test.ts`（Panel 抽屉输出与脏缓存）、`tests/tui/process-inspector-characterization.test.ts`（Panel zoom 输出）、`tests/tui/process-tree-model.test.ts`、`tests/tui/subagent-control.test.ts`（子代理提示与中断控制）是行为锁；`tests/tui/sidebar-zoom.test.ts` 覆盖 zoom 交互 / 完整 Diff / 滚轮分页 / 键位释放，`tests/tui/overlay-bounds.test.ts` 覆盖宽度三区间、抽屉与 zoom 边框/reflow，`tests/tui/quote.test.ts`、`tests/tui/inline-quotes.test.ts`、`tests/tui/stream-attempt-reset.test.ts`、`tests/tui/ansi-flicker.test.ts` 覆盖抽屉开合帧序列、焦点/Esc 链、内联引用与 `!` Shell 草稿拦截、明暗探测与流式存活。2026-12-30 Quotes tab 归档与终端原生 chrome / nav rail 重设计均属有意产品变更，已同步更新表征与交互期望。后续若需修改这些期望，须先证明是有意的契约/产品变更并回流对应 Milestone，不得为让重构变绿而改期望。原始 ANSI 字节断言注意事项见 [pi-tui 截断 ANSI 收尾与过程详单测试夹具避坑](pi-tui-truncate-and-process-test-pitfalls.md)。
