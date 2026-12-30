---
date: 2026-12-30
state: 已对齐
dispatch: ~
---

# Plan B：Protocol 与 Bridge 契约收敛及防腐层拆解

## Problem Statement

Protocol 与 Bridge 层虽守住了核心隔离红线（`src/bridge/` 是唯一 `@deepseek-ai/*` 防腐层），但多轮迭代累积了四类高影响结构债务（`repo 事实`）：

1. **4 路 RPC 胶水重复与类型混杂**：29 个 Bridge RPC 在 `src/protocol/types.ts`、`src/protocol/socket-engine.ts`、`src/protocol/mock-engine.ts`、`src/bridge/index.ts`（29 处 `as BridgeMethodMap[M]['result']` 强转）各自手写重复；`src/protocol/types.ts`（989 行）混入大量纯 CLI/用户配置类型；`TurnSendParams.files: string[]` 全仓零消费方却被迫处处传空数组。
2. **`MockEngine` 膨胀与契约漂移**：生产目录 `src/protocol/mock-engine.ts`（1,213 行）重复实现 `toImageReferences` 与模式元数据，默认 `dshVersion` 仍为过期 `'0.3.0-rc.2'`，且在 `setModel`/`setEffort`/`setPermission` 的 `status.updated` 行为上与真实 Bridge 漂移。
3. **Bridge 神模块膨胀与错误语义分裂**：`src/bridge/session-adapter.ts`（1,300 行）在历史回放、实时流与子代理分支重复解析 DSH 事件；`src/bridge/control-adapter.ts`（1,157 行）耦合 6 个不相关 DSH 服务；9 个控制/发送 RPC 漏包 `ProtocolError`（直接泄漏 `INTERNAL_ERROR`）；`buildStatus()` 每次高频串行 spawn 3 个 `git` 进程；内建模式元数据此前仅提供中文，在英文界面下会透出中文。
4. **局部重复与过期资产**：`mapMcpServers`、`abortableDelay`、`record()` 重复，4 处定时器漏 `unref()`，`dsh-types.ts` 残留 4 个零引用类型别名，`scripts/preview-quote.mjs` 过期，`scripts/check-integration.mjs` 硬编码 `/opt/homebrew/bin/dsh` 未回退 `PATH`。

## Solution

在 Plan A 与 Plan C 合入 `main`（均基于 `dda89bf` 之后）再独立错峰推进本计划：从 `src/protocol/types.ts` 拆分 CLI 配置类型，建立完整映射（wire 方法 ↔ `ClientEngine` 方法名 + 默认参数 + 动态超时 + `ndjson.ts` 类型安全分发表）消除 29 处 `as` 强转与手写胶水，经 `scout` 移除零消费方 `TurnSendParams.files`，按 DSH 服务边界拆解 `control-adapter.ts` 与 `session-adapter.ts` 并统一保留脱敏语义的 `ProtocolError` 映射，同步瘦身 `MockEngine`、补全双语内建模式元数据与 `check-integration.mjs` `PATH` 回退（`对话` + `repo 事实`）。

## User Stories

1. 作为前后端开发者新增一个 Bridge RPC 时，在单一 RPC 描述表登记 wire 名、`ClientEngine` 方法名、超时策略与参数/结果类型后，客户端代理与服务端分发均由编译期穷尽校验，不再出现漏接、静默丢超时宽限或类型强转掩盖错误。
2. 作为使用 `dsc` 的用户，当模型切换、权限变更、worktree 操作、凭据写入或插话发送失败时，能看到准确分类且已脱敏的错误提示（绝不泄漏 API 密钥），且对话流过程中不再因高频串行 `git` 探针产生额外延迟。
3. 作为在英文界面执行 `/mode` 的用户，内建模式显示英文名称与说明，未知自定义上游预设保持原样展示。
4. 作为在 Linux 或 Intel Mac 运行集成验证的贡献者，未设置 `DSH_CLI_DSH_BIN` 时自动回退探测 `PATH` 中的 `dsh`。

## Decisions

- **开工基线与串行错峰**（`对话` + `repo 事实`）：本计划必须在薄打底（`dda89bf`）、Plan A 与 Plan C 全部合入 `main` 后独立启动，确保对 `src/protocol/`、`src/bridge/` 与少量 `src/tui/`（仅移除 `TurnSendParams.files`）的改动零冲突。
- **从 `src/protocol/types.ts` 彻底剥离配置类型与共享原语**（`我方裁量`）：
  - 新建底层 `src/protocol/shared-types.ts` 存放跨 Wire 与配置共用的纯原语类型（`PI_AI_THINKING_LEVELS`、`PiAiThinkingLevel`、`PI_AI_PROTOCOLS`、`PiAiProtocol`、`PI_AI_PROTOCOL_OPTIONS`、`ModelInputModality`、`ModelSelectionOverride`、`AuxiliaryRowConfig`）；
  - 新建 `src/protocol/config-types.ts`（仅单向导入 `shared-types.ts` 与 `locale.ts`）承载 `DshCliSettings`、`SettingsProviderConfig`、`SettingsDefaults`、`AuxiliarySettings`、`CustomRouteConfig`、`McpServerSpec`、`LaunchConfig`、`SettingSection`、`UpdateCommandOptions`、`CompletionCommandOptions` 等 CLI/配置类型；
  - `src/protocol/types.ts`（仅单向导入 `shared-types.ts` 与 `locale.ts`）专注纯 Wire RPC 与事件契约，**不保留 `config-types.ts` 过渡 re-export**，在 M1 一次性完成全仓导入路径切换并加 import-stability 校验，杜绝配置类型回流与 config ↔ wire 循环依赖。
- **编译期双射、零强转的 RPC 单源契约（含 `ndjson.ts`）**（`我方裁量`）：
  - 在 `src/protocol/types.ts` 定义 `CLIENT_RPC_SPECS`（键为全部 29 个 `ClientEngine` RPC 方法名，值经泛型辅助 `defineRpcSpec<M extends BridgeMethod>({ wire: M, optionalParams?, resolveTimeoutMs? })` 强绑定对应的 wire `BridgeMethod` 与 `BridgeMethodMap[M]['params']` 参数类型，明确保留 `runtime.init` 的 `params.timeoutMs + 2000` 动态宽限与其余 RPC 精确超时）；
  - 通过 TypeScript 编译期双射断言锁死 `CLIENT_RPC_SPECS` 与 `BridgeMethod` 一一对应（`Exclude<BridgeMethod, AllMappedWires>` 必须为 `never` 证明无遗漏，重复 wire 映射检测类型必须为 `never` 证明无两方法映射到同一 wire），并**直接由 `CLIENT_RPC_SPECS` + `BridgeMethodMap` 派生 `ClientEngineRpcMethods` 接口**，确保每个 `ClientEngine[K]` 的入参/返回值类型在编译期与 `BridgeMethodMap[M]` 严格一致、不可能错接；
  - 在 `src/protocol/ndjson.ts` 新增类型化 `onRequestMap(handlers: BridgeHandlerMap)`（保留既有 `onRequest` 兼容单测），内部通过单一泛型分发函数消除 `src/bridge/index.ts` 全部 29 处 `as BridgeMethodMap[M]['result']` 强转；
  - `src/protocol/socket-engine.ts` 遍历 `CLIENT_RPC_SPECS` 构造全部 29 个客户端方法（含默认 `{}` 与动态超时），新增 RPC 真正只需单处登记。
- **双语内建模式元数据（跨 Plan C 对齐）**（`我方裁量`）：新建 `src/protocol/mode-metadata.ts`，按 `{ id, en: { name, description }, zh: { name, description } }` 维护内建模式双语元数据与 `resolveBuiltinModeCopy(id, locale)`；Bridge 默认输出与上游兼容字段，同时 Plan C 的 TUI 层按当前 `locale` 优先查 `resolveBuiltinModeCopy(entry.id, locale)`，未知上游预设原样保留 `entry.name`/`entry.description`。
- **移除零消费方字段 `TurnSendParams.files`**（`对话`）：删改前先派 `scout` 全仓核验 `input-parser.ts` 返回的 `files` 是否有任何非 Wire 消费者；Wire 协议 `TurnSendParams` 移除 `files` 字段并同步清理 `app.ts`/单测/smoke 中的无效空数组传参。
- **Bridge 按服务边界拆解 + 脱敏错误映射**（`我方裁量`）：
  - `control-adapter.ts` 拆为 `account-adapter.ts`、`worktree-adapter.ts`、`catalog-adapter.ts` 与组合层 `control-adapter.ts`；
  - `session-adapter.ts` 拆为 `dsh-event-normalizer.ts`、`history-fold.ts`、`subagent-tracker.ts` 与协调层 `session-adapter.ts`；
  - 统一 `mapBridgeError(err, fallbackCode, options?: { redactSecrets?: readonly string[]; contextMessage?: string })`：保留已有 `ProtocolError` 透传、保留 `cause`、对 `discoverModels` 等含密钥路径显式执行脱敏（与既有 `redactSecret` 等价），覆盖 9 个漏包 RPC；
  - `buildStatus()` 性能优化（重点）：将 3 次串行 `git` 调用合并为单次 `git rev-parse --abbrev-ref HEAD --show-toplevel --git-dir --git-common-dir`（以 `resolve(cwd, gitDir) !== resolve(cwd, gitCommonDir)` 判定 linked worktree，取消 `git worktree list --porcelain`），叠加按 `cwd` 的短 TTL（2s）缓存与在途 single-flight 去重，并在 `worktree.action`、`session.create`、`session.resume` 强制失效刷新（非 git 目录或 detached `HEAD` 保持既有安全降级）；全部内部定时器补 `unref?.()`。
- **`MockEngine` 瘦身与合规默认版本读取**（`我方裁量`）：复用 `toImageReferences` 与 `mode-metadata.ts`；默认 `dshVersion` 不得反向导入 `src/cli/dsh-compat.ts`（会触发向下分层门禁），改为在 `src/protocol/mock-engine.ts` 支持显式入参并通过纯 `package.json` 相对定位辅助读取 `dshCompat.recommended`（验证 `dist/` 产物路径正确）；对齐 `setModel`/`setEffort`/`setPermission` 的 `status.updated` 语义并将专项测试驱动逻辑下沉回 `tests/`。

## Constraints

- `src/bridge/` 仍是唯一允许依赖 `@deepseek-ai/*` 的目录；`package.json` 严禁声明任何 `@deepseek-ai/*` 依赖（`全局约束`）。
- 严格遵守 `scripts/check-boundaries.mjs` 向下分层门禁（`src/protocol/` 严禁导入 `src/cli/`、`src/tui/`、`src/bridge/`；`src/bridge/` 严禁导入 `src/cli/`、`src/tui/`）（`repo 事实`）。
- 保留全部已批准 Bridge 不变量：`turn.stream-reset` 仅在同 turn `attemptId` 切换且旧 attempt 已发 delta 时触发；`compact` 状态刷新失败保持静默；模式目录过滤 `cordis` 与 `broken !== undefined` 预设；Cordis 可选服务经安全读取；所有密钥类错误路径必做脱敏。
- **验证门禁**：
  1. 编译期双射与穷尽锁死 `CLIENT_RPC_SPECS`、`ClientEngine` 与 `BridgeHandlerMap`（零 `as BridgeMethodMap[M]['result']` 强转）。
  2. 真实 Unix Socket 测试覆盖全部 29 个 RPC 方法名映射、特殊动态超时（含 `runtime.init` 的 `timeoutMs + 2000`）与错误映射/脱敏不变量。
  3. M1 收口时即验证 `check-integration.mjs --probe-only` 的显式覆盖与 `PATH`-only 回退探测，并执行全仓静态扫描确认 `src/`、`tests/`、`scripts/` 不再存在从 `protocol/types.js` 导入已迁出配置/共享原语符号的残留（叠加 `tsc` 严格类型检查锁死）。

## Out of Scope

- 不修改上游 `@deepseek-ai/dsh` 协议或新增 Bridge RPC 方法。
- 不更改 NDJSON 帧格式。
- 不修改 CLI 参数解析或 TUI 视觉交互（仅同步移除 `TurnSendParams.files` 的调用传参）。

## Testing Decisions

- 全量通过静态检查与协议/Bridge/CLI/TUI 单元测试（重点覆盖 `socket-engine` 29 RPC 与动态超时、错误映射脱敏、`MockEngine` 契约对齐、`dist/` 下默认版本解析）。
- **必须通过真实 `dsh` 集成验收**（smoke + e2e），验证拆分后的 Bridge Cordis 插件、并行 `buildStatus()`、`TurnSendParams` 清理与 `check-integration.mjs` `PATH` 回退在真实后端下零回归。

## Draft Plan

### 结构总览

```text
src/protocol/
  ├── shared-types.ts      (底层共享原语：PiAiThinkingLevel / ModelInputModality / ModelSelectionOverride / AuxiliaryRowConfig)
  ├── types.ts             (纯 Wire RPC 契约 + CLIENT_RPC_SPECS(编译期双射) + 派生 ClientEngine + BridgeHandlerMap)
  ├── config-types.ts      (CLI/TUI 共享配置类型：DshCliSettings / LaunchConfig / McpServerSpec 等，仅单向依赖 shared-types)
  ├── mode-metadata.ts     (唯一内建模式双语元数据 + resolveBuiltinModeCopy，供 Bridge / Mock / TUI 共用)
  ├── ndjson.ts            (新增类型化 onRequestMap(BridgeHandlerMap)，保留 onRequest 兼容)
  ├── socket-engine.ts     (由 CLIENT_RPC_SPECS 驱动生成的客户端适配，含动态超时)
  └── mock-engine.ts       (瘦身测试引擎：复用 image-refs / mode-metadata，合规读取默认版本，对齐真实 Bridge 语义)

src/bridge/
  ├── index.ts             (Cordis 插件装配 + server.onRequestMap(handlers)，零 as 强转)
  ├── bridge-utils.ts      (record / mapMcpServers / abortableDelay(unref) / mapBridgeError(含脱敏))
  ├── dsh-event-normalizer.ts (共享 DSH 事件归一化器)
  ├── history-fold.ts      (foldHistory 纯模块)
  ├── subagent-tracker.ts  (子代理树、委托绑定与结算去重)
  ├── session-adapter.ts   (活跃会话生命周期协调)
  ├── account-adapter.ts   (DeepSeek OAuth 账号流)
  ├── worktree-adapter.ts  (git worktree 列表与动作)
  ├── catalog-adapter.ts   (provider/model/mode/MCP/credentials/status + 单次 git 探针与短 TTL 去重缓存)
  └── control-adapter.ts   (审批/提问交互与控制适配器聚合)
```

本计划为串行错峰轨，在 Plan A 与 Plan C 合入 `main` 后启动。

### 关键契约

以下为**原型契约，非实现代码**：

```ts
// 原型契约，非实现代码：src/protocol/types.ts
export interface ClientRpcSpec<M extends BridgeMethod, Opt extends boolean = false> {
  readonly wire: M
  readonly optionalParams?: Opt
  readonly resolveTimeoutMs?: (params: BridgeMethodMap[M]['params']) => number | undefined
}

function defineRpcSpec<M extends BridgeMethod, Opt extends boolean = false>(
  spec: ClientRpcSpec<M, Opt>,
): ClientRpcSpec<M, Opt> {
  return spec
}

export const CLIENT_RPC_SPECS = {
  init: defineRpcSpec({
    wire: 'runtime.init',
    optionalParams: true,
    resolveTimeoutMs: (p) => (p.timeoutMs && p.timeoutMs > 0 ? p.timeoutMs + 2000 : undefined),
  }),
  shutdown: defineRpcSpec({
    wire: 'runtime.shutdown',
    optionalParams: true,
    resolveTimeoutMs: () => 10_000,
  }),
  // ...其余全部 27 个 ClientEngine RPC 方法
} as const

type ClientRpcKey = keyof typeof CLIENT_RPC_SPECS
type MappedWire<K extends ClientRpcKey> = (typeof CLIENT_RPC_SPECS)[K]['wire']
// 编译期双射证明：1) 覆盖全部 BridgeMethod；2) 任意两键不共享同一 wire
type MissingWireMethods = Exclude<BridgeMethod, MappedWire<ClientRpcKey>>
type DuplicateWireMethods = {
  [K in ClientRpcKey]: MappedWire<K> extends MappedWire<Exclude<ClientRpcKey, K>> ? K : never
}[ClientRpcKey]
type AssertNever<T extends never> = T
type _AssertRpcBijection = [AssertNever<MissingWireMethods>, AssertNever<DuplicateWireMethods>]

// 直接派生 ClientEngine RPC 方法签名，与 BridgeMethodMap 严格类型相关
export type ClientEngineRpcMethods = {
  [K in ClientRpcKey]: (typeof CLIENT_RPC_SPECS)[K] extends { readonly optionalParams: true }
    ? (params?: BridgeMethodMap[MappedWire<K>]['params']) => Promise<BridgeMethodMap[MappedWire<K>]['result']>
    : (params: BridgeMethodMap[MappedWire<K>]['params']) => Promise<BridgeMethodMap[MappedWire<K>]['result']>
}

export type BridgeHandlerMap = {
  [M in BridgeMethod]: (
    params: BridgeMethodMap[M]['params'],
  ) => Promise<BridgeMethodMap[M]['result']> | BridgeMethodMap[M]['result']
}

// 原型契约，非实现代码：src/protocol/mode-metadata.ts
export interface BuiltinModeCopy {
  readonly name: string
  readonly description: string
}
export function resolveBuiltinModeCopy(
  modeId: string,
  locale: UiLocale,
): BuiltinModeCopy | undefined

// 原型契约，非实现代码：src/bridge/bridge-utils.ts
export function mapBridgeError(
  err: unknown,
  fallbackCode: string,
  options?: { redactSecrets?: readonly string[]; contextMessage?: string },
): ProtocolError
```

- `NdjsonSocketServer.onRequestMap(handlers: BridgeHandlerMap)` 在 `src/protocol/ndjson.ts` 内部完成单一类型安全分派，对外零 `as` 强转。
- `TurnSendParams` 移除 `files: string[]`（经 `scout` 全仓确认无外部消费者）。
- `scripts/check-integration.mjs` 探测顺序：`DSH_CLI_DSH_BIN` → `PATH` 中的 `dsh` → `/opt/homebrew/bin/dsh`（缺失仍 fail-loud）。

### 文件归属

- **新增**：
  - `src/protocol/shared-types.ts`、`src/protocol/config-types.ts`、`src/protocol/mode-metadata.ts`。
  - `src/bridge/bridge-utils.ts`、`src/bridge/dsh-event-normalizer.ts`、`src/bridge/history-fold.ts`、`src/bridge/subagent-tracker.ts`、`src/bridge/account-adapter.ts`、`src/bridge/worktree-adapter.ts`、`src/bridge/catalog-adapter.ts`。
- **修改**：
  - `src/protocol/types.ts`、`src/protocol/model-effort.ts`、`src/protocol/ndjson.ts`、`src/protocol/socket-engine.ts`、`src/protocol/mock-engine.ts`。
  - `src/bridge/index.ts`、`src/bridge/session-adapter.ts`、`src/bridge/control-adapter.ts`、`src/bridge/auxiliary-adapter.ts`、`src/bridge/session-metrics.ts`、`src/bridge/dsh-types.ts`（删除 4 个零引用死类型别名）。
  - `src/index.ts`、`src/cli/args.ts`、`src/cli/auxiliary-config.ts`、`src/cli/completion.ts`、`src/cli/mcp-compiler.ts`、`src/cli/multimodal.ts`、`src/cli/patch-builder.ts`、`src/cli/settings-store.ts`、`src/cli/supervisor.ts`、`src/cli/update.ts`（M1 导入路径迁移至 `config-types.ts`/`shared-types.ts`）。
  - `src/tui/app.ts`、`src/tui/overlays.ts`、`src/tui/setting-app.ts`、`src/tui/onboarding.ts`（移除 `TurnSendParams.files` 传参、接入 `resolveBuiltinModeCopy`，以及含 Plan C 合入后衍生设置子模块在内的配置/原语导入路径迁移）。
  - `scripts/check-integration.mjs`、`scripts/preview-quote.mjs`。
  - `tests/protocol/`、`tests/bridge/`、`tests/cli/`（含 `auxiliary-patch.test.ts`、`completion.test.ts`、`settings-auxiliary.test.ts`）、`tests/smoke/`、`tests/tui/`（含 `onboarding.test.ts`、`overlay-bounds.test.ts`、`setting-app.test.ts`）。

### 风险与未决

1. **待 `scout` 核验 — `TurnSendParams.files` 与 `input-parser.ts` 边界**：确认 `parseUserInput()` 返回的 `files` 是否有 UI/测试消费；若有，仅从 Wire 协议 `TurnSendParams` 移除而保留 `input-parser.ts` 内部字段。
2. **待核实 — `MockEngine` 对齐真实 Bridge `status.updated` 语义对 TUI 单测的影响**：施工前盘点依赖 `MockEngine.setModel()` 自动派发 `status.updated` 的单测，确认对齐真实 Bridge 行为（或明确真实 Bridge 是否应在配置变更后发出 `status.updated`）。
3. **已决切分方案**：`src/protocol/types.ts` 不保留 `config-types.ts` 过渡 re-export，在 M1 通过 `shared-types.ts` 消除循环依赖并一次性迁移全部配置类型导入路径（同步加类型与边界测试）。
4. **真实 `dsh` 集成验证依赖**：本计划涉及全部 Bridge 适配器拆解，若验证环境缺失真实 `dsh` 二进制必须阻塞收口并明示 `UNVERIFIED`。

### 里程碑方向

- **M1（Protocol 单源双射 RPC + `ndjson.ts` 分派 + `MockEngine` 瘦身）**：落地 `shared-types.ts`、`config-types.ts`（含全仓导入迁移）、`mode-metadata.ts`、`CLIENT_RPC_SPECS` 双射派生、`onRequestMap`，经 `scout` 后移除 `TurnSendParams.files`，瘦身并对齐 `MockEngine`（含 `dist/` 默认版本验证），修复 `check-integration.mjs`（M1 即跑显式覆盖与 `PATH`-only probe 验证）与 `preview-quote.mjs`。
- **M2（Bridge 防腐层拆解 + 脱敏错误边界 + 性能优化闭环）**：拆分 `session-adapter.ts` 与 `control-adapter.ts`，统一 `mapBridgeError`（保留脱敏与原分类）、全量 `unref()` 与 `buildStatus()` 单次 `git rev-parse` + 短 TTL/single-flight 缓存（含 spawn 次数与失效单测），通过全量单测与真实 `dsh` 集成验收。

## Implement Plan

- **推进拓扑**：`Wave 1 (Milestone-1) → Wave 2 (Milestone-2)`（串行：M2 的 `src/bridge/index.ts` 与拆分适配器直接消费 M1 在 `types.ts`/`ndjson.ts`/`mode-metadata.ts` 中落地的 `BridgeHandlerMap`、`onRequestMap` 与双语内建模式元数据）。
- **验证主题地图**：
  - `Milestone-1`：落地 `shared-types.ts` + `config-types.ts` + `mode-metadata.ts` 并一次性完成全仓 27 个消费文件导入迁移（零 re-export、全仓静态扫描清零）；落地编译期 1-to-1 双射 `CLIENT_RPC_SPECS` 与 `ndjson.ts` `onRequestMap`；按已完成的独立 `scout` `SAFE` 凭证仅移除 Wire `TurnSendParams.files`（保留 `input-parser.ts`）；瘦身并对齐 `MockEngine`；修复 `check-integration.mjs` `PATH` 回退与 `preview-quote.mjs`。
  - `Milestone-2`：按 DSH 服务边界拆解 `session-adapter.ts` 与 `control-adapter.ts`；统一 `bridge-utils.ts` 与脱敏 `mapBridgeError()` 覆盖全部 9 个漏包 RPC；重点性能优化 `buildStatus()`（3→1 单次 `git rev-parse --abbrev-ref HEAD --show-toplevel --git-dir --git-common-dir` + 按 `cwd` 2s TTL 缓存与 single-flight 去重 + 强制失效）；全量定时器 `unref()`；按 `scout` `SAFE` 清单删除 `dsh-types.ts` 4 个死类型；通过全量单测与真实 `dsh` 集成验收。
- **验证与机械门禁约定**：
  - 开工基线：`main@55e7bed`（已包含 Plan A 与 Plan C 合入及全量绿灯基线）；本计划单轨在 `main` 上串行推进。
  - 独立只读 `scout` 审计已完成并存档：`/Users/teatao/Projects/space_deepseek-harness/dsh-cli/island/.tmp/rex-message/20261231T0136-plan-b-scout-RESULT.md`（M1/M2 删除与迁移均严格服从该清单）。
  - 常规门禁：`mise run check`（`check:static` + `protocol`/`bridge`/`cli`/`tui` 全量单测）；M1 同步验证 `check-integration.mjs --probe-only` 显式覆盖与 `PATH`-only 回退；M2 收口必跑 `mise run check:integration`（真实 `dsh` smoke + e2e）。
- **提交纪律**：按自验证逻辑单元做本地原子提交（Conventional Commits），不 push、不改写历史、不修改 `~/.dsh/*`。

## Milestone-1

Protocol 单源双射 RPC、`shared-types`/`config-types` 彻底切分、`MockEngine` 瘦身与脚本修复

- 验证主题：配置与原语类型彻底迁出 `types.ts` 且全仓零残留导入；`CLIENT_RPC_SPECS` 编译期双射派生 `ClientEngineRpcMethods` 并驱动 `socket-engine.ts`；`ndjson.ts` 新增 `onRequestMap(BridgeHandlerMap)`；按 `scout` 清单移除 Wire `TurnSendParams.files`（不删 `input-parser.ts` `files`）；`MockEngine` 复用 `toImageReferences`/`mode-metadata.ts`、合规读取 `package.json` `dshCompat.recommended` 并对齐真实 Bridge `status.updated` 语义；`check-integration.mjs` 补 `PATH` 回退且 `preview-quote.mjs` 修复过期夹具。
- 核验基线：运行 `git diff --check && mise run check`、`node scripts/check-integration.mjs --probe-only`（显式 `DSH_CLI_DSH_BIN` 与 `PATH`-only 对照）、以及全仓导入扫描确认 `src/`/`tests/`/`scripts/` 零残留从 `protocol/types.js` 导入已迁出符号；退出码均为 0、零失败。
- 依赖：无
- 可动文件范围：`src/protocol/shared-types.ts`, `src/protocol/config-types.ts`, `src/protocol/mode-metadata.ts`, `src/protocol/types.ts`, `src/protocol/model-effort.ts`, `src/protocol/ndjson.ts`, `src/protocol/socket-engine.ts`, `src/protocol/mock-engine.ts`, `src/index.ts`, `src/cli/`, `src/bridge/auxiliary-adapter.ts`, `src/bridge/control-adapter.ts`, `src/bridge/session-adapter.ts`, `src/tui/app.ts`, `src/tui/tui-copy.ts`, `src/tui/custom-provider-wizard.ts`, `src/tui/onboarding.ts`, `src/tui/setting-app.ts`, `scripts/check-integration.mjs`, `scripts/preview-quote.mjs`, `tests/protocol/`, `tests/bridge/`, `tests/cli/`, `tests/smoke/`, `tests/tui/`
- 来源：User Stories 1/3/4、Decisions（彻底剥离配置类型、编译期双射 RPC、双语内建模式、移除 `TurnSendParams.files`、`MockEngine` 瘦身）、Draft M1

### Task-1

拆分 `shared-types.ts`/`config-types.ts`/`mode-metadata.ts` 并完成全仓 27 文件导入迁移（来源：Draft 文件归属、`scout` 清单 #5）

- 验收标准：
  - 新增 `src/protocol/shared-types.ts`（`PI_AI_THINKING_LEVELS`、`PiAiThinkingLevel`、`PI_AI_PROTOCOLS`、`PiAiProtocol`、`PI_AI_PROTOCOL_OPTIONS`、`ModelInputModality`、`ModelSelectionOverride`、`AuxiliaryRowConfig`）、`src/protocol/config-types.ts`（仅单向依赖 `shared-types.ts` 与 `locale.ts`，承载 `SettingsModelEntry`、`SettingsProviderConfig`、`SettingsDefaults`、`AuxiliaryModelTarget`、`AuxiliarySettings`、`DshCliSettings`、`SettingSection`、`McpConfigLayer`、`CompiledMcpSourceInfo`、`McpReconnectOptions`、`McpServerSpec`、`CustomRouteConfig`、`UpdateCommandOptions`、`CompletionShell`、`CompletionCommandOptions`、`LaunchConfig`）与 `src/protocol/mode-metadata.ts`（真实内建模式全集 `standard`/`chat`/`ptc`/`minimal` 双语元数据 + `resolveBuiltinModeCopy(id, locale)`）；
  - `src/protocol/types.ts` 仅单向导入 `shared-types.ts` 与 `locale.ts`，**不保留 `config-types.ts` 过渡 re-export**；
  - 一次性迁移 `scout` 报告列出的全部 27 个现有消费文件（18 `src/` + 9 `tests/`）导入路径，并让 `src/tui/tui-copy.ts` 复用 `src/protocol/mode-metadata.ts` 的 `resolveBuiltinModeCopy` 消除重复定义；
  - 全仓静态扫描确认零残留从 `protocol/types.js` 导入已迁出符号。
- 可动文件范围：`src/protocol/shared-types.ts`, `src/protocol/config-types.ts`, `src/protocol/mode-metadata.ts`, `src/protocol/types.ts`, `src/protocol/model-effort.ts`, `src/index.ts`, `src/cli/`, `src/bridge/auxiliary-adapter.ts`, `src/bridge/control-adapter.ts`, `src/bridge/session-adapter.ts`, `src/tui/tui-copy.ts`, `src/tui/custom-provider-wizard.ts`, `src/tui/onboarding.ts`, `src/tui/setting-app.ts`, `tests/protocol/`, `tests/bridge/`, `tests/cli/`, `tests/tui/`
- 依赖：无
- 固有风险：保持 `scripts/check-boundaries.mjs` 向下分层门禁全绿（`src/protocol/` 严禁导入 `cli`/`tui`/`bridge`）。

- [ ] 落地 3 个新协议模块并迁移 27 个消费文件，运行 `pnpm run check:static` 与全仓导入扫描通过后原子提交。

### Task-2

落地编译期双射 `CLIENT_RPC_SPECS`、`ndjson.ts` `onRequestMap`、移除 Wire `TurnSendParams.files`、瘦身 `MockEngine` 及脚本修复（来源：Story 1/4、`scout` 清单 #1/#2/#4）

- 验收标准：
  - `src/protocol/types.ts` 定义 `CLIENT_RPC_SPECS`（经 `defineRpcSpec` 强绑定 29 个 `ClientEngine` 方法与对应 `BridgeMethod` 及动态超时，保留 `runtime.init` `timeoutMs + 2000` 宽限），通过编译期双射类型断言锁死零遗漏/零重复，并直接派生 `ClientEngineRpcMethods`；导出 `BridgeHandlerMap` 与 `BRIDGE_METHODS`；
  - `src/protocol/ndjson.ts` 新增类型化 `onRequestMap(handlers: BridgeHandlerMap)`（保留既有 `onRequest` 兼容单测）；`src/protocol/socket-engine.ts` 遍历 `CLIENT_RPC_SPECS` 驱动生成全部 29 个客户端方法（在 `tests/protocol/socket-engine.test.ts` 用真实 Unix Socket 验证全部 29 方法、`runtime.init` 动态超时与 `onRequestMap` 分发）；
  - 严格按 `scout` 判定：仅移除 `TurnSendParams.files` 及全仓 44 处 `sendTurn` 传参点（含可选清理 `app.ts` `FollowUpItem.files`），**绝对保留 `src/tui/input-parser.ts` 的 `files` 字段及 `tests/tui/input-parser.test.ts` 三项断言**；
  - `src/protocol/mock-engine.ts` 复用 `toImageReferences`（`image-refs.ts`）与 `mode-metadata.ts`，合规读取相对定位的 `package.json` `dshCompat.recommended` 作为默认 `dshVersion`（验证 `dist/` 产物生效，严禁导入 `src/cli/`），移除 `setModel`/`setEffort`/`setPermission` 的 3 处自发 `status.updated` 同步对齐 `tests/tui/image-placeholders.test.ts` 仅有的 2 处依赖；
  - `scripts/check-integration.mjs` 探测顺序升级为 `DSH_CLI_DSH_BIN` → `PATH` 中 `dsh` → `/opt/homebrew/bin/dsh`（缺失仍 fail-loud），M1 即实跑显式覆盖与 `PATH`-only `--probe-only` 校验；`scripts/preview-quote.mjs` 补齐 `HistoryToolEntry.callId` 并修正过期注释。
- 可动文件范围：`src/protocol/types.ts`, `src/protocol/ndjson.ts`, `src/protocol/socket-engine.ts`, `src/protocol/mock-engine.ts`, `src/tui/app.ts`, `scripts/check-integration.mjs`, `scripts/preview-quote.mjs`, `tests/protocol/`, `tests/bridge/`, `tests/smoke/`, `tests/tui/`
- 依赖：Task-1
- 固有风险：不得破坏 `tests/protocol/boundaries.test.ts` 中 `check-integration` 缺失 fail-loud 断言，不得改动 `input-parser.ts`。

- [ ] 落地 `CLIENT_RPC_SPECS`、`onRequestMap`、`socket-engine.ts`、移除 `TurnSendParams.files`、瘦身 `MockEngine` 并修复两脚本。
- [ ] 运行 `git diff --check && mise run check` 与 `check-integration.mjs --probe-only`（显式与 `PATH`-only）全绿后原子提交。

> [!IMPORTANT]
> Milestone-1 闸门：按上方验证主题与基线核验；同 Wave 内所有 Milestone 通过后解锁下游依赖节点。

## Milestone-2

Bridge 防腐层拆解、脱敏错误边界与 `buildStatus()` 性能优化闭环

- 验证主题：`src/bridge/index.ts` 改用 `server.onRequestMap(handlers)` 彻底清零 29 处 `as` 强转；按 DSH 服务边界拆解 `session-adapter.ts` 与 `control-adapter.ts`；统一 `bridge-utils.ts` 与脱敏 `mapBridgeError` 覆盖全部 9 个漏包 RPC；重点落地 `buildStatus()` 3→1 单次 `git rev-parse` + 按 `cwd` 2s TTL 缓存与 single-flight 去重及强制失效；全量定时器 `unref()`；按 `scout` 清单删除 `dsh-types.ts` 4 个死类型；通过全量单测与真实 `dsh` 集成验收。
- 核验基线：运行 `git diff --check && mise run check && mise run check:integration`；退出码均为 0、零失败；新增单测锁定 `buildStatus()` 单次 `git` 调用 + TTL/single-flight 命中（重复热刷新 0 次额外 spawn）+ 失效路径、全部 9 个 RPC 错误映射与密钥脱敏、零 `as BridgeMethodMap[M]['result']` 强转。
- 依赖：Milestone-1
- 可动文件范围：`src/bridge/index.ts`, `src/bridge/bridge-utils.ts`, `src/bridge/dsh-event-normalizer.ts`, `src/bridge/history-fold.ts`, `src/bridge/subagent-tracker.ts`, `src/bridge/session-adapter.ts`, `src/bridge/account-adapter.ts`, `src/bridge/worktree-adapter.ts`, `src/bridge/catalog-adapter.ts`, `src/bridge/control-adapter.ts`, `src/bridge/session-metrics.ts`, `src/bridge/dsh-types.ts`, `tests/bridge/`, `tests/smoke/`
- 来源：User Stories 1/2/3、Decisions（Bridge 拆解、脱敏错误映射、`buildStatus()` 性能重点）、Draft M2、`scout` 清单 #3

### Task-1

落地 `bridge-utils.ts`、拆解 `session-adapter.ts`（统一事件归一化器）并清理 `dsh-types.ts` 死类型（来源：Story 2、Draft 结构总览、`scout` 清单 #3）

- 验收标准：
  - 新增 `src/bridge/bridge-utils.ts` 收敛 `record()`、`mapMcpServers()`、`abortableDelay()`（带 `timer.unref?.()`）与 `mapBridgeError(err, fallbackCode, options?: { redactSecrets?, contextMessage? })`（透传已有 `ProtocolError`、保留 `cause`、对 `redactSecrets` 列表做与原 `redactSecret` 等价脱敏）；
  - 拆分 `src/bridge/session-adapter.ts` 为 `dsh-event-normalizer.ts`（历史回放/主会话实时流/子代理流共享事件解析）、`history-fold.ts`（`foldHistory` 纯函数）、`subagent-tracker.ts`（子代理树、委托绑定与结算去重，保留未知会话隔离与父→子→孙链式注册）、`session-adapter.ts`（活跃会话协调与 `send` 错误经 `mapBridgeError` 映射）；`session-metrics.ts` 复用 `bridge-utils.ts` 的 `record()`；补齐 `session-adapter.ts` 内部定时器 `unref?.()`；
  - 按 `scout` 清单 #3 删除 `src/bridge/dsh-types.ts` 中 `DshLoaderLike`/`DshApprovalAnswer`/`DshQuestionAnswer`/`DshFileDiff` 及其失去用途的 3 个类型导入（`ApprovalOutcome`/`AskUserQuestionAnswer`/`FileDiff`）。
- 可动文件范围：`src/bridge/bridge-utils.ts`, `src/bridge/dsh-event-normalizer.ts`, `src/bridge/history-fold.ts`, `src/bridge/subagent-tracker.ts`, `src/bridge/session-adapter.ts`, `src/bridge/session-metrics.ts`, `src/bridge/dsh-types.ts`, `tests/bridge/`
- 依赖：无
- 固有风险：严格保留 `turn.stream-reset` 仅在同 turn `attemptId` 切换且旧 attempt 已发 delta 时触发、`compact` 状态刷新失败静默、`foldHistory` 交替 `steps` 顺序。

- [ ] 拆分 `session-adapter.ts` 与 `bridge-utils.ts`，清理 `dsh-types.ts` 死类型，运行 `pnpm run check:static && pnpm run test:bridge` 全绿后原子提交。

### Task-2

拆解 `control-adapter.ts`、重点优化 `buildStatus()` 性能、接入 `onRequestMap` 零强转分发并完成真实 `dsh` 集成闭环（来源：Story 1/2/3、Human 性能重点指示）

- 验收标准：
  - 拆分 `src/bridge/control-adapter.ts` 为 `account-adapter.ts`（OAuth PKCE/signIn/signOut，全定时器 `unref?.()`）、`worktree-adapter.ts`（worktree 列表与动作）、`catalog-adapter.ts`（provider/model/mode 复用 `mode-metadata.ts`/MCP/credentials/`buildStatus()`）、`control-adapter.ts`（审批/提问与组合装配）；
  - **重点性能优化（`catalog-adapter.ts` `buildStatus()`）**：
    1. 将原 3 次串行 `git` 子进程合并为单次 `git rev-parse --abbrev-ref HEAD --show-toplevel --git-dir --git-common-dir`（用 `path.resolve(cwd, gitDir) !== path.resolve(cwd, gitCommonDir)` 准确判定 linked worktree，取消 `git worktree list --porcelain`；非 git 目录或 detached `HEAD` 保持既有安全降级）；
    2. 为 git 元数据增加按 `cwd` 索引的短 TTL（2s）缓存与在途 single-flight 并发去重，在 `worktree.action`、`session.create`、`session.resume`（或显式 `fresh: true`）强制失效刷新；
    3. 新增单测断言：单次 `buildStatus()` 仅 spawn 1 次 `git`；2s TTL 内并发或连续 `step/start`+`step/end` 触发 `buildStatus()` 时额外 `git` spawn 为 0；`worktree.action`/换 `cwd`/TTL 过期后立即重新探测；
  - 全部 9 个此前漏包 RPC（`setModel`/`setEffort`/`setPermission`/`setPlanMode`/`runWorktreeAction`/`mcpStatus`/`describeCredentials`/`setCredential`/`send`）统一经 `mapBridgeError` 映射为强类型 `ProtocolError`，且 `discoverModels` 保留密钥脱敏回归测试；
  - `src/bridge/index.ts` 改用 `server.onRequestMap(handlers)` 彻底消除全部 29 处 `as BridgeMethodMap[M]['result']` 强转，复用 `bridge-utils.ts` 的 `mapMcpServers`/`abortableDelay`；
  - 运行 `git diff --check && mise run check && mise run check:integration` 全量绿灯。
- 可动文件范围：`src/bridge/index.ts`, `src/bridge/bridge-utils.ts`, `src/bridge/account-adapter.ts`, `src/bridge/worktree-adapter.ts`, `src/bridge/catalog-adapter.ts`, `src/bridge/control-adapter.ts`, `tests/bridge/`, `tests/smoke/`
- 依赖：Task-1
- 固有风险：严格保留 Cordis 可选服务安全读取（不触发未注入 Proxy 抛错）、模式目录过滤 `cordis` 与 `broken !== undefined` 预设、以及 `discoverModels` 绝不泄漏 API 密钥。

- [ ] 拆分 `control-adapter.ts`、落地 `buildStatus()` 性能优化、`mapBridgeError` 全覆盖与 `index.ts` `onRequestMap` 零强转分发。
- [ ] 补齐 `buildStatus()` 性能/失效、9 RPC 错误映射、脱敏与定时器 `unref` 单测；跑通 `git diff --check && mise run check && mise run check:integration` 全绿后原子提交。

> [!IMPORTANT]
> Milestone-2 闸门：按上方验证主题与基线核验；同 Wave 内所有 Milestone 通过后解锁下游依赖节点。
