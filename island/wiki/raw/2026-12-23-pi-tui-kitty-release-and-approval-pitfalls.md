---
class: material
ingested: true
integrated: true
metadata: ~
---

# pi-tui Kitty Key Release 穿透与 DSH 审批多语言对象静默崩溃踩坑记录

- 日期：2026-12-23
- 适用仓库：`dsh-cli`（`dst`）
- 关键提交：`99a054c`、`602d212`、`6d79757`

## 踩坑 1：Kitty Keyboard Protocol Flag 2 Key Release 穿透导致快捷键秒关与单次 Ctrl+C 自动退出

### 现象
在 Ghostty / Rex 等支持 Kitty Keyboard Protocol Flag 2（同时上报 Press 与 Release）的终端中：
- 按 `Ctrl+T` 打开过程详单后约 50ms 自动关闭回到主屏；按 `Space`/`Enter` 展开节点瞬间又折叠回去。
- 空闲态仅按 1 次 `Ctrl+C` 即直接退出回 shell，未等待第二次确认。

### 根因实证
- `ProcessTerminal` 向终端请求了 Kitty Keyboard Protocol Flag 7（含 Flag 2 `report event types`）。
- 实测 `@earendil-works/pi-tui`：`matchesKey('\x1b[116;5:3u', 'ctrl+t') === true` 且 `matchesKey('\x1b[99;5:3u', 'ctrl+c') === true`（对 `:3u` Key Release 事件同样返回 `true`）。
- `TuiBase` 仅在向 `focusedComponent.handleInput` 转发前过滤 `isKeyRelease(data)`（`tui.js:869`），而 `addInputListener`（`tui.js:811`）在过滤之前触发；副屏控制器（`ProcessInspectorController`、`QuoteReviewController`）直接挂在 `terminal.start()` 上，也绕过了 `isKeyRelease` 过滤。

### 修复
- 在 `app.ts` 的 `handleKeyPriority(data)`、`process-inspector.ts` 的 `handleInput(data)` 与 `quote-review.ts` 的 `handleInput(data)` 入口首行统一过滤 `isKeyRelease(data)`。
- 补齐 Kitty `:3u` 释放序列回归测试（单次 `Ctrl+C` Press+Release 不退出、`Ctrl+T` Press+Release 保持副屏打开、`Space` Press+Release 保持展开）。

## 踩坑 2：DSH `approval.displayReason` 多语言对象崩溃 + `onFatal` 竞态吞报错伪装静默自动退出

### 现象
在 `auto` 权限模式下，当模型执行 `git push` 等动作触发 DSH `auto-review` 审批时，`dst` 未弹出审批卡也未打印任何错误信息，约 60ms 后静默退出回 shell；解压 DSH 会话日志（`session.v4.jsonl.zstd`）可见 `approval/asked` 后 61–66ms 立刻出现 `approval/decided (cancelled)` 与 `turn/end (aborted: disposed)`。

### 根因实证（双缺陷叠加）
1. **跨桥类型失配**：DSH `auto-review`（`dsh/packages/experimental/auto-review/src/index.ts:721`）与 `sandbox`（`dsh/packages/sandbox/sandbox/src/escalation.ts:161`）发出的 `ApprovalRequestEvent.displayReason` 实际类型为多语言对象 `{ readonly en: string; readonly [locale: string]: string }` 而非 `string`。`control-adapter.ts` 未做规范化直接透传给 TUI，`ApprovalCard.render()` 将对象传入 `wrapTextWithAnsi(reason, ...)` 瞬间抛出未捕获 `TypeError`。
2. **`onFatal` 竞态吞掉错误栈**：`src/index.ts` 的 `onFatal(err)` 调用 `void closeAll().finally(() => { writeErr(...); process.exit(1) })`，而 `closeAll()` 内部先调用了 `resolveDone()`，唤醒 `bin/dst.js` 的 `await result.done; process.exit(process.exitCode ?? 0)` 在下一微任务抢先以退出码 0 杀死进程，导致 `writeErr` 从未执行，所有未捕获异常都被伪装成“无报错自动退出”。

### 修复
- `src/bridge/dsh-types.ts` 修正 `DshApprovalRequest.displayReason` 类型为 `string | Record<string, string>`；`src/bridge/control-adapter.ts` 新增 `normalizeLocalizedText()` 按系统 locale 提取纯字符串；`ApprovalCard` 同步加防御性字符串提取兜底。
- `src/index.ts` 主模式与 `setting` 模式的 `onFatal` 统一改为：先同步设 `process.exitCode = 1`，执行 `dispose()` 与 `backend.shutdown()`，在 `resolveDone()` 之前同步 `writeErr` 打印完整错误栈，最后才 `resolveDone()`。
