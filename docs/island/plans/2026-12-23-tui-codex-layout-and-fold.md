---
date: 2026-12-23
state: 已对齐
dispatch: ~
---

# TUI 视图排版对齐 Codex 与过程折叠（Layout, Surf Wave & Process Inspector）Plan

## Problem Statement

当前 `dsh-cli`（`dst`）主屏对话流存在四类影响阅读与交互体验的核心问题（来源：对话 + repo 事实）：

1. **Thinking 全量平铺且与正文同权**：`src/tui/app.ts` 将实时 `thinking` 流直接追加为 `Markdown` 块，与正式回答样式无区分且动辄刷出数屏；`/resume` 恢复历史也将 `thinkingText` 整段展开。
2. **排版层级与呼吸感缺失**：`TranscriptContainer` 内各区块（Banner、用户提问、思考、工具摘要、助手正文、Diff）之间零空行粘连；用户消息仅以 `❯ ` 纯文本起头，助手正文缺少圆点锚点与挂缩进，长对话难以扫读定位。
3. **运行态信息噪杂且缺少语义区分**：`WindowedToolBox` 直接截断输出原始 `argumentsJson`，且纯思考阶段主屏无过程活动提示（仅最底行 `StatusBar` 显示静态单格 spinner）。
4. **工具与 Diff 缺少归并、历史与实时过程割裂且无法按需展开**：连续只读探索工具（`read`/`grep`/`glob`）逐条刷屏；`FileDiffComponent` 默认展开最多 120 行变更；`src/bridge/session-adapter.ts` 的 `foldHistory()` 丢弃了历史 `tool/call` 的 `arguments` 与事件交替时序，导致用户无法在实时会话与 `/resume` 历史中一致地按需展开完整过程详单。

## Solution

全面对齐 Codex CLI 的主屏阅读节奏与双态协同架构，在严格守护 Inline Normal Buffer 零清屏红线（`clear2J=0, clear3J=0`）的前提下完成四层升级（来源：对话 + repo 事实 + 全局约束）：

1. **协议与历史保真（方案 B，仅改 `dsh-cli` 内部通信层，不动官方 `dsh`）**：向后兼容地扩展 `HistoryToolEntry.argumentsJson?: string` 与 `HistoryTurn.steps?: HistoryStep[]`，在 `src/bridge/session-adapter.ts` 的 `foldHistory()` 中保留原始 `tool/call` 参数与真实事件交替时序，使实时会话与 `/resume` 恢复历史在过程详单中 100% 同构。
2. **Codex 风格主屏排版与视觉层级**：区块间统一 1 行空白呼吸感；用户消息采用柔和底色带与 `› ` 强调锚点；助手正文统一 `• ` 圆点前缀与 2 格挂缩进；过程信息退入灰阶（`muted`），将高对比度留给对话正文与关键状态。
3. **「浪花拍打沙滩（B1 Gentle Surf）」单行活动栏与收拢的 3 色 4 韵律语义体系**：以 6 格 Braille 2×4 物理拍岸波浪配合 Truecolor 渐变与动词 shimmer 替代原始 JSON 列表，色彩克制收拢为 **3 大语义色**、以海象节奏区分状态：**思考中（DSH 蓝 · 舒缓拍岸浪） / 查阅中（清透青 · 平缓小浪，只读安全） / 行动中（暖琥珀 · 急浪拍岸，改写与执行） / 等待中（清透青 · 平稳涌动海面，阻塞等待）**，同一行精准切换动词与目标摘要，并行多工具时主显最新活跃项并附 `(+N)`。
4. **主屏默认折叠 + `Ctrl+T` 无损按需展开（Process Inspector）**：
   - Thinking 结束后落盘 1 行折叠摘要（`▸ Thought for Xs`），连续只读探索通过状态屏障一次性归并落盘为 `• Explored N files, M searches`，文件变更主屏单行折叠为 `• Edited <path> (+A -D)`。
   - 按 `Ctrl+T` 切入独立 Alternate Screen 过程详单视图，默认聚焦最新一轮过程树，支持逐块展开/折叠思考全文、工具入参、完整工具结果文本与无截断行级 Diff；副屏期间挂起主屏增量改动并冻结当前活动 Markdown 块，退出时严格 append-only 落盘，零清屏无损还原主屏。

## User Stories

1. **清爽扫读长对话**：用户在主屏连续多轮对话时，用户提问块与助手正文块之间有清晰留白与视觉锚点（用户浅底色带 + `› `，助手 `• ` + 2 格挂缩进），过程摘要退入灰阶，一眼即可区分提问、过程与结论。
2. **思考态「浪花拍岸」提示，不再刷屏**：模型思考时，主屏不再平铺整段思维链，而是在输入框上方单行活动栏展示舒缓的 DSH 蓝拍岸浪花、`Thinking…`（若思考流含 Markdown 小标题则实时提炼显示）与计时；思考结束后主屏仅落定 1 行 `▸ Thought for 6s`。
3. **同一行平滑切换工具语义状态与波速**：模型依次查阅文件、搜索代码、编辑文件、执行命令或等待子代理时，底部单行活动栏在同一行平滑切换语义色与海象韵律（只读查阅为清透青平缓小浪 `Reading` / `Searching` / `Browsing`，改写与命令执行为暖琥珀急浪 `Editing` / `Running` / `Delegating` / `Calling`，`wait_agent` 为同色清透青平稳涌动海面 `Waiting`），并行多工具以 `(+N)` 标注不撑高屏幕；正文开始流式输出且无活跃工具时活动栏静默让位。
4. **连续只读归并与单行 Diff**：一轮内连续执行多次 `read`/`read_image`/`glob`/`grep` 时，主屏不会刷出零散记录，而在状态屏障触发时一次性归并落盘为 `• Explored 3 files, 2 searches`；`edit`/`write`/`apply_patch` 在主屏折叠为单行 `• Edited src/tui/renderers.ts (+14 -3)`。
5. **按 `Ctrl+T` 随时展开过程详单（实时与 `/resume` 一致）**：用户按下 `Ctrl+T` 切入 Alternate Screen 过程详单，默认定位最新一轮过程节点；无论当前实时会话还是 `/resume` 恢复的历史会话，均可展开查看完整思考原文、工具入参、完整工具结果文本与无截断行级 Diff；支持 `↑`/`↓`（`j`/`k`）、`Space`/`Enter` 单块展开折叠、`e`/`c` 全展/全折、鼠标滚轮滚动；按 `Esc` / `Ctrl+T` / `q` 无损返回主屏，即使副屏打开期间后台有流式正文或 Markdown 引用定义到达，返回主屏也零清屏闪烁。
6. **异常收口与窄屏/卡片降级**：运行中按 `Esc`/`Ctrl+C` 取消、断连或 RPC 失败时，已产生的思考与已完成只读探索妥善落盘不丢失；终端高度 `<= 6`（`tiny`）或审批/问卷卡片激活（`card`）时活动栏自动隐藏让位；宽度窄至 20-40 列时严格截断不越界。

## Decisions

1. **浪花动效采纳 `B1 Gentle Surf` 四段物理拍岸模型 + 3 色 4 韵律语义体系**（来源：对话）
   - 排除连续周期正弦波（实测视觉密集如声波/蚯蚓）。
   - 决策：使用 6 格 Braille（12×4 亚像素画布）合成物理海浪，色彩克制收拢为 3 组，通过浪高/速度/形态区分 4 种活动韵律：
     - `thinking`（DSH 蓝 `#103b94→#2663eb→#75a6ff→#e0eeff`，舒缓拍岸浪 `speed=1.0`）：模型思考与等待首包。
     - `exploring`（清透青 `#134e5c→#2395b0→#79d4ea→#e0fbff`，平缓小浪 `speed=0.95`，浪峰较轻缓）：只读无副作用工具（`read`/`read_image` → `Reading`，`glob`/`grep` → `Searching`，`web_search`/`web_fetch` → `Browsing`）。
     - `acting`（暖琥珀 `#784b00→#cf9317→#f3ca65→#fff6d6`，急浪拍岸 `speed=1.55`，高浪尖快推进）：有副作用执行与变更（`edit`/`write`/`apply_patch`/`str_replace_editor` → `Editing`，`bash`/`pwsh` → `Running`，`send_message`/`interrupt_agent`/`subagent*` → `Delegating`，MCP/未知工具 → `Calling`）。
     - `waiting`（同安全色清透青 `#134e5c→#2395b0→#79d4ea→#e0fbff`，平稳涌动海面 `speed=0.65`，低幅慢涌不拍岸起沫）：`wait_agent` 等外部阻塞等待态。
   - 移除不可达的 `Planning` 工具态（`/plan` 为命令，继续由 `StatusBar` 紫色 `plan` 徽标承载）。
   - `web_search` 增量提取同时支持 `queries: string[]` 首项与 `query: string`；流式半截 JSON 采用永不抛错的轻量正则提取，`tool.started` 完整 JSON 到达后精确覆盖。
2. **采纳方案 B：向后兼容扩展 `dsh-cli` 内部协议与 `foldHistory`，实现实时与 `/resume` 100% 同构**（来源：对话 + repo 事实）
   - 排除方案 A（仅改 `src/tui/` 导致 `/resume` 丢失工具入参与多段交替时序，违反「同一件事，处处一样」）。
   - 决策：`src/protocol/types.ts` 新增 `HistoryStep` 联合类型，在 `HistoryToolEntry` 增可选 `argumentsJson?: string` 与 `finished?: boolean`（缺省按 `true` 处理；仅有 `tool/call` 无 `tool/result` 时显式标 `finished: false, ok: false, summary: ''`，与成功空输出 `finished: true, ok: true, summary: ''` 严格区分），在 `HistoryTurn` 增可选 `steps?: HistoryStep[]`（保留既有 `thinkingText`/`assistantText`/`tools` 完全兼容）。
   - **`foldHistory()` 顺序、回填与孤儿结果规则**：`tool/call` 到达时立即按调用顺序将 `{ kind: 'tool', tool }` 推入 `steps`（初始 `finished: false`），后续 `tool/result` 到达时按 `callId` 原地回填该 `tool` 对象的 `finished: true, ok, summary, diffs, error`；若遇到未匹配到对应 `tool/call` 的孤儿 `tool/result`，在当前结果位置补建 `name: 'unknown', finished: true` step（不虚构 `argumentsJson`）。由此确保「`call A → thinking #2 → result A`」「并行 `call A → call B → result B → result A`」与孤儿结果均准确还原。不动任何官方 `dsh` 源码。
   - 明确工具输出口径：实时 `tool.finished.summary` 与历史 `HistoryToolEntry.summary` 均承载 DSH `tool/result` 完整输出文本（`messageText(message)`），Inspector 全文展示该输出文本、`error` 与无截断 Diff。
   - 同步更新 `src/protocol/mock-engine.ts` 生成 `steps`/`argumentsJson`（含支持构造 `finished: false` 取消回合夹具），在 `package.json` 新增 `test:bridge` 并同步更新 `package.json` 的 `check` 与 `mise.toml` 的 `tasks.check`（纳入 `pnpm run test:bridge`），在 `tests/smoke/bridge-smoke.test.ts` 增加真实 resume 的 `steps`/`argumentsJson` 断言，确保双门禁真正覆盖方案 B。
3. **采用「状态屏障 Flush」与确定性真值表，严禁回头修改主屏历史块**（来源：repo 事实 + 全局约束）
   - 主屏 `TranscriptContainer` 严格 append-only。Thinking 与连续只读工具仅暂存内存，在触发状态屏障时一次性 flush 为不可变块。
   - **状态屏障与异常终止真值表**：
     - `thinking` 进行中收到 `tool.started` / `text.delta(assistant)` / `approval.requested` / `question.requested` / 任意终止路径 → 先 flush 当前 `Thinking` 单行。
     - 连续只读探索（`read`/`read_image`/`glob`/`grep`）**仅当 `ok === true`** 时暂入 `pendingExplore`；若只读工具失败（`ok === false`），先 flush 此前已成功的 `pendingExplore`，失败项自身绕过归并直接以紧凑错误行 `appendToolSummary(..., false)` 落盘，绝不吞错。编辑工具仅当 `ok === true && diffs?.length` 时走 `appendEditedSummary(diffs)`，失败或无 `diffs` 时回退 `appendToolSummary`。
     - 若收到**非只读工具开始**、**新一轮 `thinking` 首字符**（若此前已有已完成 explore）、**`text.delta(assistant)` 首字符**、**审批/问卷卡片弹出**或**任意终止路径** → 立即将 `pendingExplore` 中**已完成**的只读工具一次性 flush 为 `ExploredGroupBlock`（若存在尚未完成的并行只读工具，保留在活跃表，待其完成后归入下一批缓冲）。
     - 交替顺序（如 `thinking #1 → read A/B → thinking #2 → edit → assistant`）：严格按事件时间序逐段 flush，落盘顺序恒为 `Thought #1` → `Explored` → `Thought #2` → `Edited` → `Assistant`，绝不倒置。
     - 全部终止/异常路径（`turn.finished`、`handleDisconnect`、`cancelTurn` 返回 `cancelled:false`、`sendTurn` 抛错）：统一调用 `flushPendingProcessBlocks()` 收口落盘，杜绝过程记录丢失。
4. **副屏（`Ctrl+T`）期间主屏渲染隔离、分段缓冲与活动 Markdown 冻结防清屏**（来源：repo 事实 + critic-strict 实证）
   - **双缓冲分离**：`DshTuiApp` 显式区分 `assistantTurnText`（写入 `sessionHistory` 与 `TurnProcessStore` 的完整连续正文，永不因冻结清零）与 `activeAssistantSegmentText`（仅服务于当前活跃 `activeAssistantMd` 的主屏分段缓冲）。
   - **进入 `Ctrl+T`（及 `Ctrl+L`）前**：冻结当前 `activeAssistantMd`（置 `activeAssistantMd = null` 且**同步重置 `activeAssistantSegmentText = ''`**，后续永不对已冻结块调用 `setText()`）；关闭浮层与补全，置 `inspectorActive = true` 静音主屏 `scheduleRender()` 与 `spinnerTimer`，调用 `tui.stop({ preserveScreen: true })`。
   - **副屏激活期间**：后台到达的 `BridgeEvent` 正常更新 `TurnProcessStore`、`sessionHistory`（继续追加 `assistantTurnText`）、`currentStatus`、`mcpServers` 并触发 `inspector.refresh()`；所有面向主屏 `TranscriptContainer` 的新增块与正文 delta 操作进入 `deferredMainOps` 队列暂存，**绝不向主屏写入任何字节，绝不修改已挂载组件**。
   - **退出 `Ctrl+T` 返回主屏时**：先关闭鼠标追踪/恢复光标/退回主屏，再顺序重放 `deferredMainOps`（全部为纯尾部 append-only 追加；若重放中有新正文 delta，创建新的 `activeAssistantMd` 并仅写入 `activeAssistantSegmentText`，绝不重复冻结前旧文），最后执行 `tui.start()` + `tui.renderNow()`。
   - **跨冻结点 Markdown 语义边界（明确权衡）**：为在 Inline Normal Buffer 下严守 `clear2J=0, clear3J=0`，副屏中途冻结后，延迟到达的跨块语法（如引用链接定义 `[id]: url` 或跨冻结点代码围栏）落入独立续块，**不反向重写已冻结旧块**；完整未拆分连续正文保存在 `sessionHistory` 与 `Ctrl+T` 详单中。
5. **共享无截断 Diff 算法前移至 Wave 1，Wave 2 双轨彻底零依赖并隔离构建**（来源：repo 事实 + 我方裁量）
   - 将 `computeLineChanges` 提取至纯模块 `src/tui/diff-lines.ts` 并提供无截断的 `formatFullDiffLines` 与 `countDiffStats`（Wave 1 冻结）；`renderers.ts`（`FileDiffComponent` 保留 120 行上限兼容既有单测 + `appendEditedSummary` 单行摘要）与 `process-inspector.ts`（无截断完整 Diff）共同消费，消除 Wave 2 横向依赖。
   - `AssistantMarkdownBlock` 采用 `extends Markdown`（而非薄 wrapper），天然兼容 `app.ts` 现有 `Markdown | null` 类型签名，保证 Milestone-2 独立 `pnpm typecheck` 通过。
   - `LiveActivityBar` 挂载于原 `toolBox` 槽位并保持 `WindowedToolBox` 兼容导出与基础方法。

## Constraints

- **目录边界与跨层红线**：
  - `scripts/check-boundaries.mjs` 机械拦截禁包 `@deepseek-ai/*` 与 `src/tui/` 跨层引用 `src/bridge/`（来源：repo 事实）。
  - 各 Milestone 严格遵守 `owned_paths` 独占范围，在干净基线（或独立 worktree）下用 `git status --porcelain=v1`（覆盖 tracked 与 untracked 新文件）显式校对，不依赖 `check-boundaries.mjs` 检查路径归属。
  - 永不修改官方 `dsh/` 源码或用户全局 `~/.dsh/cordis.patch.yml` / `~/.dsh/.credentials.yaml`（来源：repo 事实）。
- **零清屏闪烁红线（`tests/tui/ansi-flicker.test.ts`）**：固定终端尺寸（`100x30`、`80x24`、`80x12`、`80x7`、`80x6`）下，主屏全流程（含思考流式、连续只读归并、单行 Diff、`Ctrl+T` 往返及副屏期间后台到达 Markdown 引用定义 `[id]: url`）严格保持 `clear2J=0, clear3J=0`，DEC 2026 `\x1b[?2026h`/`\x1b[?2026l` 严格成对闭合。注：副屏激活期间若终端发生动态 `resize`，退回主屏时 `pi-tui` 因列宽变化触发重排属引擎物理约束，单独验证无报错与宽字符不越界（来源：repo 事实 + 全局约束）。
- **底部可变带数学封顶（`computeMutableBandBudget`）**：`totalMutableRows <= Math.max(1, rows - 1)`；`rows <= 6`（`tiny`）与 `card` 模式下活动栏降级为 0 行（来源：repo 事实）。
- **Alternate Screen 协议与互斥纪律**：`Ctrl+T` 与 `Ctrl+L` 互斥不嵌套；副屏激活期间零主屏字节输出；副屏内显式处理 `Ctrl+C`（运行中转发取消本轮，空闲时关闭副屏交还主屏）；退出或 `dispose()` 按序关闭鼠标追踪（`\x1b[?1006l\x1b[?1002l\x1b[?1000l`）、恢复光标（`\x1b[?25h`）、退回主屏（`\x1b[?1049l`）并恢复编辑器草稿与焦点（来源：repo 事实）。
- **宽字符与无头可测性**：所有输出经 `visibleWidth`/`truncateToWidth`/`wrapTextWithAnsi` 保护，覆盖 `20/40/80/120` 宽度 + CJK + Emoji；`ProcessInspectorController` 依赖 `Terminal` 接口兼容 `MemoryTerminal`（来源：repo 事实）。
- **唯一验证入口**：由于涉及 `src/bridge/`，交付前必须同时通过 `mise run check` 与 `mise run check:integration`（来源：repo 事实）。

## Out of Scope

- 不修改官方 `dsh/` 源码或用户全局配置。
- 不在主屏 Inline 历史流中支持鼠标点击原地展开/折叠已落盘历史块。
- 不实现 `/verbose` 持久化配置项到 `settings.json`。
- 不改动 `QuoteReview`（`Ctrl+L`）既有分栏批注交互逻辑，仅确保与 `Ctrl+T` 互斥且历史不被思考/工具噪音污染。

## Testing Decisions

- **Wave 1 协议与纯模块单测**（`tests/bridge/history-steps.test.ts`、`tests/tui/activity-wave.test.ts`、`tests/tui/process-store.test.ts`）：
  - 验证 `foldHistory()` 保留 `tool/call` `argumentsJson` 与多段 `thinking/tool/assistant` 交替 `steps`，同时兼容旧 `thinkingText`/`assistantText`/`tools` 字段。
  - 验证 `diff-lines.ts` 无截断 `computeLineChanges`/`countDiffStats`/`formatFullDiffLines`。
  - 验证 `activity-wave.ts` 全部工具分类、`web_search` `queries: string[]` 提取、半截 JSON 转义容错、不同 `tick` 产出不同帧、不同语义组产出可区分色板与波速、恒定 `visibleWidth === 6`。
  - 验证 `TurnProcessStore` 的状态屏障真值表（并行只读未全完遇写工具、交替多段、取消/断连/错误收口、`/resume` `steps` 还原）。
- **Wave 2 渲染器与详单单测**（`tests/tui/renderers.test.ts`、`tests/tui/process-inspector.test.ts`）：
  - `renderers.test.ts`：覆盖区块留白、用户块底色、`AssistantMarkdownBlock extends Markdown` 挂缩进、折叠 Thinking 单行、归并 Explored、单行 Edited、`LiveActivityBar` 3+1 状态切换与 `(+N)`、20/40/80/120 宽字符矩阵。
  - `process-inspector.test.ts`：基于 `MemoryTerminal` 覆盖默认定位最新回合、树导航、单块/全量展开折叠（含思考全文、工具入参、完整输出文本与无截断 Diff）、鼠标滚轮、`Ctrl+C` 处理、动态刷新与完整终端恢复序列。
- **Wave 3 集成零清屏与真机冒烟**（`tests/tui/ansi-flicker.test.ts` + `mise run check` + `mise run check:integration`）：
  - 覆盖思考 → 连续只读探索 → 编辑 → 命令 → 正文 → `Ctrl+T` 往返全链路，断言 `clear2J=0, clear3J=0`、DEC 2026 配对、副屏期间零主屏字节输出、鼠标追踪关闭、草稿与焦点恢复、`Ctrl+L` 互斥。
  - **必测回归**：`80x12` + 长历史含引用链接段落 → 打开 `Ctrl+T` → 后台到达 `[id]: https://example.com` → 关闭 `Ctrl+T` 返回主屏，断言 `clear2J=0, clear3J=0`。
  - 动态 `resize`（副屏期间 `80x12 → 100x14` 返回主屏）单独验证无异常与宽字符不越界。

## Further Notes

- 已由 Human 实机确认的预览脚本（`B1 Gentle Surf` + 3+1 收拢语义色）：
  `/Users/teatao/.gemini/antigravity-cli/brain/98845bb0-9c9f-4308-9ace-e441d0e81ddf/scratch/codex-layout-wave-preview.mjs`
- 速度与海象参数确认：`thinking`（DSH 蓝 · 舒缓拍岸 `1.0`）、`exploring`（清透青 · 平缓小浪 `0.95`）、`acting`（暖琥珀 · 急浪拍岸 `1.55`）、`waiting`（清透青 · 平稳涌动海面 `0.65`）。

---

## Draft Plan

### 结构总览

```text
DSH Session Events (dsh)
         │
         ▼
src/bridge/session-adapter.ts (foldHistory 保留 argumentsJson + 顺序 steps)
         │  src/protocol/types.ts (HistoryStep, HistoryToolEntry.argumentsJson?)
         ▼
┌────────────────────────────┐  ┌──────────────────────────┐  ┌─────────────────────┐
│ src/tui/process-store.ts   │  │ src/tui/activity-wave.ts │  │ src/tui/diff-lines.ts│
│ 回合过程树 + 屏障状态机     │  │ 工具分类 + 增量提取 +     │  │ 无截断行级 Diff 与  │
│ (纯数据, 零 UI 依赖)        │  │ B1 拍岸浪花 & Shimmer    │  │ 统计/折行格式化     │
└─────────────┬──────────────┘  └─────────────┬────────────┘  └──────────┬──────────┘
              │                               │                          │
      ┌───────┴───────────────────────────────┼──────────────┬───────────┘
      ▼                                       ▼              ▼
┌───────────────────────────┐   ┌──────────────────────────────────────────────────┐
│ src/tui/process-inspector │   │ src/tui/renderers.ts, theme.ts, status-bar.ts    │
│ (Ctrl+T AltScreen 详单)   │   │ Codex 排版块 + LiveActivityBar + 单行 Diff       │
└─────────────┬─────────────┘   └────────────────────────┬─────────────────────────┘
              │                                          │
              └────────────────────┬─────────────────────┘
                                   ▼
                         src/tui/app.ts (DshTuiApp)
            事件路由 · 屏障 Flush · 副屏冻结队列 · Ctrl+T/Ctrl+L 互斥
```

**并行推进轨与隔离纪律**：
- **Wave 1（Milestone-1）**：冻结全部共享契约与纯模块（`protocol/types.ts`、`bridge/session-adapter.ts`、`tui/diff-lines.ts`、`tui/activity-wave.ts`、`tui/process-store.ts`）。
- **Wave 2（Milestone-2 ∥ Milestone-3，零跨轨依赖）**：
  - 轨道 A：`theme.ts`、`renderers.ts`、`status-bar.ts`、`tests/tui/renderers.test.ts`
  - 轨道 B：`process-inspector.ts`、`tests/tui/process-inspector.test.ts`
  - **构建隔离硬约束**：由于 `pnpm build` 统一输出至 `dist/` 且测试从 `dist/` 加载，若并行派发双 worker 执行 Wave 2，**必须为每个 worker 分配独立 git worktree** 隔离工作区与 `dist/` 产物，独立构建、测试并原子提交后再合并；若未启用 worktree，则串行执行 Milestone-2 → Milestone-3。
- **Wave 3（Milestone-4）**：汇合接入 `app.ts`、补全零清屏回归（含副屏引用定义与零串写断言）、更新 `CHANGELOG.md`，执行 `mise run check` 与 `mise run check:integration`。

### 关键契约（Contract-First）

以下为原型契约，非实现代码：

```ts
// src/protocol/types.ts (向后兼容扩展)
export interface HistoryToolEntry {
  callId: string
  name: string
  argumentsJson?: string
  finished?: boolean // 缺省 true；未收到 tool/result 的历史挂起调用为 false
  ok: boolean
  summary: string
  diffs?: FileDiff[]
  error?: string
}

export type HistoryStep =
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; tool: HistoryToolEntry }
  | { kind: 'assistant'; text: string }

export interface HistoryTurn {
  turnId: string
  userText: string
  thinkingText?: string
  assistantText: string
  tools: HistoryToolEntry[]
  steps?: HistoryStep[]
}
```

```ts
// src/tui/diff-lines.ts
export interface DiffLine { kind: 'add' | 'del' | 'ctx'; text: string }
export interface DiffStats { adds: number; dels: number }
export function computeLineChanges(oldText: string | null, newText: string): DiffLine[]
export function countDiffStats(diff: FileDiff): DiffStats
export function formatFullDiffLines(diffs: readonly FileDiff[], width: number): string[]
```

```ts
// src/tui/activity-wave.ts
export type ActivityGroup = 'thinking' | 'exploring' | 'acting' | 'waiting'
export interface ClassifiedTool {
  group: ActivityGroup
  readOnlyExplore: boolean // true 仅限 read / read_image / glob / grep
  verb: string             // Reading | Searching | Browsing | Editing | Running | Delegating | Waiting | Calling
  target?: string
}
export function classifyToolActivity(name: string, argsText?: string): ClassifiedTool
export function extractThinkingHeadline(thinkingText: string): string | undefined
export function renderBeachSurfWave(tick: number, group: ActivityGroup): string // visibleWidth === 6
export function renderShimmerLabel(label: string, tick: number, group: ActivityGroup): string
```

```ts
// src/tui/process-inspector.ts
export interface ProcessInspectorOptions {
  getTurns: () => readonly ProcessTurnRecord[]
  isRunning: () => boolean
  onCancelTurn: () => void
  onClose: () => void
}
```

### 文件归属

| 模块 | 文件路径 | 职责 |
|---|---|---|
| 协议扩展 | `src/protocol/types.ts`（修改） | 向后兼容新增 `HistoryStep`、`HistoryToolEntry.argumentsJson?`、`HistoryToolEntry.finished?`、`HistoryTurn.steps?` |
| Mock 同步 | `src/protocol/mock-engine.ts`（修改） | 在 `MockEngine` 历史构造中同步写入 `steps` 与 `argumentsJson`（支持取消回合 `finished: false` 夹具） |
| 测试脚本接入 | `package.json`, `mise.toml`（修改） | `package.json` 新增 `test:bridge` 并纳入 `check`；`mise.toml` 的 `tasks.check` 同步加入 `pnpm run test:bridge` |
| 历史保真 | `src/bridge/session-adapter.ts`（修改） | 导出 `foldHistory()`，按 `tool/call` 序入 `steps` 并在 `tool/result` 原地回填，孤儿 `tool/result` 补建 `name: 'unknown', finished: true` step |
| 历史保真单测 | `tests/bridge/history-steps.test.ts`（新增） | 验证 `foldHistory()` 顺序保真（call/result 间夹 thinking、并行乱序完成、未完成 `finished: false`、孤儿 `tool/result`）与旧字段兼容 |
| 共享无截断 Diff | `src/tui/diff-lines.ts`（新增） | 提供 `DiffLine`、`computeLineChanges`、`countDiffStats`、`formatFullDiffLines` |
| 浪花动效与工具语义 | `src/tui/activity-wave.ts`（新增） | `B1 Gentle Surf` 6 格拍岸浪花、3+1 语义色板与差异波速、shimmer、工具分类、`queries[]`/半截 JSON 提取、思考小标题提取 |
| 动效与 Diff 单测 | `tests/tui/activity-wave.test.ts`（新增） | 覆盖分类矩阵、`queries[]`、帧动态性、色板/波速区分、宽字符与 `diff-lines` 无截断测试 |
| 过程状态存储 | `src/tui/process-store.ts`（新增） | 维护回合过程树、屏障真值表（并行读/交替多段/终止收口）、`/resume` `steps` 还原 |
| 过程存储单测 | `tests/tui/process-store.test.ts`（新增） | 覆盖全部屏障真值表与异常终止路径 |
| 视觉色板 | `src/tui/theme.ts`（修改） | 用户块底色带、灰阶过程样式与语义 helper |
| 主屏排版与活动栏 | `src/tui/renderers.ts`（修改） | 区块留白、用户块、`AssistantMarkdownBlock extends Markdown`、折叠 Thinking、归并 Explored、单行 Edited、`LiveActivityBar`（兼容 `WindowedToolBox`），复用 `diff-lines.ts` |
| 底栏提示 | `src/tui/status-bar.ts`（修改） | 克制运行态表现与宽屏 `ctrl+t` 轻提示 |
| 渲染器单测 | `tests/tui/renderers.test.ts`（修改） | 覆盖新排版块、`LiveActivityBar`、单行 Diff 与 20/40/80/120 宽度矩阵 |
| 过程详单工作台 | `src/tui/process-inspector.ts`（新增） | `Ctrl+T` Alternate Screen 详单、完整思考/入参/结果/无截断 Diff、滚轮、`Ctrl+C` 与终端恢复 |
| 详单单测 | `tests/tui/process-inspector.test.ts`（新增） | `MemoryTerminal` 覆盖全部交互、动态刷新、`Ctrl+C` 与退出恢复序列 |
| 主控集成 | `src/tui/app.ts`（修改） | 接入 `TurnProcessStore`、`LiveActivityBar`、屏障 Flush、副屏冻结队列、`Ctrl+T`/`Ctrl+L` 互斥、`/resume` 同构导入 |
| 零清屏回归 | `tests/tui/ansi-flicker.test.ts`（修改） | 覆盖全链路零清屏、副屏后台 Markdown 引用定义与半句冻结不重复断言、零串写、`/resume` 替换重置、互斥、草稿/焦点恢复与动态 resize 验证 |
| 真机 Bridge 冒烟 | `tests/smoke/bridge-smoke.test.ts`（修改） | 扩展真实 `resume` 集成用例，断言返回的 `history.turns[].steps` 与 `argumentsJson` |
| 变更记录 | `CHANGELOG.md`（修改） | 在 `## [Unreleased]` 记录中文无 Emoji 变更摘要 |

### 风险与未决

1. **`foldHistory` 纯函数测试入口**：目前 `foldHistory` 为 `src/bridge/session-adapter.ts` 内部函数，需导出为具名函数供单测直接验证，同时遵守 `check-boundaries.mjs`（仅在 `tests/bridge/` 或 `tests/smoke/` 引用 `bridge`，不从 `tests/protocol/` 引用 `bridge`！因此历史保真单测归位为 `tests/bridge/history-steps.test.ts`，彻底避免触碰边界规则）。
2. **副屏冻结活动 Markdown 块的跨块语法降级**：若用户恰好在助手输出半截时打开 `Ctrl+T` 且后台继续到达延迟引用定义（`[id]: url`）或跨冻结点代码围栏，独立续块不会反向重写已冻结旧块；这是 Inline Normal Buffer 下守护 `clear2J=0, clear3J=0` 的显式工程权衡，完整未拆分正文保留在 `sessionHistory` 与 `Ctrl+T` 详单中。
3. **真机 `dsh` 集成门禁依赖本地 `dsh` 二进制**：`mise run check:integration` 要求本机存在真实 `dsh` 二进制，按仓库红线缺真机时直接报错绝不静默跳过。

---

## Implement Plan

### 推进拓扑、隔离与验证纪律

```text
Wave 1: Milestone-1（协议/历史保真 + diff-lines + activity-wave + process-store 冻结）
           │
           ├──▶ Wave 2a: Milestone-2（主屏排版 + LiveActivityBar + theme/status-bar）
           │         ∥ （零跨轨依赖；并行时须使用独立 git worktree 隔离 dist/）
           └──▶ Wave 2b: Milestone-3（Ctrl+T Alternate Screen ProcessInspector）
           │
           ▼
Wave 3: Milestone-4（app.ts 汇合 + 副屏冻结队列 + 零清屏回归 + CHANGELOG + check + check:integration）
```

- **路径归属机械校对**：每个 Milestone 验收时在干净基线 worktree 下使用 `git status --porcelain=v1`（覆盖 tracked 与 untracked 新文件）确认全部改动路径 100% 落在所属 `可动文件范围` 内。
- **Wave 2 并行隔离硬规则**：并行分派 Milestone-2 与 Milestone-3 时，每个 worker 必须在各自独立 git worktree 内执行 `pnpm build` 与测试并原子提交，严禁在同一工作区并发写入 `dist/`；若单工作区执行则串行推进。
- **最终交付门禁**：Wave 3 必须同时通过 `mise run check`（build / typecheck / check:boundaries / check:changelog / 全量单测）与 `mise run check:integration`（真实 `dsh` 集成测试）。

---

## Milestone-1

共享契约冻结：历史保真协议、无截断 Diff、拍岸浪花动效与过程状态机

- 验证主题：`foldHistory` 完整保留工具入参与交替时序；`diff-lines` 提供无截断行级 Diff；`activity-wave` 实现 `B1 Gentle Surf` 四段拍岸浪花与 3+1 差异波速色板；`process-store` 完整满足状态屏障与异常终止真值表。
- 核验基线：运行 `pnpm build && pnpm typecheck && pnpm check:boundaries && pnpm run test:bridge && node --test tests/tui/activity-wave.test.ts tests/tui/process-store.test.ts` 且干净基线下 `git status --porcelain=v1` 仅含本 Milestone 可动文件；退出码 0 且 `# fail 0`。
- 依赖：无
- 可动文件范围：`package.json`, `mise.toml`, `src/protocol/types.ts`, `src/protocol/mock-engine.ts`, `src/bridge/session-adapter.ts`, `src/tui/diff-lines.ts`, `src/tui/activity-wave.ts`, `src/tui/process-store.ts`, `tests/bridge/history-steps.test.ts`, `tests/tui/activity-wave.test.ts`, `tests/tui/process-store.test.ts`
- 来源：Decisions 1, 2, 3, 5；Draft Plan 关键契约

### Task-1

扩展 `src/protocol/types.ts`、`src/protocol/mock-engine.ts`、`src/bridge/session-adapter.ts`、`package.json` 与 `mise.toml`（来源：Decisions 2；User Stories 5）

- **验收标准**：
  - `HistoryToolEntry` 新增可选 `argumentsJson?: string` 与 `finished?: boolean`，`HistoryTurn` 新增可选 `steps?: HistoryStep[]`（向后兼容既有字段）。
  - `session-adapter.ts` 导出 `foldHistory`：`tool/call` 到达时立即按调用顺序插入 `{ kind: 'tool', tool }` step（初始 `finished: false, ok: false, summary: ''`），`tool/result` 到达时按 `callId` 原地回填 `finished: true, ok, summary, diffs, error`；孤儿 `tool/result` 在当前结果位置补建 `name: 'unknown', finished: true` step（不设 `argumentsJson`）；保持既有 `thinkingText`/`assistantText`/`tools` 行为不变。
  - `mock-engine.ts` 同步在历史记录中填充 `steps` 与 `argumentsJson`（含取消回合保留 `finished: false` 工具步）；`package.json` 新增 `"test:bridge": "node --test tests/bridge/*.test.ts"` 并更新 `check`，`mise.toml` 的 `tasks.check` 同步加入 `pnpm run test:bridge`。
  - `tests/bridge/history-steps.test.ts` 必测：① `tool/call A → thinking #2 → tool/result A` 顺序保真；② 并行 `call A → call B → result B → result A` 保持调用序 A→B；③ 未完成挂起 `call` 显式标 `finished: false`（区别于 `finished: true, ok: true, summary: ''`）；④ 孤儿 `tool/result` 降级保留 `name: 'unknown', finished: true`；⑤ 旧字段向后兼容。
- **可动文件范围**：`package.json`, `mise.toml`, `src/protocol/types.ts`, `src/protocol/mock-engine.ts`, `src/bridge/session-adapter.ts`, `tests/bridge/history-steps.test.ts`
- **依赖**：无
- **固有风险**：未闭合或缺失 `arguments` 的异常历史事件不得抛错；不得破坏 `tests/smoke/bridge-smoke.test.ts` 既有断言。
- [ ] 编写 `tests/bridge/history-steps.test.ts` 覆盖上述 5 类必测场景（红）
- [ ] 更新 `src/protocol/types.ts`、`src/protocol/mock-engine.ts`、`src/bridge/session-adapter.ts`、`package.json` 与 `mise.toml` 使测试全绿

### Task-2

实现 `src/tui/diff-lines.ts` 与 `src/tui/activity-wave.ts` 及单测（来源：Decisions 1, 5；User Stories 2, 3）

- **验收标准**：
  - `src/tui/diff-lines.ts` 导出 `DiffLine`、`DiffStats`、`computeLineChanges`、`countDiffStats`、`formatFullDiffLines`（无 120 行截断，支持任意宽度安全折行）。
  - `src/tui/activity-wave.ts` 实现 `B1 Gentle Surf`（6 格 Braille 拍岸节奏）与 3 色 4 韵律语义组（`thinking` 1.0 蓝舒缓拍岸 / `exploring` 0.95 青平缓小浪 / `acting` 1.55 琥珀急浪 / `waiting` 0.65 青平稳涌动海面）。
  - `classifyToolActivity` 覆盖全部 DSH 工具（不含不可达的 `Planning`），`web_search` 支持 `queries: string[]` 首项提取，半截 JSON 与含转义引号输入永不抛错。
  - `tests/tui/activity-wave.test.ts` 断言：① 不同 `tick` 输出不同波浪帧，② 四种语义组在色板与/或波形节奏上可区分（`thinking`/`exploring`/`acting` 具有不同 ANSI 色码，`waiting` 与 `exploring` 共享安全青色板但波形/周期可区分），③ 任意 `tick`/状态恒定 `visibleWidth === 6`，④ `diff-lines` 大于 150 行补丁无截断且宽度合规。
- **可动文件范围**：`src/tui/diff-lines.ts`, `src/tui/activity-wave.ts`, `tests/tui/activity-wave.test.ts`
- **依赖**：无
- **固有风险**：正则提取半截 JSON 需避免回溯爆炸与非法 Unicode 代理对截断。
- [ ] 编写 `tests/tui/activity-wave.test.ts`（红）
- [ ] 实现 `src/tui/diff-lines.ts` 与 `src/tui/activity-wave.ts` 使测试全绿

### Task-3

实现 `src/tui/process-store.ts` 与状态屏障真值表单测（来源：Decisions 3；User Stories 4, 5, 6）

- **验收标准**：
  - 完整实现 `TurnProcessStore`：`startTurn`、`appendThinkingDelta`、`flushThinking`、`recordToolDelta`、`recordToolStarted`、`recordToolFinished`、`flushExploreGroup`、`flushAllPending`、`appendAssistantDelta`、`finishTurn`、`importResumeHistory`（语义为 **replace：先清空再导入**，优先消费 `turn.steps` 还原交替顺序、`argumentsJson` 与 `finished` 状态，无 `steps` 时优雅降级旧字段）、`clear`。
  - 严格实现 Decisions 3 的状态屏障真值表：仅 `ok === true` 的只读工具入 `pendingExplore`，失败只读工具先 flush 成功缓冲再独立报错不吞错；并行 read A/B 未全完时遇写工具仅 flush 已完成项；多段交替按真实时间序 flush；终止/取消/断连调用 `flushAllPending` 收口不丢步；支持注入 `now?: () => number` 确定性测试耗时。
- **可动文件范围**：`src/tui/process-store.ts`, `tests/tui/process-store.test.ts`
- **依赖**：Task-1, Task-2
- **固有风险**：重复 `turn.finished` 或未配对 `tool.finished` 不得产生重复步或负耗时。
- [ ] 编写 `tests/tui/process-store.test.ts` 覆盖真值表全部分支与 `/resume` `steps` 还原（红）
- [ ] 实现 `src/tui/process-store.ts` 使测试全绿
- [ ] 运行 Milestone-1 核验基线、核对 `git status --porcelain=v1` 并原子提交

Milestone-1 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

---

## Milestone-2

主屏 Codex 排版升级与拍岸浪花单行活动栏

- 验证主题：主屏具备 Codex 区块留白、用户浅底色带、助手 `• ` 挂缩进（`extends Markdown` 零类型破坏）、折叠 Thinking 单行、归并探索块、单行 Edited 摘要与 `B1 Gentle Surf` 单行 `LiveActivityBar`，在全预算与 20/40/80/120 宽字符矩阵下零越界。
- 核验基线：运行 `pnpm build && pnpm typecheck && pnpm check:boundaries && node --test tests/tui/renderers.test.ts` 且干净基线下 `git status --porcelain=v1` 仅含本 Milestone 可动文件；退出码 0 且 `# fail 0`。
- 依赖：Milestone-1
- 可动文件范围：`src/tui/theme.ts`, `src/tui/renderers.ts`, `src/tui/status-bar.ts`, `tests/tui/renderers.test.ts`
- 来源：Decisions 1, 3, 5；User Stories 1, 2, 3, 4, 6

### Task-1

升级 `src/tui/theme.ts` 与 `src/tui/renderers.ts` 的 Codex 对话流排版块（来源：User Stories 1, 4；Decisions 5）

- **验收标准**：
  - `renderers.ts` 改为从 `./diff-lines.js` 复用并重导出 `computeLineChanges`/`DiffLine`（保持既有导出面兼容），`FileDiffComponent` 保留 120 行预览上限兼容既有单测。
  - `TranscriptContainer` 在非首个逻辑块前统一留 1 行空白，且保持 `children[0] === banner` 与既有 `blockCount` 语义。
  - `appendUserMessage` 渲染柔和底色带 + `› ` 前缀，宽字符折行严格 `<= width`。
  - `AssistantMarkdownBlock extends Markdown` 覆写 `render(width)`：当 `width >= 3` 时传 `width - 2` 给 `super.render` 并在首行拼 `• `、后续行拼 `  `；当 `width <= 2` 时直接将 `super.render(Math.max(1, width))` 经 `truncateToWidth(line, width, '')` 输出（不强拼 2 列前缀导致超宽）；`appendAssistantMarkdown()` 返回类型保持 `Markdown` 兼容，`pnpm typecheck` 全仓零错。
  - 新增 `appendThinkingFolded(durationMs)`、`appendExploreGroup(group)`、`appendEditedSummary(diffs)`（每文件单行 `• Edited <path> (+A -D)`）与紧凑单行 `appendToolSummary`。
- **可动文件范围**：`src/tui/theme.ts`, `src/tui/renderers.ts`, `tests/tui/renderers.test.ts`
- **依赖**：Milestone-1
- **固有风险**：`AssistantMarkdownBlock` 空内容或极窄宽度（`width = 1, 2, 3`）下不得出现负宽度或超宽（需在单测显式覆盖 `width = 1, 2, 3`）。
- [ ] 在 `tests/tui/renderers.test.ts` 补充排版块、挂缩进、折叠思考、探索归并、单行 Diff 与宽度矩阵断言（红）
- [ ] 更新 `src/tui/theme.ts` 与 `src/tui/renderers.ts` 使测试全绿

### Task-2

升级 `LiveActivityBar`（兼容 `WindowedToolBox`）与 `StatusBar`（来源：User Stories 2, 3, 6；Decisions 1）

- **验收标准**：
  - `LiveActivityBar`（保留 `WindowedToolBox` 导出兼容）在运行中渲染严格 1 行：`[B1 6格浪花] [Shimmer 动词] [目标] [(+N)] (Xs · esc to interrupt)`；在空闲、正文已输出且无活跃工具、或 `maxRows <= 0`（`tiny`/`card`）时渲染 0 行。
  - `StatusBar` 保持克制，宽视口尾部轻提示 `ctrl+t 过程`，窄屏安全截断且通过既有 `StatusBar` 全部断言。
- **可动文件范围**：`src/tui/renderers.ts`, `src/tui/status-bar.ts`, `tests/tui/renderers.test.ts`
- **依赖**：Task-1
- **固有风险**：预算不变量 `totalMutableRows <= Math.max(1, rows - 1)` 必须在 `rows = 2..40` 全穷举测试保持成立。
- [ ] 在 `tests/tui/renderers.test.ts` 补充 `LiveActivityBar` 3 色 4 韵律状态切换、并行 A/B 乱序 delta/result 主显最新活跃项、注入时钟耗时推进、`(+N)` 计数与 0 行降级测试（红）
- [ ] 实现 `LiveActivityBar` 与 `StatusBar`，运行 Milestone-2 核验基线、核对 `git status --porcelain=v1` 并原子提交

Milestone-2 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

---

## Milestone-3

`Ctrl+T` Alternate Screen 过程详单工作台（Process Inspector）

- 验证主题：独立 `ProcessInspectorController` 在 `MemoryTerminal` 下支持打开定位最新回合、树状导航、单块/全量展开折叠（完整思考原文、工具入参、完整输出文本、消费 `diff-lines.ts` 的无截断行级 Diff）、鼠标滚轮、`Ctrl+C` 处理、后台事件动态刷新与无损终端恢复。
- 核验基线：运行 `pnpm build && pnpm typecheck && pnpm check:boundaries && node --test tests/tui/process-inspector.test.ts` 且干净基线下 `git status --porcelain=v1` 仅含本 Milestone 可动文件；退出码 0 且 `# fail 0`。
- 依赖：Milestone-1
- 可动文件范围：`src/tui/process-inspector.ts`, `tests/tui/process-inspector.test.ts`
- 来源：Decisions 2, 4, 5；User Stories 5；Constraints（Alternate Screen 协议与无头可测性）

### Task-1

实现 `src/tui/process-inspector.ts` 与全覆盖单测（来源：User Stories 5；Constraints）

- **验收标准**：
  - 接受 `(terminal: Terminal, options: ProcessInspectorOptions)`，不直接操作 `process.stdin`/`process.stdout`。
  - 进入写入 `\x1b[?1049h\x1b[?25l` 与 SGR 鼠标追踪；每帧绘制使用严格成对的 `\x1b[?2026h` … `\x1b[?2026l`。
  - 默认光标落在最新回合最后一个过程节点；无记录时显示简洁空态。
  - 按键：`↑`/`↓`/`j`/`k` 移动焦点、`Space`/`Enter` 切换展开折叠、`e`/`c` 全展/全折、`PageUp`/`PageDown` 与鼠标滚轮滚动、`Esc`/`Ctrl+T`/`q` 关闭回主屏、`Ctrl+C` 在运行中触发 `onCancelTurn()`（空闲时关闭副屏）。
  - 展开态完整展示思考原文、工具 `argumentsJson`（历史缺失时标明未记录）、完整 `summary`/`error` 文本、调用 `formatFullDiffLines` 渲染的无截断行级 Diff（验证 >150 行 Diff 完整可见不截断），以及该回合完整未拆分的连续 `assistantText`；将 `finished === false` 的工具步骤明确渲染为挂起/中断态（如 `◌ interrupted/pending`），严格区别于 `ok === false` 失败态。
  - `refresh()` 保持既有展开态与滚动位置安全重绘；退出与 `dispose()` 幂等关闭鼠标追踪（`\x1b[?1006l\x1b[?1002l\x1b[?1000l`）、恢复光标（`\x1b[?25h`）、退回主屏（`\x1b[?1049l`）。
- **可动文件范围**：`src/tui/process-inspector.ts`, `tests/tui/process-inspector.test.ts`
- **依赖**：Milestone-1
- **固有风险**：超长中文/代码行须经 `wrapTextWithAnsi`/`truncateToWidth` 处理，防止 Alternate Screen 错行；`dispose` 必须兜底关闭鼠标追踪防污染主屏。
- [ ] 编写 `tests/tui/process-inspector.test.ts` 覆盖导航、展开折叠、>150 行无截断 Diff、`Ctrl+C`、动态刷新、窄屏对齐与退出恢复序列（红）
- [ ] 实现 `src/tui/process-inspector.ts` 使测试全绿，运行 Milestone-3 核验基线、核对 `git status --porcelain=v1` 并原子提交

Milestone-3 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

---

## Milestone-4

主控 `DshTuiApp` 汇合集成、副屏冻结防清屏、全量回归与真机冒烟

- 验证主题：`DshTuiApp` 端到端集成 `TurnProcessStore`、`LiveActivityBar`、屏障 Flush、副屏冻结队列与 `Ctrl+T`/`Ctrl+L` 互斥，全流程及副屏后台 Markdown 引用定义回归均严格保持 `clear2J=0, clear3J=0`，且 `mise run check` 与 `mise run check:integration` 全绿。
- 核验基线：运行 `mise run check && mise run check:integration` 且干净基线下 `git status --porcelain=v1` 仅含本 Milestone 可动文件；退出码 0，所有单测与集成测试 `# fail 0`。
- 依赖：Milestone-2, Milestone-3
- 可动文件范围：`src/tui/app.ts`, `tests/tui/ansi-flicker.test.ts`, `tests/smoke/bridge-smoke.test.ts`, `CHANGELOG.md`
- 来源：User Stories 1-6；Decisions 2, 3, 4；Constraints（唯一验证入口）

### Task-1

在 `src/tui/app.ts` 接入过程存储、屏障 Flush、副屏冻结队列与 `Ctrl+T` 切换（来源：User Stories 1-6；Decisions 3, 4）

- **验收标准**：
  - `text.delta(channel:'thinking')` 仅写 `TurnProcessStore` 并驱动 `LiveActivityBar`；在全部屏障节点（非只读工具、正文首字符、卡片弹出、回合结束/取消/断连/sendTurn 异常）统一调用 `flushPendingProcessBlocks()` 按时间序一次性 append-only 落盘。
  - 显式维护 `assistantTurnText`（写 `sessionHistory`/`TurnProcessStore`）与 `activeAssistantSegmentText`（写主屏活跃块）双缓冲；进入 `Ctrl+T`（及 `Ctrl+L`）前冻结 `activeAssistantMd = null` 并重置 `activeAssistantSegmentText = ''`，静音 `scheduleRender()` 与 `spinnerTimer`；副屏激活期间后台事件仅更新内存态与刷新副屏，主屏追加操作入 `deferredMainOps`；退回主屏时按序重放 `deferredMainOps`（纯尾部 append-only，不重复冻结前旧文）后 `tui.start()` + `tui.renderNow()`。
  - `Ctrl+T` 与 `Ctrl+L` 严格互斥；`/resume` 调用 `processStore.importResumeHistory()` **替换**（清空旧会话 A 再导入会话 B）并在主屏折叠呈现；`/new`/`/clear`/`/mode` 清空 `TurnProcessStore`；`dispose()` 兜底清理 `inspector`。
- **可动文件范围**：`src/tui/app.ts`
- **依赖**：Milestone-2, Milestone-3
- **固有风险**：遗漏任意终止路径（`handleDisconnect`、`cancelTurn(false)`、`sendTurn` 抛错）会导致缓冲未 flush；副屏期间漏静音任一渲染入口会导致字节串写。
- [ ] 在 `src/tui/app.ts` 完成全链路接入、副屏冻结队列与全部异常收尾路径

### Task-2

补全零清屏与副屏回归测试、更新 `CHANGELOG.md` 并通过双门禁（来源：Constraints；Testing Decisions）

- **验收标准**：
  - `tests/tui/ansi-flicker.test.ts` 新增并验证：
    1. 完整回合（思考 → 连续只读探索 → 失败读工具报错不吞错 → 无 diff/失败编辑回退摘要 → 正常编辑单行 Diff → 命令 → 正文 → `Ctrl+T` 往返）`clear2J=0, clear3J=0`、DEC 2026 配对、主屏零思考原文且 Diff 仅单行。
    2. **反回归用例**：`80x12` + 长历史含引用链接段落 → 打开 `Ctrl+T` → 后台到达 `[id]: https://example.com` 及半句续文 → 关闭 `Ctrl+T` 返回主屏，断言 `clear2J=0, clear3J=0`、主屏前缀与续文各仅出现一次（无重复旧文）、`sessionHistory` 与 `Ctrl+T` Inspector 均保留完整未拆分连续 `assistantTurnText`。
    3. 副屏期间零主屏字节串写、退出后鼠标追踪关闭、草稿与焦点无损恢复、`Ctrl+L` 互斥、会话 A `/resume` 切会话 B 后过程树不含 A 记录、以及副屏期间动态 `resize`（`80x12 → 100x14`）返回主屏无异常且宽度合规。
    4. 既有五档视口与状态机测试全量通过，零弱化（确保 `ANSI 1` 历史行数夹具仍充分覆盖滚屏压测）。
  - `tests/smoke/bridge-smoke.test.ts` 扩展真实 `resume` 集成用例，断言 `history.turns[].steps` 与 `argumentsJson` 真实返回。
  - 在 `CHANGELOG.md` 的 `## [Unreleased]` 补充简洁中文记录（无 Emoji）。
  - 运行 `mise run check && mise run check:integration` 全绿。
  - **人工真机验收清单（交 Human 终验）**：在 Ghostty 中确认 `B1 Gentle Surf` 3 色 4 韵律手感、主屏排版呼吸感、`Ctrl+T`/`Ctrl+L` 往返无闪烁、鼠标滚轮退出不泄漏、草稿与焦点完好。
- **可动文件范围**：`tests/tui/ansi-flicker.test.ts`, `tests/smoke/bridge-smoke.test.ts`, `CHANGELOG.md`
- **依赖**：Task-1
- **固有风险**：`check:integration` 依赖真实 `dsh` 二进制与完整 `pnpm build`，须先构建再验证。
- [ ] 扩展 `tests/tui/ansi-flicker.test.ts` 与 `tests/smoke/bridge-smoke.test.ts`
- [ ] 更新 `CHANGELOG.md`
- [ ] 运行 `mise run check && mise run check:integration`，核对 `git status --porcelain=v1` 并原子提交

Milestone-4 闸门：按上方验证主题与基线核验；全 Wave 完成即达成计划交付。

---

## Addendum (2026-12-23): 底部 2 行状态栏与 10 格 CTX 进度条（已获 Human 确认，并入 Milestone-2）

- **布局规格（常规高度 `rows >= 10` 且非 `card`/`tiny` 时 `statusBarRows = 2`）**：
  - 第 1 行左侧：`  <model> · <effort> · [<branch|wt>] <shortCwd>`（极窄时优先截断路径）；
  - 第 1 行右侧：`<Permission>[ · <Plan>][ · <Mode>]`（延续权限语义色与紫色 `Plan`，如 `Auto · PTC`）；
  - 第 2 行左侧：平时留白，仅在存在瞬时 `hint`（如「再按一次 Ctrl+C 退出」「已排队 N 条」）时展示，不挤占右侧；
  - 第 2 行右侧：`CTX ` + 10 格 Unicode 竖向矩形进度条，实心 `▮`（`U+25AE`）、空心 `▯`（`U+25AF`），每格代表 10%：未知上下文显示 10 格暗灰 `▯`；`< 70%` 柔和主色/浅白实心；`70%–89%` 暖琥珀；`>= 90%` 告警红。
- **降级与预算不变量**：
  - `computeMutableBandBudget` 适配 `statusBarRows = (mode === 'normal' && rows >= 10) ? 2 : 1`，严格维持 `totalMutableRows <= Math.max(1, rows - 1)`；极矮终端（`rows <= 9`）与 `card`/`tiny` 模式自动降级为 1 行精简底栏。
- **归属**：全部改动落在 Milestone-2 既有 `owned_paths`（`src/tui/renderers.ts`、`src/tui/status-bar.ts`、`tests/tui/renderers.test.ts`）与 Milestone-4 既有 `ansi-flicker.test.ts` 同步断言内，不新增跨 Milestone 文件冲突。

