---
date: 2026-12-30
state: 已对齐
dispatch: ~
---

# Plan A：CLI 声明式 Spec 与入口生命周期合一

## Problem Statement

`dsh-cli` 的 CLI 参数解析、帮助文案、三 Shell 补全脚本与入口进程生命周期经过多轮特性叠加后，存在“多源漂移 + 样板重复”债务（`repo 事实`）：

1. **参数/帮助/补全三源分裂**：`src/cli/args.ts`（1,340 行）手写多份 `LaunchConfig` 构造骨架与分支解析，`src/cli/completion.ts`（419 行）手写 Zsh/Bash/Fish 三套补全且存在 `--language`/`--cwd` 与多个 Fish 子命令漏项及死数组，`src/cli/language.ts` 与 `src/cli/args.ts` 各自维护帮助文本。
2. **入口生命周期四重复制**：`src/index.ts`（1,400 行）在 `runAuthMode`、`runSettingMode`、`runAboutMode` 与主对话模式中复制了 4 套信号、`uncaughtException`/`unhandledRejection` fatal 处理、`closingPromise` 与同步退屏协调器，并内联读写 `settings.json` / `runtime.patch.json` 及二次扫描 `argv`。
3. **局部重复与未本地化文案**：`src/cli/auxiliary-config.ts` 与 `src/index.ts` 存在未本地化硬编码中文告警；`stripYamlComment` 在 `language.ts` 与 `auxiliary-patch-file.ts` 重复；`supervisor.ts` 的 `probeDshVersion()` 未透传 `options.env`；`settings-store.ts` 对畸形 `auxiliary.*` 静默丢弃而非报错；`readCliVersion()` 未缓存。

## Solution

以「加深模块、收窄接口」为原则，把 CLI 参数、帮助与三 Shell 补全收敛到单一声明式命令规范模块，把 `src/index.ts` 四套重复的托管生命周期（含信号与 fatal 异常）合并为一个协调器，将内联配置/patch 写归位至 `settings-store.ts` 与 `patch-builder.ts`，并将 CLI 域未本地化文案与畸形 `auxiliary.*` 校验一并收口（`对话` + `全局约束`）。

## User Stories

1. 作为 CLI 使用者，在任意子命令执行 `--help` 或使用 Zsh/Bash/Fish Tab 补全时，看到的参数、枚举与实际可接受参数完全一致。
2. 作为使用 `--language english` 或英文终端的用户，启动提示、辅助模型告警与帮助文案统一以英文输出，无未本地化中文残留。
3. 作为在异常信号（`SIGINT`/`SIGTERM`/`SIGHUP`）或未捕获异常（`uncaughtException`/`unhandledRejection`）下退出任意模式的用户，终端状态能够同步恢复且后台 `dsh` 进程组被回收，不残留孤儿进程或卡死终端。
4. 作为手改 `settings.json` 配置 `auxiliary.*` 的用户，若写错字段格式会在加载期立即收到明确的 `INVALID_CONFIG` 提示，而不是被静默吞错并在下次保存时抹除。

## Decisions

- **开工基线**（`repo 事实`）：本计划与 Plan C 的双轨 worktree 均从 `main` 提交 `dda89bf`（含薄计划打底：T1/T2/T3/T7/T8/T9 + M1/M2/M3）或之后创建；施工前核验 worktree `HEAD` 包含 `dda89bf`。
- **单一声明式 CLI Spec 作为解析 / 帮助 / 补全真源**（`我方裁量`）：引入 `src/cli/cli-spec.ts` 完整建模主命令与子命令、命令别名（`setting`/`settings`）、位置参数与别名（`setting` 分区 `providers`/`defaults`/`paths`、`completion` shell、`language` 偏好）、选项值语法（含 `--multimodal=<bool>` 等号形式、`--worktree [name]` 可选值、前置/后置重复 `--language`）、允许子命令集合与双语描述。
  - *排除方案*：引入第三方 CLI 框架。理由：保持零新增运行时依赖，现有 `CliArgError` 错误码与五级优先级校验高度定制。
- **统一 `ManagedLifecycle` 协调器（覆盖信号 + Fatal 异常）**（`我方裁量`）：将四类运行模式的信号（`SIGINT`/`SIGTERM`/`SIGHUP`）、fatal 异常（`uncaughtException`/`unhandledRejection`）、`closingPromise` 幂等关停、模式化错误报告与同步退屏/进程组回收统一收敛至 `src/cli/lifecycle.ts`；将 `src/index.ts` 内联 settings 写归位 `settings-store.ts`，将 `runtime.patch.json` 更新归位 `patch-builder.ts`。
- **畸形 `settings.json` `auxiliary.*` 严格校验**（`对话` — Human 已拍板选 A）：与 `defaults`/`providers`/`language` 一致，在 `settings-store.ts` 读盘校验 `auxiliary.*` 合法性，格式非法直接抛 `SettingsStoreError('INVALID_CONFIG')`，不再静默丢弃；环境变量 `DSH_CLI_AUXILIARY_*` 仍保持友好告警并回退主模型。
- **CLI 域消灭未本地化硬编码中文**（`对话`）：将 `auxiliary-config.ts`、`index.ts`、`args.ts`、`language.ts` 中的未本地化文案迁移至 `src/cli/cli-copy.ts`（基于 `src/cli/i18n.ts` `createCopyTranslator`），并统一显式传递 `locale`；已有双语分支的 `update.ts`/`session-lock.ts` 保持其双语输出并在本计划补齐英文负断言。
- **保持外部导出兼容**（`全局约束`）：`parseCliArgs()`、`formatHelpText()`、`generateCompletionScript()`、`runCli()`、`readCliVersion()` 保持向后兼容；因 `tests/e2e/dsh-cli-e2e.test.ts` 直接导入 `loadUserPrefs`/`saveUserPrefs`，本计划**保留二者作为兼容导出**（不跨越 `tests/e2e/` 删改）。
- **文件互斥边界**（`对话`）：严格限定在 `src/cli/`、`src/index.ts`、`tests/cli/`、`tests/smoke/`，不改 `src/tui/`、`src/protocol/`、`src/bridge/`，保证与 Plan C 双轨并行零冲突。

## Constraints

- 永不修改用户全局 `~/.dsh/cordis.patch.yml`、`~/.dsh/.credentials.yaml` 或其他 profile（`全局约束`）。
- 遵守 `scripts/check-boundaries.mjs` 既有静态门禁与 `package.json` 版本/`dshCompat` 单源约束（`repo 事实`）。
- **验证与防漂移门禁**：
  1. 独立于 `cli-spec.ts` 的现状黄金矩阵测试（golden matrix）：对拍重构前后核心命令/别名/错误码/帮助关键段/三 Shell 补全输出，避免同源自证。
  2. 真实子进程生命周期测试：覆盖主对话与 `setting` 的 `SIGINT`/`SIGTERM`、`uncaughtException`、`unhandledRejection`（启动期与运行期）同步退屏与退出码。
  3. 英文 locale 负断言：验证 `auxiliary-config` 与入口告警在 `locale: 'en'` 下不含产品文案 CJK 字符。

## Out of Scope

- 不修改 `src/protocol/types.ts`（由 Plan B 拆分配置类型）。
- 不修改 `src/tui/`（由 Plan C 负责）。
- 不重构 `install.sh` 的内嵌代理探测与 15s watchdog。
- 不新增用户侧 CLI 子命令或改变既有参数语义。

## Testing Decisions

- 全量通过静态门禁、协议/Bridge/CLI/TUI 默认隔离单元测试（preload 默认 `LANG=C`）以及 `DSC_TEST_PRESERVE_LOCALE=1` + 显式中文环境下的双语验证。
- 因涉及 `src/index.ts`、`supervisor.ts`、`patch-builder.ts` 启动托管路径，交付前必须通过真实 `dsh` 集成测试（smoke + e2e），不得静默跳过。

## Draft Plan

### 结构总览

```text
src/cli/cli-spec.ts (单一命令/别名/位置参数/选项语法/双语描述真源)
   ├──> src/cli/args.ts (表驱动解析 + 统一 buildBaseLaunchConfig + 保留 loadUserPrefs/saveUserPrefs 兼容导出)
   ├──> src/cli/completion.ts (从 spec 生成 Zsh / Bash / Fish 补全)
   └──> src/cli/language.ts (从 spec 渲染主帮助与各子命令帮助 + 改用 yaml-utils)

src/cli/lifecycle.ts (唯一 ManagedLifecycle 协调器：信号 + uncaughtException/unhandledRejection + 幂等 closeAll + 同步退屏)
   └──> src/index.ts (精简入口：模式分流 + Provider 裁决，委托 lifecycle / settings-store / patch-builder / cli-copy)

src/cli/i18n.ts (既有双语契约，只读复用)
   └──> src/cli/cli-copy.ts (CLI 启动 / 鉴权 / auxiliary 告警 / 帮助双语表)
src/cli/yaml-utils.ts (合并 language.ts 与 auxiliary-patch-file.ts 的 YAML 标量工具)
```

本计划为后端/CLI 独立轨，与 Plan C（TUI 轨）文件完全互斥，可基于 `dda89bf` 在独立 worktree 并行推进；与 Plan B 串行衔接。

### 关键契约

以下为**原型契约，非实现代码**：

```ts
// 原型契约，非实现代码：src/cli/cli-spec.ts
export type CliCommandId =
  | 'chat' | 'login' | 'logout' | 'setting' | 'about' | 'update' | 'completion' | 'language'

export interface CliPositionalSpec {
  readonly name: string
  readonly optional: boolean
  readonly aliases?: Readonly<Record<string, string>>
  readonly allowedValues?: readonly string[]
}

export interface CliCommandSpec {
  readonly id: CliCommandId
  readonly aliases?: readonly string[]
  readonly positionals?: readonly CliPositionalSpec[]
  readonly acceptsLeadingLanguage: boolean
}

export interface CliOptionSpec {
  readonly long: string
  readonly short?: string
  readonly valueKind: 'flag' | 'string' | 'int' | 'enum' | 'optional-string' | 'tri-bool'
  readonly allowInlineEquals?: boolean
  readonly repeatable?: boolean
  readonly enumValues?: readonly string[]
  readonly commands: readonly CliCommandId[]
  readonly descriptionKey: CliCopyKey
}

// 原型契约，非实现代码：src/cli/lifecycle.ts
export interface LifecycleHandlers {
  readonly onSignal?: (signal: NodeJS.Signals) => void
  readonly onFatal?: (err: unknown, origin: 'uncaughtException' | 'unhandledRejection') => void
  readonly syncTeardown: () => void
}

export interface ManagedLifecycle {
  attach(handlers: LifecycleHandlers): void
  detach(): void
  closeAll(asyncTeardown: () => Promise<void>): Promise<void>
  emergencyExit(code: number): never
}
```

- `settings-store.ts` 提供 `patchUserDefaults`、`patchUserAuxiliary`、`resetUserAuxiliaryModel`，并对 `auxiliary.*` 非法值抛 `SettingsStoreError('INVALID_CONFIG')`；修复写盘临时文件命名防同毫秒冲突并确保失败清理。
- `patch-builder.ts` 提供运行时 `runtime.patch.json` 更新辅助，`src/index.ts` 不再直接写 patch 文件或二次扫描 `argv`。
- `supervisor.ts` 的 `probeDshVersion(dshBin, { env })` 透传 `SupervisorOptions.env` 并消除 `logFd` 重复关闭。

### 文件归属

- **新增**：
  - `src/cli/cli-spec.ts`：声明式命令、别名、位置参数、选项语法与补全元数据真源。
  - `src/cli/cli-copy.ts`：CLI 启动、鉴权、辅助模型告警与帮助双语 Copy 表。
  - `src/cli/lifecycle.ts`：统一信号、fatal 异常、幂等关停与同步退屏协调器。
  - `src/cli/yaml-utils.ts`：共享 YAML 注释剥离与标量解析工具。
  - `tests/cli/cli-spec-parity.test.ts`：独立于 Spec 的现状黄金矩阵 + 解析/帮助/补全一致性与双语测试。
  - `tests/cli/lifecycle.test.ts`：真实子进程覆盖信号与 `uncaughtException`/`unhandledRejection` 退屏与回收测试。
- **修改**：
  - `src/cli/args.ts`、`src/cli/completion.ts`、`src/cli/language.ts`、`src/cli/auxiliary-patch-file.ts`、`src/cli/auxiliary-config.ts`、`src/cli/settings-store.ts`、`src/cli/patch-builder.ts`、`src/cli/supervisor.ts`、`src/cli/session-lock.ts`、`src/index.ts`。
  - `tests/cli/` 相关既有单测（含 `auxiliary-config.test.ts` 同步更新为 `INVALID_CONFIG` 与双语断言）。

### 风险与未决

1. **待核实 — `tests/cli/auxiliary-config.test.ts` 对畸形 `settings.auxiliary.*` 的既有期望**：Human 已拍板严格抛 `SettingsStoreError('INVALID_CONFIG')`，施工前需核查该测试集，将“环境变量非法降级告警”与“配置文件非法直接拒载”两条契约分开锁定。
2. **回归风险 — 各模式信号与 fatal 时序差异**：`runAuthMode` 收到 `SIGINT`/`SIGTERM` 时需留 500ms 尽力取消 OAuth 授权流，主对话与 `setting` 需先输出 fatal 错误再同步退屏并关停 `supervisor`；须通过 `lifecycle.test.ts` 与集成 e2e 验证零回归。
3. **非目标澄清**：`update.ts` 与 `session-lock.ts` 已有内建双语分支，本计划不强行搬迁其全部文案，仅保证无新增硬编码中文。

### 里程碑方向

- **M1（CLI 单源 Spec + 补全/帮助对齐 + `auxiliary.*` 严格校验）**：落地 `cli-spec.ts`、`cli-copy.ts`、`yaml-utils.ts`，收敛 `args.ts`、`completion.ts`、`language.ts`、`auxiliary-config.ts`、`settings-store.ts`，通过独立黄金矩阵与双语测试。
- **M2（入口生命周期合一 + 托管/锁收口）**：落地 `lifecycle.ts`（含 fatal 处理），收敛 `src/index.ts`、`patch-builder.ts`、`supervisor.ts`、`session-lock.ts`，通过全量单元测试与真实 `dsh` 集成测试。

## Implement Plan

- **推进拓扑**：`Wave 1 (Milestone-1) → Wave 2 (Milestone-2)`（串行：M2 的 `src/index.ts` 与 `patch-builder.ts` 直接消费 M1 在 `settings-store.ts`、`args.ts`、`cli-copy.ts` 中确立的新契约）。
- **验证主题地图**：
  - `Milestone-1`：声明式 CLI Spec 单源驱动解析/帮助/三 Shell 补全、`auxiliary.*` 严格校验、YAML 工具收敛与 CLI 双语化（附独立黄金矩阵与导出稳定性测试）。
  - `Milestone-2`：统一 `ManagedLifecycle`（四模式 × 启动期/运行期 × 信号/fatal 矩阵）、`src/index.ts` 委托收口、`supervisor`/`session-lock` 健壮性优化与真实 `dsh` 集成验收。
- **验证与机械门禁约定**：
  - 常规验证：`git diff --check && pnpm run check:static`、`pnpm run test:cli`、`pnpm run test:protocol`、`pnpm run test:bridge`、`pnpm run test:tui`（默认 `LANG=C` 隔离 preload，并加显式 `locale: 'zh'`/`'en'` 断言）。
  - M2 收口必跑：`mise run check:integration`（真实 `dsh` smoke + e2e）。
  - 禁止修改 `src/tui/`、`src/protocol/`、`src/bridge/`（保持与 Plan C 双轨并行零冲突）；开工前确认 worktree `HEAD` 为 `dda89bf` 或其后代。
- **提交纪律**：每个 Milestone 内按自验证逻辑单元做本地原子提交（Conventional Commits），不 push、不改写已推历史、不修改 `~/.dsh/*`。

## Milestone-1

CLI 单源 Spec、补全/帮助对齐与配置严格校验

- 验证主题：单一 `cli-spec.ts` 同时驱动 `args.ts` 解析/帮助、`completion.ts` 三 Shell 补全与 `language.ts` 帮助；`settings.json` 畸形 `auxiliary.*` 严格抛 `INVALID_CONFIG`；本节点所属模块（`args.ts`/`completion.ts`/`language.ts`/`auxiliary-config.ts`）未本地化硬编码中文全部迁入 `cli-copy.ts`；全部既有公开导出零破坏。
- 核验基线：运行 `git diff --check && pnpm run check:static && pnpm run test:cli`；退出码 0、零失败；新增 `tests/cli/cli-spec-parity.test.ts` 全绿且 `locale: 'en'` 断言无产品文案 CJK 残留。
- 依赖：无
- 可动文件范围：`src/cli/cli-spec.ts`, `src/cli/cli-copy.ts`, `src/cli/yaml-utils.ts`, `src/cli/args.ts`, `src/cli/completion.ts`, `src/cli/language.ts`, `src/cli/auxiliary-patch-file.ts`, `src/cli/auxiliary-config.ts`, `src/cli/settings-store.ts`, `tests/cli/`
- 来源：User Stories 1/2/4、Decisions（单源 Spec、auxiliary 严格校验、去硬编码中文、导出兼容）、Draft M1

### Task-1

建立现状黄金矩阵与导出稳定性基线测试（来源：Story 1、Constraints 防同源自证）

- 验收标准：在重构 `args.ts`/`completion.ts` 前，先在 `tests/cli/cli-spec-parity.test.ts` 锁定独立于 `cli-spec.ts` 的现状黄金矩阵（涵盖主命令与全部 7 个子命令、`settings` 别名、`providers`/`defaults`/`paths` 位置别名、`--multimodal=<bool>`、`--worktree [name]`、前置/后置重复 `--language`、关键 `CliArgError` 错误码、帮助文本关键段落、Zsh/Bash/Fish 关键补全片段）以及全部既有公开导出清单（`CliArgError`、`DEFAULT_STARTUP_TIMEOUT_MS`、`HELP_DESCRIPTION_COLUMN`、`parseCliArgs`、`formatHelpText`、`formatHelpRows`、`formatUpdateHelpText`、`formatSettingHelpText`、`formatAuthHelpText`、`formatAboutHelpText`、`formatCompletionHelpText`、`formatLanguageHelpText`、`generateCompletionScript`、`SUPPORTED_COMPLETION_SHELLS`、`readCliVersion`、`loadUserPrefs`、`saveUserPrefs` 及配套导出类型 `HelpRow`/`StoredUserPrefs`）。
- 可动文件范围：`tests/cli/cli-spec-parity.test.ts`
- 依赖：无
- 固有风险：若先改代码再写矩阵会退化为同源自证，必须先跑通现状基线再重构。

- [ ] 编写独立黄金矩阵与导出稳定性断言，针对当前 `dda89bf` 代码运行变绿并提交基线测试。

### Task-2

落地 `cli-spec.ts`、`cli-copy.ts`、`yaml-utils.ts` 并收敛 `args.ts`/`completion.ts`/`language.ts`/`auxiliary-patch-file.ts`（来源：Story 1/2、Draft 结构总览）

- 验收标准：
  - `src/cli/cli-spec.ts` 完整建模 8 个命令、别名、位置参数、选项语法与双语描述键；
  - `src/cli/args.ts` 改用 `cli-spec.ts` 与统一 `buildBaseLaunchConfig()`，缓存 `readCliVersion()`，保留全部既有公开导出（含 `loadUserPrefs`/`saveUserPrefs`），并导出解析后的 CLI 选择覆盖信息消除后续 `index.ts` 二次扫描 `argv`；
  - `src/cli/completion.ts` 基于 `cli-spec.ts` 生成 Zsh/Bash/Fish 补全，补齐遗漏的 `--language`/`--cwd` 及 Fish 子命令选项，删除未引用 Zsh 死数组；
  - `src/cli/yaml-utils.ts` 统一 `stripYamlComment`/`parseYamlScalar`/`unquoteYamlScalar`，`language.ts` 与 `auxiliary-patch-file.ts` 共享复用。
- 可动文件范围：`src/cli/cli-spec.ts`, `src/cli/cli-copy.ts`, `src/cli/yaml-utils.ts`, `src/cli/args.ts`, `src/cli/completion.ts`, `src/cli/language.ts`, `src/cli/auxiliary-patch-file.ts`, `tests/cli/`
- 依赖：Task-1
- 固有风险：保留五级优先级与 `DST_*` 环境变量兼容；不得破坏 `--dsh-home` 仅限主对话与 `login`/`logout`/`setting` 凭据隔离契约。

- [ ] 实现 `cli-spec.ts`、`cli-copy.ts`、`yaml-utils.ts` 并重构 4 个消费模块。
- [ ] 在 `cli-spec-parity.test.ts` 补齐 Spec ↔ 解析 ↔ Help ↔ 三 Shell 补全一致性断言，运行 `pnpm run check:static && pnpm run test:cli` 全绿后原子提交。

### Task-3

落地 `settings.json` `auxiliary.*` 严格校验、高层写盘助手与 `auxiliary-config.ts` 双语化（来源：Story 2/4、Human 拍板 A）

- 验收标准：
  - `src/cli/settings-store.ts` 对 `settings.json` 中格式非法的 `auxiliary.*`（非字符串/非法字符串/缺字段对象等）直接抛 `SettingsStoreError('INVALID_CONFIG')`，同时继续保持未知顶层键与合法字段的无损回环；提供 `patchUserDefaults`、`patchUserAuxiliary`、`resetUserAuxiliaryModel` 高层原子写盘方法，临时文件名改用随机后缀防同毫秒冲突并在异常时清理；
  - `src/cli/auxiliary-config.ts` 全部告警与提示接入 `cli-copy.ts`（显式支持 `locale`，`locale: 'en'` 下零产品文案 CJK 字符；环境变量 `DSH_CLI_AUXILIARY_*` 非法值仍发双语告警并回退主模型）；
  - 同步更新 `tests/cli/auxiliary-config.test.ts`、`tests/cli/settings-auxiliary.test.ts` 与 `tests/cli/settings-store.test.ts` 覆盖严格拒载、双语告警与原子写盘清理。
- 可动文件范围：`src/cli/settings-store.ts`, `src/cli/auxiliary-config.ts`, `src/cli/cli-copy.ts`, `tests/cli/`
- 依赖：Task-2
- 固有风险：区分“磁盘 `settings.json` 非法 `auxiliary.*` 直接抛 `INVALID_CONFIG`”与“环境变量 `DSH_CLI_AUXILIARY_*` 非法发告警回退主模型”两条契约，切勿把环境变量也改成抛错。

- [ ] TDD 编写严格校验、双语告警与临时文件清理测试（先红后绿）。
- [ ] 运行 `git diff --check && pnpm run check:static && pnpm run test:cli` 全绿后原子提交。

> [!IMPORTANT]
> Milestone-1 闸门：按上方验证主题与基线核验；同 Wave 内所有 Milestone 通过后解锁下游依赖节点。

## Milestone-2

入口 `ManagedLifecycle` 合一、托管收口与全链路验证

- 验证主题：四类运行模式统一使用 `ManagedLifecycle` 管理信号与 `uncaughtException`/`unhandledRejection` fatal 退屏；`src/index.ts` 不再内联读写 `settings.json`/`runtime.patch.json` 或二次扫描 `argv`；`supervisor`/`session-lock` 局部缺陷收口；通过四模式生命周期子进程矩阵与真实 `dsh` 集成验收。
- 核验基线：运行 `git diff --check && pnpm run check:static && pnpm run test:protocol && pnpm run test:bridge && pnpm run test:cli && pnpm run test:tui`、`DSC_TEST_PRESERVE_LOCALE=1 LANG=zh_CN.UTF-8 pnpm run test:cli` 以及 `mise run check:integration`；退出码均为 0、零失败。
- 依赖：Milestone-1
- 可动文件范围：`src/cli/lifecycle.ts`, `src/cli/patch-builder.ts`, `src/cli/supervisor.ts`, `src/cli/session-lock.ts`, `src/cli/cli-copy.ts`, `src/index.ts`, `tests/cli/`, `tests/smoke/`
- 来源：User Story 3、Decisions（ManagedLifecycle、carry-forward MAJOR 生命周期矩阵）、Draft M2

### Task-1

落地 `ManagedLifecycle` 并收敛 `src/index.ts`、`patch-builder.ts`（来源：Story 2/3、carry-forward MAJOR）

- 验收标准：
  - 新增 `src/cli/lifecycle.ts` 实现 `ManagedLifecycle`（统一 `SIGINT`/`SIGTERM`/`SIGHUP`、`uncaughtException`/`unhandledRejection` 的 `attach`/`detach`、`closeAll` 幂等关停、`onFatal` 模式化报告与 `emergencyExit` 同步退屏）；
  - `src/cli/patch-builder.ts` 提供运行时 `runtime.patch.json` 更新助手；
  - `src/index.ts` 四模式（主对话、`setting`、`auth`、`about`）全部改用 `ManagedLifecycle`，设置写盘委托 `settings-store.ts`，patch 更新委托 `patch-builder.ts`，CLI 覆盖值直接复用 `args.ts` 解析结果（移除 `readLastFlagValue` 二次扫描 `argv`），剩余启动/鉴权硬编码中文迁入 `cli-copy.ts`；
  - 保留各模式既有精确语义：`auth` 收到 `SIGINT`/`SIGTERM` 留 500ms 取消 OAuth 流、`SIGHUP` 即时退出；`about` 早退或信号退出均回收启动中/迟到 `supervisor`。
- 可动文件范围：`src/cli/lifecycle.ts`, `src/cli/patch-builder.ts`, `src/cli/cli-copy.ts`, `src/index.ts`, `tests/cli/lifecycle.test.ts`, `tests/smoke/`
- 依赖：无
- 固有风险：必须保证 `detach()` 同时摘除信号与 fatal 监听器，避免测试多轮调用 `runCli()` 泄漏进程监听器。

- [ ] 实现 `src/cli/lifecycle.ts` 与 `patch-builder.ts` 助手并重构 `src/index.ts`。
- [ ] 编写 `tests/cli/lifecycle.test.ts`，用真实子进程覆盖全部 4 模式（chat / setting / auth / about）× 启动期/运行期 × signal/fatal 矩阵（含 auth 500ms 取消与 SIGHUP 绕过、about 迟到 backend 二次回收），全绿后原子提交。

### Task-2

收口 `supervisor.ts` / `session-lock.ts` 健壮性并完成全量与真实 `dsh` 集成验收（来源：Draft 文件归属、Testing Decisions）

- 验收标准：
  - `src/cli/supervisor.ts` 的 `probeDshVersion(dshBin, { env })` 透传 `SupervisorOptions.env`（探测与 `spawn` 使用同一 `PATH`），消除 `logFd` 在 `catch`/`finally` 的重复关闭；
  - `src/cli/session-lock.ts` 消除 `findLockFileOpeners` + `classifyHolder` 对同一 PID 重复 spawn `ps`；
  - 确认 `update.ts`/`session-lock.ts` 与全 CLI 域英文输出在 `locale: 'en'` 下无产品文案 CJK 残留；
  - 全量验证均通过：`mise run check`（默认 `LANG=C` 隔离 preload）、`DSC_TEST_PRESERVE_LOCALE=1 LANG=zh_CN.UTF-8 pnpm run test:cli`（显式中文 locale 对照）与 `mise run check:integration`（真实 `dsh` smoke + e2e）。
- 可动文件范围：`src/cli/supervisor.ts`, `src/cli/session-lock.ts`, `tests/cli/`, `tests/smoke/`
- 依赖：Task-1
- 固有风险：macOS `ps` 参数与截断防线不得回归（参考 `tests/cli/fail-closed.test.ts`）。

- [ ] 完成 `supervisor.ts` 与 `session-lock.ts` 改造并补单测。
- [ ] 跑通全量静态门禁、单元测试与真实 `dsh` 集成测试后原子提交。

> [!IMPORTANT]
> Milestone-2 闸门：按上方验证主题与基线核验；同 Wave 内所有 Milestone 通过后解锁下游依赖节点。
