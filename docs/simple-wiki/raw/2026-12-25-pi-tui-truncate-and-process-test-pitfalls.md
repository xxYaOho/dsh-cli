---
class: material
ingested: true
integrated: true
metadata: ~
---

# pi-tui truncateToWidth ANSI 收尾与过程详单测试夹具踩坑记录

- 日期：2026-12-25
- 环境：`dsh-cli` `0.1.3`（提交 `790e12a`），`@earendil-works/pi-tui` `1.10.0`（`package.json` 锁定版本）
- 场景：过程详单双屏共享纯模型重构（`process-tree-model.ts`）及 M1/M2 表征测试编写期间实测核实

## 1. `truncateToWidth` 截断时固定用 `\x1b[0m` 包裹省略号

源码位置：`node_modules/@earendil-works/pi-tui/dist/utils.js` 中 `truncateToWidth`（第 1165 行）与 `finalizeTruncatedResult`（第 130 行）。

`finalizeTruncatedResult` 在需要截断（含 ASCII 快速路径）且省略号非空时返回：

```text
`${prefix}${hyperlinkClose}\x1b[0m${ellipsis}\x1b[0m`
```

即：截断发生时会先在保留前缀后插入全量重置 `\x1b[0m`（不沿用原 opener 的 `\x1b[39m` 等局部关闭码），再输出省略号，省略号后再跟一次 `\x1b[0m`；即使输入是纯 ASCII 无样式字符串，只要发生截断且省略号非空，省略号两侧也会被 `\x1b[0m` 包住。未发生截断（`textWidth <= maxWidth` 或 `maxWidth <= 0` 等分支）时原样返回或返回空串，不追加 reset。

实测命令与逐字节输出（仓库根 `node --input-type=module -e` 执行）：

```text
truncateToWidth("abcdef", 4, "…")                 -> "abc\u001b[0m…\u001b[0m"
truncateToWidth("\x1b[31mabcdef\x1b[39m", 4, "…") -> "\u001b[31mabc\u001b[0m…\u001b[0m"
truncateToWidth("abcdef", 6, "…")                 -> "abcdef"
```

影响面：`src/tui/sidebar.ts` 的 Process Tab 详情/diff/Turn 头截断、`src/tui/process-inspector.ts` 标题截断（第三参 `ellipsis` 传 `''` 时只追加一次 `\x1b[0m`，不加省略号）及其他调用 `truncateToWidth` 的 TUI 组件。写原始 ANSI 字节级断言时不能假设 `abc…` 或 `\x1b[39m…`，必须按上述实际字节序列断言。

## 2. 过程详单测试夹具：连续同 turn `assistant` 会被合并成单节点

两屏过程详单共用 `buildProcessTreeNodes`（`src/tui/process-tree-model.ts`）：

- 仅当结果数组最后一个节点满足同 `turnIndex` 且 `kind === 'assistant'` 时，后续 `assistant` step 的 `text` 直接拼到该末节点 `assistantText` 末尾，不新增节点，也不改其 `id` 与 `stepIndex`。
- 节点 `id` 公式为 `` `${turnIndex}:${turn.turnId}:${stepIndex}` ``，连续拼接段沿用首片 `stepIndex`；跨 turn 相邻或被 `thinking`/`tool` 隔开的 `assistant` 不合并。

踩坑后果：测试若连续构造多个 `assistant` step 并期望渲染出多行节点或多个可移动焦点位置，实际只会得到 1 个节点，导致焦点移动、展开集合、`focusId` 断言全部偏离预期。需要 N 个独立节点的夹具必须交错插入 `thinking`/`tool` step 或拆到不同 `turn`；若专门测合并行为，则断言合并后节点数为 1、id 取首片 `stepIndex`、展开正文只出现一次完整拼接文本。

## 3. 控制器公开生命周期与测试构建产物边界

- `SidebarController` 没有公开 `close()` 方法：关闭路径用键盘 `Esc` 输入（`handleInput`）或公开 `dispose()`，重开用公开 `open()`；`processExpanded` 跨这两种退出路径保留。`ProcessInspectorController` 有公开 `close()`，且 `open()` 会清空 `expanded`。
- `tests/tui/*.test.ts` 统一从 `../../dist/` 导入编译产物而非 `src/`：改 `src/` 后必须先 `pnpm run build`（或 `mise run check`）再跑 `node --test`，否则跑的是旧 `dist/` 造成假绿；多 worktree 并行施工时 `dist/` 与 `node_modules/` 不随 git checkout 共享，每个 worktree 必须各自 `pnpm install --frozen-lockfile` 并独立构建，严禁同树并行写 `dist/`。
- 表征测试防自我复制纪律：期望值必须硬编码为字面量（先用一次性探针打印当前基线输出，再对照源码人工核对），禁止在测试 helper 里复写节点构建/标题函数来计算期望值，也禁止拿被测控制器两次输出自比较。
