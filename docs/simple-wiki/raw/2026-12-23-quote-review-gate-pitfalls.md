---
class: material
ingested: true
integrated: true
metadata:
  date: 2026-12-23
  commit: 4f3b0d9
  context: Quote Split Review Gate 验收实测记录
---

# Quote Split Review Gate 验收实测避坑记录

在 `feature/quote`（`4f3b0d9`）实现 `TuiMainScreen` 与 Alternate Screen 分栏切换的 Gate 审查与验证过程中，实际发现并修复以下 4 类终端与状态机问题：

1. **DEC 2026 同步更新结束序列漏写 `?`**：
   - 原始实现在 `src/tui/quote-review.ts` 帧尾写成 `\x1b[2026l`，缺少私有模式前缀 `?`。
   - 无头 `MemoryTerminal` 单测默认不校验该序列配对，但在支持 DEC 2026 的真实终端（Ghostty、Kitty、iTerm2）中，开启 `\x1b[?2026h` 后若未以 `\x1b[?2026l` 闭合，终端会挂起帧绘制直至 ~1s 超时才刷新，造成严重卡顿。
   - 修复：统一改为 `\x1b[?2026l`，并在 `tests/tui/quote.test.ts` 中断言同时包含 `\x1b[?2026h` 与 `\x1b[?2026l` 且不包含 `\x1b[2026l`。

2. **Alternate Screen 激活期间主屏后台渲染串写**：
   - `DshTuiApp` 打开分栏时虽调用 `tui.stop({ preserveScreen: true })`，但 `spinnerTimer`（80ms 定时器）与流式事件触发的 `scheduleRender()` 未检查 `this.splitActive`。
   - 若后端流式输出仍在进行，后台定时或事件会调用 `tui.requestRender()` 向 Alternate Screen 写入主屏内容，破坏分栏画面。
   - 修复：在 `spinnerTimer` 与 `scheduleRender()` 中对 `this.splitActive` 短路静音；分栏发送回调 `onSend` 不再无故清空用户主屏输入框中已有草稿。

3. **分栏内未处理 `Ctrl+C` 与终端 `Cmd+L` 拦截差异**：
   - 切入分栏后主屏 `handleKeyPriority` 已暂停，分栏控制器最初未处理 `\x03`（`Ctrl+C`），导致用户在分栏按 `Ctrl+C` 无响应。修复为：编辑态退出编辑，非编辑态退回主屏。
   - macOS 主流终端（Terminal.app、iTerm2）默认拦截 `Cmd+L`（清屏/跳标记），CLI 进程收不到该按键；仅支持 Kitty Keyboard Protocol（`CSI 108;<mod>u`）且放行时可收到。主触发键与界面提示必须以 ASCII `0x0c`（`Ctrl+L`）为基线。

4. **退出与异常 `dispose()` 终端恢复顺序**：
   - 进入分栏时依次开启 `\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h`。
   - 正常退出、发送退出及 `DshTuiApp.dispose()` 均必须完整写入 `\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l` 并停止终端监听、清理定时器，避免将用户终端遗留在鼠标追踪或隐藏光标状态。
