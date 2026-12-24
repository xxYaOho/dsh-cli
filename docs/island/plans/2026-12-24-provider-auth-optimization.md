---
date: 2026-12-24
state: 已对齐
dispatch: yes-crew
---

# Provider 与 DeepSeek Auth 优化 Plan

## Problem Statement

当前 `dsh-cli`（`dst`）的 Provider 体系存在三类体验冗余与断点：

1. **缺少 DeepSeek 账号登录能力**（`repo 事实`）：`dsh-base` 已内置 `deepseek-account` 与 `deepseek-official` 两个 DeepSeek Provider，但 `dsh-cli` 未挂载 `@deepseek-ai/dsh-host-webserver`，也未暴露登录/登出命令与 RPC，用户无法在终端内完成 DeepSeek OAuth 认证。
2. **Provider 入口分散且重复**（`对话` / `repo 事实`）：同时存在两个 DeepSeek Provider（`deepseek-official` 与 `deepseek-account`），且 `dst setting provider` 维护了 8 个硬编码内置厂商菜单（`BUILTIN_PI_AI_PROVIDERS`），增加心智负担。
3. **首次启动与自定义添加链路偏重**（`对话` / `repo 事实`）：首次启动无可用 Provider 时缺少原地引导；自定义 Provider 向导步骤偏长（5 步），协议列表未按主流兼容习惯收敛，且需用户手工输入 `apiKeyEnv` 环境变量名。

## Solution

将 `dsh-cli` 的 Provider 模型收敛为「**DeepSeek OAuth 认证 + 自定义模型服务商**」二元结构，并补齐独立登录/登出命令与首次启动引导：

1. **新增 `dst login` 与 `dst logout` 命令**（`对话`）：专门服务于 DeepSeek OAuth 账号登录与登出，复用 DSH 原生 `@deepseek-ai/dsh-deepseek-account`（PKCE 浏览器回环流），与 `dsh web` / `dsh desktop` 共享 `~/.dsh/.credentials.yaml` 登录态。
2. **彻底禁用 `deepseek-official`，单一保留 OAuth**（`对话` / `repo 事实`）：在 `runtime.patch.json` 中禁用 `llm-deepseek`（`deepseek-official`），将 `agent-default-model` 默认路由切至 `deepseek-account`；用户如确需使用 DeepSeek API Key，通过自定义模型服务商添加。
3. **默认上一次 Provider，缺失时确定性回退**（`对话`）：启动时优先使用上次保存的 `defaults.provider`；若未配置或该 Provider 已不存在，回退到已登录的 `deepseek-account`；若账号未登录但存在可用自定义服务商，回退到第一个可用自定义服务商；若均不可用，触发首次启动 Inline 引导（提供「登录 DeepSeek 账号」与「添加模型服务商」两个选项）。
4. **收口 `dst setting provider` 并简化自定义 Provider**（`对话` / `repo 事实`）：移除硬编码内置厂商菜单（存量 `settings.json` 仍向下兼容透传）；消息类型保留全部 4 种底层支持协议且 OpenAI 显式加类型后缀；自动派生 `apiKeyEnv` 并优先使用 `discoverModels` 拉取模型列表。

## User Stories

1. **首次启动引导（账号登录路径）**（`对话`）：新用户在无历史配置、未登录 DeepSeek 账号且无可用自定义 Provider 时运行 `dst`，终端原地展示引导页（「登录 DeepSeek 账号」/「添加模型服务商」）；选择登录 DeepSeek 账号后自动打开浏览器并打印链接，完成授权后直接进入对话 TUI，使用 `deepseek-account`。
2. **首次启动引导（自定义服务商路径）**（`对话`）：用户在引导页选择「添加模型服务商」，按步骤填写 ID、选择消息类型（4 选 1）、输入 Base URL、输入 API Key（自动安全写入 `~/.dsh/.credentials.yaml`）、自动拉取或手填模型列表，完成后自动设为默认服务商并平滑进入对话 TUI。
3. **独立登录与登出命令**（`对话`）：用户在终端直接执行 `dst login` 完成 DeepSeek 账号授权（已登录时提示当前账号状态）；执行 `dst logout` **立即清除本机 DeepSeek 账号授权，并尽力通知平台撤销**（不阻塞退出，也不影响其他自定义 Provider 的 API Key）。
4. **上一次 Provider 记忆与回退**（`对话`）：用户上次使用自定义 Provider `my-gw` 时，下次启动 `dst` 默认沿用 `my-gw`；若用户删除了 `my-gw` 或清空了默认项，下次启动自动回退至已登录的 `deepseek-account`（若账号未登录但存在其他可用自定义服务商，则回退至按 ID 字典序首个可用自定义服务商）；若均不可用则触发引导页。
5. **跨端登录态共享**（`repo 事实`）：用户此前已在 `dsh web` 或 `dsh desktop` 完成 DeepSeek 登录，首次运行 `dst` 自动识别已存登录态，跳过引导直接进入对话。
6. **异常与边界体验**（`我方裁量`）：
   - 浏览器登录过程中用户按 `Esc` / `Ctrl+C` 取消，或授权超时（`expired`）/网络失败（`failed`）时，给出清晰中文错误并允许重试或切到添加模型服务商，不留孤儿进程。
   - 非 TTY（管道/CI）环境下启动且无可用 Provider 时，不挂起等待交互，打印 `dst login` / `dst setting provider` 指引并以非零码退出。
   - 自定义服务商的 `/models` 发现端点不可用或超时时，不阻断流程，自动降级为手动输入逗号分隔模型 ID。

## Decisions

1. **彻底禁用 `deepseek-official`**（`对话`）：在 `buildRuntimePatch()` 中始终写入 `{ id: 'llm-deepseek', disabled: true }`，并将 `{ id: 'agent-default-model', config: { provider: 'deepseek-account', model: 'deepseek-flash' } }` 作为默认回退路由。
   - *排除方案*：保留 `deepseek-official` 并在 UI 隐藏，或检测到 `--provider deepseek-official` 时临时放行。理由：双 DeepSeek Provider 会造成模型列表与错误诊断混乱，用户有 API Key 需求走自定义服务商即可统一模型。
2. **默认 Provider 裁决、可用性定义与确定性回退顺序**（`对话` / `我方裁量`）：
   - **可用自定义 Provider 定义**：存在于 `initResult.providers`（排除 `deepseek-account`）、`models.length > 0`、无 `error`，且若在用户/项目配置中声明了 `apiKeyEnv`，则 `credentials.describe` 返回 `configured: true`。
   - **裁决顺序**：`CLI/Env 临时覆写 > 项目配置 > 用户 defaults.provider（须存在于 initResult.providers 且可用）> deepseek-account（须 account.state().status === 'credential-stored'）> 按 ID 字典序首个可用自定义 Provider 及其首个模型 > 进入首次启动引导`。
3. **`dst logout` 语义（本地立即清除 + Bridge 内置短暂宽限尽力远端撤销）**（`对话` / `repo 事实`）：
   - DSH `deepseekAccount.signOut()` 删除本地 grant 后在后台异步发起远端撤销，且销毁时 `logoutLifetime.abort()` 会中止未完成的后台请求，上游无公开撤销等待 API。
   - 拍板采用方案 A：`dst logout` 承诺**立即清除本机授权并尽力通知平台撤销**；由 Bridge 防腐层在 `accountSignOut()` 内置短暂宽限等待（默认 800ms，单测可注入 `0`），使 `dst logout` 与 `dst setting` 登出后立即退出均能给后台撤销请求留出发送窗口，不将 DSH 内部细节泄漏到 CLI 层，也不改 DSH 上游。
4. **自定义 Provider 消息类型 4 项全开放，OpenAI 加类型后缀**（`对话` / `repo 事实`）：
   - `OpenAI (Completions)` → `openai-completions`（默认推荐，兼容最广）
   - `OpenAI (Responses)` → `openai-responses`
   - `Anthropic (Messages)` → `anthropic-messages`
   - `Google (Gemini)` → `google-generative-ai`
   - *排除方案*：收缩为 3 项（舍弃 Responses 或 Gemini），或引入未开放的 `antigravity`。
5. **复用 DSH 原生 OAuth + 按需挂载轻量回环 WebServer**（`repo 事实` / `我方裁量`）：不自写 OAuth 协议；仅在 `dst login` / `dst logout` / `dst setting` 或首次引导时，在 `runtime.patch.json` 中挂载 `@deepseek-ai/dsh-host-webserver`（`host: '127.0.0.1', port: 0`）。日常已认证的普通 `dst` 启动零 HTTP 端口监听。
6. **自定义 Provider 表单精简与渐进退役**（`对话` / `我方裁量`）：移除 `dst setting provider` 的硬编码内置厂商菜单；添加自定义服务商时由 `providerId` 自动派生 `apiKeyEnv`（如 `my-gw` → `MY_GW_API_KEY`），直接输入 API Key 写入 `~/.dsh/.credentials.yaml`；模型列表先调用 `ctx.llm.discoverModels('llm-pi-ai', ...)` 自动拉取，失败时回退手填。为保证每个 Milestone 独立通过编译门禁，旧导出 `BUILTIN_PI_AI_PROVIDERS` 与 `SettingAppContext.builtinProviders` 在中间 Milestone 标记 `@deprecated` 过渡，统一在 `Milestone-5` 与 `src/index.ts` 一并移除。

## Constraints

- **目录与依赖边界（机械拦截）**（`全局约束` / `repo 事实`）：`scripts/check-boundaries.mjs` 强制 `package.json` 零 `@deepseek-ai/*` 依赖，且 `src/cli/`、`src/protocol/`、`src/tui/`、`src/index.ts`、`bin/` 严禁引用 `@deepseek-ai/*` 或 `src/bridge/`；全部 DSH 内部契约与类型仅限 `src/bridge/` 适配。
- **用户全局文件红线**（`全局约束`）：永不修改 `~/.dsh/cordis.patch.yml` 或其他 profile；凭据写入仅通过 DSH `ctx.credentials` / `ctx.deepseekAccount` 服务操作 `~/.dsh/.credentials.yaml`（零明文落盘至 `settings.json` 或 `runtime.patch.json`）。
- **Inline TUI 零清屏红线**（`repo 事实`）：`DshSettingApp` 与首次启动引导页均使用 `@earendil-works/pi-tui` Normal Buffer，保持 `clear2J=0, clear3J=0`。
- **无 shell 注入的跨平台浏览器拉起**（`我方裁量`）：`openUrlInBrowser` 必须先校验 URL 为 `https://` 或 loopback `http://`，且 Windows 不得经 `cmd /c start`（避免 `&` 截断与命令注入），统一使用 `execFile` 直接调用系统无 shell 打开器（macOS `open`、Linux `xdg-open`、Windows `rundll32.exe` 传 `['url.dll,FileProtocolHandler', url]`），并对 UI/CLI 开放可注入 `openUrl` 依赖以便无头测试隔离副作用。
- **存量兼容**（`我方裁量`）：用户 `settings.json` 中已存在的旧配置（含旧内置 provider ID 或自定义 `apiKeyEnv`）继续被 `settings-store.ts` 与 `patch-builder.ts` 正常加载与透传，不报错、不丢失。
- **进程组回收与变更记录（机械拦截）**（`全局约束` / `repo 事实`）：所有后端启动与重载必须通过 `DshSupervisor` 走 `-pgid` 进程组回收；`scripts/check-changelog.mjs` 校验 `CHANGELOG.md` 的 `## [Unreleased]` 区块（中文、无 Emoji）。

## Out of Scope

- 不实现非 DeepSeek 的第三方 OAuth 登录流程（如 OpenAI Codex / GitHub Copilot OAuth）。
- 不支持 `antigravity` 或其他 `dsh-llm-pi-ai` 未开放的实验性协议。
- 不修改 DSH 上游包源码；所有行为通过 `runtime.patch.json` 与 `src/bridge/` 防腐层完成。
- 不在 `dst` 对话主屏内新增 `/login` / `/logout` 斜杠命令（本次聚焦独立 CLI 命令 `dst login`/`dst logout`、`dst setting provider` 与首次启动引导）。

## Testing Decisions

- **契约与 Mock 测试**（`tests/protocol/`）：覆盖新 RPC 方法（`account.*`、`provider.discoverModels`、`runtime.refreshProviders`）和 `account.updated` 事件在 NDJSON 传输与 `MockEngine` 上的往返。
- **Bridge 单元测试**（`tests/bridge/`）：使用假 `DshContext`（模拟 `deepseekAccount` 完整上游返回形态、`webServer`、`llm.discoverModels`）验证 OAuth 状态机流转、`includeDetails` 3s 短超时不阻塞、事件推送、取消与异常映射，以及缺 `webServer` 时的明确错误码。
- **CLI 与 Patch 单元测试**（`tests/cli/`）：验证 `dst login`/`dst logout` 参数解析、`llm-deepseek` 禁用与 `agent-default-model` 覆盖、按需 `dsh-host-webserver` 挂载、`deriveProviderApiKeyEnv`、`openUrlInBrowser` URL 校验与 Windows 无 shell 参数构造、以及存量配置兼容。
- **TUI 无头测试**（`tests/tui/`）：使用 `MemoryTerminal` + `MockEngine` + 注入假 `openUrl` 验证 `dst setting provider` 二元菜单（含登录后刷新模型目录）、4 协议选择、模型自动发现与降级手填、首次启动引导两条路径与先订阅后调用的对账逻辑，并断言 `clear2J=0, clear3J=0`。
- **真实 DSH 集成与 OAuth 本地夹具测试**（`mise run check:integration`）：在临时 `DSH_HOME` 中用本地 loopback Mock Platform Server（借助 `dsh-deepseek-account` 原生 `platformOrigin` + `allowLoopbackHttp: true`）模拟 `auth_init`、`auth_exchange`、`logout` 并真实访问回环 `/oauth/callback`，端到端验证 `deepseek-official` 禁用、`agent-default-model` 指向 `deepseek-account`、完整 OAuth 登录/取消/共享凭据/`dst logout` 清除本地凭据与进程组无残留。

## Further Notes

- Round 1 `critic-strict`（`opus`）审查出的 2 项 FATAL 与 9 项 MAJOR 已全部吸收并修订至本版文档（FATAL 2 经 Human 拍板采用方案 A）。

---

## Draft Plan

### 结构总览

```text
dst [login | logout | setting | <chat>]
        │
        ▼
  src/cli/args.ts ──► LaunchConfig (authCommand / settingCommand / enableWebServer)
        │
        ├──► src/cli/patch-builder.ts (禁 llm-deepseek + 改 agent-default-model + 按需挂 dsh-host-webserver)
        ├──► src/cli/supervisor.ts    (POSIX -pgid 托管 & 重载)
        ├──► src/cli/browser-open.ts  (跨平台无 shell 拉起浏览器，可注入)
        │
        ▼  NDJSON Unix Socket (src/protocol/ 共享契约层)
  src/bridge/ (唯一允许触碰 DSH 服务的防腐层)
        ├──► ctx.deepseekAccount + ctx.webServer  ──► account.* RPC & account.updated 事件
        ├──► ctx.llm.discoverModels('llm-pi-ai')  ──► provider.discoverModels RPC
        └──► ctx.llm.listProviders / listModels   ──► runtime.refreshProviders RPC
        │
        ▼
  Frontend Surfaces (src/tui/ & src/index.ts)
        ├──► dst login / dst logout (终端直出状态 + 先订阅后调用 + 自动开浏览器)
        ├──► src/tui/onboarding.ts  (首次无可用 Provider 原地 Inline 引导；创建前保证 webServer 就绪)
        └──► src/tui/setting-app.ts (二元 Provider 管理 + 登录后刷新目录 + 4 协议精简向导)
```

- **共享契约层（Wave 1 冻结）**：`src/protocol/types.ts`、`src/protocol/socket-engine.ts`、`src/protocol/mock-engine.ts`、`src/bridge/index.ts`（仅加 6 条 `NOT_IMPLEMENTED` 路由桩保证 Wave 1 独立绿灯）。
- **可并行实现轨（Wave 2）**：
  - **Bridge 轨**：`src/bridge/dsh-types.ts`、`src/bridge/control-adapter.ts`、`src/bridge/index.ts`
  - **CLI 轨**：`src/cli/args.ts`、`src/cli/settings-store.ts`、`src/cli/patch-builder.ts`、`src/cli/supervisor.ts`、`src/cli/browser-open.ts`
- **TUI 轨（Wave 3）**：`src/tui/setting-app.ts` 与 `src/tui/onboarding.ts`。
- **汇合与清理轨（Wave 4）**：`src/index.ts`（串联 `login`/`logout`、默认 Provider 回退、首次引导与重启前移）、移除 `@deprecated` 过渡导出（`src/cli/settings-store.ts`、`src/tui/setting-app.ts`）、本地 OAuth Mock Platform 集成测试、`CHANGELOG.md` 与全量回归。

### 关键契约（Contract-First，原型契约，非实现代码）

```ts
// 1. DeepSeek Account 视图与 RPC（零明文 token 跨进程）
export type AccountSignInPhase =
  | 'initializing' | 'waiting-browser' | 'exchanging' | 'committing'
  | 'succeeded' | 'cancelled' | 'expired' | 'failed'

export interface AccountAttemptSnapshot {
  id: string
  phase: AccountSignInPhase
  authorizeUrl?: string
  expiresAt?: number
  errorCode?: string
}

export interface AccountWalletEntry {
  currency: 'CNY' | 'USD'
  balance: string
}

export interface AccountProfileSummary {
  id: string | null
  name: string | null
  contact: string | null
}

export interface AccountBalanceSummary {
  wallets: AccountWalletEntry[]
  bonusWallets: AccountWalletEntry[]
}

export interface AccountStateParams {
  /** 默认 false（零网络 I/O，仅读本地 getState）；true 时并行尝试 3s 短超时拉取 profile/balance */
  includeDetails?: boolean
  locale?: 'zh' | 'en'
}

export interface AccountStateResult {
  status: 'signed-out' | 'credential-stored'
  attempt: AccountAttemptSnapshot | null
  /** 仅当 includeDetails=true 且上游返回 status==='ready' 时填充 */
  profile?: AccountProfileSummary
  /** 仅当 includeDetails=true 且上游返回 status==='ready' 时填充 */
  balance?: AccountBalanceSummary
  webServerReady: boolean
}

export interface AccountSignInParams { locale?: 'zh' | 'en' }
export interface AccountCancelSignInParams { attemptId: string }
export interface AccountSignOutParams { locale?: 'zh' | 'en' }

// 2. 自定义 Provider 模型发现 RPC
export interface ProviderDiscoverModelsParams {
  api: PiAiProtocol | string
  baseURL: string
  apiKey?: string
  provider?: string
}

export interface DiscoveredModelEntry {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  inputModalities?: ModelInputModality[]
}

export interface ProviderDiscoverModelsResult {
  models: DiscoveredModelEntry[]
}

// 3. 运行时目录刷新（登录成功后无需重启即刷新 deepseek-account 模型）
export interface RuntimeRefreshProvidersResult {
  providers: ProviderCatalogEntry[]
}

// 4. 新增 BridgeEvent 成员
// | { kind: 'account.updated'; state: AccountStateResult }

// 5. 协议展示清单（4 项全开放，OpenAI 显式类型后缀）
export const PI_AI_PROTOCOL_OPTIONS = [
  { id: 'openai-completions', label: 'OpenAI (Completions)' },
  { id: 'openai-responses', label: 'OpenAI (Responses)' },
  { id: 'anthropic-messages', label: 'Anthropic (Messages)' },
  { id: 'google-generative-ai', label: 'Google (Gemini)' },
] as const
```

- **事件订阅与对账约定（防丢终态）**：
  - 任何发起登录的调用方（`dst login`、`DshSettingApp`、`DshOnboardingApp`）必须**先注册 `engine.onEvent` 监听 `account.updated`，再调用 `await engine.accountSignIn(...)`**。
  - 收到 `accountSignIn` 返回的 `AccountStateResult` 后，立即以该快照（以及必要时 `engine.accountState()`）按 `attempt.id` 对账：若此时 `attempt.phase` 已进入终态（`succeeded` / `cancelled` / `expired` / `failed`）或已出现 `authorizeUrl`，立即驱动 UI/收敛，绝不假设后续一定还有事件到达。
- **DSH 上游 `AccountClientMetadata` 映射约定**：
  - Bridge 统一构造 `{ version: dshVersion, locale: locale === 'zh' ? 'zh-CN' : 'en-US', timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 }` 传给 `getProfile` / `getBalance` / `startSignIn` / `signOut`。
  - 解包规则：`getProfile` 返回 `res?.status === 'ready'` 时映射为 `{ id: res.value.id ?? null, name: res.value.name ?? null, contact: res.value.contact ?? null }`，否则 `undefined`；`getBalance` 返回 `res?.status === 'ready'` 时映射为 `{ wallets: [...res.value.value], bonusWallets: [...res.value.bonusWallets] }`，否则 `undefined`。
- **Mock 约定**：`MockEngine` 支持预设初始 `accountState`（含 `webServerReady`）、模拟 `account.signIn` 按步或立即终态推送 `account.updated`、模拟 `account.cancelSignIn`、`account.signOut`、`discoverModels`（成功或抛错）与 `refreshProviders`。

### 文件归属

| 模块 | 新增 / 修改文件 | 职责 |
| :--- | :--- | :--- |
| `protocol` | `src/protocol/types.ts`, `src/protocol/socket-engine.ts`, `src/protocol/mock-engine.ts` | 新增 `account.*`、`provider.discoverModels`、`runtime.refreshProviders` 契约、`PI_AI_PROTOCOL_OPTIONS`、`LaunchConfig.authCommand`、`enableWebServer` 与 Mock 实现 |
| `bridge` | `src/bridge/dsh-types.ts`, `src/bridge/control-adapter.ts`, `src/bridge/index.ts` | 封装 `ctx.deepseekAccount`（含 `AccountClientMetadata`、3s 详情短超时与单活 `watch()`）、`ctx.webServer`、`ctx.llm.discoverModels` 与目录刷新 |
| `cli` | `src/cli/args.ts`, `src/cli/settings-store.ts`, `src/cli/patch-builder.ts`, `src/cli/supervisor.ts`, `src/cli/browser-open.ts`（新增） | 解析 `dst login`/`logout`；新增 `deriveProviderApiKeyEnv`（过渡期标 `@deprecated` 保留 `BUILTIN_PI_AI_PROVIDERS`）；禁用 `llm-deepseek`、覆盖 `agent-default-model`、按需挂 `dsh-host-webserver`；跨平台无 shell 浏览器拉起 |
| `tui` | `src/tui/setting-app.ts`, `src/tui/onboarding.ts`（新增） | `setting-app` 收口为 DeepSeek Auth（登录后刷新目录）+ 自定义服务商（4 协议 + 自动发现 + 自动派生 env）；`onboarding` 实现首次启动 Inline 引导，均支持注入 `openUrl` |
| `entry` | `src/index.ts`, `src/cli/settings-store.ts`（清理废弃导出）, `src/tui/setting-app.ts`（清理废弃属性）, `CHANGELOG.md` | 编排 `dst login`/`logout`、默认 Provider 确定性回退、引导前 `webServer` 就绪重启与引导后重载、最终清理 `@deprecated` 符号 |

### 风险与未决

1. **`dsh-host-webserver` 在 `dsh-cli` profile 下的模块解析风险**：`dsh-base` 不直接依赖 `dsh-host-webserver`，但 `dsh` 全局 `node_modules/@deepseek-ai/dsh-host-webserver` 已随 `dsh` 发行。将在 `Milestone-5` 的 `mise run check:integration` 中用真实 `dsh` 实测验证；若 profile 隔离导致无法解析，兜底方案为在 `src/bridge/` 内注册一个仅实现 `getOrigin()` 与 `webserver/request` 转发的极简 `node:http` 临时回环服务（不改上层任何 RPC 契约）。
2. **账号登录后 `deepseek-account` 模型列表首次拉取耗时**：`runtime.refreshProviders` 对单 provider 拉取设 10s 超时，单次失败记入 `entry.error` 而不令 RPC 整体崩溃；若 `deepseek-account` 模型列表暂时为空，仍允许以默认 `deepseek-account/deepseek-flash` 建立会话。
3. **无未决产品参数**：全部产品决策与登出语义已由 Human 拍板。

---

## Implement Plan

### 推进拓扑（Wave / DAG）

```text
Wave 1: Milestone-1（共享契约、Socket/Mock 引擎与 Bridge 路由桩）
          │
          ├──► Wave 2: Milestone-2（Bridge 防腐层适配） ∥ Milestone-3（CLI / Patch / 无 shell 浏览器拉起）
          │                                                    │
          │                                                    ▼
          │                                           Wave 3: Milestone-4（TUI 设置与首次引导）
          │                                                    │
          └──────────────────────┬─────────────────────────────┘
                                 ▼
                      Wave 4: Milestone-5（主入口编排、废弃符号清理、本地 OAuth 夹具集成验证与全量回归）
```

### 验证与提交纪律

- 全局静态与单测门禁：`mise run check`（等价 `pnpm run check`，含 `build`、`typecheck`、`check:boundaries`、`check:changelog` 及 `protocol`/`bridge`/`cli`/`tui` 全部单测）。
- 真实 `dsh` 集成门禁：`mise run check:integration`（缺真实 `dsh` 直接失败，不静默跳过）。
- 原子提交：每个 Milestone 至少独立提交一次完整变更，遵循 Conventional Commits，保持工作区干净。

---

## Milestone-1

共享协议契约、Socket/Mock 引擎与 Bridge 路由桩

- 验证主题：前后端共享的 `account.*`、`provider.discoverModels`、`runtime.refreshProviders` RPC 与 `account.updated` 事件契约、4 协议展示选项、`SocketClientEngine`、`MockEngine` 及 Bridge 路由桩一次就绪，全仓类型编译与协议单测零失败。
- 核验基线：运行 `pnpm run build && pnpm run typecheck && pnpm run check:boundaries && pnpm run test:protocol`；退出码 0 且零失败。
- 依赖：无
- 可动文件范围：`src/protocol/types.ts`, `src/protocol/socket-engine.ts`, `src/protocol/mock-engine.ts`, `src/bridge/index.ts`, `tests/protocol/`
- 来源：Decisions 2-5、Draft 关键契约

### Task-1：同步落地协议契约、`SocketClientEngine`、`MockEngine` 与 Bridge 路由桩（来源：Decisions 2-5、Draft 关键契约）

- **验收标准**：
  - `src/protocol/types.ts` 新增 `AccountSignInPhase`、`AccountAttemptSnapshot`、`AccountWalletEntry`、`AccountProfileSummary`、`AccountBalanceSummary`、`AccountStateParams`、`AccountStateResult`、`AccountSignInParams`、`AccountCancelSignInParams`、`AccountSignOutParams`、`ProviderDiscoverModelsParams`、`DiscoveredModelEntry`、`ProviderDiscoverModelsResult`、`RuntimeRefreshProvidersResult`。
  - `BridgeMethodMap` 注册 `account.state`、`account.signIn`、`account.cancelSignIn`、`account.signOut`、`provider.discoverModels`、`runtime.refreshProviders`；`BridgeEvent` 新增 `{ kind: 'account.updated'; state: AccountStateResult }`。
  - 导出 `PI_AI_PROTOCOL_OPTIONS`（`OpenAI (Completions)`、`OpenAI (Responses)`、`Anthropic (Messages)`、`Google (Gemini)`）。
  - `LaunchConfig` 新增 `authCommand?: 'login' | 'logout'`、`enableWebServer?: boolean`。
  - `ClientEngine` 同步补齐 6 个新方法，且在同一任务内完整实现 `src/protocol/socket-engine.ts`（`account.*` 15s、`discoverModels` 15s、`refreshProviders` 15s）与 `src/protocol/mock-engine.ts`（支持注入初始 `accountState`、模拟 `accountSignIn` 步进或立即终态事件、`accountCancelSignIn`、`accountSignOut`、`discoverModels` 与 `refreshProviders`，深拷贝防状态污染）。
  - `src/bridge/index.ts` 为 6 个新方法添加 `ProtocolError('NOT_IMPLEMENTED', ...)` 路由桩，确保 `pnpm run build && pnpm run typecheck` 立即全绿。
- **可动文件范围**：`src/protocol/types.ts`, `src/protocol/socket-engine.ts`, `src/protocol/mock-engine.ts`, `src/bridge/index.ts`
- **依赖**：无
- **固有风险**：`src/bridge/index.ts` 仅允许添加 `NOT_IMPLEMENTED` 路由桩，不得提前引入 `dsh-types` 或 `control-adapter` 逻辑；真实委托由 Milestone-2 完成。
- [ ] 更新 `src/protocol/types.ts`、`src/protocol/socket-engine.ts`、`src/protocol/mock-engine.ts` 与 `src/bridge/index.ts` 路由桩
- [ ] 运行 `pnpm run build && pnpm run typecheck` 确认零编译错误

### Task-2：补充协议传输与 `MockEngine` 单元测试（来源：Draft 关键契约、Testing Decisions）

- **验收标准**：
  - 在 `tests/protocol/` 新增测试覆盖 6 个新 RPC 与 `account.updated` 事件的 NDJSON 帧往返、错误码透传。
  - 覆盖 `MockEngine` 的账号登录正常流、立即终态流、取消流、登出流、`discoverModels` 成功/失败流与 `refreshProviders`。
- **可动文件范围**：`tests/protocol/`
- **依赖**：Task-1
- **固有风险**：需确保 `MockEngine` 事件订阅与取消订阅无泄漏。
- [ ] 编写并运行 `tests/protocol/` 新增测试
- [ ] 运行核验基线并原子提交

Milestone-1 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

---

## Milestone-2

Bridge 防腐层：DeepSeek Account OAuth 与模型发现适配

- 验证主题：Bridge 可通过 `ctx.deepseekAccount`、`ctx.webServer` 与 `ctx.llm.discoverModels` 完整驱动 DeepSeek OAuth 登录/取消/登出、零网络 I/O 默认状态查询、3s 短超时可选详情解包、模型自动发现与 Provider 目录刷新，且对缺服务/超时/取消给出强类型 `ProtocolError`。
- 核验基线：运行 `pnpm run build && pnpm run typecheck && pnpm run check:boundaries && pnpm run test:bridge`；退出码 0 且零失败。
- 依赖：Milestone-1
- 可动文件范围：`src/bridge/dsh-types.ts`, `src/bridge/control-adapter.ts`, `src/bridge/index.ts`, `tests/bridge/`
- 来源：User Stories 1/3/5/6、Decisions 3-5、Draft 关键契约

### Task-1：声明 DSH 上游结构类型并实现 Account OAuth 适配（来源：Decisions 3-5、Draft 关键契约）

- **验收标准**：
  - `src/bridge/dsh-types.ts` 声明 `DshAccountClientMetadata`、`DshDeepSeekAccount`（精确对齐 `getState()`、`getProfile(client)`、`getBalance(client)`、`startSignIn(client, callbackOrigin, loginSource)`、`cancelSignIn(attemptId)`、`signOut(client)`、`watch(signal)` 上游签名与返回形态）、`DshWebServer` 及 `DshLlm.discoverModels` 最小只读结构接口。
  - `control-adapter.ts` 实现 `buildAccountClientMeta(dshVersion, locale)` 构造 `{ version, locale: locale === 'zh' ? 'zh-CN' : 'en-US', timezoneOffsetSeconds }`。
  - `accountState(params)`：
    - 默认 `includeDetails !== true` 时仅调 `ctx.deepseekAccount.getState()`（零网络 I/O），附带 `webServerReady: ctx.get('webServer') !== undefined`。
    - 当 `params.includeDetails === true` 且 `status === 'credential-stored'` 时，并行调用 `getProfile(meta)` 与 `getBalance(meta)` 并以 `3_000ms` `Promise.race` 短超时兜底；仅解包 `status === 'ready'` 结果（`profile` 映射到 `AccountProfileSummary`，`balance` 映射到 `{ wallets, bonusWallets }`），`failed`、`null` 或超时一律静默降级为 `undefined`，绝不抛错阻塞。
  - `accountSignIn(params)`：校验 `ctx.deepseekAccount` 与 `ctx.webServer` 均就绪（缺 `webServer` 抛 `ProtocolError('WEBSERVER_UNAVAILABLE', ...)`）；先中止旧的单活 `accountWatchController` 再启动新 `watch(signal)` 协程监听推送 `account.updated`（到达终态 `succeeded`/`cancelled`/`expired`/`failed` 或 `dispose()` 自动中止），随后调用 `startSignIn(meta, webServer.getOrigin(), 'web')` 并返回最新快照。
  - `accountCancelSignIn(params)` 委托上游并返回最新 `AccountStateResult`；`accountSignOut(params)` 委托上游 `signOut(meta)` 后，在 Bridge 内部等待短暂宽限（默认 `logoutGraceMs = 800`，支持依赖注入设为 `0` 供单测快速执行，并在 `dispose()` 时可提前中止）再返回最新 `AccountStateResult`，使 `dst logout` 与 `dst setting` 登出后立即关闭均能尽力让后台撤销发出。
  - `src/bridge/index.ts` 将 4 个 `account.*` 路由桩替换为真实委托，并在 `dispose()` 中止活跃 `watch()`。
- **可动文件范围**：`src/bridge/dsh-types.ts`, `src/bridge/control-adapter.ts`, `src/bridge/index.ts`
- **依赖**：Milestone-1
- **固有风险**：`watch()` 协程若在 `startSignIn` 之后才启动可能错过快速状态变更；先启动 `watch()` 再调 `startSignIn` 并去重终态后自动结束协程。
- [ ] 更新 `dsh-types.ts`、`control-adapter.ts`、`bridge/index.ts`
- [ ] 在 `tests/bridge/` 编写 OAuth 状态机、上游 `ready`/`failed`/`null` 解包、3s 详情超时降级、重复登录防重入、缺 `webServer` 错误码单测

### Task-2：实现模型自动发现与运行时 Provider 目录刷新（来源：Decisions 5、User Stories 2/6）

- **验收标准**：
  - `control-adapter.ts` 实现 `discoverModels(params)`：调用 `ctx.llm.discoverModels('llm-pi-ai', request, AbortSignal.timeout(12_000))`，异常统一转为 `ProtocolError('MODEL_DISCOVERY_FAILED', ...)`，严禁在日志或错误文案中输出 `apiKey`。
  - `control-adapter.ts` 实现 `refreshProviders()`：复用目录收集逻辑重新枚举 `ctx.llm.listProviders()` 与 `listModels()`（单 provider 10s 超时，失败记入 `entry.error` 不令 RPC 崩溃）。
  - `src/bridge/index.ts` 将 `provider.discoverModels` 与 `runtime.refreshProviders` 接入 `control`。
- **可动文件范围**：`src/bridge/control-adapter.ts`, `src/bridge/index.ts`, `tests/bridge/`
- **依赖**：Task-1
- **固有风险**：`discoverModels` 传入的 `apiKey` 为一次性草稿凭据，必须防止异常堆栈或错误消息回显密钥。
- [ ] 实现 `discoverModels` 与 `refreshProviders`
- [ ] 补齐 `tests/bridge/` 单测，运行核验基线并原子提交

Milestone-2 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

---

## Milestone-3

CLI 参数、Patch 裁剪与跨平台无 shell 浏览器拉起

- 验证主题：`dst login` / `dst logout` 参数解析正确；runtime patch 彻底禁用 `llm-deepseek`、默认路由切至 `deepseek-account` 并按需挂载 `dsh-host-webserver`；`deriveProviderApiKeyEnv` 与无 shell `openUrlInBrowser` 经单测验证；过渡期保留 `@deprecated BUILTIN_PI_AI_PROVIDERS` 确保全仓编译零破坏。
- 核验基线：运行 `pnpm run build && pnpm run typecheck && pnpm run check:boundaries && pnpm run test:cli`；退出码 0 且零失败。
- 依赖：Milestone-1
- 可动文件范围：`src/cli/args.ts`, `src/cli/settings-store.ts`, `src/cli/patch-builder.ts`, `src/cli/supervisor.ts`, `src/cli/browser-open.ts`, `tests/cli/`
- 来源：Decisions 1/4/5/6、User Stories 1/3/4、Constraints

### Task-1：新增 `dst login`/`logout` 解析、`deriveProviderApiKeyEnv` 与无 shell 浏览器拉起（来源：User Stories 3、Decisions 5/6、Constraints）

- **验收标准**：
  - `src/cli/args.ts` 支持 `dst login` 与 `dst logout` 子命令（设置 `config.authCommand = 'login' | 'logout'`，并在中/英文 `--help` 文案中列明）。
  - `src/cli/settings-store.ts` 新增纯函数 `deriveProviderApiKeyEnv(providerId: string): string`（如 `my-gw` → `MY_GW_API_KEY`）；将 `BUILTIN_PI_AI_PROVIDERS` 标记为 `@deprecated` 暂留导出（待 `Milestone-5` 随 `src/index.ts` 一并移除，保证本 Milestone 独立通过全仓 `build`/`typecheck`）；保留所有存量 `settings.json` 解析兼容。
  - 新增 `src/cli/browser-open.ts` 导出 `openUrlInBrowser(url: string): Promise<boolean>`（可接受内部 execFile 注入以便单测）：
    - 先用 `new URL(url)` 严格校验：仅允许 `https:` 或 loopback（`localhost` / `127.0.0.1` / `[::1]`）的 `http:`，其余 scheme 直接返回 `false`。
    - macOS 调 `execFile('open', [url])`；Linux 调 `execFile('xdg-open', [url])`；Windows 调 `execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url])`（**禁止**经由 `cmd /c start` 防 `&` 截断与命令注入）。失败返回 `false` 不抛错。
- **可动文件范围**：`src/cli/args.ts`, `src/cli/settings-store.ts`, `src/cli/browser-open.ts`, `tests/cli/`
- **依赖**：Milestone-1
- **固有风险**：URL 含查询参数 `&`、`=`、`%` 时，Windows 若误用 `cmd` 会截断；单测必须覆盖含 `&` 的 OAuth URL 与非法 scheme（如 `file://`、`javascript:`）拒绝。
- [ ] 实现 `args.ts`、`settings-store.ts`、`browser-open.ts`
- [ ] 补齐 `tests/cli/` 对应单元测试

### Task-2：Patch 彻底禁用 `llm-deepseek`、默认切 `deepseek-account` 并按需挂载 `dsh-host-webserver`（来源：Decisions 1/5）

- **验收标准**：
  - `src/cli/patch-builder.ts`：
    - 始终写入 `{ id: 'llm-deepseek', disabled: true }`。
    - 始终写入 `{ id: 'agent-default-model', config: { provider: 'deepseek-account', model: 'deepseek-flash' } }`。
    - 新增可选参数 `enableWebServer?: boolean`（默认 `false`）；为 `true` 时在 `insert` 数组中加入 `{ id: 'web-server', name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port: 0 } }`。
  - `src/cli/supervisor.ts`：将 `config.enableWebServer`（或 `SupervisorOptions.enableWebServer`）透传给 `buildRuntimePatch()`。
- **可动文件范围**：`src/cli/patch-builder.ts`, `src/cli/supervisor.ts`, `tests/cli/`
- **依赖**：Task-1
- **固有风险**：更新 `patch-builder.test.ts` 断言时，需确认未破坏 `ephemeral-credentials`、`auto-review`、`worktree` 与 MCP server row 原有行为。
- [ ] 更新 `patch-builder.ts` 与 `supervisor.ts`
- [ ] 更新并新增 `tests/cli/patch-builder.test.ts` 与 `supervisor.test.ts` 用例，运行核验基线并原子提交

Milestone-3 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

---

## Milestone-4

TUI 交互层：二元 Provider 设置、4 协议精简向导与首次启动引导

- 验证主题：`dst setting provider` 收口为「DeepSeek OAuth 账号 + 自定义服务商」二元结构且登录后实时刷新模型目录；自定义服务商支持 4 种显式命名协议、自动派生 `apiKeyEnv`、自动发现模型与降级手填；首次启动引导组件可独立完成登录或添加服务商两条路径，采用先订阅后调用的对账流，注入 `openUrl` 零副作用，且全程维持 Inline 零清屏（`clear2J=0, clear3J=0`）。
- 核验基线：运行 `pnpm run build && pnpm run typecheck && pnpm run check:boundaries && pnpm run test:tui`；退出码 0 且零失败。
- 依赖：Milestone-1, Milestone-3
- 可动文件范围：`src/tui/setting-app.ts`, `src/tui/onboarding.ts`, `tests/tui/`
- 来源：User Stories 1/2/6、Decisions 4/6、Constraints

### Task-1：重构 `dst setting provider` 为二元结构、登录后刷新目录并精简自定义向导（来源：Decisions 4/6、User Stories 2/6）

- **验收标准**：
  - `src/tui/setting-app.ts`：
    - 将 `SettingAppContext.builtinProviders` 改为可选 `@deprecated` 属性（内部完全不再使用，兼容 `src/index.ts` 现有调用直至 `Milestone-5` 清理），新增可选 `openUrl?: (url: string) => Promise<boolean>`（默认 `openUrlInBrowser`）。
    - 移除 `+ Add built-in provider` 菜单项与 `provider-add-builtin` 视图。
    - `provider-list` 顶部固定展示 DeepSeek 账号项（启动时以 `accountState({ includeDetails: true })` 拉取状态，显示「未登录」或「已登录 + 账号名/联系方式」），进入详情可执行登录或登出：
      - 登录流严格执行「**先订阅 `engine.onEvent` → 再调 `engine.accountSignIn` → 用返回值按 `attemptId` 对账**」；收到 `authorizeUrl` 自动调 `openUrl(url)` 并在屏显展示链接；`Esc` 调 `accountCancelSignIn`；到达 `succeeded` 后**立即调用 `engine.refreshProviders()` 更新内存中的 `providers` 目录**（使默认模型页立即可选 `deepseek-account` 模型）并刷新账号状态。
    - 自定义服务商向导步骤精简为：
      1. Provider ID（小写字母/数字/连字符）
      2. 消息类型（消费 `PI_AI_PROTOCOL_OPTIONS`：`OpenAI (Completions)` / `OpenAI (Responses)` / `Anthropic (Messages)` / `Google (Gemini)`）
      3. Base URL
      4. API Key（掩码输入，自动使用 `deriveProviderApiKeyEnv(id)` 派生引用名并调用 `engine.setCredential` 写入 `~/.dsh/.credentials.yaml`，不再单问 env 名；留空可跳过）
      5. 模型列表：先调用 `engine.discoverModels({ api, baseURL, apiKey })`；成功时展示可选模型（支持一键采用全部或自定义输入），失败时显示非阻断提示并回退到逗号分隔手填
      6. 推理强度预设（保留 3 个快捷预设）
  - `tests/tui/setting-app.test.ts` 移除对 `BUILTIN_PI_AI_PROVIDERS` 的依赖，补充二元菜单、登录后目录刷新、4 协议与 `discoverModels` 成功/降级用例，并断言 `clear2J=0, clear3J=0`。
- **可动文件范围**：`src/tui/setting-app.ts`, `tests/tui/`
- **依赖**：Milestone-1, Milestone-3
- **固有风险**：`setting-app.ts` 监听 `engine.onEvent` 须在 `dispose()` 时取消订阅，防止已销毁视图触发重绘；测试必须注入假 `openUrl` 防止触发真实浏览器。
- [ ] 更新 `src/tui/setting-app.ts`
- [ ] 更新并新增 `tests/tui/setting-app.test.ts` 用例

### Task-2：新增首次启动 Inline 引导组件 `onboarding.ts`（来源：User Stories 1/2/6、Constraints）

- **验收标准**：
  - 新增 `src/tui/onboarding.ts`，导出 `DshOnboardingApp`（及/或 `runOnboarding`），基于 `TuiMainScreen`（Normal Buffer，`clear2J=0, clear3J=0`），接收已就绪 `webServer` 的 `ClientEngine` 与可注入 `openUrl?: (url: string) => Promise<boolean>`（默认 `openUrlInBrowser`）。
  - 首页仅提供两个选项：
    1. **登录 DeepSeek 账号**：采用「先订阅 `account.updated` → 再调 `accountSignIn` → 按 `attemptId` 立即对账」流程；收到 `authorizeUrl` 自动调 `openUrl(url)` + 屏显展示链接 + 实时渲染阶段进度；成功后返回 `{ outcome: 'deepseek-account' }`；失败/超时展示清晰原因并允许重试或返回首页；`Esc` / `Ctrl+C` 取消当前尝试。
    2. **添加模型服务商**：复用精简后的 4 协议自定义服务商向导（自动派生 `apiKeyEnv` + `discoverModels` 自动拉取/降级手填），写入 `settings.json` 与 `~/.dsh/.credentials.yaml` 后返回 `{ outcome: 'custom-provider', providerId, modelId }`。
  - `Esc` / `q` / `Ctrl+C` 干净退出（若存在活跃 `attemptId` 先调 `accountCancelSignIn` 再释放 TTY）并返回 `{ outcome: 'cancelled' }`。
- **可动文件范围**：`src/tui/onboarding.ts`, `tests/tui/`
- **依赖**：Task-1
- **固有风险**：快速终态（`accountSignIn` 返回时已是 `succeeded` 或 `failed`）不得挂起等待后续事件；单测须专门覆盖立即终态与正常异步推送两种时序，并注入假 `openUrl` 验证调用参数。
- [ ] 实现 `src/tui/onboarding.ts`
- [ ] 新增 `tests/tui/onboarding.test.ts`（覆盖账号登录成功/立即终态/取消/失败、添加自定义服务商、以及 `clear2J=0, clear3J=0`），运行核验基线并原子提交

Milestone-4 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

---

## Milestone-5

主入口编排、`dst login`/`logout`、废弃符号清理与本地 OAuth 夹具全量回归

- 验证主题：`dst login` / `dst logout` 端到端闭环；首次无可用 Provider 时自动引导（引导前确保 `webServer` 就绪）并无缝进对话；默认上一次 Provider 且缺失时按确定性顺序回退；非 TTY 干净退出；彻底清理 `@deprecated` 过渡符号；通过真实 `dsh` 本地 OAuth Mock Platform 集成验证与全量门禁。
- 核验基线：运行 `mise run check` 与 `mise run check:integration`；退出码 0 且零失败。
- 依赖：Milestone-2, Milestone-3, Milestone-4
- 可动文件范围：`src/index.ts`, `src/cli/settings-store.ts`, `src/tui/setting-app.ts`, `tests/smoke/`, `tests/e2e/`, `CHANGELOG.md`
- 来源：User Stories 1-6、Decisions 1-6、Constraints、Testing Decisions

### Task-1：在 `src/index.ts` 接入 `dst login`/`logout`、确定性回退与首次引导，并清理废弃过渡符号（来源：User Stories 1-6、Decisions 1-6）

- **验收标准**：
  - `dst login`：以 `enableWebServer: true` 启动后端 → 调 `accountState({ includeDetails: true })`（已登录直接输出账号状态并退出 0）→ **先订阅 `account.updated` 再调 `accountSignIn` 并按 `attemptId` 对账** → 收到 `authorizeUrl` 调可注入 `openUrl` 并打印链接 → 等待终态，成功输出确认并干净回收进程组退出 0；失败/取消输出清晰中文原因并以非零码退出。
  - `dst logout`：启动后端 → 调 `accountSignOut`（Bridge 内部已清除本地 grant 并完成短暂宽限等待以尽力发出后台撤销）→ 干净回收进程组并输出登出确认、退出 0。
  - `dst setting`：启动后端时（`section !== 'path'`）传 `enableWebServer: true`。
  - 常规 `dst` 启动的 Provider 裁决与首次引导：
    1. 预判是否提前挂载 `enableWebServer`：若无自定义 Provider、无 CLI 覆写且 `~/.dsh/.credentials.yaml` 不存在，首次启动直接带 `enableWebServer: true`。
    2. 后端握手后调用 `accountState({ includeDetails: false })`（零网络 I/O）并结合 `initResult.providers` 与 `credentials.describe`（仅查已配置自定义 Provider 的 `apiKeyEnv`）按 Decisions 2 顺序裁决有效 Provider：
       - `CLI/Env 覆写 > 项目配置 > 上一次 defaults.provider（须存在于 initResult.providers 且可用）> deepseek-account（须 credential-stored）> 按 ID 字典序首个可用自定义 Provider 及其首个模型 > 进入首次启动引导`。
       - 若用户的 `defaults.provider` 指向已删除或已禁用的 Provider（如 `deepseek-official`），自动忽略该失效默认值并继续向下回退。
    3. 当判定进入首次启动引导时：
       - 非 TTY 环境下打印 `dst login` / `dst setting provider` 指引，回收后端并以退出码 1 退出。
       - TTY 环境下，**在创建 `DshOnboardingApp` 之前**，若 `!accountState.webServerReady`，先干净 `shutdown()` 旧后端并以 `enableWebServer: true` 重启新后端，再将已就绪的新 `engine` 传入 `DshOnboardingApp`（组件内绝不发生 engine 失效）。
       - 选择「登录 DeepSeek 账号」成功 → 调 `refreshProviders()` 更新 `initResult.providers` → 以 `deepseek-account` 直接创建会话进入 `DshTuiApp`。
       - 选择「添加模型服务商」成功 → 将新服务商写入 `defaults.provider`（及默认 `model`）→ 回收旧后端并用更新后的 `settings.json` 重载新后端 → 直接创建会话进入 `DshTuiApp`。
       - 取消 → 回收后端并退出 0。
  - 清理过渡符号：移除 `src/index.ts` 对 `BUILTIN_PI_AI_PROVIDERS` 的引用，删除 `src/cli/settings-store.ts` 中的 `@deprecated BUILTIN_PI_AI_PROVIDERS` 与 `src/tui/setting-app.ts` 中的 `@deprecated SettingAppContext.builtinProviders`。
- **可动文件范围**：`src/index.ts`, `src/cli/settings-store.ts`, `src/tui/setting-app.ts`
- **依赖**：Milestone-2, Milestone-3, Milestone-4
- **固有风险**：引导前/后重启后端时，必须确保旧的 `RunningBackend` 完全 `shutdown()` 且信号处理器绑定指向最新活跃 `backend` 引用，防止双重退出或残留 `dsh` 进程。
- [ ] 在 `src/index.ts` 实现 `runAuthMode`、确定性回退与首次引导编排
- [ ] 清理 `@deprecated` 过渡符号并确认全仓零残留引用

### Task-2：补齐本地 OAuth Mock Platform 真实集成夹具、更新 `CHANGELOG.md` 并跑通全量门禁（来源：Testing Decisions、Constraints）

- **验收标准**：
  - 在 `tests/smoke/` / `tests/e2e/` 建立隔离临时 `DSH_HOME` 的真实 `dsh` 集成夹具：
    - 验证 `deepseek-official` 已被禁用、`agent-default-model` 为 `deepseek-account`、`enableWebServer: true` 时 `@deepseek-ai/dsh-host-webserver` 绑定 `127.0.0.1:0` 且退出后 `-pgid` 进程组完全回收。
    - 搭建本地 loopback Mock Platform Server（通过测试 patch 向 `deepseek-account` 注入 `platformOrigin: 'http://127.0.0.1:<mockPort>'` 与 `allowLoopbackHttp: true`），模拟 `POST /auth-api/v0/dsh/auth_init`、`POST /auth-api/v0/dsh/auth_exchange`、`POST /auth-api/v0/users/logout`，并通过真实 HTTP GET 驱动 `http://127.0.0.1:<webPort>/oauth/callback`：
      - 验证完整登录成功、凭据写入临时 `$DSH_HOME/.credentials.yaml` 且跨进程共享登录态；
      - 验证登录取消（`account.cancelSignIn`）与授权失败路径；
      - 验证 `dst logout` 立即清除本地凭据并触发 Mock Platform 的 `/auth-api/v0/users/logout` 尽力撤销请求，退出后无残留进程。
    - 验证首次无可用 Provider 在非 TTY 下直接输出指引并以非零码退出，以及自定义 Provider 确定性回退路径。
  - 更新 `CHANGELOG.md` 的 `## [Unreleased]` 区块（中文、无 Emoji）。
  - 运行 `mise run check` 与 `mise run check:integration` 均以退出码 0 通过。
- **可动文件范围**：`tests/smoke/`, `tests/e2e/`, `CHANGELOG.md`
- **依赖**：Task-1
- **固有风险**：真实 `dsh` 集成测试严禁触碰用户真实 `~/.dsh/` 目录，所有测试均须通过临时 `DSH_HOME` 与独立 `DSH_CLI_CONFIG_DIR` 隔离。
- [ ] 编写本地 OAuth Mock Platform 真实集成与端到端测试
- [ ] 更新 `CHANGELOG.md`
- [ ] 运行 `mise run check` 与 `mise run check:integration` 并原子提交

Milestone-5 闸门：按上方验证主题与基线核验；全量门禁通过后本计划交付完成。

---

## 施工期追加注记：MAJOR 台账（Round 2 `critic-strict` `PASS` 携带）

| ID | 来源 | 缺陷与要求 | 责任节点 | 最迟关闭点 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| MAJOR-R2-1 | Round 2 MAJOR 1 | `watch()` 初始回放旧终态误导重试：Bridge 按 `attemptId` 区分旧快照与本次 `startSignIn()` 目标，终态仅结束当前 target；前端在 RPC 返回前缓冲事件、返回后按 `attemptId` 对账；新增「旧终态 → 重试成功」Bridge/TUI 单测 | M2, M4, M5 | M5 交付前 | RESOLVED |
| MAJOR-R2-2 | Round 2 MAJOR 2 | `includeDetails` 401 导致 DSH `expireCredential()` 删除本地 grant 后仍返回旧 `credential-stored`：详情请求返回后须重新调用 `getState()` 并以其 `status`/`attempt` 为准；补「详情 401 使 `credential-stored` 变 `signed-out`」单测 | M2 | M2 Gate | RESOLVED |
| MAJOR-R2-3 | Round 2 MAJOR 3 | `refreshProviders` 顺序 `for...of` 各等 10s 会触发 15s RPC 超时：改为并行收集并共享 10s deadline，单 Provider 超时记入 `entry.error` 不令 RPC 失败；补「两个连续超时 Provider 仍在 15s 内返回」单测 | M2 | M2 Gate | RESOLVED |
| MAJOR-R2-4 | Round 2 MAJOR 4 | 本地 Mock Platform 夹具须严格遵循 DSH 包络 `{ code: 0, data: { biz_code: 0, biz_data } }`、`auth_init`（`authorize_url` 路径 `/dsh/authorize`、`authorize_id`、`expires_in`）、`auth_exchange`（`token`、`authorized_url` 路径 `/dsh/authorized`），从 init 提取 `state`/`redirect_uri` 驱动 GET callback，并覆盖旧终态后第二次登录与 logout 协议成功 | M5 | M5 Gate | RESOLVED |
| MINOR-R2-1 | Round 2 MINOR 1 | 自定义服务商向导推迟 `engine.setCredential` 到第 6 步提交时一并写入（模型发现草稿阶段仅传一次性 `apiKey`），避免中途取消污染共享 `.credentials.yaml` | M4 | M4 Gate | RESOLVED |
