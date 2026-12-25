---
class: material
ingested: true
integrated: true
metadata: ~
---

# 过程详单双屏共享纯模型与保留 UX 分化决策记录

- 日期：2026-12-25
- 决策状态：已由 Human 批准施工并合入本地 `main`（合并提交 `1732226`，基线 tag `v0.1.3` / `d3dfef8`）
- 完整计划与评审凭证：`docs/island/plans/2026-12-25-process-tree-view-consolidation.md`（`critic-strict` PASS、持久 `critic-gate` 三波全 PASS、交付 `quality-auditor` PASS）

## 背景与问题

`SidebarController`（`src/tui/sidebar.ts` 的 Process Tab）与 `ProcessInspectorController`（`src/tui/process-inspector.ts` 的 `Ctrl+T` 全屏详单）曾各自维护一份逐行同构的底层代码：8 字段节点接口、40 行节点构建（含连续 assistant 拼接与 `id` 公式）、约 18 行纯文本标题、约 20 行 `sanitize`/`inlineText`/`firstLine`/`formatDuration`、约 9 行视口 `maxScroll`/reveal 夹紧。维护两份拷贝时若只改一处节点切分或 `id` 公式，同一 `TurnProcessStore` 数据在两屏会产生节点切分与展开/焦点定位漂移。

## 决策内容（D1–D6 长期有效结论）

1. 只共享无样式纯模型，新建 `src/tui/process-tree-model.ts`：导出严格固定为 1 个类型（`ProcessTreeNode`）加 5 个值函数（`buildProcessTreeNodes`、`processTreeNodeTitle`、`sanitizeProcessText`、`inlineProcessText`、`computeProcessViewportScroll`）；`firstLine` 与 `formatDuration` 保持模块私有。模块不拼 ANSI 样式、无类实例状态、不 mutate 入参。
2. 不放进 `process-store.ts`：`process-store.ts` 负责会话事件折叠与 `TurnProcessStore` 数据层状态；标题文案（`Thought · ...`/`Assistant · ...`）与终端视口夹紧属于视图模型，混入 store 会模糊数据层与 TUI 视图边界。
3. 不抽带 `options` 开关矩阵的共享渲染函数：两屏分组维度、详情字段集合与颜色管道本质不同，布尔开关参数化会制造浅封装并改变 ANSI 字节输出。
4. `computeProcessViewportScroll` 是纯函数，返回 `{ scroll, maxScroll }`，内部按顺序执行两个独立 `if`（非 `else if`）后夹紧；**调用方负责在写回自身 `scroll`/`maxScroll` 后把自身 `revealFocus` 置为 `false`**，调用位置保持在各自焦点校正之后、截取帧之前。两控制器各自持有焦点、展开集合、滚动与 `revealFocus` 状态。
5. 外层调用细节保留：inspector `appendNode` 标题保留外层清洗 `sanitizeProcessText(processTreeNodeTitle(node))` 再 `truncateToWidth(..., Math.max(1, cols - 8), '')`；sidebar `buildProcessLines` 保留「`this.processNodes` 赋值与 `processFocusId` 末尾兜底校正 → 生成 `lines`/`ranges` → 外层 `render()` 按 `this.processFocusId` 查 `built.ranges` 做滚动 reveal」的副作用顺序。

## 必须保留的 7 组两屏 UX 分化（D2：非重复债务，后续治理禁止顺手统一）

以下差异是 Sidebar 侧栏速览与 `Ctrl+T` 全屏详单的不同产品定位决定的（Human 拍板保留），后续 ER/熵减或重构不得把它们当作重复代码合并：

1. 分组与空态：inspector 遍历 `turns` 输出带 `turnId`/`status`/不截断 `userText` 的 Turn 头，空 `steps` turn 仍输出 `'  (no process nodes)'`，全空输出单行 `暂无过程记录 · Run a turn, then press Ctrl+T again.`；sidebar 遍历 `nodes`，仅产生节点的 turn 出 Turn 头（带 `…` 截断），全空输出空行加 `  暂无过程明细（思考 / 工具调用）` 两行。
2. 节点行与颜色管道：inspector 用 `semantic.*`（`paint`/`styleText`）、marker `›`、工具三态图标 `✓ done`/`✗ failed`/`◌ interrupted/pending`；sidebar 用局部 `theme` 裸 ANSI 拼接，focused 行同时有 `▸ ` 与 caret，无工具状态图标，截断预算不同。
3. 展开详情字段与空占位：inspector 有 `thinking:`/`assistant:`/`status:`/`argumentsJson:`/`summary:`/`error:`/`diff:` 标签行，空 thinking/assistant 正文是精确 `'    '`（4 空格）行而非 `(empty)`，`argumentsJson` 空串/空白显示 `(未记录)`，diff 经 `singleLineText` 不做省略号截断；sidebar 无标签行，空 thinking（muted）/空 assistant（裸色）显示 `'    (empty)'`，只显示非空 summary/error/diff，diff 按宽度 `truncateToWidth` 带省略号；内部折行下限 sidebar 为 8、inspector 正文为 1。
4. 焦点失效恢复：inspector 按 `previousFocusIndex` 夹紧恢复（找不到取末尾）；sidebar 找不到焦点 id 时直接改为最后一个节点 id。
5. toggle 与滚动联动：sidebar Enter/Space toggle 会设 `processRevealFocus = true`；inspector `toggleFocused()` 不改 `revealFocus`（保持原值）。
6. 展开集合生命周期：sidebar `open()` 保留 `processExpanded`（跨 Esc/`dispose()` 后重开保留）；inspector `open()` 清空 `expanded`。
7. 键位与滚轮映射：sidebar 左键切回 `Quotes` Tab、右键忽略、支持 `j/k`/方向键/Enter/Space/`e`/`c`/侧栏与分栏左栏 SGR 滚轮 ±3；inspector 另有 `PageUp`/`PageDown`、`q`、`Esc`/`Ctrl+T` 关闭、`Ctrl+C` 运行中取消否则关闭、滚轮走自身 `scrollBy` ±3 并清 `revealFocus`。内边距来源也不同（`sideInnerW` 与 `pBodyH = max(1, bodyH - 2)` vs `cols` 与 `bodyHeight = max(0, rows - 2)`）。

## 验证与冻结凭证

- 重构前先用未改基线补齐 20 项 Sidebar Process Tab 表征测试与 14 项 Inspector 差异表征测试，硬编码字面量期望（含原始 ANSI 片段与精确 `'    '` 行），并做过敏感性改错反例（改错期望确认变红再还原）。
- 三个 Wave 1 测试文件（`tests/tui/sidebar-process.test.ts`、`tests/tui/process-inspector-characterization.test.ts`、`tests/tui/process-tree-model.test.ts`）后续 Milestone 只读：提交前 `git status --porcelain` 为空断言 + `git log -- <file>` 提交计数为 1（合入 `main` 后实测提交计数仍各为 1）。
- 公开契约零漂移：`SidebarOptions`/`SidebarControllerOptions`/`SidebarTab`/`ProcessInspectorOptions` 声明块与 `v0.1.3` 逐字节一致，模块运行时导出键与类原型成员清单一致；`package.json` 与 `CHANGELOG.md` 在该重构中零改动（内部重构不写用户 CHANGELOG）。
- 合入 `main` 后全量验证：`mise run check` 317 pass / 0 fail（TUI 216/216）；真实 `dsh 0.4.0-alpha.1` `check:integration` 全绿（Bridge smoke 12 组、smoke 21/21、E2E 4/4）。
