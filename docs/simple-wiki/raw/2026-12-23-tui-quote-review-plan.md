---
class: material
ingested: true
integrated: true
metadata:
  date: 2026-12-23
  state: 决策
  dispatch: ~
  origin: docs/island/plans/2026-12-23-tui-quote-review.md
---

# TUI 引用评论（Quote Split Review）Plan

## Problem Statement

用户在 `dsh-cli`（`dst`）的 Inline TUI 中针对助手长回复的多处内容逐点回应时，必须反复执行「向上滚动 -> 鼠标选中复制 -> 回到输入框 -> 手动输入 `> ` Markdown 引用 -> 写评论 -> 再滚回原文找下一处」的割裂流程，操作繁琐且容易打断阅读心流（来源：对话）。

## Solution

保留主屏纯正 Inline 模式（`TuiMainScreen`，零清屏红线 `clear2J=0, clear3J=0`），新增独立的**左右分栏引用批注工作台（Split Review，临时切入 Alternate Screen）**与**共享 Quote 草稿篮（QuoteStore）**：

- 在主屏按 `Ctrl+L`（同时兼容 Kitty 协议的 `Cmd+L` / `Super+L`）进入左右分栏工作台；退出时无损还原主屏。
- 左栏展示当前会话全部历史（默认定位最新一轮助手回复），支持鼠标拖选与键盘选区；**选中仅做柔和背景高亮，不打断阅读**，只有显式按下 `Ctrl+L` / `Cmd+L` 才把选区生成一张新引用卡并聚焦右栏输入框。
- 右栏集中管理全部引用卡：支持勾选（`Space`）、编辑评论（`Enter`）、删除单条（`d`）、二次确认清理（`x` 区分全清与仅清未勾选）、选择性发送（`s` 仅发勾选，未勾选保留）与一键全发（`a`）。
- 暂退回主屏（`Esc`）时，草稿篮中的引用自动挂载在主屏底部输入框右上角的 `Quote +N`（或 `Quote sel/total`）徽标；无引用时徽标完全隐藏。

## User Stories

1. **主屏唤起分栏**：用户在主屏看完助手回复后按 `Ctrl+L`，终端临时切入 Alternate Screen 打开左右分栏工作台，左栏加载当前会话完整历史并自动定位到最新一轮助手回复，右栏展示已有的引用卡（空时展示简洁指引）。
2. **克制选区与显式触发**：用户在左栏用鼠标拖选任意文本（绝不跨栏选到右栏竖线），或用 `↑`/`↓` + `v` 键盘行选；松手或选区期间仅柔和背景高亮，不弹窗不打断；只有明确按下 `Ctrl+L`（或 Kitty `Cmd+L`）才在右栏新增一张默认已勾选 `[✓]` 的引用卡，并自动聚焦该卡片的评论输入框。
3. **双向锚点联动**：左栏已被引用的原文保留柔和背景标记与 `[#id]` 徽标；用户在右栏按 `↑`/`↓` 切换引用卡（或鼠标点击卡片）时，左栏自动高亮对应 `[#id]` 并平滑滚动至可见区域。
4. **分批发送与未勾选保留**：用户在右栏按 `Space` 切换每条卡片的勾选状态；按 `s` 仅发送已勾选的卡片（拼装为标准 Markdown `> 引用\n\n评论`），**未勾选的卡片继续保留在草稿篮中**；按 `a` 发送全部卡片并清空草稿篮；发送动作直接退回主屏并触发本轮提交。
5. **防误碰清理**：用户在右栏按 `d` 删除当前高亮卡片；按 `x` 进入防误碰二次确认态，可选再按 `x` 清空全部卡片，或按 `u` 仅清理未勾选卡片，按 `Esc` 或超时自动取消。
6. **主屏草稿徽标与合并发送**：用户在分栏按 `Esc` 暂退回主屏时，未发卡片保留在草稿篮中，主屏底部输入框右上角出现 `Quote +N`（部分勾选时显示 `Quote sel/total`）徽标；用户在主屏输入补充指令并按 `Enter` 时，已勾选引用卡与主输入自动合并发送（主输入为空时按 `Enter` 也可直接发送已勾选引用）；执行 `/models`、`/plan` 等内置斜杠命令时不消耗草稿篮；`/new`、`/clear`、`/resume` 或模式切换创建新会话时清空草稿篮。
7. **窄屏自适应**：当终端宽度小于 100 列时，分栏工作台自动切换为上下分栏，保证中文评论输入宽度充足；终端 `resize` 时实时重排。

## Decisions

1. **采用 Alternate Screen 左右分栏，而非主屏内联插框或主屏常驻分栏**（来源：对话 + repo 事实）
   - 排除「主屏原位插框」：主屏采用 `TuiMainScreen` 且强制 `clear2J=0, clear3J=0`，已滚入终端 scrollback 的历史行无法通过 ANSI 回头插行，且终端不向 CLI 暴露原生鼠标选区。
   - 排除「主屏常驻左右分栏」：终端 scrollback 按整行滚动，主屏分栏会破坏原生鼠标复制（跨栏选入竖线）且流式输出会把右栏顶走。
   - 决策：主屏严格维持 Inline 无清屏；按 `Ctrl+L` 暂停主屏 `TuiMainScreen` 并切入独立 Alternate Screen 分栏工作台，退出时恢复主屏并触发一次完整重绘。
2. **显式快捷键触发引用，而非选完即弹窗**（来源：对话）
   - 拖选/键盘选区仅高亮不打断；按下 `Ctrl+L`（ASCII `0x0c`）或 Kitty 协议 `Cmd+L`/`Super+L`（如 `\x1b[108;9u`）才创建引用卡。界面提示以 `Ctrl+L` 为主（macOS 多数终端默认拦截 `Cmd+L`）。
3. **默认范围与草稿生命周期**（来源：对话）
   - 左栏默认加载当前会话完整历史（含 `/resume` 恢复的历史与当前会话已产生的用户/助手文本），打开时默认滚动定位到最新一轮助手回复。
   - 选择性发送（`s`）后未勾选的引用卡保留在草稿篮；补充单条删除（`d`）与带二次确认的批量清理（`x` 全清 / `u` 清未勾选）。
4. **标准 Markdown 组装，零协议侵入**（来源：我方裁量 + repo 事实）
   - 每条引用拼装为标准 Markdown blockquote（多行引用每行加 `> ` 前缀，空一行后接评论正文，多条之间空一行，主屏补充输入追加在末尾），直接复用既有 `engine.sendTurn()`，不修改 `src/protocol/` 或 `src/bridge/`。
5. **窄屏断点与布局比例**（来源：我方裁量）
   - `cols >= 100`：左右分栏（左 62% 会话历史 / 1 列分隔线 / 右 38% 引用卡工作台）。
   - `cols < 100`：上下分栏（上 58% 会话历史 / 下 42% 引用卡工作台）。
6. **主屏草稿徽标位置**（来源：对话 + repo 事实）
   - 复用 `DshEditor` 顶边边框渲染，当草稿篮非空时在顶边右侧嵌入 `Quote +N`（全选时）或 `Quote sel/total`（部分选中时）徽标；草稿篮为空时不渲染任何占位。

## Constraints

- **目录边界（机械校验 `scripts/check-boundaries.mjs`）**：全部改动仅限 `src/tui/` 与 `tests/tui/`（及 `CHANGELOG.md`），严禁引入 `@deepseek-ai/*` 或跨层引用 `src/bridge/`（来源：repo 事实）。
- **零清屏闪烁红线（`tests/tui/ansi-flicker.test.ts`）**：主屏 Inline 模式下继续严格满足 `clear2J=0, clear3J=0`；分栏模式仅在用户显式按 `Ctrl+L` 进入 Alternate Screen 时启用，且退出时必须完整关闭 SGR 鼠标追踪（`\x1b[?1006l\x1b[?1002l\x1b[?1000l`）、恢复主屏（`\x1b[?1049l`）与光标显示，并在异常退出/dispose 时兜底清理（来源：repo 事实 + 全局约束）。
- **终端输入解耦与可测试性**：分栏视图与 `QuoteStore` 必须接受 `Terminal` 接口（兼容 `MemoryTerminal`），禁止硬编码 `process.stdin`/`process.stdout` 导致无法在 `node --test` 中无头测试（来源：repo 事实 + 我方裁量）。
- **宽字符对齐**：中英文混排、Emoji、ANSI 序列必须使用 `@earendil-works/pi-tui` 的 `visibleWidth` / `truncateToWidth` / `wrapTextWithAnsi` 或精确宽字符切片，确保分栏竖线在任意列宽下笔直对齐（来源：我方裁量）。
- **唯一验证入口**：交付前必须通过 `mise run check`（等价 `pnpm check`，包含 `build`、`typecheck`、`check:boundaries`、`check:changelog` 与全部单测）（来源：repo 事实）。

## Out of Scope

- 不支持在主屏 Inline 历史流中直接鼠标拖选后原位插框。
- 不支持读取系统剪贴板（`pbpaste`）进行主屏秒引（本轮聚焦把分栏 Review 工作台做透，后续按需扩展）。
- 不修改 `src/protocol/`、`src/bridge/`、`src/cli/` 或 DSH 后端协议。
- 不持久化草稿篮到磁盘（草稿仅存活于当前进程当前会话内存）。

## Testing Decisions

- 新增 `tests/tui/quote.test.ts`，在 `MemoryTerminal` 环境下覆盖：
  1. `QuoteStore` 核心逻辑：增/改/删/勾选切换、选择性发送保留未勾选、全发清空、清理全部与仅清未勾选、多行引用 Markdown 拼装格式。
  2. 分栏 Review 控制器与渲染器：打开定位到最新助手回复、鼠标拖拽选区不触发弹窗、`Ctrl+L` 与 Kitty `Cmd+L` 触发新建引用卡并聚焦编辑、右栏切换联动左栏滚动、二次确认清理（`x` / `u` / `Esc`）、宽屏（`>=100`）左右分栏与窄屏（`<100`）上下分栏对齐、`Esc` 暂退与退出时完整恢复鼠标/Alternate Screen 序列。
  3. `DshTuiApp` 集成：主屏 `Ctrl+L` 切换分栏与恢复、主屏 `DshEditor` 顶边 `Quote +N` / `Quote sel/total` 徽标显隐、主屏空输入+已选引用直接回车发送、主屏带文字+引用合并发送、斜杠命令不消耗草稿篮、`/new` 与 `/clear` 清空草稿篮，且主屏既有 `tests/tui/ansi-flicker.test.ts` 全量通过（`clear2J=0, clear3J=0`）。

## Further Notes

- 交互与视觉参考原型（用户已实测认可）：`/Users/teatao/.gemini/antigravity-cli/brain/6598d95c-23b6-4c90-87a4-8876e275d811/scratch/quote-split-preview.mjs`
- 推荐模块划分（不强制，供实施者参考）：
  - `src/tui/quote-store.ts`：`QuoteItem`、`QuoteStore` 与 `assembleQuotesMarkdown()` 纯逻辑模块。
  - `src/tui/quote-review.ts`：基于 `Terminal` 接口的 Alternate Screen 左右/上下响应式分栏控制器（含 SGR 鼠标选区/滚轮、键盘块选、右栏卡片编辑/勾选/二次确认清理）。
  - `src/tui/autocomplete.ts`：`DshEditor` 支持可选右上角 `Quote` 徽标渲染。
  - `src/tui/app.ts`：维护会话历史记录供分栏读取、`Ctrl+L`/`Cmd+L` 入口、暂停/恢复 `TuiMainScreen`、合并提交与会话切换清理。
- 未决项：无（全部核心交互与边界已对齐拍板）。
