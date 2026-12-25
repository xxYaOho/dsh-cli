---
title: 配置无损回环与上游默认值透传规范
type: pitfall
created: 2026-12-25
updated: 2026-12-25
sources: [raw/2026-12-25-config-roundtrip-and-tui-gate-pitfalls.md]
topic: 工程基线
tags: [settings, roundtrip, hardcoding, mcp, defaults, cli-override, pitfall]
status: current
context: 2
---

# 配置无损回环与上游默认值透传规范

溯源：[配置无损回环、上游默认值透传与 TUI 渲染测试避坑](../raw/2026-12-25-config-roundtrip-and-tui-gate-pitfalls.md)。本页固化配置持久化与上游配置编译两条防复发规则，防止白名单重建与本地硬编码兜底反复引入静默数据丢失。

## 1. `settings.json` 无损回环：全写者基座展开

- **根因**：解析/保存时用白名单从 `{}` 重建对象会把用户手写的上游扩展字段（如 `headers`、`retryPolicy`、`modelOverrides` 及未来新增字段）在读入或写回时静默删掉；只修主保存路径而漏掉删除/重置路径会留下同样的数据丢失口。
- **不变量**：
  - `settings-store.ts` 通过 `omitKnownKeys` 先保留未识别键，再从已知字段集合中剔除已识别键并重新做严格校验赋值；非法已知字段仍抛 `SettingsStoreError`。
  - 所有 `saveUserSettings` 调用点（`saveUserDefaults`、`upsertUserProvider`、`removeUserProvider`、`resetUserDefaultKey`、`src/index.ts` 的 `saveDefaults` 与 onboarding 写回）均以已加载配置 `...loaded.settings` / `...current` 为基座展开。入口文件不得自行拼装整份版本字面量文档（`resetDefaultKey` 已收口为调用 `settings-store` 的 `resetUserDefaultKey()`）。
  - 空 `defaults` 或空 `providers` 容器在内存返回值与落盘 JSON 中都省略，避免返回值与磁盘结构漂移；legacy 根级平铺键只把已知键迁移进 `defaults`（`parseDefaultsObject(raw, false)`），不把 `providers`/`version` 混进 `defaults`。
- **回归锚点**：`tests/cli/settings-store.test.ts` 覆盖未知键跨保存、默认项修改/重置、服务商增删的回环与空容器清理。

## 2. 上游已有默认/目录的字段：缺省省略而非本地兜底

- **原则**：上游 schema 已有默认值或模型目录协商的字段，dsc 只在用户显式配置时写入补丁，未配置时省略字段交回 DSH；本地代填字面量默认值等于用硬编码遮蔽上游演进。
- **MCP 编译现状（`src/cli/mcp-compiler.ts`）**：
  - 未配置的 `startupTimeoutMs`、`reconnect`、`toolLoading` 不出现在 `McpServerSpec` 与 patch row 中，上游默认（`startupTimeoutMs` 30s、重连 500ms/30s/10 次、`toolLoading: 'eager'`）生效。
  - 显式值严格校验并抛 `INVALID_MCP_FIELD`：仅允许白名单子键 `enabled`（布尔）、`initialDelayMs`/`maxDelayMs`（≥1 有限数）、`maxAttempts`（≥1 整数，拒绝 0 与小数）、`toolLoading`（仅 `'eager' | 'on-demand'`，类型层已移除无效 `'lazy'`）；stdio 与 streamable-http 共用 `McpReconnectOptions` 透传。部分显式 `reconnect`（如 `{ maxAttempts: 5 }`）不补本地默认子键，交上游逐项默认合并。
  - patch 构建侧 `compileMcpServerRow` 只展开经过编译器校验的 spec，provider/model 行由 `compileSettingsModel` 等显式投影字段，settings 未知键透传不会泄漏进 DSH patch 行。
- **CLI 模型覆盖优先级**：`resolveDefaultProviderSelection()` 在未显式指定 `--provider` 的所有回退分支（project、user、`deepseek-account`、首个可用自定义 provider）中同样以 `cliOverride.model` 为首选模型，保证单独 `-m`/`--model`/`DSH_CLI_MODEL` 生效。
- **防腐层上游类型对齐**：上游返回形状以真实上游类型为准（例如 `DshAgentPresetInfo` 使用 `broken?: string` 而非旧的 `error`），对封闭协议联合的消费 switch 使用编译期 `never` 穷尽检查（零运行时副作用 `default` 分支），未来协议扩员时由 `tsc` 强制提醒。

## 相关页面

- [DSH 0.4.0-alpha.1 跟进、兼容门禁与流式重置](dsh-0.4-follow-compat-and-stream-reset.md)
- [发版流程、版本管理与 CHANGELOG 规范](release-workflow-and-conventions.md)
