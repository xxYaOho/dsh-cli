---
class: material
ingested: true
integrated: true
metadata: ~
---

# DSH 0.4 真实集成测试中 `turn.finished` 异步到达与慢路径掩盖竞态

- 日期：2026-12-31
- 涉及提交：`2e3e25d`、`29f206c`
- 涉及文件：`tests/smoke/bridge-smoke.test.ts`（用例 10 与 10b）、`src/bridge/worktree-adapter.ts`

## 实测事实

真实 `dsh 0.4.0-alpha.1` 在工具执行完成发出 `tool.finished` 后，`turn.finished` 并非同步紧随到达，而是异步延后发出。

在 `tests/smoke/bridge-smoke.test.ts` 用例 10 中，原先只等待 `tool.finished` 后调用 `resumeSession()` 即结束用例并进入用例 10b；此前因 `buildStatus()` 每次串行触发 3 次 `git` 子进程（约 59ms），耗时碰巧掩盖了 `turn.finished` 的异步到达窗口。将 `buildStatus()` 优化为单次 `git rev-parse` 加缓存（约 1.6ms）后，用例 10 在 `turn.finished` 到达前即结束，随即暴露出与用例 10b 的并发竞态。

## 生效条件与复核方式

- 生效条件：连接真实 `dsh` 二进制、在同一会话上连续发起多个 turn 的 smoke/E2E 集成测试。
- 复核方式：每个涉及发起 turn 的集成用例结束前，显式 `waitForEvent(..., (event) => event.kind === 'turn.finished', from)`，避免依赖中间 RPC 耗时掩盖回合收尾时序；运行 `mise run check:integration` 核验。
