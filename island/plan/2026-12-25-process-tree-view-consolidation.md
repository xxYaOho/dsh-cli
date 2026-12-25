---
date: 2026-12-25
state: 已对齐
dispatch: ~
---

# process-tree-view-consolidation Plan

## Problem Statement

- **重复现状（来源：repo 事实，快照 commit `d3dfef8` / tag `v0.1.3`）**：`src/tui/sidebar.ts` 的 `SidebarController`（`Process` Tab）与 `src/tui/process-inspector.ts` 的 `ProcessInspectorController`（`Ctrl+T` 全屏过程详单）各自维护了一份逐行同构的过程树底层代码：
  - 节点接口 `ProcessNode`（`sidebar.ts`）与 `InspectorNode`（`process-inspector.ts`）：8 个字段名称、可选性与类型完全一致（`id`、`turnIndex`、`stepIndex`、`kind`、`thinkingText?`、`thinkingDurationMs?`、`tool?`、`assistantText?`）。
  - 节点构建 `buildProcessNodes` 与 `buildNodes`（各 40 行逐行相同）：遍历 `turns[].steps`，同 turn 内连续 `assistant` step 直接拼接 `assistantText`（不合并跨 turn 相邻 assistant），`id` 公式均为 `` `${turnIndex}:${turn.turnId}:${stepIndex}` ``（连续拼接段沿用首个 `assistant` 碎片的 `stepIndex`），`thinking` 与 `tool` 节点字段映射一致。
  - 纯文本标题 `processNodeTitle` 与 `nodeTitle`（各约 18 行，输出逻辑等价，不含 ANSI 样式）：`thinking` 为 `Thought · <时长>` 或 `Thought · <时长> · <extractThinkingHeadline 或首行>`；`assistant` 为 `Assistant` 或 `Assistant · <清洗后首行>`；`tool` 为 `inlineText(tool.name)` 加可选 `classifyToolActivity` 的 `target`。
  - 文本与时长函数 `sanitize`、`inlineText`、`firstLine`、`formatDuration`（各约 20 行逐行相同）：其中 `firstLine`、`formatDuration` 在两个文件里都仅被标题函数调用；`sanitize`、`inlineText` 还被各自详单/Turn 头使用。经全文件引用核实，这四个函数在 `sidebar.ts` 中**均只服务 Process Tab，`Quotes` Tab 零调用**。
  - 视口滚动 reveal 与 `maxScroll` 夹紧算术（各约 9 行，公式与判断顺序逐字同构）：`maxScroll = max(0, lineCount - bodyHeight)`；当 `revealFocus` 为真、`focusRange` 存在且 `bodyHeight > 0` 时先判 `start < scroll` 再判 `start >= scroll + bodyHeight`（第二句读的是第一句更新后的 `scroll`）；随后无条件 `revealFocus = false` 并把 `scroll` 夹到 `[0, maxScroll]`。
  - `replaceControlCharacters` 与 `stripTerminalSequences`（来自 `@earendil-works/pi-tui`）在上述两个文件中除各自 `sanitize` 内部调用外**没有任何其他使用点**。
- **上层行为与样式存在实质分化，不能整体合并（来源：repo 事实）**：
  1. 分组方式与空 turn 表现：`process-inspector.ts` 遍历 `turns`，输出带 `turnId`、`status`、`userText` 的 Turn 头（无省略号截断），`steps` 无节点的 turn 仍输出 Turn 头与 `  (no process nodes)`；全部无节点时输出单行 `暂无过程记录 · Run a turn, then press Ctrl+T again.`。`sidebar.ts` 遍历 `nodes`，只有产生节点的 turn 才输出 Turn 头（不含 `turnId`/`status`，带省略号 `'…'` 截断）；全部无节点时输出空行加 `  暂无过程明细（思考 / 工具调用）` 两行。
  2. 节点行拼装与颜色管道不同：`process-inspector.ts` 用 `semantic.*`（内部走 `paint`/`styleText`）渲染 marker `›`、caret `▾/▸`、工具三态 `✓ done`/`✗ failed`/`◌ interrupted/pending` 与 thinking/assistant 状态图标；`sidebar.ts` 用文件内局部 `theme` 的裸 ANSI 前缀字符串拼接（`theme.amberBold`、`theme.accentBold` 等加 `RESET`），focused 行同时有 marker `▸ ` 与 caret `▾/▸` 两个符号，无工具状态图标，title 截断预算与省略号规则也与 inspector 不同。
  3. 展开详情字段、标签、空占位与宽度/截断规则不同：`process-inspector.ts` 有 `thinking:`/`assistant:` 标签行，但空 thinking/assistant 正文**不**填 `(empty)` 占位（直接把原文传给 `appendWrappedText`）；工具详情含 `status:` 状态行、`argumentsJson:`（`undefined` 或纯空白显示 `(未记录)`）、`summary:`（空串经 `appendField` 显示 `(empty)`）、`error:`（只要 `!== undefined` 即使空串也输出标签与 `(empty)`），diff 前输出 `diff:` 标签行并对 `formatFullDiffLines` 每行做 `singleLineText` 加 4 空格缩进、内层不做省略号截断（由最终帧按列宽截断）。`sidebar.ts` 无字段标签行；thinking/assistant 空正文经 `|| '(empty)'` **显示** `(empty)`（thinking 行加 `theme.muted`、assistant 行不加色），工具详情只显示非空 `summary`（muted）、非空 `error`（`theme.red`）与非空 diff（无 status/argumentsJson/diff 标签行），diff 直接用 `innerW` 调 `formatFullDiffLines` 后每行再经 `truncateToWidth` 按外层宽度截断并带省略号 `…`。内部折行宽度下限 sidebar 为 8（`max(8, width - 4)`）而 inspector 正文下限为 1。
  4. 焦点失效校正不同：`process-inspector.ts` `render()` 在 `focusId` 不存在时按 `previousFocusIndex` 夹紧恢复（找不到旧下标时取末尾）；`sidebar.ts` `buildProcessLines` 在 `!processFocusId` 或节点列表中找不到时直接改为最后一个节点 id。
  5. 展开 toggle 与滚动联动不同：`sidebar.ts` `handleProcessKey` 在 Enter/Space 切换展开时设置 `processRevealFocus = true`；`process-inspector.ts` `toggleFocused()` 不设置 `revealFocus`（保持原值）。
  6. 展开集合生命周期不同：`sidebar.ts` `open()` 不清理 `processExpanded`（跨开关保留展开集合）；`process-inspector.ts` `open()` 执行 `this.expanded.clear()`。
  7. 键位与交互面不同：`sidebar.ts` 在 Process Tab 下按**左方向键**切回 `Quotes` Tab（`isLeft` 分支），**右方向键直接忽略返回**（不切换 Tab），支持 `j/k`/上下方向键移动、Enter/Space 展开、`e/c` 全展/全收；`process-inspector.ts` 支持 `j/k`/上下方向键、Space/Enter 展开、`e/c`、`PageUp`/`PageDown`、`q` 退出、`Ctrl+C` 在运行时取消否则关闭、`Esc`/`Ctrl+T` 关闭。**SGR 鼠标滚轮在两屏均有处理**但代码各自独立：sidebar 的 `handleSgrMouse` 对 Process Tab 侧栏区域按 ±3 调整 `processScroll`（夹在 `[0, processMaxScroll]`；分栏布局左栏区域滚 `leftScroll`），inspector 通过 `scrollBy` ±3 调整 `scroll` 并设 `revealFocus = false`。两屏内边距宽度来源也不同（`sidebar` 传 `sideInnerW` 且 `pBodyH = max(1, bodyH - 2)`；`inspector` 用 `cols` 且 `bodyHeight = max(0, rows - 2)`）。
- **维护与验证基线问题（来源：repo 事实）**：`id` 与连续 `assistant` 合并规则是两屏共享 `expanded`/`focusId` 稳定性的根基，维护两份拷贝时若只改一处，同一 `TurnProcessStore` 数据在两屏会产生节点切分与展开/焦点定位漂移。与此同时，测试覆盖严重不对称：`tests/tui/process-inspector.test.ts` 已有 13 个专项测试（约 450 行）；而 `SidebarController` 的 Process Tab 只在 `tests/tui/quote.test.ts` 有 Tab 切换顺带断言，缺少对 Turn 头分组、节点行、展开详情、焦点策略、`processExpanded` 跨开关保留与滚动位置的直接测试锁定，直接抽取无法靠现有测试证伪 sidebar 行为零回归。

## Solution

新建无样式、无控制器状态的纯函数模型模块 `src/tui/process-tree-model.ts`，只收敛两屏完全同构的底层模型：统一 `ProcessTreeNode` 类型、节点构建（含连续 assistant 拼接与 id 公式）、纯文本节点标题、`sanitize`/`inlineText` 对应的文本清洗/单行压缩函数，以及滚动视口 `maxScroll`/reveal 夹紧纯函数。两屏控制器仍各自持有自己的焦点、展开集合、滚动与 reveal 状态，各自的焦点校正策略、toggle 行为、open 生命周期、分组头/空态/节点行/详情渲染和键位映射保留在原文件内，仅把重复逻辑调用替换为对共享函数的调用。

动工前先以当前未修改的两屏控制器为对象补齐 Sidebar Process Tab 专项表征测试与 Inspector 差异行为表征测试（固定期望值硬编码，人工核对后冻结），并并行产出共享纯模型模块及其契约单测；随后两消费控制器在不同文件上并行接入，最后汇合跑全量门禁、真实集成门禁、重复消除机械检查与 Code Wiki 定点同步。

本项为纯内部结构重构，无任何外部可感知行为变化，按 `go-spec` 规则省略 `User Stories` 节。

## Further Notes

- 关键参数（来源：我方裁量）：共享模块位置定为 `src/tui/process-tree-model.ts`（与两消费方同层，`src/tui/` 边界规则允许 import `pi-tui` 类型/函数、`./activity-wave.js`、`./process-store.js` 与 `../protocol/types.js` 的 type-only 类型）。除上述 6 个共享契约符号外不导出其他内部 helper，接口保持最小。
- 未决项：无阻断施工设计的未决参数。当前阶段仅产出计划与独立评审，未获施工授权；两屏 UX 差异是否未来统一属另立产品决策，不在本计划内。

## Decisions

- **D1 只共享无样式模型与纯数学，不共享带样式渲染与交互状态机（来源：`repo 事实` + `我方裁量`）**：共享范围严格限于 `ProcessTreeNode`、`buildProcessTreeNodes`、`processTreeNodeTitle`、`sanitizeProcessText`、`inlineProcessText`、`computeProcessViewportScroll`（1 个类型 + 5 个值函数）。明确不共享：Turn 分组头与空态拼装、节点行 marker/caret/状态图标拼装、展开详情字段拼装与标签行、焦点失效恢复策略、toggle 与 `expanded` 生命周期状态机、键盘/鼠标映射与终端 AltScreen 管理。
  - 排除替代方案 A「抽一个共享 `buildProcessContent(options)` 渲染函数，用开关参数覆盖两屏分组/详情/配色」（理由：两屏在遍历维度、空 turn 处理、详情字段集合与 ANSI 生成管道上本质不同，硬参数化会引入布尔开关矩阵与条件分支，属于浅封装而非加深模块，且极易改变 ANSI 字节输出）。
  - 排除替代方案 B「把共享模型放进现有 `src/tui/process-store.ts`」（理由：`process-store.ts` 负责会话事件折叠、`ProcessBlock` 与 `TurnProcessStore` 状态；`Thought · ...`/`Assistant · ...` 标题文案与终端视口滚动夹紧属于过程详单视图模型，混入 store 会模糊数据层与 TUI 视图边界，加深的是错误的模块）。
- **D2 重构零行为变化，禁止顺手统一两屏 UX 差异（来源：`对话` + `全局约束`）**：上文 Problem Statement 列出的 7 组分化行为全部按现状保留（包括 sidebar `buildProcessLines` 在生成行内对 `this.processFocusId` 的副作用校正发生在外层读取 `ranges.get(this.processFocusId)` 与滚动 reveal **之前**的调用顺序）。若后续要统一某处差异，须另立产品决策与计划，不得混入本次结构抽取。
- **D3 表征基线前置与冻结测试机械防改（来源：`repo 事实` + `我方裁量`）**：Wave 1 先产出 Sidebar Process Tab 表征测试（`tests/tui/sidebar-process.test.ts`）与 Inspector 差异表征测试（`tests/tui/process-inspector-characterization.test.ts`），期望值取自当前未改代码的输出并逐条人工核对后硬编码（禁止用被测对象自比较生成期望值），外加共享纯模型契约测试（`tests/tui/process-tree-model.test.ts`）。三个测试文件在各自创建 Milestone 后冻结，Wave 2/3 只读消费，通过 `git status --porcelain` 提交前检查与 `git log` 提交历史计数机械拦截改测试凑绿。
- **D4 真实 DAG 与文件互斥并行（来源：`go-spec` 规则 + `我方裁量`）**：采用 `Wave 1 (M1 ∥ M2 ∥ M3) → Wave 2 (M4 ∥ M5) → Wave 3 (M6)`。`process-tree-model.ts` 在 Wave 1 的 M3 一次性建成并冻结签名（不拆给 Wave 2 并行写同一文件）；M4（只改 `src/tui/process-inspector.ts`）依赖 M2 与 M3，M5（只改 `src/tui/sidebar.ts`）依赖 M1 与 M3，M4 与 M5 owned 文件互斥且都只消费 Wave 1 已冻结契约与只读表征测试，因此可真实并行；M6 依赖 M4 与 M5 做汇合门禁与 Code Wiki 同步（owned 仅 `docs/simple-wiki/code/INDEX.md`）。
- **D5 公共签名与外部契约零变化（来源：`全局约束`）**：`ProcessInspectorOptions`、`SidebarOptions` 形状不变；`SidebarController` 与 `ProcessInspectorController` 的构造函数、公开方法（`open`/`close`/`dispose`/`refresh`/`handleInput`/`render` 等）与现有公开 getter（如 `active`、`activeTab`、`layoutMode`、`focusedNodeId`、`expandedNodeIds`、`scrollOffset`、`getScreenLines`）不变；`src/tui/app.ts` 接线零改动。不新增依赖，不改 `package.json`、`pnpm-lock.yaml`、`mise.toml`、`scripts/`。
- **D6 不写 CHANGELOG 用户日志、不触发发版（来源：`repo 事实` SOP）**：`docs/simple-wiki/wiki/release-workflow-and-conventions.md` 规定 CHANGELOG 不写内部重构，故 `CHANGELOG.md` 与 `package.json` 不在任何 Milestone owned 文件内；发版后的 `Unreleased` 占位行 `- 暂无未发布变更。` 保持不动，持续满足 `check-changelog.mjs`。`v0.1.3` 已发布 tag 不移动、不新增 tag、不 push。

## Constraints

- **范围与文件机械约束（来源：`全局约束`）**：只允许改动各 Milestone `可动文件范围` 内列出的路径；`src/tui/app.ts`、`src/tui/process-store.ts`、`src/tui/renderers.ts`、`src/tui/theme.ts`、`src/protocol/**`、`src/bridge/**`、`package.json`、`pnpm-lock.yaml`、`CHANGELOG.md`、`mise.toml`、`scripts/**`、`tests/tui/process-inspector.test.ts`、`tests/tui/quote.test.ts` 均为只读禁改。每个 Milestone 在 `git commit` 前用 `git status --porcelain` 与 `git diff --cached --name-only` 机械核对仅暂存本 Milestone owned 文件。
- **测试从 `dist/` 导入约束（来源：`repo 事实`）**：仓库 TUI 测试 import `../../dist/...`，改动 `src/` 后若直接 `node --test` 会运行旧构建产物造成假绿。所有涉及源码改动的 Milestone 核验基线必须先执行 `pnpm run build`（或 `mise run check`）再跑定向测试；禁止用不带 `pipefail` 的管道截断测试输出后拿 `tail` 退出码充当通过（核验基线给出完整无截断命令，要求退出码 0）。
- **机械边界与静态门禁（来源：`repo 事实`）**：既有 `pnpm run check:static`（含 build、`tsc --noEmit`、禁包/禁 bridge import/小写 `dst` 边界脚本、`check-changelog.mjs`、`sync-dsh-metadata.mjs --check`）与 `mise run check` 为硬门禁；`scripts/check-boundaries.mjs` 自动拦截新模块若引用 `@deepseek-ai/*` 或 `src/bridge`。
- **净收益判据（来源：`全局约束`）**：本重构的成功标准是消除双份模型漂移源与单一事实源，而非凑删行数指标；禁止为了压行数删减注释性边界说明或压缩可读性，也禁止把消不掉的样式差异硬塞进共享模块凑共享率。

## Out of Scope

- 统一两屏的 Turn 头文案/字段、空态文案、节点行颜色或图标、展开详情字段与标签、键位、鼠标翻页或快捷键提示文案（属已分化的产品界面定位与体验，非本重构目标）。
- 修改 `process-inspector.ts` 或 `sidebar.ts` 在非正/极端终端尺寸（如 `0` 列回退 `100`）下的既有尺寸换算公式（现状由表征测试锁定，不借重构改变）。
- 修改 `TurnProcessStore`、`foldProcessStepsForDisplay`、主对话屏 `TranscriptContainer` 过程折叠或 `app.ts` 控制器挂载/快捷键接线。
- 更新 `CHANGELOG.md`、升级 `package.json` 版本、打/移动 tag、push 远端；以及编写本文档规划阶段对任何 `src/`/`tests/` 源码或测试文件的改动（本轮严格只产计划与评审）。

## Testing Decisions

- **表征测试覆盖矩阵（来源：`repo 事实` + `我方裁量`）**：M1（Sidebar Process Tab，`tests/tui/sidebar-process.test.ts`）与 M2（Inspector 补充差异表征，`tests/tui/process-inspector-characterization.test.ts`）使用仓库既有 `MemoryTerminal`（`tests/tui/memory-terminal.ts`）与真实 `TurnProcessStore`/`ProcessTurnRecord` 夹具，通过公开入口（`open`、`handleInput`、`render`、`refresh`、`getScreenLines` 及公开 getter）驱动并断言**带 ANSI 的原始行字符串或明确去色后的固定行数组、公开状态 getter 与必要副作用计数**（对颜色/标记行优先断言原始 ANSI 行或关键 ANSI 片段，防止颜色管道被误改而漏检）。覆盖场景：
  - 多 turn 混排：含连续 2–3 片 `assistant` 拼接成单节点且 id 取首片 `stepIndex`、跨 turn 相邻 `assistant` 不合并、同 turn 被 `thinking`/`tool` 隔开的非连续 `assistant` 各自成节点、空 `steps` 的 turn（锁定 inspector 输出 `(no process nodes)` 而 sidebar 不出该 turn 头）、全空 `turns`/`steps` 空态文案；
  - 标题与清洗：thinking 有 heading 与无 heading 回退首行、`durationMs` 为 `undefined`/`0`/负数/`NaN`/`500`/`1500`/`10500` 的格式、tool 有/无 `classifyToolActivity` `target`、输入含 ANSI 转义与控制字符/回车换行（字面序列 `\r\n` 与单独 `\r`）时的清洗结果；
  - 展开与详情：单个 toggle（Space 与 Enter 各自表现）、`e` 全展与 `c` 全收的展开集合与 `revealFocus` 行为、thinking/assistant/tool 三态与含 `error`（含空串）/`summary`（含空串）/`argumentsJson`（空串）/`diffs` 及**空 thinking/空 assistant 文本**的详情行结构（锁定两屏各自字段集合、标签行有无、空占位差异（inspector 空正文为精确 `'    '` 行，sidebar 为 `'    (empty)'`）、diff 行 `singleLineText` 处理 vs 省略号截断差异、宽度与颜色规则）、行宽矩阵（如 24/36/40/80/120 列，覆盖 sidebar 折叠 overlay 与 split 宽度条件及 inspector 宽度边界）下不超出终端行宽（在各自支持的最小尺寸域内）；
  - 焦点、滚动与生命周期：上下移动边界、焦点失效后的恢复目标（sidebar 末尾 vs inspector 旧下标夹紧）、PgUp/PgDn（inspector）与两屏各自 SGR 鼠标滚轮（含 sidebar 分栏左栏/侧栏区域差异与滚动范围）及左右方向键差异（sidebar 左键切回 Quotes、右键忽略）、toggle 后 `revealFocus` 保持/置真差异、流式 `getTurns` 增加节点后 `refresh()`/`render()` 的焦点与展开保留、sidebar 经 Esc 输入路径退出或调用公开 `dispose()` 后再 `open()` 时 `processExpanded` 保留而 inspector `open()` 后 `expanded` 清空的差异（`SidebarController` 无公开 `close` 方法，公开终止方法为 `dispose()` 与键盘退出路径）、`manageAltScreen: false` 共享 AltScreen 下无 `1049h`/`1049l`/`2J` 且 DEC 2026 成对闭合。
- **共享模型契约单测（来源：`go-spec` 规则）**：`tests/tui/process-tree-model.test.ts` 针对 6 个导出契约符号做直接单元测试（含纯函数不 mutate 入参 `turns`/`steps`、返回新对象、`computeProcessViewportScroll` 两个连续 `if` 顺序与 `bodyHeight = 0` 边界、`focusRange` 为 `undefined` 与 `revealFocus = false` 分支），不实例化 TUI 控制器。
- **环境边界（来源：`repo 事实`）**：核验命令统一从仓库根执行；TUI 测试依赖 `dist/` 构建产物，定向测试前显式 `pnpm run build`；M6 在汇合点跑完整 `mise run check` 及目标版本真实 `dsh` 的 `DSH_CLI_DSH_BIN=/tmp/dsh-0.4.0-npm/node_modules/.bin/dsh mise run check:integration`（该路径当前实测为 `dshCompat.recommended` 对应的 `0.4.0-alpha.1`，若施工时该路径不存在须先按仓库 `dshCompat.recommended` 准备真实二进制并显式 `DSH_CLI_DSH_BIN` 指定，禁止静默跳过或用低于 `dshCompat.min` 的二进制冒充通过）。

## Draft Plan

- **结构总览**：
  - 分层框图（数据自上而下，模块不反向依赖控制器）：

    ```text
    options.getTurns()（TurnProcessStore / ProcessTurnRecord[]）
            │
            ▼
    src/tui/process-tree-model.ts（新建：纯函数、无类状态、不拼 ANSI 样式）
      ├─ ProcessTreeNode（type）与 buildProcessTreeNodes（节点切分/连续 assistant 拼接/id）
      ├─ processTreeNodeTitle（纯文本标题）
      ├─ sanitizeProcessText / inlineProcessText（文本清洗与单行压缩）
      └─ computeProcessViewportScroll（纯视口 maxScroll / reveal 夹紧计算）
            │                                      │
            ▼                                      ▼
    ProcessInspectorController              SidebarController（仅 Process Tab）
    保留：InspectorNode 字段映射替换、         保留：processFocusId 副作用校正顺序、
    previousFocusIndex 焦点恢复、            末尾焦点校正、toggle 设 revealFocus、
    toggle 不改 revealFocus、open 清展开、    open 保留 processExpanded、
    分组/空态/行/详情 semantic 渲染与键位     分组/空态/行/详情局部 theme 渲染与键位
    ```

  - **职责与接口收窄判据**：新模块是唯一的「过程树数据投影与文本规范化」事实源，不含任何终端控制序列、颜色样式或实例状态；两个控制器通过构造参数已有的 `options.getTurns()` 获取输入，公开 options 与对外签名不变。导出符号严格固定为 1 个类型（`ProcessTreeNode`）加 5 个值函数（`buildProcessTreeNodes`、`processTreeNodeTitle`、`sanitizeProcessText`、`inlineProcessText`、`computeProcessViewportScroll`），其余文本/时长辅助均模块私有。
  - **收益与净复杂度预期（来源：我方裁量）**：价值在于消除约 85–100 行完全同构逻辑的重复维护点（节点接口、40 行节点构建、18 行标题、20 行文本/时长函数、9 行视口数学）并给该事实源配直接单测；新模块本身约 130–170 行（含导出类型、契约注释与私有 helper），所以源码总行数可能接近持平或小增。本重构不用「删行数」冒充收益，验收看重复定义归零、接口只有 6 个符号、两屏行为表征基线零改动通过。
  - **并行与汇合边界**：共享模块在 Wave 1 独立建成，不依赖任何控制器；Wave 2 两个消费控制器分别只改各自 `.ts` 文件，互不引用对方私有成员，并行汇合后无接口对齐债务。
- **关键契约**：
  - 以下片段为「原型契约，非实现代码」（仅表达签名与类型形状）：

    ```ts
    // 原型契约，非实现代码
    export interface ProcessTreeNode {
      id: string
      turnIndex: number
      stepIndex: number
      kind: ProcessStep['kind']
      thinkingText?: string
      thinkingDurationMs?: number
      tool?: HistoryToolEntry
      assistantText?: string
    }

    export function buildProcessTreeNodes(turns: readonly ProcessTurnRecord[]): ProcessTreeNode[]
    export function processTreeNodeTitle(node: ProcessTreeNode): string
    export function sanitizeProcessText(text: string): string
    export function inlineProcessText(text: string): string
    export function computeProcessViewportScroll(input: {
      scroll: number
      bodyHeight: number
      lineCount: number
      focusRange?: { start: number; end: number }
      revealFocus: boolean
    }): { scroll: number; maxScroll: number }
    ```

  - **`buildProcessTreeNodes` 行为契约（来源：repo 事实，等价迁移）**：输入为只读 `turns`，不得修改入参 `turns` 或 `steps` 对象；返回新分配的数组与新分配的节点对象。遍历顺序按 turn 下标再按 `stepIndex`；遇 `assistant` 时，仅当结果数组最后一个元素 `turnIndex` 等于当前 `turnIndex` 且 `kind === 'assistant'` 时把当前 `step.text` 拼到该末节点 `assistantText` 末尾（不 push 新节点，不改其 `id`/`stepIndex`），否则新建节点；`thinking` 节点写 `thinkingText` 与 `thinkingDurationMs`（即使 `durationMs` 为 `undefined` 也保持字段赋值语义等价，不额外增删影响 `in` 判断的键——统一按现状对象字面量 `{ thinkingDurationMs: step.durationMs }` 赋值，与原两函数一致）；`tool` 节点写 `tool: step.tool`。节点 `id` 一律为 `` `${turnIndex}:${turn.turnId}:${stepIndex}` ``。
  - **`processTreeNodeTitle` 行为契约**：返回纯文本（无 ANSI 样式函数包裹）。`thinking`：先经 `sanitizeProcessText` 清洗，取 `extractThinkingHeadline(clean)` 回退私有 `firstLine(clean)`，为空则返回 `Thought · <格式化时长>`，非空则返回 `Thought · <格式化时长> · <标题>`；`assistant`：取 `私有 firstLine(sanitizeProcessText(node.assistantText ?? ''))`，为空返回 `Assistant`，否则 `Assistant · <preview>`；`tool`：`node.tool` 为空返回 `Tool`，否则取 `classifyToolActivity(tool.name, tool.argumentsJson).target`，`target === undefined` 返回 `inlineProcessText(tool.name)`，否则 `` `${inlineProcessText(tool.name)} · ${inlineProcessText(target)}` ``。
  - **`sanitizeProcessText` 与 `inlineProcessText` 行为契约**：`sanitizeProcessText` 把 `\r\n?` 归一为 `\n`，逐行执行 `replaceControlCharacters(stripTerminalSequences(line))` 后再用 `\n` 连接；`inlineProcessText` 在 `sanitizeProcessText(text)` 结果上执行 `replace(/\s+/g, ' ').trim()`。两者均为纯函数。
  - **`computeProcessViewportScroll` 行为契约**：纯函数不修改入参对象。先算 `maxScroll = Math.max(0, input.lineCount - input.bodyHeight)`，局部变量 `scroll = input.scroll`；若 `input.revealFocus` 为真且 `input.focusRange !== undefined` 且 `input.bodyHeight > 0`，**按顺序**执行两个独立判断（非 `else if`）：先 `if (input.focusRange.start < scroll) scroll = input.focusRange.start`，再 `if (input.focusRange.start >= scroll + input.bodyHeight) scroll = input.focusRange.start - input.bodyHeight + 1`；最后 `scroll = Math.max(0, Math.min(scroll, maxScroll))`，返回 `{ scroll, maxScroll }`。调用方各自在拿到结果后给自身 `scroll`/`maxScroll` 字段赋值并设置 `revealFocus = false`，且调用顺序保持在各自焦点校正之后、截取渲染行之前。
  - **调用点替换契约（来源：repo 事实）**：
    - `process-inspector.ts`：用 `ProcessTreeNode` 替代私有 `InspectorNode`，以共享 `buildProcessTreeNodes` / `processTreeNodeTitle` / `sanitizeProcessText` / `inlineProcessText` / `computeProcessViewportScroll` 替换同名私有实现；`nodeTitle` 调用结果原先外层有 `sanitize(nodeTitle(node))` 包装——注意核对：现状 `process-inspector.ts` 的 `appendNode` 中为 `truncateToWidth(sanitize(nodeTitle(node)), ...)`，替换后保留这层调用方 `sanitizeProcessText(processTreeNodeTitle(node))` 外层包装（虽然标题函数内部大多已清洗，tool target/name 均经 `inlineProcessText` 清洗，保留外层调用可确保逐字节输出完全一致，不擅自删外层清洗）；模块私有 `singleLineText` 与 `appendWrappedText`/`appendField` 原样保留。
    - `sidebar.ts`：用 `ProcessTreeNode` 替代私有 `ProcessNode`，共享替换对应函数；`sanitizeProcessText` 与 `inlineProcessText` 同时供 Process Tab 详情/Turn 头现有行调用（调用处仅换函数名，参数与字符串模板一字不动）；局部 `theme`、`padRight`、`wrapPlain`、`charWidth`、`buildLeftVisualLines` 全部原样保留。
  - **可机械锁死的硬不变量（来源：`全局约束` + `repo 事实`）**：导出符号集合恰为上述 6 个（由契约单测断言 `Object.keys` 运行时值导出集合等于 5 个值函数名列表来机械锁定）；`scripts/check-boundaries.mjs` 静态检查保证 `src/tui/process-tree-model.ts` 不引用 `@deepseek-ai/*` 或 `src/bridge`；TypeScript strict `tsc` 检查两控制器调用签名兼容；Wave 1 测试文件在 Wave 2/3 由 git 状态与提交历史计数机械锁死零修改。
- **文件归属**：
  - 新增 `src/tui/process-tree-model.ts`（Wave 1 · M3）：过程树节点类型、节点构建、纯文本标题、文本清洗与视口滚动纯函数的唯一实现。
  - 新增 `tests/tui/sidebar-process.test.ts`（Wave 1 · M1）：`SidebarController` Process Tab 的固定期望值表征测试（只测未改基线，后续里程碑只读）。
  - 新增 `tests/tui/process-inspector-characterization.test.ts`（Wave 1 · M2）：`ProcessInspectorController` 与共享候选行为及差异点相关的补充固定期望值表征测试（不改动既有 `tests/tui/process-inspector.test.ts`）。
  - 新增 `tests/tui/process-tree-model.test.ts`（Wave 1 · M3）：共享纯模型模块的契约单测（含导出键集合、不可变性、边界条件；后续里程碑只读）。
  - 修改 `src/tui/process-inspector.ts`（Wave 2 · M4，独占）：改为从 `./process-tree-model.js` 导入共享契约，删除本文件重复私有实现与仅服务旧 `sanitize` 的 pi-tui import（`replaceControlCharacters`、`stripTerminalSequences`），保留控制器状态/渲染/键位与私有详情 helper。
  - 修改 `src/tui/sidebar.ts`（Wave 2 · M5，独占）：改为从 `./process-tree-model.js` 导入共享契约，删除本文件重复过程私有函数与仅服务旧 `sanitize` 的 pi-tui import（`replaceControlCharacters`、`stripTerminalSequences`），保留 `Quotes` 逻辑、控制器过程状态、焦点校正、局部 `theme` 与详情渲染原逻辑。
  - 修改 `docs/simple-wiki/code/INDEX.md`（Wave 3 · M6，独占）：定点同步 `tui-alt-screen-app-and-chrome`（或实际承载两个控制器的模块条目）的覆盖路径加入新模块与新测试文件、F/A 描述补充共享模型来源，并更新头部验证快照 `revision` 与干净状态说明（遵循 `yes-wiki` `code-SCHEMA`）。
  - 明确只读禁改文件（不属于任何 Milestone owned）：`src/tui/app.ts`、`src/tui/process-store.ts`、`src/tui/renderers.ts`、`src/tui/theme.ts`、`tests/tui/process-inspector.test.ts`、`tests/tui/quote.test.ts`、`package.json`、`CHANGELOG.md`、`mise.toml`、`scripts/` 下所有文件。
- **风险与未决**：
  - 隐式时序耦合风险（来源：repo 事实）：`sidebar.ts` 的 `buildProcessLines` 在循环外会修改 `this.processNodes` 并在焦点失效时改写 `this.processFocusId`，外层随后才读 `built.ranges.get(this.processFocusId)` 计算滚动 reveal。M5 替换节点构建函数时不得把 `this.processNodes` 赋值或焦点校正移到行/范围生成之后，也不得顺手移除该副作用；否则焦点未落在可视区时 `revealFocus` 会按错误范围计算。
  - 等价表面差异漏检风险（来源：repo 事实）：inspector 的 `nodeTitle` 外层还有一层 `sanitize` 包装、两屏 `tool` 空值判断写法略异、字符格式化 `durationMs < 0` 与 `NaN` 分支若重写顺序改变可能产生边界差异。防线是**逐行等价迁移而非重写优化**，由 M1/M2 固定期望表征测试与 M3 边界单测双重证伪。
  - 并行构建产物交叉污染风险（来源：repo 事实）：仓库测试从共享 `dist/` 目录导入编译结果，两个并行 worker 若在同一工作树同时执行构建会互相覆盖 `dist/` 造成假红或假绿。防线写入实施层验证约定：同一 Wave 并行施工必须在各自独立且已完成锁定依赖安装的工作区中构建与测试（具体依赖安装命令见实施层验证约定），波末由集成方合入 owned 文件后再做一次集成树复验。
  - 测试基线自我复制风险（来源：repo 事实）：Wave 1 的 M3 模型单测与 M1/M2 表征测试并行编写，三者期望值都源自当前未改两屏代码的事实而非互相引用；若仅依赖 M3 单测通过就替换控制器，理论上有模型与两屏共同理解偏差风险。防线是 M4/M5 接入后必须跑**冻结未改的 M1/M2 控制器级表征测试**（直接跑真实控制器而非 mock 模型），外加既有 13 个 Inspector 专项测试与全量套件交叉验证。
  - 未决项：无。所有共享边界与行为取舍已在 Round-Table 拍板；若 Strict 评审发现新的现状等价矛盾，按评审结论修订计划文档后再评，不向源码扩散。
- **里程碑方向**（可选）：
  - 第一组（表征基线与共享纯模型契约，互相文件互斥、可并行）：建立两屏固定期望基线与独立纯模型模块。
  - 第二组（两个消费控制器分别接入共享模型，文件互斥、可并行）：各自通过本屏未改表征基线与既有专项测试。
  - 第三组（汇合全量与真实集成回归、重复消除机械核验、Code Wiki 定点同步）：串行汇合收口。

## Implement Plan

- **推进拓扑**：`Wave 1 (M1 ∥ M2 ∥ M3) → Wave 2 (M4 ∥ M5) → Wave 3 (M6)`（mixed DAG）。Wave 1 三个 Milestone 的 `可动文件范围` 两两不相交且无相互依赖（两份独立表征测试文件、一份新建共享模块加其独立单测文件）；Wave 2 的 M4（`src/tui/process-inspector.ts`）依赖 M2 与 M3，M5（`src/tui/sidebar.ts`）依赖 M1 与 M3，二者源码文件互斥且只消费 Wave 1 已冻结的共享签名与只读测试；M6 依赖 M4 与 M5 串行汇合。Wave 与冲突由 `scripts/plan-graph.mjs`（随 `split.sh`）机械算出 `waves.json` 校验，不靠口头声明。
- **验证主题地图**：
  - M1：Sidebar Process Tab 现状行为表征基线（在未改 `src/` 上通过、固定期望硬编码）。
  - M2：Process Inspector 与共享候选及差异点补充表征基线（在未改 `src/` 上通过，不动既有专项测试文件）。
  - M3：共享纯模型模块 6 符号契约与边界单测（纯 TDD 先红后绿、不 mutate 入参、不依赖 TUI）。
  - M4：`process-inspector.ts` 接入共享模型后私有重复符号清零、本屏表征与既有 13 项专项测试零改动全绿。
  - M5：`sidebar.ts` 接入共享模型后私有过程重复符号清零、本屏表征与既有 Sidebar/Quote 测试零改动全绿，焦点副作用校正顺序不变。
  - M6：汇合后冻结测试历史计数核验、全量静态与单测门禁、真实 `dsh` 集成门禁、Code Wiki 定点同步与干净工作区检查。
- **验证与机械门禁约定**：
  - **Git 与并行隔离纪律（来源：`coding.md` 与仓库测试加载 `dist/` 事实）**：本计划固定施工基点为已发布 tag `v0.1.3`（commit `d3dfef80d6ffada6caba471097a6b1dfda6e51b8`），集成基线分支从 `v0.1.3` 切出；若 Human 批准施工时要求改用其他基点，须先把本计划所有 `v0.1.3` 锚点引用统一改为新基点 tag/SHA 并重跑 `split.sh` 与评审，施工者不得自行替换基点；每个 Milestone 只 add 并提交自己的 `可动文件范围`（禁止 `git add -A` 或 `git commit -a`），禁止 push、禁止打/移动 tag、禁止改写已合入提交历史。Wave 1 与 Wave 2 内的并行 Milestone **必须在各自独立的 git worktree（从该 Wave 起点的同一集成基线 commit 切出分支）中分别构建、测试与提交**；**每个新建 worktree checkout 后、首次执行任何 `pnpm run`/`node --test`/`tsc` 命令前，必须在该 worktree 内先执行 `pnpm install --frozen-lockfile`**（利用本机 pnpm store 链接依赖，不修改 `pnpm-lock.yaml`），否则 `node_modules/` 被 gitignore 不随 worktree 复制而找不到构建依赖；集成方按各自 owned 文件合回集成分支（同 Wave 文件互斥无内容冲突），并在**集成工作树合入整波全部提交后**重跑该波全部 Milestone 的核验基线作为波闸门（防止单一 worker 自测通过但合并后组合失败，也防止同树并行写 `dist/` 交叉污染）。若 Orchestrator 选择串行执行同一 Wave 各节点，在同一工作树串行构建测试也满足基线，但 DAG `依赖` 声明保持不变。
  - **节点派发包契约（切片自足）**：每次向执行者只派发当前一个 `Milestone-N.md` 切片路径、`waves.json` 路径，以及本节点必需的上游契约三件套（`Decision.md`、`Draft.md`、`Implement.md` 的精确文件路径），并声明禁止读取其他 Milestone 切片、不传后续节点或聊天历史。其中 `Decision.md` 提供 `Testing Decisions` 矩阵与全局约束，`Draft.md` 提供共享签名与精确行为契约，`Implement.md` 提供 worktree 依赖准备/派发包/MAJOR 台账规则。严禁只发裸 `Milestone-N.md` 而不附上述契约文件。
- **测试运行环境**：仓库 `tests/tui/*.test.ts` 从 `../../dist/` 导入（repo 事实），因此任何修改 `src/` 的 Milestone 定向测试命令都以 `pnpm run build` 开头；纯测试 Milestone（M1/M2）在未改 `src/` 基线上以 `mise run check` 确认基线绿后编写测试并运行 `pnpm run build && ... node --test`。所有核验命令直接执行并检查退出码为 `0`，禁止用无 `pipefail` 的管道截断输出后取 `tail` 退出码。
  - **冻结测试机械闸门**：三个 Wave 1 测试文件（`tests/tui/sidebar-process.test.ts`、`tests/tui/process-inspector-characterization.test.ts`、`tests/tui/process-tree-model.test.ts`）在 Wave 2 与 Wave 3 只读。在 Wave 2/3 每个 Milestone **`git commit` 之前**必须运行 `test -z "$(git status --porcelain -- tests/tui/sidebar-process.test.ts tests/tui/process-inspector-characterization.test.ts tests/tui/process-tree-model.test.ts)"`（有输出即非零退出，证明这三个文件自 Wave 1 提交后在工作区/暂存区均零改动）；M6 在集成提交历史上额外核验每个文件提交计数恰为 `1`（只被其创建 Milestone 提交过一次）。同理 `package.json` 与 `CHANGELOG.md` 用 `test -z "$(git status --porcelain -- package.json CHANGELOG.md)"` 在提交前锁死零改动。
  - **静态与类型门禁**：每个改 `src/` 的 Milestone 显式运行 `pnpm run typecheck` 与 `pnpm run check:boundaries`；M6 跑完整 `mise run check`（含 `check:static` 全部门禁与 protocol/bridge/cli/tui 四组测试）与真实 `dsh` 的 `DSH_CLI_DSH_BIN=/tmp/dsh-0.4.0-npm/node_modules/.bin/dsh mise run check:integration`。所有 Milestone 闸门注记统一采用 go-spec 通用句式，集成闸门在整波合入后执行。
- **提交纪律**：遵循 Conventional Commits（M1 `test(tui): ...`、M2 `test(tui): ...`、M3 `feat(tui): ...` 或 `refactor(tui): ...` 内部模型模块、M4/M5 `refactor(tui): ...`、M6 `docs(wiki): ...`）；提交信息标注对应 Milestone；每个 Milestone 只包含一个完整逻辑变更，工作区完工时无遗留未跟踪源码文件或临时 worktree 残留（临时并行 worktree 由集成方在整波 PASS 合入后清理）。

### MAJOR 台账（critic-strict Round 1 `PASS` 携带 MAJOR 的闭环记录）

| 问题 | 影响 | 责任 | 最迟关闭点 | 状态 |
| --- | --- | --- | --- | --- |
| M-1 裸节点切片不含 Testing Decisions 与 Draft 契约 | worker 按默认只收切片时缺矩阵/签名契约 | Orchestrator | 交付 Human 施工决策前 | RESOLVED（Implement Plan 新增节点派发包契约：派发当前一个 Milestone 切片 + waves.json + Decision/Draft/Implement 三件套并禁读其他节点切片） |
| M-2 左右键/滚轮事实笔误与空占位/diff 差异漏列 | 表征测试可能写错现状期望或漏锁行为差异 | Orchestrator | 交付 Human 施工决策前 | RESOLVED（Problem Statement 第 3、7 条与 Testing Decisions、M1/M2 验收标准已按源码核实修正并纳入固定期望场景） |
| M-3 公开 API（含 type-only 与 options 形状）零变化缺机械门禁 | 误删 type-only 导出或放宽 options 字段类型时现有测试不报 | Orchestrator | 交付 Human 施工决策前 | RESOLVED（M5 保留 type-only 导出；M6 含模块导出/原型方法 getter 固定清单断言、`.d.ts` 导出存在检查及 options 声明块与 `v0.1.3` 逐字相等 python 断言，已在基线实测绿并做差异反例验证） |
| M-4 总览允许 `v0.1.3` 之后基点但 M6 固定比 `v0.1.3` | 后续基点合法施工被 M6 恒误阻 | Orchestrator | 交付 Human 施工决策前 | RESOLVED（统一固定基点 tag `v0.1.3` / commit `d3dfef8`，所有零改动比较统一为 `git diff v0.1.3..HEAD`；换基点须改锚点重审） |
| M-5 `code-check.sh` 始终退出 0，单看退出码假绿 | `CODE_MISSING_PATHS>0` 等异常仍被当通过 | Orchestrator | 交付 Human 施工决策前 | RESOLVED（M6 核验与 Task-2 改为捕获输出 + here-string `grep -qx` 对四个字段逐行精确断言） |
| M-6 新 worktree 无 `node_modules/` 直接跑 build 失败 | 并行 worktree 找不到 `tsc` 等依赖命令 | Orchestrator | 交付 Human 施工决策前 | RESOLVED（Implement Plan 强制每个新 worktree 先 `pnpm install --frozen-lockfile` 再构建测试） |
| R2-M1 初版 API 检查只 grep 声明名未锁 options 字段形状 | options 字段类型放宽仍可能漏过 | Orchestrator | 交付 Human 施工决策前 | RESOLVED（Round 2 复核补充 options 声明块与 `v0.1.3` 逐字相等 python 比对命令并实测绿/差异反例） |
| R2-M2 M2 空正文“只有标签行”措辞漏了 `'    '` 空白行 | M2 若按字面写行数组必误红 | Orchestrator | 交付 Human 施工决策前 | RESOLVED（实测 `wrapTextWithAnsi('', w)` 返回 `['']`，M2 验收与 Testing Decisions 已改为精确断言 `'    '` 行） |

## Milestone-1

Sidebar Process Tab 现状行为表征测试基线

- 验证主题：在未修改任何 `src/` 代码的前提下，用固定期望值测试锁定 `SidebarController` Process Tab 的当前分组、标题、展开详情、焦点/展开/滚动状态与生命周期行为，补齐现有测试薄弱区。
- 核验基线：先运行 `mise run check` 确认未改基线退出码 0，编写测试后运行 `pnpm run build && pnpm run typecheck && node --test tests/tui/sidebar-process.test.ts`；要求退出码 0、全部测试 pass 且 `git status --porcelain` 只含 `tests/tui/sidebar-process.test.ts` 一个未跟踪新文件。
- 依赖：无
- 可动文件范围：`tests/tui/sidebar-process.test.ts`
- 来源：D3 表征基线前置、D2 行为零变化、Problem Statement 测试覆盖不均衡

### Task-1

编写 Sidebar Process Tab 固定期望值表征测试（来源：D3、D2、Out of Scope 差异保留）

- 验收标准：新文件通过 `SidebarController` 公开 API（构造 options 传 `getTurns`、`handleInput`、`open`、`dispose`、键盘 Esc 退出输入路径、`render`、`getScreenLines` 及现有公开 getter）驱动（不调用不存在的公开 `close` 方法）；覆盖 Round-Table `Testing Decisions` 矩阵中全部 Sidebar 场景（连续与跨 turn 的 assistant 合并与 id 稳定性、空 `steps` turn 不输出该 turn 的 Turn 头与全空两行空态、thinking/assistant/tool 标题格式与 `durationMs` 边界、含 ANSI/控制字符/回车换行清洗、局部 `theme` 节点行 marker/caret/颜色格式、详情只含非空 summary/error/diff 且无标签行且 thinking 用 muted 而 assistant 裸色、toggle 时设 `revealFocus`、焦点失效跳末尾、`processExpanded` 跨 Esc 退出或 `dispose()` 后重新 `open()` 保留、`manageAltScreen: false` 下 DEC 2026 成对且无 `1049h`/`1049l`/`2J`、空 thinking/assistant 的 `(empty)` 占位与含空串/非空 `diff` 的截断省略号规则；左方向键切回 Quotes、右方向键忽略、`handleSgrMouse` 在 Process Tab 侧栏与分栏左栏的滚轮行为；支持宽度下每行 `visibleWidth <=` 实际侧栏行宽）；期望值硬编码为字面量，禁止把被测 `buildProcessNodes` 逻辑复写进测试 helper 计算期望值（可用 `stripTerminalSequences` 处理输出行做纯文本断言，但样式相关断言须保留原始 ANSI 行片段断言）。
- 可动文件范围：`tests/tui/sidebar-process.test.ts`
- 依赖：无（只消费当前基线 `src/tui/sidebar.ts` 已导出的 `SidebarController` 与既有 `tests/tui/memory-terminal.ts`）
- 固有风险：测试期望值抄错现状行为或写成恒真断言；`sidebar.ts` 宽度内部有最小 20 列逻辑虚拟网格，断言宽度时须区分「实际终端列宽」（本计划已在 T9 把发射宽度钳到真实宽度）与内部计算宽度，禁止把测试写成要求小终端输出 20 宽行。

- [ ] 在未改 `src/` 干净基线上运行 `mise run check` 记录基线绿，编写 `tests/tui/sidebar-process.test.ts` 覆盖上述全部场景与固定字面量期望
- [ ] 运行 `pnpm run build && pnpm run typecheck && node --test tests/tui/sidebar-process.test.ts` 确认首次通过且退出码 0
- [ ] 敏感性反例验证：临时把其中至少 2 处不同类别的期望（一处分组/Turn 头文本、一处展开详情字段或 ANSI 片段）改错运行测试确认变红失败，再还原正确期望并复跑绿（全程不改 `src/`）
- [ ] 核验 `git status --porcelain` 仅有 `tests/tui/sidebar-process.test.ts` 后原子提交本文件（信息如 `test(tui): characterize sidebar process tab behavior`）

> Milestone-1 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

## Milestone-2

Process Inspector 差异行为与共享候选补充表征基线

- 验证主题：在不修改既有 `tests/tui/process-inspector.test.ts` 的前提下，用新测试文件固定锁定 `ProcessInspectorController` 的共享候选函数输出与 7 组屏间差异点现状，作为 Wave 2 M4 替换私有函数时的行为对照。
- 核验基线：先运行 `mise run check` 确认基线绿；编写后运行 `pnpm run build && pnpm run typecheck && node --test tests/tui/process-inspector-characterization.test.ts tests/tui/process-inspector.test.ts`；要求退出码 0、全部测试通过，且 `git status --porcelain` 仅含 `tests/tui/process-inspector-characterization.test.ts` 一个新文件。
- 依赖：无
- 可动文件范围：`tests/tui/process-inspector-characterization.test.ts`
- 来源：D3 表征基线前置、D2 差异保留、Problem Statement 7 组分化行为

### Task-1

编写 Inspector 差异与共享候选表征测试（来源：D3、D2、Out of Scope）

- 验收标准：新文件通过 `ProcessInspectorController` 公开入口驱动并硬编码固定期望：覆盖连续/跨 turn/被分隔 assistant 的节点合并数量与 `focusId` 落在起始 `stepIndex` 对应 id 上的表现（展开合并节点只展开合并文本不重复首片）、空 `steps` turn 输出 Turn 头（含 `turnId`、`status`、`userText` 内联清洗）与 `  (no process nodes)` 行、全空时单行空态原文、工具三态（`finished === false` 的 `◌ interrupted/pending`、`ok === false` 的 `✗ failed`、正常 `✓ done`）节点行标记与状态图标及 focused 行 `›`/`semantic.bold` 样式、展开详情完整字段顺序（thinking/assistant 标签行与正文、工具 `status:`/`argumentsJson:` 空串为 `(未记录)`/`summary:` 空串为 `(empty)`/`error` 含空串判定/`diff:` 与 `singleLineText` 无省略号行）、空 thinking/空 assistant 在标签行之后追加一行精确 4 空格正文行 `'    '`（实测 `wrapTextWithAnsi('', w)` 返回 `['']` 经 `` `${indent}${line}` `` 拼接产生，用原始行 `'    '` 断言而非仅去色文本），无 `(empty)` 占位；而 sidebar 输出 `'    (empty)'`（thinking 带 muted、assistant 裸色）、焦点失效按 `previousFocusIndex` 夹紧恢复而非直接跳末尾（构造旧焦点中间节点 id 消失后检查 `focusedNodeId` 与滚动位置）、toggle 后 `revealFocus` 不被置真（先手动滚动离开焦点再 toggle，断言滚动位置不因 toggle 跳回焦点）、`open()` 清空 `expanded` 集合、PgUp/PgDn 与 SGR 鼠标滚轮滚动步长、`Ctrl+C` running/idle 分支、`q`/`Esc`/`Ctrl+T` 关闭路径；保留 `20/40/80/120` 列下每行宽度不超限断言。
- 可动文件范围：`tests/tui/process-inspector-characterization.test.ts`
- 依赖：无（不修改也不依赖 M1 文件，只消费当前未改 `process-inspector.ts` 公共接口）
- 固有风险：toggle `revealFocus` 保持原值的测试设计若先调 `toggle` 再滚动就测不出差异——必须先滚动（`scrollBy` 私有不可直接调，通过 SGR 鼠标滚轮或 `PageDown`/`PageUp` 公开输入路径滚动）再 toggle 才能锁定 `revealFocus` 状态差异；既有 `process-inspector.test.ts` 为只读参照，严禁修改。

- [ ] 在未改 `src/` 基线上确认 `node --test tests/tui/process-inspector.test.ts`（先 `pnpm run build`）绿，编写新表征测试文件覆盖上述差异点与固定字面量期望
- [ ] 运行 `pnpm run build && pnpm run typecheck && node --test tests/tui/process-inspector-characterization.test.ts tests/tui/process-inspector.test.ts` 确认全部通过退出码 0
- [ ] 敏感性反例验证：临时改错至少 2 处关键期望（一处空 turn/详情字段期望、一处焦点或滚动位置期望）确认测试变红，再还原正确期望复跑绿（不改 `src/`）
- [ ] 核验 `git status --porcelain` 仅有新测试文件后原子提交本文件（信息如 `test(tui): characterize inspector shared-model boundaries`）

> Milestone-2 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

## Milestone-3

共享纯模型模块与契约单测（Wave 1 冻结接口）

- 验证主题：独立实现 `src/tui/process-tree-model.ts` 的 6 个契约符号（逐行等价迁移自当前两屏同构实现），通过直接契约单测锁定行为与接口宽度，供 Wave 2 两个控制器并行消费。
- 核验基线：`pnpm run build && pnpm run typecheck && pnpm run check:boundaries && node --test tests/tui/process-tree-model.test.ts` 退出码 0 且全部测试通过；`git status --porcelain` 仅含本 Milestone 两个 owned 路径改动。
- 依赖：无
- 可动文件范围：`src/tui/process-tree-model.ts`, `tests/tui/process-tree-model.test.ts`
- 来源：D1 共享边界、D4 Wave 1 冻结契约、Draft 关键契约

### Task-1

契约单测先行（TDD 红）（来源：Draft 关键契约、Testing Decisions）

- 验收标准：测试文件仅 import `../../dist/tui/process-tree-model.js`（运行时值导入）与类型、pi-tui `stripTerminalSequences`/`visibleWidth` 及必要的夹具类型；直接断言：① `Object.keys(mod).sort()` 严格等于 5 个值函数名排序数组 `['buildProcessTreeNodes', 'computeProcessViewportScroll', 'inlineProcessText', 'processTreeNodeTitle', 'sanitizeProcessText']`；② `buildProcessTreeNodes` 输出节点切分、`id` 公式、连续同 turn assistant 拼接与跨 turn 不合并、非连续 assistant 分段、字段赋值形状符合契约，且不修改入参 `turns`/`steps`（深冻结 `Object.freeze` 入参后调用不抛错且入参不变，返回节点为新对象）；③ `processTreeNodeTitle` 对 thinking heading/首行回退/时长边界、assistant 空白、tool target 有无返回纯文本；④ `sanitizeProcessText` 与 `inlineProcessText` 对 `\r\n` 与 `\n`、ANSI CSI/OSC 序列与控制字符处理符合契约；⑤ `computeProcessViewportScroll` 纯函数返回新对象不改入参，覆盖 `revealFocus: false`、`focusRange: undefined`、`bodyHeight: 0`、上越界与下越界及「上越界修正后不再触发下越界」和「仅下越界修正」两类顺序敏感场景。
- 可动文件范围：`tests/tui/process-tree-model.test.ts`
- 依赖：无（测试描述 Draft 契约，不调用旧控制器私有函数）
- 固有风险：测试若 import `src/` 源码而非 `dist/` 会绕过构建门禁——统一 import `../../dist/tui/process-tree-model.js`，与仓库其余测试保持一致；`Object.freeze` 数组元素需同时冻结每个 `turn` 与 `steps` 数组及 `step` 对象才能证明不 mutate 嵌套对象。

- [ ] 先写 `tests/tui/process-tree-model.test.ts`（此时 `src/tui/process-tree-model.ts` 尚不存在），运行 `pnpm run build` 后执行 `node --test tests/tui/process-tree-model.test.ts` 确认因模块缺失失败（红）
- [ ] 确认失败原因为目标模块/导出缺失而非测试语法错误后进入 Task-2

### Task-2

实现共享纯模型模块（TDD 绿与契约冻结）（来源：D1、Draft 关键契约）

- 验收标准：`src/tui/process-tree-model.ts` 导出且仅导出 Draft 规定的 1 个类型与 5 个值函数（编译期 `export` 只有 `ProcessTreeNode` 类型及 5 个函数；`firstLine`/`formatDuration` 等为非导出模块私有函数）；逻辑从 `sidebar.ts` 与 `process-inspector.ts` 当前相同实现逐行等价迁移（`tool` 空值统一按 `tool === undefined` 或 `!tool` 对类型内输入等价处理，注释注明对齐两屏公共语义）；`sanitizeProcessText` 使用 pi-tui 的 `replaceControlCharacters` 与 `stripTerminalSequences`；模块只 import `pi-tui` 指定函数、`./activity-wave.js` 的 `classifyToolActivity`/`extractThinkingHeadline` 以及 type-only 的 `ProcessStep`/`ProcessTurnRecord`/`HistoryToolEntry`，零运行时业务依赖与副作用；Task-1 契约单测转绿且 Wave 2 消费方所需签名无偏差。
- 可动文件范围：`src/tui/process-tree-model.ts`
- 依赖：Task-1（本 Milestone 内）
- 固有风险：不导出多余 helper 凑便利；不修改 `processTreeNodeTitle` 返回字符串格式中的间隔符（统一为 ` · ` 半角空格点空格）或时长单位精度规则（`<1000` 为四舍五入 ms，`>=1000` 且 `<10000` 保留 1 位小数 s，`>=10000` 取整 s）。

- [ ] 实现 `src/tui/process-tree-model.ts` 并运行 `pnpm run build && pnpm run typecheck && pnpm run check:boundaries && node --test tests/tui/process-tree-model.test.ts` 全绿
- [ ] 提交前运行 `test -z "$(git status --porcelain -- package.json CHANGELOG.md)"` 并核对 `git status --porcelain` 只含本 Milestone 两个 owned 文件后原子提交二者

> Milestone-3 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

## Milestone-4

`process-inspector.ts` 接入共享过程树模型

- 验证主题：将 `ProcessInspectorController` 的重复节点类型/构建/标题/文本清洗/视口数学替换为 Wave 1 冻结的共享模块调用，删除私有重复实现，在公开签名、分组/详情/焦点/键位代码不动的前提下通过本屏全部冻结表征与既有专项测试。
- 核验基线：`pnpm run build && pnpm run typecheck && pnpm run check:boundaries && node --test tests/tui/process-inspector-characterization.test.ts tests/tui/process-inspector.test.ts tests/tui/process-tree-model.test.ts` 全部通过退出码 0；提交前 `test -z "$(git status --porcelain -- tests/tui/sidebar-process.test.ts tests/tui/process-inspector-characterization.test.ts tests/tui/process-tree-model.test.ts package.json CHANGELOG.md)"` 退出码 0；`! grep -qE 'function buildNodes\(|interface InspectorNode|function nodeTitle\(|function formatDuration\(' src/tui/process-inspector.ts` 退出码 0。
- 依赖：Milestone-2, Milestone-3
- 可动文件范围：`src/tui/process-inspector.ts`
- 来源：D1、D2、D5、Draft 文件归属与调用点替换契约

### Task-1

替换 `process-inspector.ts` 私有重复实现（来源：Draft 调用点替换契约、D5）

- 验收标准：仅从 `./process-tree-model.js` import `ProcessTreeNode`（type）、`buildProcessTreeNodes`、`processTreeNodeTitle`、`sanitizeProcessText`、`inlineProcessText`、`computeProcessViewportScroll`（允许按需子集或全部 6 符号，但禁止重复定义同名本地函数）；删除私有 `InspectorNode`、`NodeRange`（若 `ranges` 类型改用内联或保留等价类型别名须接口内部自洽且不导出）、`buildNodes`、`nodeTitle`、`formatDuration` 与本地重复 `sanitize`/`inlineText`（本地保留薄私有转发或全部调用点改用共享名均可，但 `grep` 基线禁止保留上述列出的旧函数/接口定义行）；`replaceControlCharacters` 与 `stripTerminalSequences` 若删除 `sanitize` 后无其他使用点则从 `@earendil-works/pi-tui` import 中移除；`appendNode` 中原 `truncateToWidth(sanitize(nodeTitle(node)), Math.max(1, cols - 8), '')` 的清洗与截断顺序保持等价（例如 `sanitizeProcessText(processTreeNodeTitle(node))` 或不改变结果的等价表达式，输出逐字节一致）；`previousFocusIndex` 焦点恢复、`toggleFocused` 不设 `revealFocus`、`open()` 清 `expanded`、Turn 分组遍历 `turns`、空态文案、详情字段顺序与 `semantic.*` 样式、`appendWrappedText`/`appendField`/`singleLineText` 及全部键位逻辑一字不动；滚动计算改为调用 `computeProcessViewportScroll` 后把返回 `scroll`/`maxScroll` 写回实例字段并设 `this.revealFocus = false`（调用位置在原 `this.maxScroll`/`focusedRange` 计算的同一代码位置，不改变后续 `frame` 截取）；公开类签名与 `ProcessInspectorOptions` 不变。
- 可动文件范围：`src/tui/process-inspector.ts`
- 依赖：Milestone-2 冻结表征测试、Milestone-3 共享模块契约
- 固有风险：把 `focusedRange` 的计算放到 `computeProcessViewportScroll` 之后会导致旧顺序语义微调——保持先由当前 `focusId` 查 `ranges.get` 得到 `focusRange`、再调用纯函数的顺序；私有接口类型删除后 `ContentLayout.ranges` 的 Map value 类型改为 `{ start: number; end: number }` 结构等价类型即可，不得引入跨文件导出。

- [ ] 在独立 worktree（或串行基线树）从 Wave 2 起点提交 checkout，确认工作区干净且 M2/M3 已合入
- [ ] 编辑 `src/tui/process-inspector.ts` 完成替换与旧私有定义/import 清理，先不运行任何测试更新命令
- [ ] 运行 `pnpm run build && pnpm run typecheck && pnpm run check:boundaries && node --test tests/tui/process-inspector-characterization.test.ts tests/tui/process-inspector.test.ts tests/tui/process-tree-model.test.ts` 确认退出码 0
- [ ] 运行上述旧重复符号 `grep` 断言与冻结测试/日志文件 `git status --porcelain` 为空断言（全部退出码 0），核对 `git status --porcelain` 仅有 `src/tui/process-inspector.ts` 一个修改文件
- [ ] 原子提交 `src/tui/process-inspector.ts`（信息如 `refactor(tui): use shared process tree model in inspector`）；若同 Wave 并行，交由集成方合入集成分支后在集成树复跑本基线

> Milestone-4 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

## Milestone-5

`sidebar.ts` 接入共享过程树模型

- 验证主题：将 `SidebarController` Process Tab 的重复节点类型/构建/标题/文本清洗/视口数学替换为共享模块调用，保留 `Quotes` 逻辑、焦点副作用校正顺序、toggle `revealFocus` 行为与局部 `theme` 详情渲染不变，通过未改表征基线与既有测试。
- 核验基线：`pnpm run build && pnpm run typecheck && pnpm run check:boundaries && node --test tests/tui/sidebar-process.test.ts tests/tui/quote.test.ts tests/tui/process-tree-model.test.ts` 全部通过退出码 0；提交前 `test -z "$(git status --porcelain -- tests/tui/sidebar-process.test.ts tests/tui/process-inspector-characterization.test.ts tests/tui/process-tree-model.test.ts package.json CHANGELOG.md)"` 退出码 0；`! grep -qE 'function buildProcessNodes\(|interface ProcessNode|function processNodeTitle\(|function formatDuration\(' src/tui/sidebar.ts` 退出码 0。
- 依赖：Milestone-1, Milestone-3
- 可动文件范围：`src/tui/sidebar.ts`
- 来源：D1、D2、D5、Draft 文件归属与风险

### Task-1

替换 `sidebar.ts` 过程模型私有重复实现（来源：Draft 调用点替换契约、D2、D5）

- 验收标准：仅从 `./process-tree-model.js` import `ProcessTreeNode`（type）、`buildProcessTreeNodes`、`processTreeNodeTitle`、`sanitizeProcessText`、`inlineProcessText`、`computeProcessViewportScroll`（按需子集或全部）；删除私有 `ProcessNode`、`buildProcessNodes`、`processNodeTitle`、`firstLine`、`formatDuration` 及本地 `sanitize`/`inlineText`（其 Process Tab 调用点全部改用 `sanitizeProcessText`/`inlineProcessText`，参数与字符串模板不变），保留 `charWidth`/`wrapPlain`/`padRight`/`buildLeftVisualLines` 与全部 `Quotes` 代码不动；若 `replaceControlCharacters`/`stripTerminalSequences` 在本文件除已删 `sanitize` 外无使用点则从 `@earendil-works/pi-tui` import 移除（有则用则保留）；`buildProcessLines` 内仍保持 `const nodes = buildProcessTreeNodes(turns)` → `this.processNodes = nodes` → 焦点失效校正 `this.processFocusId` → 遍历 `nodes` 分组生成 `lines`/`ranges`（含原 `lastTurn`/`node.turnIndex` 逻辑、局部 `theme` ANSI 拼接与 `innerW = Math.max(8, width - 4)` 详情逻辑）的原顺序；外层 `render()` 在取 `built` 后用 `this.processFocusId` 从 `built.ranges` 取 `focusRange`、调用 `computeProcessViewportScroll` 并写回 `this.processScroll`/`this.processMaxScroll` 与 `this.processRevealFocus = false`；公开类型与运行时导出完全不变：显式保留 `export type SidebarControllerOptions = SidebarOptions`、`export interface SidebarOptions`、导出常量与 `isSidebar*` 函数，公开方法/getter 不变。
- 可动文件范围：`src/tui/sidebar.ts`
- 依赖：Milestone-1 冻结表征测试、Milestone-3 共享模块契约
- 固有风险：删除本地 `sanitize`/`inlineText` 时误改 `buildLeftVisualLines` 或 Quotes 渲染——`Quotes` 不使用这两个函数（已核），但编辑替换必须用精确函数作用域替换，不得全文全局替换改变无关标识符；`wrapTextWithAnsi` 仍被详情使用必须保留其 pi-tui import。

- [ ] 在独立 worktree（或串行基线树）从 Wave 2 起点提交 checkout，确认工作区干净且 M1/M3 已合入
- [ ] 编辑 `src/tui/sidebar.ts` 完成共享替换与私有定义/import 清理
- [ ] 运行 `pnpm run build && pnpm run typecheck && pnpm run check:boundaries && node --test tests/tui/sidebar-process.test.ts tests/tui/quote.test.ts tests/tui/process-tree-model.test.ts` 确认退出码 0
- [ ] 运行旧重复符号 `grep` 断言与冻结测试/日志文件 `git status --porcelain` 为空断言，核对 `git status --porcelain` 仅有 `src/tui/sidebar.ts` 一个修改文件
- [ ] 原子提交 `src/tui/sidebar.ts`（信息如 `refactor(tui): use shared process tree model in sidebar`）；若同 Wave 并行，交由集成方合入集成分支后在集成树复跑本基线

> Milestone-5 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

## Milestone-6

汇合全量回归、公开 API 快照核验、重复消除核验与 Code Wiki 同步

- 验证主题：在 Wave 2 两个接入提交都已合入的集成树上验证无组合回归、冻结测试历史零篡改、两控制器公开 API（模块导出、类原型方法/getter、导出类型声明）与基线逐字一致、旧重复定义清零，定点同步 Code Wiki 使新共享模块入图并用字段断言防假绿。
- 核验基线：依次执行且每步退出码均须为 0（首步 `mise run check` 负责重建最新 `dist/` 与 `.d.ts`）：① 冻结测试历史计数断言 `test "$(git log --format=%H -- tests/tui/sidebar-process.test.ts | wc -l | tr -d ' ')" = "1"` 及 `process-inspector-characterization.test.ts`、`process-tree-model.test.ts` 同样计数为 `1`；② `mise run check` 与 `DSH_CLI_DSH_BIN=/tmp/dsh-0.4.0-npm/node_modules/.bin/dsh mise run check:integration`（日志确认被测版本与指定二进制 `--version` 一致）；③ 基线区间零改动断言 `test -z "$(git diff v0.1.3..HEAD -- package.json CHANGELOG.md src/tui/app.ts src/tui/process-store.ts)"`；④ 两控制器公开 API 断言（下方 Task-1 给出的完整 `node --input-type=module -e` 命令、3 条 `.d.ts` 类型导出 `grep` 与 `options` 声明块逐字比对 python 断言命令）。M6 文档提交后在干净工作区另执行捕获输出并逐字段 `grep -qx` 断言的 `code-check.sh` 命令（见 Task-2，禁止只看脚本退出码）。
- 依赖：Milestone-4, Milestone-5
- 可动文件范围：`docs/simple-wiki/code/INDEX.md`
- 来源：D4、D5、D6、Draft 文件归属、yes-wiki Code Wiki 定点同步规则

### Task-1

汇合门禁与净收益/契约审计（来源：D4、D5、D6、Constraints）

- 验收标准：在含 M1–M5 全部提交的干净集成工作树通过 `## Milestone-6` 核验基线 ①②③ 全部命令；并运行以下公开 API 运行时与类型声明断言命令（均已在本计划编写时的基线 `dist/` 实测退出码 0）：`node --input-type=module -e 'import assert from "node:assert/strict"; import * as sb from "./dist/tui/sidebar.js"; import * as pi from "./dist/tui/process-inspector.js"; assert.deepEqual(Object.keys(sb).sort(), ["SIDEBAR_MIN_MAIN_WIDTH","SIDEBAR_MIN_WIDTH","SIDEBAR_SPLIT_MIN_COLS","SidebarController","isSidebarCloseKey","isSidebarOpenKey"]); assert.deepEqual(Object.getOwnPropertyNames(sb.SidebarController.prototype).sort(), ["buildProcessLines","buildQuoteCardLines","buildQuoteFooter","cancelClearConfirm","cancelEdit","clearTimers","computeDims","constructor","dispose","findQuoteAnchors","finish","getScreenLines","handleEditingKey","handleInput","handleProcessKey","handleQuotesKey","handleSgrMouse","open","positionLeftOnLatest","refresh","render","renderLeftLine","renderTabBar","showToast","switchTab","syncLeftToActiveCard","triggerActionSend"]); assert.deepEqual(Object.keys(pi).sort(), ["ProcessInspectorController"]); assert.deepEqual(Object.getOwnPropertyNames(pi.ProcessInspectorController.prototype).sort(), ["appendNode","appendNodeDetails","buildContent","buildFooter","buildHeader","close","constructor","dispose","expandedNodeIds","focusedNodeId","getScreenLines","handleInput","moveFocus","open","refresh","render","restoreTerminal","scrollBy","scrollOffset","toggleFocused"]);' && grep -q "export type SidebarControllerOptions" dist/tui/sidebar.d.ts && grep -q "export interface SidebarOptions" dist/tui/sidebar.d.ts && grep -q "export interface ProcessInspectorOptions" dist/tui/process-inspector.d.ts`（退出码 0），以及 options 类型声明块与 `v0.1.3` 逐字相等断言（防 `manageAltScreen?: boolean` 被放宽为联合类型等形状漂移）：`python3 -c 'import subprocess; from pathlib import Path; base=lambda rel: subprocess.check_output(["git","show",f"v0.1.3:{rel}"],text=True); cut=lambda t,m: t[t.index(m): (t.index("\n}\n",t.index(m))+3 if m.endswith("{") else t.index("\n",t.index(m)))]; pairs=[("src/tui/sidebar.ts",m) for m in ["export interface SidebarOptions {","export type SidebarControllerOptions = SidebarOptions","export type SidebarTab ="]]+[("src/tui/process-inspector.ts","export interface ProcessInspectorOptions {")]; assert all(cut(Path(rel).read_text(),m)==cut(base(rel),m) for rel,m in pairs), "options/type declaration mismatch"' `（退出码 0）。另外用 `grep` 确认 `src/tui/process-tree-model.ts` 仅 5 个值函数 `export function` 与 1 个 `export interface`，两消费文件均从 `./process-tree-model.js` 导入。
- 可动文件范围：`docs/simple-wiki/code/INDEX.md`（本 Task 只执行只读核验，不改动代码文件；若发现源码或测试不合规须 FAIL 回流对应 Milestone 修复，不得在本 Milestone 越权改码）
- 依赖：Milestone-4 与 Milestone-5 全部合入集成分支
- 固有风险：若汇合测试失败，回流到 Wave 2 对应控制器 Milestone（或 Wave 1 模型模块若根因在共享函数，但 M3 测试被冻结——模型根因需按冻结测试反推共享函数实现 bug 并在原 owned 模块文件内修复且重跑 gate，禁止改冻结测试）。注意本 Task 若回流修改了 M3/M4/M5 源码，M6 的 Code Wiki `revision` 须取修复后最新代码提交 sha。

- [ ] 从 Wave 2 合入后的集成 `HEAD` 跑全部汇合只读核验命令（冻结测试历史计数、`mise run check`、真实 `dsh` `check:integration`、`git diff v0.1.3..HEAD` 零改动断言及上述公开 API `node`/`.d.ts` 断言）并确认退出码均为 0
- [ ] 将本里程碑只读核验结果记录到实施汇报，进入 Task-2

### Task-2

Code Wiki 定点同步与干净收口（来源：Draft 文件归属、yes-wiki `code-SCHEMA`）

- 验收标准：只修改 `docs/simple-wiki/code/INDEX.md`（注意 `code-check.sh` 自身只打印结果字段、末尾始终退出 0，因此**禁止只检查进程退出码**，必须捕获输出后用 `grep -qx` 对四个规定字段逐行精确断言）：在承载 `process-inspector.ts` 与 `sidebar.ts` 的 Code Wiki 语义模块条目（当前为 `tui-alt-screen-app-and-chrome`）的 `覆盖路径` 中补充 `src/tui/process-tree-model.ts`、`tests/tui/sidebar-process.test.ts`、`tests/tui/process-inspector-characterization.test.ts`、`tests/tui/process-tree-model.test.ts`（不重复添加已有路径）；在 F/A 中如实写明两屏过程详单共享 `process-tree-model.ts` 的节点模型/标题/文本清洗/视口纯函数而各自保留控制器状态与差异渲染；在 S 中记录「共享层禁止放样式/焦点恢复/toggle 差异策略；表征测试基线文件由门禁约束」；头部 `验证快照` 的 `revision` 填写 **M6 开工时包含全部已合入代码的最新代码提交短 sha**（M6 提交前已合入代码的 HEAD 短 sha，不含本文件未提交改动），标注 `working-tree: clean`（提交后核对）；不做 Tier 2 拆分、不改动无关模块条目。
- 可动文件范围：`docs/simple-wiki/code/INDEX.md`
- 依赖：Task-1（全部只读核验已通过、代码 HEAD 已确定）
- 固有风险：`revision` 不能写尚未产生的自指提交 sha（写 M6 提交前的代码 HEAD 短 sha 即可，提交后 `CODE_CHANGED_MODULES` 因 `code/INDEX.md` 不在模块覆盖路径内而为 `none`）；不得为了让 `code-check.sh` 变绿而把测试文件塞进无关目录冒充覆盖——按实际语义归属加入对应模块 `覆盖路径`。

- [ ] 记录当前 `git rev-parse --short HEAD` 作为 `REVISION_SHA`，编辑 `docs/simple-wiki/code/INDEX.md` 更新上述 3 处字段与头部 `revision`
- [ ] 确认 `git status --porcelain` 仅含 `docs/simple-wiki/code/INDEX.md` 后原子提交（信息如 `docs(wiki): sync code map for shared process tree model`）
- [ ] 在干净工作区运行 `mise run check`，随后执行以下字段断言链并确认退出码为 0：`CODE_CHECK_OUT=$(/Users/teatao/dotfiles_private/agent/skills/yes-wiki/scripts/code-check.sh --detail) && grep -qx "CODE_MISSING_PATHS=0" <<< "$CODE_CHECK_OUT" && grep -qx "CODE_CHANGED_MODULES=none" <<< "$CODE_CHECK_OUT" && grep -qx "CODE_WORKING_TREE=clean" <<< "$CODE_CHECK_OUT" && grep -qx "CODE_INDEX_OVERSIZED=false" <<< "$CODE_CHECK_OUT"`（here-string 无管道生产者，无 SIGPIPE 风险；任一字段不符即非零失败）

> Milestone-6 闸门：按上方验证主题与基线核验；全部 Milestone 通过后计划施工完成。
