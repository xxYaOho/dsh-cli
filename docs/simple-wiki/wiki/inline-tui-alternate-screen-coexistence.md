---
title: Inline TUI 交互边界与 Alternate Screen 双态协同
type: decision
created: 2026-12-23
updated: 2026-12-23
sources: [raw/2026-12-23-tui-quote-review-plan.md]
topic: TUI 架构
tags: [tui, inline, alternate-screen, quote-review, pi-tui]
status: current
context: 1
---

# Inline TUI 交互边界与 Alternate Screen 双态协同

## 背景与约束

`dsh-cli`（`dst`）采用 `@earendil-works/pi-tui` 的 `TuiMainScreen` Inline Normal Buffer 模式，并将 `clear2J=0, clear3J=0`（零全屏清屏闪烁）与保留终端原生滚动复制作为硬红线。当需要在终端中对长回复进行多点选区批注（Quote Review）时，必须明确 Inline 主屏的物理边界，再选择交互形态。

## 被否决的方案与物理原因

1. **主屏历史流中原位插框**：
   - 终端原生鼠标拖选属于终端模拟器内部行为，CLI 进程收不到选区坐标或文本。
   - 已滚入终端 scrollback 的历史行无法通过 ANSI 协议回头插入新行；强行重绘历史会触发 `2J`/`3J` 清屏并破坏 scrollback。
2. **主屏常驻左右分栏**：
   - 终端 scrollback 按整行向上推进，主屏左右分栏会导致原生鼠标拖选跨栏选入竖线与右侧栏文本，且流式输出会把右侧栏内容顶出视口。

## 已采纳的双态协同模式

在 [TUI 引用评论（Quote Split Review）Plan](../raw/2026-12-23-tui-quote-review-plan.md) 中确立了以下可复用模式（适用于长文批注、Diff 审阅、批量多选等复杂交互）：

1. **主屏保持纯正 Inline**：日常对话零分栏、零侵入，保留终端原生滚轮与复制习惯；仅在存在草稿时，于输入框顶边右侧渲染轻量 `Quote +N` / `Quote sel/total` 徽标，无草稿时不占位。
2. **显式快捷键切入独立 Alternate Screen**：
   - 按 `Ctrl+L`（同时兼容 Kitty `Cmd+L`/`Super+L`）时，主屏先调用 `tui.stop({ preserveScreen: true })` 暂停，再由独立控制器切入 Alternate Screen。
   - 退出时恢复终端状态并执行 `tui.start()` + `tui.renderNow()`，主屏历史与滚动状态无损还原（零 `2J`/`3J`）。切换过程中的控制序列与后台渲染静音要求见 [Alternate Screen 切换与终端协议避坑](alternate-screen-terminal-pitfalls.md)。
3. **响应式分栏布局**：
   - 宽终端（`cols >= 100`）：左右分栏（左 62% 完整会话历史 / 1 列分隔线 / 右 38% 引用卡工作台），左栏排版零抖动，右栏集中完成勾选、编辑、清理与发送。
   - 窄终端（`cols < 100`）：自动退化为上下分栏（上 58% / 下 42%），响应 `resize` 实时重排。
4. **克制的交互原则**：
   - **选区不打断阅读**：左栏鼠标拖选或键盘 `v` 行选仅做柔和背景高亮，只有显式按 `Ctrl+L` 才生成引用卡并聚焦编辑。
   - **未勾选保留与防误碰清理**：选择性发送（`s`）仅提交勾选卡片并保留未勾选草稿；批量清理（`x`）强制二次确认，区分清空全部与仅清未勾选。
   - **标准 Markdown 零协议侵入**：将引用与评论组装为标准 `> ` blockquote Markdown 复用既有 `sendTurn()`，不修改 `src/protocol/` 或 `src/bridge/`。
