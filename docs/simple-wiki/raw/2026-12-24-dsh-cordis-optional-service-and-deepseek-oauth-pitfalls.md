---
class: material
ingested: true
integrated: true
metadata: ~
---

# Cordis 可选服务读取与 DSH DeepSeek OAuth 集成踩坑记录

- 日期：2026-12-24
- 适用仓库：`dsh-cli`（`dst`）
- 关键提交：`59df444`、`2235760`、`a211784`、`2dfa8d0`

## 踩坑 1：Cordis 未注入可选服务的 `?? ctx.<prop>` 抛错

### 现象
在 `src/bridge/control-adapter.ts` 中获取按需挂载的 `webServer` 时，最初写成：
`getOptionalService<DshWebServer>(ctx, 'webServer') ?? ctx.webServer`
当普通 `dst` 或 `dst logout` 未挂载 `@deepseek-ai/dsh-host-webserver` 时，调用 `account.state` 或 `account.signOut` 立即抛出 Cordis 运行时异常：`cannot get property "webServer" without inject`。

### 根因
- 真实 Cordis `Context` 是 Proxy：未在插件 `export const inject = [...]` 中声明的服务，直接读取属性 `ctx.webServer` 会直接抛错；只有通过 `ctx.get('webServer')` 才允许安全返回 `undefined`。
- 当 `webServer` 未挂载时，`getOptionalService(ctx, 'webServer')` 正常返回 `undefined`，但紧随其后的 `?? ctx.webServer` 触发了 Proxy 属性读取，导致每次未挂 `webServer` 的调用必炸。

### 修复
先判断 `ctx.get !== undefined`：真实 Cordis 环境仅走 `getOptionalService(ctx, key)`，仅在无 `ctx.get` 的单测假对象上回退属性读取：
`ctx.get !== undefined ? getOptionalService<DshWebServer>(ctx, 'webServer') : ctx.webServer`
修复后，日常 `dst` 启动与 `dst logout` 无需挂载 `webServer` 也不再触发多余重启，E2E 总耗时从 48.5s 降至 24.9s。

## 踩坑 2：`dsh-deepseek-account` OAuth 回环与 `watch()` 旧终态回放

### 实证事实（DSH `0.3.0-rc.2`）
1. **回环回调强依赖 `webServer`**：`DeepSeekAccount.run()` 依赖 `ctx.get('webServer')` 与 `webserver/request` 事件处理 `/oauth/callback`。在 `runtime.patch.json` 中按需插入 `{ id: 'web-server', name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port: 0 } }` 即可零前端复用官方 PKCE 状态机。
2. **`watch()` 初始回放旧终态**：DSH 保留上一次 attempt 的终态（`failed` / `cancelled` / `expired`）直至新 attempt 建立，且 `watch()` 首次迭代必回放完整当前快照。若 Bridge/前端不按 `attempt.id` 区分旧快照与本次 `startSignIn()` 的目标 attempt，会在重试登录瞬间被旧终态提前掐断监听导致挂起。
3. **详情 401 静默清空本地凭据**：`getProfile(client)` / `getBalance(client)` 遇 401 会触发内部 `expireCredential()` 删除本地 grant 并返回 `null`。若 `accountState({ includeDetails: true })` 不在详情返回后重读 `getState()`，会继续返回过期的 `credential-stored`。
4. **`signOut()` 异步撤销与短生命周期退出**：`signOut()` 删除本地 grant 后在后台异步发 `logoutAccount`，服务销毁时 `logoutLifetime.abort()` 会中止未完成的请求且上游无公开等待 API。Bridge 在 `accountSignOut()` 内置可配置宽限（默认 `logoutGraceMs = 800`，单测注入 `0`）即可兼顾立即清理与尽力通知平台撤销，同时不把 DSH 内部细节泄漏到 CLI。
5. **本地 Mock Platform 集成夹具约束**：DSH 要求响应包络为 `{ code: 0, data: { biz_code: 0, biz_data } }`，浏览器 URL 路径须严格匹配 `/dsh/authorize` 与 `/dsh/authorized`，且测试 token 不可使用 `dsh_mock_` 前缀（会被 `resolveToken` 主动拒绝）；通过临时 `$DSH_HOME/cordis.patch.yml` 注入 `platformOrigin` + `allowLoopbackHttp: true` 可 100% 本地闭环真实 OAuth 测试。
