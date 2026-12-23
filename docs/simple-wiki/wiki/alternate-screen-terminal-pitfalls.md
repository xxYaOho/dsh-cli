---
title: Alternate Screen 切换与终端协议避坑
type: pitfall
created: 2026-12-23
updated: 2026-12-23
sources: [raw/2026-12-23-quote-review-gate-pitfalls.md, raw/2026-12-23-tui-quote-review-plan.md]
topic: TUI 架构
tags: [tui, ansi, dec2026, mouse, keybinding, pitfall]
status: current
context: 1
---

# Alternate Screen 切换与终端协议避坑

在 `dsh-cli` 中实现 [Inline TUI 交互边界与 Alternate Screen 双态协同](inline-tui-alternate-screen-coexistence.md) 时，以下 4 类问题容易在无头单测中漏过、在真实终端中直接暴露（溯源：[Quote Split Review Gate 验收实测避坑记录](../raw/2026-12-23-quote-review-gate-pitfalls.md)）。

## 1. DEC 2026 同步更新结束序列必须带 `?`

- **现象**：开启同步更新 `\x1b[?2026h` 后，若帧尾误写为 `\x1b[2026l`（漏掉私有模式字符 `?`），无头 `MemoryTerminal` 不会报错，但 Ghostty、Kitty、iTerm2 会持续挂起帧提交直到 ~1s 超时才刷新，表现为严重卡顿。
- **解法**：成对使用 `\x1b[?2026h` 与 `\x1b[?2026l`，并在单测中显式断言包含闭合序列且不包含 `\x1b[2026l`。

## 2. Alternate Screen 激活期间必须静音主屏后台渲染

- **现象**：主屏 `TuiMainScreen` 虽然通过 `tui.stop({ preserveScreen: true })` 暂停了输入监听，但主应用的 `spinnerTimer`（80ms）与流式 `text.delta` 触发的 `scheduleRender()` 若未感知副屏激活，仍会调用 `tui.requestRender()` 向 Alternate Screen 串写主屏内容。
- **解法**：在 `DshTuiApp` 中维护 `splitActive` 状态位，对 `spinnerTimer` 刷新和 `scheduleRender()` 做短路保护；同时避免在副屏 `onSend` 回调中无故清空主屏输入框已有草稿。

## 3. `Ctrl+L` 与 `Cmd+L` 的终端拦截边界及 `Ctrl+C` 处理

- **现象**：macOS 原生终端（Terminal.app、iTerm2 等）默认拦截 `Cmd+L` 用作清屏或跳标记，CLI 进程收不到按键；只有支持 Kitty Keyboard Protocol（`CSI 108;<mod>u`）且用户未拦截时 CLI 才能收到 `Cmd+L` / `Super+L`。此外，主屏暂停后其 `Ctrl+C` 优先级监听不再运行，副屏若未单独处理 `\x03` 会导致按 `Ctrl+C` 无响应。
- **解法**：主快捷键与界面提示统一以标准 ASCII `0x0c`（`Ctrl+L`）为基线，同时兼容解析 Kitty `CSI 108;<mod>u` 作为增量支持；副屏控制器必须自行处理 `Ctrl+C`（编辑态退出编辑，非编辑态安全退回主屏）。

## 4. 退出与异常 `dispose()` 的终端状态恢复顺序

- **现象**：副屏开启了 Alternate Screen、隐藏光标与 SGR 鼠标追踪（`\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h`），若退出或异常 `dispose()` 漏关任意一项，会把用户的终端永久留在鼠标追踪乱码或无光标状态。
- **解法**：所有退出路径（`Esc` 返回、发送提交、`Ctrl+C`、`dispose()`）统一收口，先关闭鼠标追踪与显示光标再退出副屏（`\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l`），并清理全部定时器与终端监听。
