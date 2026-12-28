---
title: pi-tui 截断 ANSI 收尾与过程详单测试夹具避坑
type: pitfall
created: 2026-12-25
updated: 2026-12-28
sources: [raw/2026-12-25-pi-tui-truncate-and-process-test-pitfalls.md]
topic: TUI 架构
tags: [tui, pi-tui, truncateToWidth, ansi, process-tree, test-fixture, dist, pitfall]
status: current
context: 1
---

# pi-tui 截断 ANSI 收尾与过程详单测试夹具避坑

溯源：[pi-tui truncateToWidth ANSI 收尾与过程详单测试夹具踩坑记录](../raw/2026-12-25-pi-tui-truncate-and-process-test-pitfalls.md)。背景见 [过程详单并入抽屉双模式决策](process-detail-shared-model-and-divergence.md) 与 [Codex 风格过程折叠、历史保真与连续相位浪花架构](tui-process-folding-and-continuous-wave.md)。

## 1. `truncateToWidth` 截断字节序列必须预期双 `\x1b[0m`

`@earendil-works/pi-tui@1.10.0` 的 `truncateToWidth`（`dist/utils.js:1165`）在发生截断且省略号非空时走 `finalizeTruncatedResult`（`dist/utils.js:130`），拼接格式为 `` `${prefix}${hyperlinkClose}\x1b[0m${ellipsis}\x1b[0m` ``：

- 前缀后固定插入全量重置 `\x1b[0m`，而不是 opener 对应的 `\x1b[39m` 等局部关闭码；省略号后**再跟一次** `\x1b[0m`。
- 即使输入是纯 ASCII 无样式文本，省略号两侧也会各带 `\x1b[0m`：`truncateToWidth("abcdef", 4, "…")` 实际返回 `abc\x1b[0m…\x1b[0m`；带色输入 `\x1b[31mabcdef\x1b[39m` 返回 `\x1b[31mabc\x1b[0m…\x1b[0m`。
- 未截断时原样返回（如宽度 6 输入 `abcdef` 返回 `abcdef`，无 reset）。若 `ellipsis` 传 `''`（如 inspector 标题截断），不输出省略号、只在前缀后加一次 `\x1b[0m`。

写原始 ANSI 断言或做字节等价替换时以实测输出为准，不要手写假设的 `\x1b[39m…` 或裸 `…`。

## 2. 过程详单夹具要避开连续 assistant 合并陷阱

抽屉与 zoom 模式共用 `buildProcessTreeNodes`：同一 `turnIndex` 内相邻的 `assistant` step 会合并进前一个节点（沿用首片 `stepIndex` 组成 `` `${turnIndex}:${turn.turnId}:${stepIndex}` `` id），跨 turn 或被 `thinking`/`tool` 隔开才不合并。

- 需要 N 个独立节点行或多个可移动焦点位置的测试，必须交错 `thinking`/`tool` step 或分 turn 构造，否则节点数比预期少、`focusedNodeId` 与展开断言连锁失败。
- 验证合并本身时断言合并后节点数、`id` 取首片 `stepIndex`、展开正文完整拼接且不重复。

## 3. 控制器生命周期与 `dist/` 构建边界

- `SidebarPanel` 的抽屉与 zoom 共用一份 `expanded` 集合，跨 `closeState()` / 重新 `open()` 保留（由 `DrawerController` 负责 overlay hide/show 与 zoom 重置）；测试中不要假设 `open()` 清空展开集合，也不存在旧的 `SidebarController` / `ProcessInspectorController`。面板层若直接测 `render(width)`，注意输出行带有 `Box` 铺的抽屉底色 ANSI，需先剥离背景码或校验 `startsWith(BG)` 再比较内容。
- `tests/tui/*.test.ts` 从 `../../dist/` 导入：改 `src/` 后必须先 `pnpm run build`（或 `mise run check`）再跑 `node --test`。多 worktree 并行时 `node_modules/` 与 `dist/` 各自独立，每个 worktree 先 `pnpm install --frozen-lockfile` 再各自构建，禁止同树并行写 `dist/`。
- 表征测试期望必须硬编码字面量并人工对照源码核实（可先用一次性探针采集基线输出），禁止在测试 helper 复写被测逻辑算期望值或两次运行自比较，防止测试与实现同错。
