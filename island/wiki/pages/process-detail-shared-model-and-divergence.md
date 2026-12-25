---
title: 过程详单双屏共享纯模型与 UX 分化保留决策
type: decision
created: 2026-12-25
updated: 2026-12-25
sources: [raw/2026-12-25-process-detail-shared-model-decision.md]
topic: TUI 架构
tags: [tui, process-inspector, sidebar, process-tree, shared-model, refactor, divergence]
status: current
context: 2
---

# 过程详单双屏共享纯模型与 UX 分化保留决策

溯源：[过程详单双屏共享纯模型与保留 UX 分化决策记录](../raw/2026-12-25-process-detail-shared-model-decision.md)；完整评审计划见仓库 `docs/island/plans/2026-12-25-process-tree-view-consolidation.md`（施工合入提交 `1732226`）。相关阅读：[Codex 风格过程折叠、历史保真与连续相位浪花架构](tui-process-folding-and-continuous-wave.md)、[pi-tui 截断 ANSI 收尾与过程详单测试夹具避坑](pi-tui-truncate-and-process-test-pitfalls.md)。

## 共享边界：只有无样式纯模型进 `process-tree-model.ts`

- `src/tui/process-tree-model.ts` 是两屏过程详单「节点投影与文本规范化」的唯一事实源，导出严格限于 6 个符号：类型 `ProcessTreeNode`，以及 `buildProcessTreeNodes`、`processTreeNodeTitle`、`sanitizeProcessText`、`inlineProcessText`、`computeProcessViewportScroll`。`firstLine`/`formatDuration` 模块私有，不导出其他 helper。
- 模块不拼 ANSI、无实例状态、不 mutate 入参；只依赖 pi-tui 清洗函数、`activity-wave.ts` 的标题/工具活动提取与 type-only 类型。
- 明确不放进 `process-store.ts`（数据层不混入标题文案与视口滚动数学），也不抽带布尔开关矩阵的共享渲染函数（浅封装且破坏 ANSI 字节等价）。
- `computeProcessViewportScroll` 只返回 `{ scroll, maxScroll }`，不替调用方清 `revealFocus`：调用方写回 `scroll`/`maxScroll` 后自行设 `revealFocus = false`，且保持在焦点校正之后、截取渲染行之前调用。

## 关键时序与外层契约（改动时最易破坏的点）

- inspector `appendNode` 标题保留外层 `sanitizeProcessText(processTreeNodeTitle(node))` 再 `truncateToWidth(..., Math.max(1, cols - 8), '')`。
- sidebar `buildProcessLines` 顺序不可调换：先 `this.processNodes = nodes` 并做 `processFocusId` 末尾兜底校正，再生成 `lines`/`ranges`；外层 `render()` 随后按校正后的 `processFocusId` 从 `built.ranges` 取范围计算 reveal。把焦点校正挪到渲染之后会让 reveal 用错范围。
- `ProcessInspectorOptions`/`SidebarOptions` 形状与类公开方法/getter 不变，`src/tui/app.ts` 接线不变；内部重构不写 `CHANGELOG.md`（见 [发版流程、版本管理与 CHANGELOG 规范](release-workflow-and-conventions.md)）。

## 7 组 UX 分化属有意产品决策，禁止当重复代码统一（D2）

Sidebar Process Tab 是侧栏速览，`Ctrl+T` `ProcessInspectorController` 是全屏详单。后续熵减、ER 或重构**不得**顺手合并以下差异：

1. 分组与空态：inspector 遍历 `turns`（空 `steps` turn 也出含 `turnId`/`status`/不截断 `userText` 的头加 `'  (no process nodes)'`，全空单行提示）；sidebar 遍历 `nodes`（只出有节点的 turn、带 `…` 截断的头，全空两行提示）。
2. 行样式与状态图标：inspector 用 `semantic.*`、marker `›`、工具三态 `✓/✗/◌`；sidebar 用局部 `theme` 裸 ANSI、focused 行 `▸ ` 加 caret 双符号、无工具状态图标、不同截断预算。
3. 详情字段与空占位：inspector 有字段标签行，空 thinking/assistant 正文输出精确 `'    '` 行，`argumentsJson` 空显示 `(未记录)`，diff 经 `singleLineText` 不做省略号截断；sidebar 无标签行，空 thinking（muted）/assistant（裸色）输出 `'    (empty)'`，仅非空 summary/error/diff 且 diff 带省略号截断；折行下限 sidebar 8 vs inspector 1。
4. 焦点失效恢复：inspector 按 `previousFocusIndex` 夹紧；sidebar 跳到末尾节点。
5. toggle 联动：sidebar toggle 置 `revealFocus = true`；inspector `toggleFocused` 不改 `revealFocus`。
6. 展开集合生命周期：sidebar `open()` 保留 `processExpanded`；inspector `open()` 清空 `expanded`。
7. 键位与滚轮：sidebar 左键切回 `Quotes`、右键忽略，滚轮分侧栏/分栏左栏 ±3；inspector 有 `PageUp`/`PageDown`、`q`/`Esc`/`Ctrl+T` 关闭、`Ctrl+C` 分运行/空闲、滚轮走 `scrollBy` ±3 并清 `revealFocus`；内边距与 `bodyHeight` 换算公式也各自保留。

## 表征测试基线与冻结约束

`tests/tui/sidebar-process.test.ts`、`tests/tui/process-inspector-characterization.test.ts`、`tests/tui/process-tree-model.test.ts` 是本决策的行为锁。后续若需修改这三个文件，须先证明是有意的契约/产品变更并回到对应计划评审，不得为让重构变绿而改期望；机械核验用提交前 `git status --porcelain` 空断言与 `git log -- <file>` 计数。原始 ANSI 字节断言注意事项见 [pi-tui 截断 ANSI 收尾与过程详单测试夹具避坑](pi-tui-truncate-and-process-test-pitfalls.md)。
