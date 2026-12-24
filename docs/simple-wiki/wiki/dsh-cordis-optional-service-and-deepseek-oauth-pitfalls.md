---
title: Cordis 可选服务读取与 DSH DeepSeek OAuth 集成避坑
type: pitfall
created: 2026-12-24
updated: 2026-12-24
sources: [raw/2026-12-24-dsh-cordis-optional-service-and-deepseek-oauth-pitfalls.md]
tags: [cordis, bridge, dsh, deepseek-account, oauth, webserver, pitfall]
status: current
context: 1
---

# Cordis 可选服务读取与 DSH DeepSeek OAuth 集成避坑

总结在 `dsh-cli` 中接入 DSH 原生 `deepseek-account`（OAuth PKCE）与按需挂载 `dsh-host-webserver` 时暴露的 Cordis 运行时与 DSH 协议避坑要点。

**来源：[Cordis 可选服务读取与 DSH DeepSeek OAuth 集成踩坑记录](../raw/2026-12-24-dsh-cordis-optional-service-and-deepseek-oauth-pitfalls.md)**

## 1. Cordis 未注入可选服务禁止写 `ctx.get(key) ?? ctx.<prop>`

### 根因
Cordis `Context` 是 Proxy：对于未写入插件 `inject` 数组的可选服务（如按需挂载的 `webServer`、`deepseekAccount`），`ctx.get(key)` 在服务未挂载时返回 `undefined`；若紧接 `?? ctx.<prop>` 回退读取属性，会直接触发 Cordis 抛错 `cannot get property "<prop>" without inject`。

### 铁律与解法
- 真实 Cordis 环境只走 `ctx.get(key)`；仅当 `ctx.get === undefined`（单测假对象）时才回退属性读取：
  `ctx.get !== undefined ? getOptionalService<T>(ctx, key) : ctx[key]`。
- 避免将按需挂载的服务写入 `export const inject`，否则会阻断无该服务的普通启动路径。

## 2. `dsh-deepseek-account` OAuth 接入与状态机边界

- **按需挂载轻量回环 WebServer**：`startSignIn()` 依赖 `ctx.get('webServer')` 与 `webserver/request` 接收 `/oauth/callback`。在 `runtime.patch.json` 仅于登录/设置/首次引导时插入 `@deepseek-ai/dsh-host-webserver`（`host: '127.0.0.1', port: 0`），日常对话与 `dsc logout` 保持零端口监听。
- **按 `attempt.id` 过滤 `watch()` 旧终态回放**：DSH `watch()` 首次迭代会回放上一次 attempt 的终态（如旧 `failed`/`cancelled`）。Bridge 须缓冲 `startSignIn()` 返回前的事件并仅在匹配本次目标 `attempt.id` 进入终态时结束 `watch()`；前端须先订阅 `account.updated` 缓冲事件，待 RPC 返回后按 `attempt.id` 对账，防止失败重试被旧终态掐断。
- **详情 401 后必须重读 `getState()`**：`getProfile` / `getBalance` 遇 401 会触发 `expireCredential()` 删除本地 grant 并返回 `null`。详情查询（应加短超时如 3s，默认 `includeDetails: false` 零网络 I/O）结束后必须重读 `getState()` 作为最终状态。
- **`signOut()` 短暂宽限收敛在 Bridge**：上游 `signOut()` 异步发起远端撤销且销毁时会被 `logoutLifetime.abort()` 中止；由 Bridge `accountSignOut()` 内置短暂宽限（默认 800ms，单测可注入 `0`）尽力发出撤销，不将 DSH 内部细节泄漏至 CLI。
- **本地 Mock Platform 夹具约定**：响应须用 `{ code: 0, data: { biz_code: 0, biz_data } }` 包络，授权/完成路径严格为 `/dsh/authorize` 与 `/dsh/authorized`，测试 token 禁止 `dsh_mock_` 前缀（会被 `resolveToken` 过滤）；可通过临时 `$DSH_HOME/cordis.patch.yml` 注入 `platformOrigin` 与 `allowLoopbackHttp: true`。
