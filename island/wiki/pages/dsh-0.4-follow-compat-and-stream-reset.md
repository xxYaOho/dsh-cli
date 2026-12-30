---
title: DSH 0.4.0-alpha.1 跟进、兼容门禁与流式重置
type: decision
created: 2026-12-24
updated: 2026-12-31
sources: [raw/2026-12-24-dsh-0.4-follow-decisions.md, raw/2026-12-31-dsh-smoke-turn-finished-race.md]
topic: 工程基线
tags: [dsh, dshCompat, upgrade, storage-migration, auxiliary-model, stream-attempt, bridge, tui]
status: current
context: 2
---

# DSH 0.4.0-alpha.1 跟进、兼容门禁与流式重置

总结 dsc 跟进 DSH `0.4.0-alpha.1` 的长期决策、安装器护栏、辅助模型配置与流式 attempt 重置契约，以及未做真实付费计费验证的边界。

**来源：[DSH 0.4.0-alpha.1 跟进决策、兼容门禁与流式重置记录](../raw/2026-12-24-dsh-0.4-follow-decisions.md)、[DSH 0.4 真实集成测试中 `turn.finished` 异步到达与慢路径掩盖竞态](../raw/2026-12-31-dsh-smoke-turn-finished-race.md)**

## 1. 兼容元数据单源

- 根 `package.json` 的 `dshCompat`（`recommended`/`min`/`maxExclusive`）是唯一版本来源；`src/cli/dsh-compat.ts` 动态上溯读取并校验 semver，禁止硬编码兜底；`supervisor.ts` re-export 保持旧导入签名兼容。
- `install.sh` 先 `sync_repository` 再 `load_dsh_compat` 读取 `$DSC_INSTALL_DIR/package.json`，失败即 `fail`；显式 `DSH_RECOMMENDED_VERSION`/`DSH_COMPAT_MIN`/`DSH_COMPAT_MAX_EXCLUSIVE` env 优先于文件值。
- `install.sh --help` 必须在首次克隆前退出 0 且不触发 `set -u` unbound：有 checkout 时读推荐版，否则展示通用描述或显式 env 值，不创建目录、不触碰 `DSH_HOME`。
- `scripts/sync-dsh-metadata.mjs` 用 HTML 标记同步中英 README（badge、兼容范围、手动安装命令）与 `skills/dsc-manual/SKILL.md`，`--check` 已接入 `check:static`；文档入口统一为 `dsc`/`bin/dsc.js`。

## 2. 共享存储迁移与安装备份

- DSH `0.4.0-alpha.1` 启动会把 `storages/workspace.json` 从 v2 原地迁移为 v3，旧 DSH/Desktop 读取报 `StorageError`。共享默认 `~/.dsh` 前须升级 Desktop 或用 `--dsh-home` 隔离。
- `install_recommended_dsh` 在真正 `npm install -g` 前备份已存在的 `workspace.json`/`schedule.json` 到 `storages/.compat-backup/<时间戳>/`（目录 `0700`、文件 `0600`、不覆盖、原文件字节不变）；备份失败跳过强升并置 `DSH_ACTION_FAILED=1`，但 dsc 本体退出码仍 0。
- 主对话 `--dsh-home <path>` 优先级 flag > `DSH_HOME` > `~/.dsh`，与 `configDir`/`settingsPath`/`LaunchConfig.dshHome` 一致，不触发 `useEphemeralCredentials`；子命令 `about`/`setting`/`login` 不支持。

## 3. 辅助模型与补丁形状

- 0.4 `auxiliary-model` 默认 `automatic` 会让标题等辅助请求优先走 DeepSeek Flash；dsc 在 `patchDocument` 顶层覆盖 `{ id: 'auxiliary-model-session-title', config: { model: 'primary' } }` 跟随主模型，禁止放进 `insert:` 造成重复 id。
- `reasoningEfforts` 的 `off` 必须落盘为 `null` 而非 `undefined`（否则序列化丢键）；`buildReasoningEffortsMap` 数组与 Record 两分支统一。
- 0.4 凭据文件启动必需且权限 `0600`；supervisor 失败诊断补充权限与恢复提示。
- 未实机验证真实付费标题请求计费与日志上传内容，故以显式 `primary` 规避变更。

## 4. 流式 attempt 重置与 `/compact`

- **尝试身份只用 `attemptId`**：`revision` 在每个 `start`/`chunk`/`end` 帧递增，绝不参与 attempt 切换比较。
- Bridge 在活跃 session 同 turn 内，当前一 attempt 已 emit 增量且 `attemptId` 变化时，先 emit `{ kind: 'turn.stream-reset', turnId }` 再发新 chunk；同 attempt 多 chunk 不触发，缺 `attemptId` 旧流不变；`turn/start`/`turn/end` 复位。
- TUI reset：`streamCoalescer.clear()`（不是 `flushNow()`）、清 `deferredMainOps` 的 `assistant-delta`、用 `TranscriptContainer.removeAssistantMarkdown()` 删未提交 Markdown 块与相邻空白、清 `sessionHistory` 未提交条目并还原段前 `assistantTurnText`、`TurnProcessStore.discardCurrentAttemptSegment()` 保留最后一个 tool step 及其前记录、`LiveActivityBar.discardUnstartedToolDeltas()` 保留已启动工具。
- 副屏打开会 flush 并 `freezeActiveAssistantForOverlay()` 置空 `activeAssistantMd`，须通过 `uncommittedAssistantBlocks` 保留引用，确保冻结期间 reset 仍能移除半截块。
- `compact()` 成功返回前 best-effort `buildStatus` 并 emit `status.updated`；`max-tokens` 结束映射为可见截断错误。
- 验证：确定性测试覆盖多 chunk 不 reset、attempt 切换、副屏冻结 reset、deferred 回放与 tool step 保留；真实 0.4 loopback smoke 在单步 turn 切片断言 `ok done` 完整且无 reset。未用真实付费模型触发 `max-tokens` 截断重试实测体感。
- 集成测试注记（适用真实 `dsh` 同会话连续 turn 测试）：真实 `dsh` 发出 `tool.finished` 后，`turn.finished` 异步延后到达，此前曾被慢速 `buildStatus()`（~59ms）碰巧掩盖；优化后立刻暴露竞态，连续用例结束前须显式等待 `turn.finished`（复核：`mise run check:integration`，见 `tests/smoke/bridge-smoke.test.ts` 用例 10）。

## 5. 后续跟版

- `mise run dsh:upstream`（`scripts/check-dsh-upstream.mjs`）对比 npm dist-tag 与 `dshCompat.recommended` 并输出升级指南链接；查询失败非零退出，绝不误报已是最新。SOP 见 `docs/upstream-follow-sop.md`，升级需通读上一版到目标版的全部 `docs/upgrade-guide/v<version>` 目录。
- 本次最终按宽松版本模式以 patch `0.1.2` 发布本地 annotated tag `v0.1.2`。发版流程见 [发版流程、版本管理与 CHANGELOG 规范](release-workflow-and-conventions.md)。
