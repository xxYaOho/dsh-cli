---
date: 2026-12-30
state: 已对齐
dispatch: ~
---

# Plan C：TUI 巨石拆解、状态机收敛与全量去硬编码双语化

## Problem Statement

`src/tui/`（24 个文件，16,527 行）虽守住了零 `2J`/`3J` AltScreen、DEC 2026 成对与 Kitty Key Release 拦截等不变量，但神文件膨胀与多轮迭代漂移已演变为真实缺陷与高维护成本（`repo 事实`）：

1. **三处神文件与反向依赖**：`src/tui/app.ts`（3,255 行、约 75 个私有字段）混合 7 个领域；`src/tui/setting-app.ts`（2,162 行）耦合 OAuth 登录流、Inline 屏幕容器、自定义服务商向导与 570 行 `renderCurrentScreen()`；`src/tui/about-screen.ts` 导入 `setting-app.ts` 的 `startAccountSignInFlow`，导致主对话 TUI 反向拉入整套设置应用。
2. **运行时状态竞态与异常缺陷**：
   - `app.ts` 三处会话切换重置漂移，`resumeById` 漏检 `cancellingState`、漏清 `followUpQueue` / 卡片 / 工具区 / 焦点；同时缺少统一的会话切换互斥（`sessionSwitching`）与异步代际（epoch）校验，导致并发 `/new`、切会话后迟到的 `/worktree` 列表挂载或 post-`await` 配置写回污染新会话；
   - `app.ts` 的 `Shift+Tab`/`Ctrl+O` 穿透审批卡与浮层；`probeTerminalAppearance` 缺 `disposed` 守卫；
   - `setting-app.ts` 多处持久化写入缺 `try/catch`、`void Promise.resolve(prompt.onSubmit)` 无 `.catch`、`refreshProviders()` 警告被 `signIn.success` 覆盖、`saveCredentialValue` 失败后调用方仍无条件 `stack.pop()` 且缺 `disposed` / 栈顶身份校验；
   - `sidebar.ts` 关闭抽屉后异步 subagent toast 仍启定时器重绘；`overlays.ts` 存在 `ModelSelectorComponent` 硬编码命中行号、`QuestionCard` 非编辑态缺 `Esc` 处理、`EffortSliderComponent` 边界不对称。
3. **碎片化 i18n、全量硬编码中文与运行时内建模式中文**：`quote-copy.ts` 与 `local-shell.ts` 各自重写 `interpolate()`，`overlays.ts` 散落 52 处三元表达式，`app.ts`/`onboarding.ts`/`renderers.ts`/`status-bar.ts`/`about-screen.ts` 存在大量硬编码中文；`/about` 与 `onboarding.ts` 漏传 `locale`；`DshEditor.locale` 存入未读；且 `/mode` 选择器直接渲染后端 `AgentModeEntry` 的中文名称/说明，在英文界面下仍展示中文。
4. **重复布局工具与历史死代码**：padding/join 重复 5 份、`~` 路径缩写重复 3 份、色值散落 `theme.ts` 外、`overlays.ts` 双列表重复、`renderers.ts` 存在 8 个零生产调用方 pre-folding 接口、`process-store.ts` 留有 4 个未用变体、`sidebar.ts` 残留多 Tab 命中框架、`TranscriptContainer.appendLogical()` 每次全量 `rebuild()`、`diff-lines.ts` 双重 diff。

## Solution

基于 `main` 提交 `dda89bf` 在独立 `git worktree` 中推进纯 `src/tui/` 域（与 Plan A 并行零冲突）的结构收敛：先抽离 `account-signin-flow.ts`/`inline-screen-view.ts`/`custom-provider-wizard.ts` 斩断 `about-screen → setting-app` 反向依赖（同时在 `setting-app.ts` 保留向后兼容 re-export 门面避免破坏 `src/index.ts` 与跨目录测试），再收敛共享列表/布局/双语基础层，抽离 `app.ts` 的 4 个会话级控制器并建立带异步代际（epoch）的会话切换、浮层挂载与 post-`await` 写回契约，全面清除 TUI 域硬编码中文（含内建模式英文映射），并经 `scout` 安全清理死代码（`对话` + `全局约束`）。

## User Stories

1. 作为使用英文界面的用户，主对话屏、`/about`、引导屏、`StatusDetailView`/`McpStatusView`、`/mode` 选择器（内建模式）、浮层、侧栏、本地 Shell、补全与状态栏全部以英文自然呈现，无产品文案硬编码中文残留（用户输入、模型名与未知自定义预设保持原文）。
2. 作为在对话中连续或交错执行 `/resume`、`/new`、`/mode`、`/worktree` 的用户，不会出现并发切换交错、旧会话排队消息泄漏进新会话、旧会话迟到的 `/worktree` 浮层覆盖新会话，或在审批卡/浮层打开期间 `Shift+Tab`/`Ctrl+O` 误穿透后台状态。
3. 作为使用 `dsc setting` 修改配置或凭据的用户，保存失败时展示清晰错误提示且停留在当前输入/表单视图不误弹栈；登录成功后若刷新服务商失败，警告不会被成功提示覆盖；提前返回上级时迟到异步回调不会误弹错栈。
4. 作为维护者阅读和修改 TUI 模块时，主对话各子系统归属清晰控制器，公共列表与布局工具只有一份实现。

## Decisions

- **开工基线与兼容门面（保障双轨互斥零破坏）**（`对话` + `repo 事实`）：
  - 本计划的 worktree 从 `main` 提交 `dda89bf` 或之后创建，施工前核验基点包含薄计划打底（含 `tests/setup-state-dir.mjs` 默认隔离 `LANG=C` 与 `DSH_HOME`）。
  - 因 `src/index.ts`、`tests/smoke/entry-auth-unit.test.ts`、`tests/e2e/provider-auth-e2e.test.ts`、`tests/cli/language.test.ts`、`tests/tui/setting-app.test.ts` 当前从 `src/tui/setting-app.ts` 导入多种值与类型，抽离模块后 **`src/tui/setting-app.ts` 显式保留完整兼容 re-export 门面**（包含 `startAccountSignInFlow`、`AccountSignInFlowHandle`、`formatAccountPhaseLabel`、`formatAccountStatusLabel`、`SettingScreenView`、`CustomProviderWizard`、`WizardViewPort`、`TextInputPromptState`、`NoticeKind`、`CustomProviderWizardDraft`、`CustomProviderWizardHooks`），并用专门的 import-stability 单测锁定；同时 `about-screen.ts` 与 `onboarding.ts` 改为直接从 `account-signin-flow.ts` / `inline-screen-view.ts` / `custom-provider-wizard.ts` 导入，彻底斩断主屏 → `setting-app` 反向依赖而不触碰任何 `src/tui/` 之外的文件。
- **异步代际（Epoch）+ 互斥会话切换 / 浮层 / post-`await` 写回契约**（`我方裁量`）：
  - `canSwitchSession()` 同时检查 `runningState || cancellingState || activeShell || sessionSwitching`；
  - `DshTuiApp` 维护单调递增 `sessionEpoch` 与 `overlayRequestSeq`，并遵循以下四点状态转移不变量：
    1. **接受切换时（首次 `await` 之前）立即失效旧代际并返回 `switchEpoch`**：`beginSessionSwitch(): number` 同步置位 `sessionSwitching = true`、递增 `sessionEpoch += 1` 与 `overlayRequestSeq += 1`、关闭当前 `activeOverlay` 并返回 `switchEpoch`，确保切换等待期间旧会话迟到的 `/worktree` 浮层或 `applyModelChoice` 等 RPC 响应直接失效；
    2. **切换进行中禁止发起新的 session-bound 浮层或配置提交**：所有非切换的 session-bound 操作入口与 post-`await` 写回均守卫 `!this.disposed && !this.sessionSwitching && expectedEpoch === this.sessionEpoch`；
    3. **三条切换 RPC 自身的 post-`await` 提交与错误处理必须校验 `switchEpoch`**：`switchAgentMode`、`createFreshSession`、`resumeById` 在 `await` 成功返回后、进入 `catch` 展示错误前均必须校验 `!this.disposed && this.sessionEpoch === switchEpoch`（不套用普通操作的 `!sessionSwitching` 条件），不满足时立即早退（不写 `currentSessionId`/`currentStatus`、不执行 `resetSessionRuntimeState()`、不重建 transcript、不恢复焦点、不请求渲染）；`finally` 仅在 `this.sessionEpoch === switchEpoch` 时复位 `sessionSwitching = false`；切换失败且未 dispose 时保留已递增的 `sessionEpoch`（原会话后续新操作捕获当前 epoch，已作废的切换前陈旧响应不会回流）；
    4. **`dispose()` 终止代际**：同步置位 `disposed = true` 并递增 `sessionEpoch += 1` 与 `overlayRequestSeq += 1`，令在途切换 RPC 的 resolve/reject 均被 `switchEpoch` 守卫拦截。
  - `mountActiveOverlay(expectedEpoch, expectedReqSeq, factory)` 及全部非切换 post-`await` 写回（`applyModelChoice`、`applyEffortChoice`、`applyPermissionChoice`、`runWorktree`、`togglePlanMode`、`compact`、MCP 状态更新）必须校验 `!this.disposed && !this.sessionSwitching && expectedEpoch === this.sessionEpoch`，陈旧响应直接丢弃。
- **确定性 `runSettingsMutation` 失败与导航契约**（`我方裁量`）：
  - `runSettingsMutation<T>(fn)` 返回判别联合 `{ ok: true; value: T } | { ok: false }`，异常时在当前视图渲染可见 `error` notice 并返回 `{ ok: false }`；调用方（包括 `promptCredentialSecret`）仅在 `ok === true && !this.disposed && this.stack.at(-1) === expectedView` 时才执行 `stack.pop()` 或后续导航；
  - `SettingScreenView` 内异步提交回调统一 `.catch` 转为当前视图可见 `error` notice，禁止产生 unhandled rejection。
- **全量去硬编码中文 + 内建模式双语映射**（`对话`）：
  - 只读消费 `src/cli/i18n.ts` 的 `createCopyTranslator`/`interpolateCopy`（不改 `src/cli/i18n.ts`），新建 `src/tui/tui-copy.ts` 覆盖全 TUI 域（主屏 `app.ts`、`renderers.ts`、`status-bar.ts`、`overlays.ts`、`StatusDetailView`/`McpStatusView`、`onboarding.ts`、`about-screen.ts`、`sidebar.ts`、`autocomplete.ts`），让 `quote-copy.ts` 与 `local-shell.ts` 复用 `createCopyTranslator` 删除重复 `interpolate()`；
  - 为真实内建模式全集（`standard`、`chat`、`ptc`、`minimal`）提供按 `locale` 映射的双语显示名与描述，未知上游预设原样回退 `entry.name`/`entry.description`（不将 `planMode` 开关误作模式预设；待 Plan B 落地 `src/protocol/mode-metadata.ts` 后切换复用单一真源）；
  - 修复 `/about` 与 `onboarding.ts` 漏传 `locale`，删除未读的 `DshEditor.locale`。
- **合并共享基建、抽离 4 控制器与 `scout` 安全清死代码**（`我方裁量`）：
  - 新建 `src/tui/layout-utils.ts` 收敛 5 份 padding/join 与 3 份 `~` 路径缩写；色值与 sRGB 亮度统一收回 `theme.ts`；合并 `overlays.ts` 双列表为 `PanelListComponent`；数据驱动 `setting-app.ts` 5 个默认项子屏；
  - 抽离 `SessionScopedController` 接口及 4 个控制器（`QuoteDraftController`、`ImageDraftController`、`SteerTracker`、`LocalShellController`）；
  - 清理 `renderers.ts` 8 个零生产调用方 pre-folding 接口、`process-store.ts` 4 个未用变体、`sidebar.ts` 残余多 Tab 框架前先派 `scout` 全仓核验，只删 `SAFE` 项。

## Constraints

- 严格守住全部 TUI 运行态与视觉不变量（`全局约束` + `repo 事实`）：
  - 主屏 `TuiAltScreen` 启动期与运行期 `clear2J=0, clear3J=0`、DEC 2026 成对闭合；
  - Kitty Key Release 全入口拦截；
  - `src/tui/process-tree-model.ts` 保持纯无样式符号边界；
  - `setting-app.ts` 与 `onboarding.ts` 保持 `TuiMainScreen` Inline 渲染；
  - 抽屉仅保留 `Process` 单页，所有组件 `render(width)` 输出不溢出传入宽度。
- 文件互斥边界（`对话`）：并行施工期间严格限定在 `src/tui/` 与 `tests/tui/`；新增“主屏 TUI 禁导 `setting-app`/`onboarding`”静态边界规则在 Plan C 合入 `main` 时由 Lead 统一追加至 `scripts/check-boundaries.mjs` 并验证红绿。
- **双语负断言口径**：英文断言按域覆盖主屏、`/about`、`onboarding`、`overlays`、`StatusDetailView`/`McpStatusView`、`renderers`、`status-bar`、`sidebar`、`local-shell`、`autocomplete` 与 `/mode`（使用真实形状 `RuntimeInitResult` 数据），仅校验产品 Copy 不含 CJK，不误伤用户输入、审批提问、diff 与未知自定义模型/预设原文。

## Out of Scope

- 不更改 `@earendil-works/pi-tui` 版本或重写 `DshEditor` 私有 API 补丁（保留现有 `Editor.prototype` 契约护栏）。
- 不修改 `src/protocol/types.ts`、`src/cli/`、`src/index.ts`、`src/bridge/`。
- 不改变既有产品交互、快捷键定义或视觉风格（除修复已确认缺陷与补齐英文文案）。

## Testing Decisions

- 全量通过静态检查与 TUI 全部单元测试（含 ANSI 闪烁、过程详单表征测试、抽屉/缩放、设置与引导、引用、关于屏），并在默认 `LANG=C` 与显式 `locale: 'zh'` / `locale: 'en'` 下验证双语全覆盖；Plan C 合入 `main` 时独立执行真实 `dsh` 集成验收（覆盖 OAuth 登录态链路与真实后端会话题切），确保本轨可独立归因回归。
- 新增定向回归覆盖：
  1. `resumeById` 完整清理、并发 `/new` 互斥、陈旧 `/worktree` 与 `applyModelChoice` 分别在**切换 RPC 返回前（`sessionSwitching === true` 窗口）**与**切换 RPC 返回后**到达均被丢弃、切换失败后的恢复操作正常生效，以及 `createSession`/`resumeSession` 在 `dispose()` 后 resolve 与 reject 均不触碰状态、transcript、焦点或渲染调度；
  2. `Shift+Tab`/`Ctrl+O` 模态门禁与 `probeTerminalAppearance` post-dispose 守卫；
  3. `setting-app` 保存失败保留视图与可见报错、返回上级后迟到回调不误弹栈、dispose 后回调安全忽略、`signIn` warning 不被覆盖、兼容门面导出稳定性；
  4. `sidebar` 关闭后忽略迟到异步 toast；全 TUI 域（含真实 `RuntimeInitResult` 内建模式）英文零硬编码中文。

## Draft Plan

### 结构总览

```text
共享基础层（无业务耦合）
  ├── src/tui/theme.ts               (唯一色值/底色/sRGB 亮度 token 源)
  ├── src/tui/layout-utils.ts        (统一 pad/join/formatHomePath 工具)
  ├── src/tui/tui-copy.ts            (基于 createCopyTranslator 的全 TUI 双语表 + 内建模式双语映射)
  ├── src/tui/account-signin-flow.ts (独立 OAuth 登录流，供 about-screen / setting-app / onboarding 共用)
  └── src/tui/inline-screen-view.ts  (Inline 设置/引导共用视图容器，含异步提交 .catch 转可见错误)

独立 Inline 应用层（不反向被主屏导入；setting-app.ts 保留既有外部导出兼容门面）
  ├── src/tui/custom-provider-wizard.ts
  ├── src/tui/setting-app.ts         (数据驱动设置屏 + 判别返回 runSettingsMutation + 兼容 re-export)
  └── src/tui/onboarding.ts          (透传 locale，复用抽出模块与 tui-copy)

主屏 AltScreen 对话层
  ├── src/tui/overlays.ts            (统一 PanelListComponent + 内建模式双语展示 + 修复滑块/命中/Esc)
  ├── src/tui/controllers/
  │     ├── session-controller.ts    (SessionScopedController 公共接口)
  │     ├── quote-controller.ts      (内联引用草稿、历史绑定、临时提示)
  │     ├── image-controller.ts      (图片占位与粘贴目录)
  │     ├── steer-tracker.ts         (运行中插话状态机)
  │     └── local-shell-controller.ts (本地 ! shell 队列/上下文/查看器)
  └── src/tui/app.ts                 (精简主协调器：sessionEpoch + canSwitchSession + resetSessionRuntimeState + mountActiveOverlay)
```

本计划为前端/TUI 独立轨，基于 `dda89bf` 在独立 `git worktree` 中与 Plan A 并行推进，合回 `main` 后再统一追加主屏边界门禁并进入 Plan B。

### 关键契约

以下为**原型契约，非实现代码**：

```ts
// 原型契约，非实现代码：src/tui/controllers/session-controller.ts
export interface SessionScopedController {
  resetForSession(): void
  dispose?(): void
}

// 原型契约，非实现代码：src/tui/setting-app.ts
export type MutationOutcome<T> = { ok: true; value: T } | { ok: false }
// 兼容门面导出（锁死，不破坏 src/index.ts 与跨目录/既有单测）：
// export { startAccountSignInFlow, type AccountSignInFlowHandle } from './account-signin-flow.js'
// export { formatAccountPhaseLabel, formatAccountStatusLabel } from '../cli/i18n.js'
// export { SettingScreenView, type TextInputPromptState, type NoticeKind } from './inline-screen-view.js'
// export { CustomProviderWizard, type WizardViewPort, type CustomProviderWizardDraft, type CustomProviderWizardHooks } from './custom-provider-wizard.js'

// 原型契约，非实现代码：src/tui/app.ts 内部状态转移不变量
// canSwitchSession(): !runningState && !cancellingState && !activeShell && !sessionSwitching
// beginSessionSwitch(): number — 同步置 sessionSwitching = true、sessionEpoch += 1、overlayRequestSeq += 1、关闭 activeOverlay，并返回 switchEpoch（位于首个 await 之前）
// switch commit/catch guard: !disposed && sessionEpoch === switchEpoch（专用于 switchAgentMode / createFreshSession / resumeById 自身完成与错误路径；finally 在 sessionEpoch === switchEpoch 时清除 sessionSwitching）
// mountActiveOverlay(expectedEpoch, expectedReqSeq, factory):
//   仅在 !disposed && !aboutActive && !sessionSwitching && expectedEpoch === sessionEpoch && expectedReqSeq === overlayRequestSeq 时关闭旧 overlay 并挂载
```

- `layout-utils.ts` 提供 `padVisibleRight`、`padFullLine`、`joinLeftRight`、`formatHomePath` 供全 TUI 域复用。
- `overlays.ts` 提供参数化 `PanelListComponent` 合并原双列表，并消除 `ModelSelectorComponent` 硬编码行号偏移。
- `TranscriptContainer.appendLogical()` 改为增量追加分隔符与块（`O(1)`），并保持 `removeAssistantMarkdown()` 在 `turn.stream-reset` 下行为完全等价。

### 文件归属

- **新增**：
  - `src/tui/layout-utils.ts`
  - `src/tui/tui-copy.ts`
  - `src/tui/account-signin-flow.ts`
  - `src/tui/inline-screen-view.ts`
  - `src/tui/custom-provider-wizard.ts`
  - `src/tui/controllers/session-controller.ts`
  - `src/tui/controllers/quote-controller.ts`
  - `src/tui/controllers/image-controller.ts`
  - `src/tui/controllers/steer-tracker.ts`
  - `src/tui/controllers/local-shell-controller.ts`
- **修改**：
  - `src/tui/theme.ts`、`src/tui/about-screen.ts`、`src/tui/setting-app.ts`、`src/tui/onboarding.ts`、`src/tui/overlays.ts`、`src/tui/renderers.ts`、`src/tui/sidebar.ts`、`src/tui/status-bar.ts`、`src/tui/banner.ts`、`src/tui/diff-lines.ts`、`src/tui/quote-copy.ts`、`src/tui/local-shell.ts`、`src/tui/autocomplete.ts`、`src/tui/process-store.ts`、`src/tui/process-tree-model.ts`、`src/tui/app.ts`。
  - `tests/tui/` 相关既有单测与新增回归/双语/导出稳定性测试。
  - *(合入 `main` 后收尾单步)*：`scripts/check-boundaries.mjs` 与 `tests/protocol/boundaries.test.ts` 追加主屏 TUI 禁导 `setting-app`/`onboarding` 门禁。

### 风险与未决

1. **待盘点 — 既有 TUI 单测中在默认 `LANG=C` 下写死断言中文文案的用例**：清除硬编码中文后，这些用例须显式传入 `locale: 'zh'` 或按 `locale` 断言，同时补充 `locale: 'en'` 对偶用例。
2. **待 `scout` 核验 — pre-folding 遗留接口与旧 `ProcessBlock` 变体的测试边界**：删除前由 `scout` 逐一核对引用，仅清理确认无有效回归价值的遗留夹具。
3. **待实测确认 — `TranscriptContainer.appendLogical()` 增量追加与 `turn.stream-reset` 分隔符重建的一致性**：必须 100% 通过流式重试与零 `2J`/`3J` 闪烁回归测试。

### 里程碑方向

- **M1（共享基建、双语表与设置/关于/引导解耦）**：落地 `layout-utils.ts`、`tui-copy.ts`、`account-signin-flow.ts`、`inline-screen-view.ts`、`custom-provider-wizard.ts`，重构 `about-screen.ts`、`setting-app.ts`（保留兼容门面 + `MutationOutcome`）、`onboarding.ts`、`theme.ts`、`diff-lines.ts`，通过导出稳定性与 `setting-app` 故障/竞态回归。
- **M2（浮层/渲染器/侧栏收敛与安全清死代码）**：重构 `overlays.ts`、`renderers.ts`、`sidebar.ts`、`status-bar.ts`、`banner.ts`、`quote-copy.ts`、`local-shell.ts`、`autocomplete.ts`、`process-store.ts`、`process-tree-model.ts`（删死代码前先过 `scout`）。
- **M3（`app.ts` 控制器抽离、异步代际与全 TUI 域双语验收）**：抽离 4 个控制器，落地 `sessionEpoch` + `canSwitchSession` + `mountActiveOverlay` + post-`await` 写回校验，通过全套 TUI 单测、ANSI 零闪烁与全域双语回归。

## Implement Plan

- **推进拓扑**：`Wave 1 (Milestone-1) → Wave 2 (Milestone-2) → Wave 3 (Milestone-3)`（串行：M2 消费 M1 落地的 `layout-utils.ts`/`tui-copy.ts`/`theme.ts`；M3 拆解 `app.ts` 消费 M1/M2 收口后的渲染器、浮层、侧栏与双语表）。
- **验证主题地图**：
  - `Milestone-1`：共享基础层（`layout-utils`、`tui-copy`、`theme`）落地、斩断 `about-screen → setting-app` 反向依赖、保持 `setting-app.ts` 完整兼容门面、`setting-app`/`onboarding`/`diff-lines` 缺陷修复与双语化。
  - `Milestone-2`：合并 `overlays.ts` 双列表与修复命中/滑块/Esc、`renderers.ts` 增量 `appendLogical()`、`sidebar.ts` 迟到 toast 守卫、各组件去硬编码中文，以及经 `scout` 全仓核验后的 pre-folding / 多 Tab 死代码清理。
  - `Milestone-3`：`app.ts` 抽离 4 个 `SessionScopedController`、`beginSessionSwitch()` 前置 `switchEpoch` + `sessionEpoch` 代际闭环、模态快捷键与 post-dispose 守卫、全 TUI 域（含真实形状 `RuntimeInitResult` 内建模式全集）英文零硬编码中文验收。
- **验证与机械门禁约定**：
  - 每个 Milestone 收口必跑：`git diff --check && pnpm run check:static && pnpm run test:tui`（默认 `LANG=C` 隔离 preload，并覆盖显式 `locale: 'zh'`/`'en'`）。
  - 禁止修改 `src/cli/`、`src/index.ts`、`src/protocol/`、`src/bridge/` 与 `scripts/check-boundaries.mjs`（保证与 Plan A 双轨 worktree 零冲突；Plan C 合入 `main` 时由 Lead 独立跑 `mise run check:integration` 并追加主屏 TUI 边界门禁）。
  - 严格守住零 `2J`/`3J` AltScreen、DEC 2026 成对、Kitty Key Release 拦截、`process-tree-model.ts` 纯无样式边界与 `render(width)` 不溢出红线。
- **提交纪律**：每个 Milestone 内按自验证逻辑单元做本地原子提交，不 push、不改写历史。

## Milestone-1

共享基建、双语表与设置/关于/引导解耦

- 验证主题：落地 `layout-utils.ts`、`tui-copy.ts`、`account-signin-flow.ts`、`inline-screen-view.ts`、`custom-provider-wizard.ts`，斩断 `about-screen → setting-app` 反向依赖同时锁死 `setting-app.ts` 全部既有公开导出兼容门面；修复 `setting-app.ts` 持久化异常/warning 覆盖/post-await 栈竞争与 `onboarding.ts`/`about-screen.ts` locale 丢失及硬编码中文。
- 核验基线：运行 `git diff --check && pnpm run check:static && pnpm run test:tui`；退出码 0、零失败；新增导出稳定性、setting 故障/竞态与 `about`/`setting`/`onboarding` 双语回归全绿。
- 依赖：无
- 可动文件范围：`src/tui/layout-utils.ts`, `src/tui/tui-copy.ts`, `src/tui/account-signin-flow.ts`, `src/tui/inline-screen-view.ts`, `src/tui/custom-provider-wizard.ts`, `src/tui/theme.ts`, `src/tui/about-screen.ts`, `src/tui/setting-app.ts`, `src/tui/onboarding.ts`, `src/tui/diff-lines.ts`, `tests/tui/`
- 来源：User Stories 1/3、Decisions（兼容门面、MutationOutcome、去硬编码中文）、Draft M1

### Task-1

落地 `layout-utils.ts`、`tui-copy.ts`（含真实内建模式全集）与 `theme.ts`/`diff-lines.ts` 收敛（来源：Story 1、Draft 结构总览）

- 验收标准：
  - `src/tui/layout-utils.ts` 提供 `padVisibleRight`、`padFullLine`、`joinLeftRight`、`formatHomePath`；
  - `src/tui/tui-copy.ts` 只读复用 `src/cli/i18n.ts` 的 `createCopyTranslator`/`interpolateCopy`，涵盖全 TUI 域双语表及真实内建模式全集（`standard`、`chat`、`ptc`、`minimal`）的 `resolveBuiltinModeDisplay(mode, locale)`（未知上游预设原样回退 `mode.name`/`mode.description`）；
  - `src/tui/theme.ts` 统一收纳散落 hex token 与 sRGB 亮度函数；`src/tui/diff-lines.ts` 消除 `formatFullDiffLines()` 内重复调用两次 `computeLineChanges()`。
- 可动文件范围：`src/tui/layout-utils.ts`, `src/tui/tui-copy.ts`, `src/tui/theme.ts`, `src/tui/diff-lines.ts`, `tests/tui/`
- 依赖：无
- 固有风险：严禁修改 `src/cli/i18n.ts`（保持与 Plan A 文件互斥）；保留所有 ANSI 截断与可见宽度边界不变量。

- [ ] 实现基础工具与双语表，补齐 `layout-utils` 与内建模式双语单元测试，通过后原子提交。

### Task-2

抽离 `setting-app.ts` 三个子模块、斩断 `about-screen` 反向依赖并修复 `setting-app`/`onboarding` 缺陷（来源：Story 1/3、Decisions 兼容门面与 `MutationOutcome`）

- 验收标准：
  - 抽出 `account-signin-flow.ts`、`inline-screen-view.ts`（异步 `onSubmit` 加 `.catch` 转当前视图可见 error notice，零 unhandled rejection）、`custom-provider-wizard.ts`；
  - `src/tui/setting-app.ts` 保留完整兼容 re-export 门面（`startAccountSignInFlow`、`AccountSignInFlowHandle`、`formatAccountPhaseLabel`、`formatAccountStatusLabel`、`SettingScreenView`、`CustomProviderWizard`、`WizardViewPort`、`TextInputPromptState`、`NoticeKind`、`CustomProviderWizardDraft`、`CustomProviderWizardHooks`）并加 import-stability 测试锁定；数据驱动 5 个默认项子屏；所有持久化写入经返回 `MutationOutcome<T>` 的 `runSettingsMutation()`，失败时停留在当前视图并显示可见错误，post-`await` 导航仅在 `ok && !disposed && stack.at(-1) === expectedView` 时执行；`beginDeepSeekSignIn` 中 `refreshProviders()` 失败警告不被 `signIn.success` 覆盖；
  - `src/tui/about-screen.ts` 改从 `account-signin-flow.ts` 导入（零 `setting-app.ts` 引用），使用 `theme.ts` 统一亮度函数与 `tui-copy.ts`；
  - `src/tui/onboarding.ts` 复用抽出模块并向 `SettingScreenView`/`CustomProviderWizard` 正确透传 `locale`，清除全部硬编码中文。
- 可动文件范围：`src/tui/account-signin-flow.ts`, `src/tui/inline-screen-view.ts`, `src/tui/custom-provider-wizard.ts`, `src/tui/about-screen.ts`, `src/tui/setting-app.ts`, `src/tui/onboarding.ts`, `src/tui/tui-copy.ts`, `tests/tui/`
- 依赖：Task-1
- 固有风险：保持 `setting-app`/`onboarding` 零 `2J`/`3J` Inline 渲染与 `setting-app.ts` 外部导出零破坏（不触碰 `src/index.ts` 及跨目录测试）。

- [ ] 抽离三模块、重构 `about-screen.ts`/`setting-app.ts`/`onboarding.ts` 并补齐导出稳定性、失败保留视图、返回后迟到不弹栈、dispose 后忽略、warning 保留及双语断言测试。
- [ ] 运行 `git diff --check && pnpm run check:static && pnpm run test:tui` 全绿后原子提交。

> [!IMPORTANT]
> Milestone-1 闸门：按上方验证主题与基线核验；同 Wave 内所有 Milestone 通过后解锁下游依赖节点。

## Milestone-2

浮层/渲染器/侧栏收敛、双语化与安全清理死代码

- 验证主题：合并 `overlays.ts` 双列表与修复 3 处组件缺陷；`renderers.ts` 改为 `O(1)` 增量 `appendLogical()` 并保持流式重置不变量；`sidebar.ts` 守卫关闭后迟到异步 toast；全组件接入 `layout-utils`/`tui-copy`/`theme` 清除硬编码中文；经 `scout` 全仓核验后只清理 `SAFE` 死代码。
- 核验基线：运行 `git diff --check && pnpm run check:static && pnpm run test:tui`；退出码 0、零失败；`ansi-flicker`、`stream-attempt-reset`、`process-inspector-characterization`、`sidebar-process`、`overlay-bounds` 全部通过且相关域英文渲染零硬编码中文。
- 依赖：Milestone-1
- 可动文件范围：`src/tui/overlays.ts`, `src/tui/renderers.ts`, `src/tui/sidebar.ts`, `src/tui/status-bar.ts`, `src/tui/banner.ts`, `src/tui/quote-copy.ts`, `src/tui/local-shell.ts`, `src/tui/autocomplete.ts`, `src/tui/process-store.ts`, `src/tui/process-tree-model.ts`, `src/tui/tui-copy.ts`, `tests/tui/`
- 来源：User Story 1/4、Draft M2

### Task-1

收敛 `overlays.ts`、`quote-copy.ts`、`local-shell.ts`、`status-bar.ts`、`banner.ts`、`autocomplete.ts`（来源：Story 1/4、Draft 文件归属）

- 验收标准：
  - `overlays.ts` 合并 `KimiStackedListComponent` 与 `KimiCompactListComponent` 为参数化 `PanelListComponent`，消除 52 处内联 locale 三元改用 `tui-copy.ts`（含 `StatusDetailView`/`McpStatusView` 与 `/mode` 选择器接入内建模式双语映射），修复 `EffortSliderComponent` 左右边界对称、`ModelSelectorComponent` 动态计算 `tabRowLineIndex`（不再硬编码 `4 + body.length`）与 `QuestionCard` 非编辑态 `Esc` 处理；
  - `quote-copy.ts` 与 `local-shell.ts` 改用 `src/cli/i18n.ts` 的 `createCopyTranslator`，删除手写 `interpolate()`；
  - `status-bar.ts`、`banner.ts`、`autocomplete.ts` 接入 `layout-utils.ts`/`theme.ts`/`tui-copy.ts`，删除未读的 `DshEditor.locale` 与重复 `padVisibleRight`/`formatHomePath`，保持 `Editor.prototype` 契约护栏全绿。
- 可动文件范围：`src/tui/overlays.ts`, `src/tui/quote-copy.ts`, `src/tui/local-shell.ts`, `src/tui/status-bar.ts`, `src/tui/banner.ts`, `src/tui/autocomplete.ts`, `src/tui/tui-copy.ts`, `tests/tui/`
- 依赖：无
- 固有风险：不得破坏 `DshEditor` 渲染行数上限与窄终端 `truncateToWidth` 约束。

- [ ] 完成上述 6 个模块收敛与双语化，补齐 `/mode`（真实形状 `RuntimeInitResult`）、`StatusDetailView`/`McpStatusView`、`QuestionCard` Esc、`ModelSelector` 命中行号及英文无硬编码中文单测，验证全绿后原子提交。

### Task-2

优化 `renderers.ts`/`sidebar.ts`/`process-store.ts`/`process-tree-model.ts` 并经 `scout` 安全清理死代码（来源：Story 1/4、Risks #2/#3）

- 验收标准：
  - 删除 `renderers.ts` 8 个零生产调用方 pre-folding 接口、`process-store.ts` 4 个未用 `ProcessBlock` 变体、`sidebar.ts` 残余多 Tab 命中框架前，必须以独立只读 `scout` 审计产出的逐符号 `SAFE` 判定清单为硬前置（严禁跳过或自行替代 `scout` 核验），**仅删除 `SAFE` 项**并同步更新仅锁死已废弃内部方法的遗留夹具；未获独立 `scout` `SAFE` 清单前禁止删除，需报 `STATUS: BLOCKED` 索取；
  - `renderers.ts`：`TranscriptContainer.appendLogical()` 改为增量维护块与分隔符（`O(1)`，不每次全量 `rebuild()`），合并 `UserMessageBlock` 重复的 `pushWrapped` 闭包，全部硬编码中文迁入 `tui-copy.ts`，且 `removeAssistantMarkdown()` 在 `turn.stream-reset` 下零回归；
  - `sidebar.ts`：异步 `onSubagentPrompt`/`onSubagentInterrupt` `.then` 回调检查 `if (!this.active) return` 避免抽屉关闭后启定时器重绘，接入 `layout-utils.ts`/`tui-copy.ts`；
  - `process-tree-model.ts` 保持纯无样式符号边界，消除与 `process-store.ts` 重复的 `SUBAGENT_STATUS_LABELS`/`subagentStatusLabel`。
- 可动文件范围：`src/tui/renderers.ts`, `src/tui/sidebar.ts`, `src/tui/process-store.ts`, `src/tui/process-tree-model.ts`, `src/tui/tui-copy.ts`, `tests/tui/`
- 依赖：Task-1
- 固有风险：严格守住 `tests/tui/process-inspector-characterization.test.ts` 与 `tests/tui/stream-attempt-reset.test.ts`、`tests/tui/ansi-flicker.test.ts` 契约，不得削弱有效回归覆盖。

- [ ] 确认已取得独立只读 `scout` 返回的逐符号 `SAFE` 清单，仅删除清单中标为 `SAFE` 的死代码。
- [ ] 完成 `renderers.ts`/`sidebar.ts`/`process-store.ts`/`process-tree-model.ts` 改造与测试，运行 `git diff --check && pnpm run check:static && pnpm run test:tui` 全绿后原子提交。

> [!IMPORTANT]
> Milestone-2 闸门：按上方验证主题与基线核验；同 Wave 内所有 Milestone 通过后解锁下游依赖节点。

## Milestone-3

`app.ts` 状态机抽离、异步代际闭环与全 TUI 域双语验收

- 验证主题：从 `app.ts` 抽离 4 个 `SessionScopedController`；落地 `canSwitchSession()` + `beginSessionSwitch(): number` + `switchEpoch`/`sessionEpoch`/`overlayRequestSeq` 完整代际守卫；修复 `Shift+Tab`/`Ctrl+O` 模态穿透与 `probeTerminalAppearance` post-dispose 守卫；彻底清除 `app.ts` 硬编码中文并完成全 TUI 域双语与零闪烁回归验收。
- 核验基线：运行 `git diff --check && pnpm run check:static && pnpm run test:tui`（及 `DSC_TEST_PRESERVE_LOCALE=1 LANG=zh_CN.UTF-8 pnpm run test:tui` 对照检查双语契约）；退出码 0、零失败。
- 依赖：Milestone-2
- 可动文件范围：`src/tui/controllers/session-controller.ts`, `src/tui/controllers/quote-controller.ts`, `src/tui/controllers/image-controller.ts`, `src/tui/controllers/steer-tracker.ts`, `src/tui/controllers/local-shell-controller.ts`, `src/tui/app.ts`, `src/tui/tui-copy.ts`, `tests/tui/`
- 来源：User Stories 1/2/4、Decisions（异步代际契约、控制器抽离）、Draft M3

### Task-1

抽离 `SessionScopedController` 与 4 个领域控制器（来源：Story 4、Draft 结构总览）

- 验收标准：
  - 新增 `src/tui/controllers/session-controller.ts`（`SessionScopedController` 接口）及 `quote-controller.ts`、`image-controller.ts`、`steer-tracker.ts`、`local-shell-controller.ts`；
  - `src/tui/app.ts` 委托 4 个控制器并通过统一 `resetSessionRuntimeState()` 调用全部控制器的 `resetForSession()`，彻底消除三处会话切换重置代码复制。
- 可动文件范围：`src/tui/controllers/session-controller.ts`, `src/tui/controllers/quote-controller.ts`, `src/tui/controllers/image-controller.ts`, `src/tui/controllers/steer-tracker.ts`, `src/tui/controllers/local-shell-controller.ts`, `src/tui/app.ts`, `tests/tui/`
- 依赖：无
- 固有风险：保持 `inline-quotes.test.ts`、`image-placeholders.test.ts`、`bang-shell.test.ts`、`turn-settle-queue.test.ts` 与 steer 生命周期 100% 行为等价。

- [ ] 抽离 4 个控制器并接入 `app.ts`，运行 `pnpm run check:static && pnpm run test:tui` 全绿后原子提交。

### Task-2

落地异步代际契约、模态/post-dispose 守卫与全 TUI 域双语验收（来源：Story 1/2、Decisions 异步代际与去硬编码）

- 验收标准：
  - `canSwitchSession()` 检查 `runningState || cancellingState || activeShell || sessionSwitching`；
  - `beginSessionSwitch(): number` 在首个 `await` 之前同步置 `sessionSwitching = true`、递增 `sessionEpoch += 1` 与 `overlayRequestSeq += 1`、关闭 `activeOverlay` 并返回 `switchEpoch`；
  - `switchAgentMode`、`createFreshSession`、`resumeById` 的成功写回与 `catch` 展示前校验 `!this.disposed && this.sessionEpoch === switchEpoch`，`finally` 仅在 `this.sessionEpoch === switchEpoch` 时清 `sessionSwitching = false`；`dispose()` 置位 `disposed = true` 并递增 `sessionEpoch`/`overlayRequestSeq`；
  - `mountActiveOverlay(expectedEpoch, expectedReqSeq, factory)` 及全部非切换 post-`await` 写回（`applyModelChoice`、`applyEffortChoice`、`applyPermissionChoice`、`runWorktree`、`togglePlanMode`、`compact`、MCP 状态）校验 `!this.disposed && !this.sessionSwitching && expectedEpoch === this.sessionEpoch`；
  - `Shift+Tab` 与 `Ctrl+O` 增加非模态守卫（`!activeOverlay && !shellViewer && !drawerActive && !hasActiveCard()`）；`probeTerminalAppearance` 回调守卫 `if (this.disposed) return`；`/about` 传入 `this.locale` 而非 `this.options.locale`；`app.ts` 全部硬编码中文迁入 `tui-copy.ts`；
  - 新增并跑通全部定向回归：
    1. `resumeById` 清理 `followUpQueue`/卡片/工具区/焦点 + 并发 `/new` 互斥；
    2. 陈旧 `/worktree` 与 `applyModelChoice` 分别在**切换 RPC 返回前**与**返回后**到达均被丢弃 + 切换失败恢复；
    3. `createSession`/`resumeSession` 在 `dispose()` 后 resolve 与 reject 均零状态触碰/零渲染；
    4. `Shift+Tab`/`Ctrl+O` 模态门禁 + `probeTerminalAppearance` post-dispose 守卫；
    5. 全 TUI 域（主屏、`/about`、`onboarding`、`overlays`、`StatusDetailView`/`McpStatusView`、`renderers`、`status-bar`、`sidebar`、`local-shell`、`autocomplete`、真实形状 `RuntimeInitResult` `/mode`）英文零产品文案 CJK 断言（同步将既有在 `LANG=C` 下写死断言中文的单测明确标注 `locale: 'zh'` 并补英文对偶覆盖）。
- 可动文件范围：`src/tui/app.ts`, `src/tui/tui-copy.ts`, `tests/tui/`
- 依赖：Task-1
- 固有风险：严禁削弱任何既有行为断言；所有 ANSI 零闪烁（`clear2J=0, clear3J=0`、DEC 2026 成对）指标必须保持零退化。

- [ ] 落地状态转移与守卫、清除 `app.ts` 全部硬编码中文、编写全套回归与双语测试。
- [ ] 运行 `git diff --check && pnpm run check:static && pnpm run test:tui` 全绿后原子提交。

> [!IMPORTANT]
> Milestone-3 闸门：按上方验证主题与基线核验；同 Wave 内所有 Milestone 通过后解锁下游依赖节点。
