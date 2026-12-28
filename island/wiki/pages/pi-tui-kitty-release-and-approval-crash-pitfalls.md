---
title: pi-tui Kitty Key Release 穿透与 DSH 审批静默崩溃避坑
type: pitfall
created: 2026-12-23
updated: 2026-12-25
sources: [raw/2026-12-23-pi-tui-kitty-release-and-approval-pitfalls.md]
topic: TUI 架构
tags: [tui, pi-tui, kitty, key-release, approval, dsh, onfatal, pitfall]
status: current
context: 1
---

# pi-tui Kitty Key Release 穿透与 DSH 审批静默崩溃避坑

记录在 Ghostty/Rex 真机运行 `dsh-cli` 期间定位的两类高隐蔽性缺陷：Kitty Keyboard Protocol Flag 2 按键释放穿透，以及 DSH 多语言 `displayReason` 对象叠加 `onFatal` 退出竞态导致的无报错自动退出。与 [Alternate Screen 切换与终端协议避坑](alternate-screen-terminal-pitfalls.md) 互为补充。

**来源：[pi-tui Kitty Key Release 穿透与 DSH 审批多语言对象静默崩溃踩坑记录](../raw/2026-12-23-pi-tui-kitty-release-and-approval-pitfalls.md)**

## 1. Kitty Key Release 穿透（快捷键二次触发与单次 `Ctrl+C` 自动退出）

### 症状与根因
- `@earendil-works/pi-tui` 的 `ProcessTerminal` 默认协商 Kitty Keyboard Protocol Flag 7（含 Flag 2：上报 press/repeat/release）。
- 实测 `matchesKey('\x1b[116;5:3u', 'ctrl+t')` 与 `matchesKey('\x1b[99;5:3u', 'ctrl+c')` 对 Key Release 序列（`:3u`）同样返回 `true`。
- `TuiBase` 仅在向 `focusedComponent.handleInput` 转发前过滤 `isKeyRelease(data)`，但 **`addInputListener` 在过滤之前执行**；直接挂载 `terminal.start()` 的 Alternate Screen 控制器（历史上的 `ProcessInspectorController` / `QuoteReviewController`）同样绕过了组件级过滤。当前仓库的对应入口为 `DshTuiApp.handleKeyPriority`、`SidebarPanel.handleInput` 与 about 屏输入处理。
- 后果：历史上按下 `Ctrl+T` 打开副屏后松手触发的 `:3u` 立刻将副屏关闭；当前若入口漏拦，`f` 切换抽屉 full-window 会被松手事件二次翻转、`Space` 展开节点松手立刻折回、空闲态按 1 次 `Ctrl+C` 松手即被判定为 1.5s 内第二次 `Ctrl+C` 而直接退出。

### 铁律与解法
- 所有 `tui.addInputListener(...)` 与直接传给 `terminal.start(onInput)` 的输入入口，**必须在首行显式拦截 `if (isKeyRelease(data)) return`**。
- 新增快捷键回归测试时必须配对覆盖 Press + Kitty Release（`:3u`）序列。

## 2. DSH `approval.displayReason` 多语言对象崩溃 + `onFatal` 竞态吞报错

### 症状与根因
- 在 `auto` 权限下触发 `auto-review` 或 `sandbox` 审批时，进程未弹审批卡、未打印任何错误，约 60ms 后静默退回 shell；DSH 会话日志记录 `approval/asked` → 60ms 后 `approval/decided (cancelled)` + `turn/end (disposed)`。
- **叠加根因 1（契约失配）**：DSH `ApprovalRequestEvent.displayReason` 实际类型为 `{ readonly en: string; readonly [locale: string]: string }` 而非 `string`。Bridge 侧直接透传对象，导致 `ApprovalCard.render()` 将对象传入 `wrapTextWithAnsi()` 抛出未捕获 `TypeError`。
- **叠加根因 2（退出竞态吞错）**：`src/index.ts` 的 `onFatal` 调用 `closeAll().finally(() => { writeErr(...); process.exit(1) })`，但 `closeAll()` 内部提前调用 `resolveDone()`，唤醒 `bin/dsc.js` 的 `await result.done; process.exit(process.exitCode ?? 0)` 抢先以退出码 0 终止进程，导致 `writeErr` 从未输出。

### 铁律与解法
- Bridge 防腐层（`control-adapter.ts`）必须对所有 DSH 本地化文案字段做 `normalizeLocalizedText()` 归一化为纯 `string`，TUI 渲染层（`ApprovalCard`）同步做防御性字符串提取。
- `onFatal` 必须先同步设置 `process.exitCode = 1`，完成 `dispose()` 与 `backend.shutdown()` 后、**在 `resolveDone()` 之前**同步写入 `stderr`，绝不能在 `resolveDone()` 之后的 `.finally()` 中打印致命错误。
