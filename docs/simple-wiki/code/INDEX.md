# Code Wiki INDEX

- 验证快照：revision `feature/provider`（working-tree: clean）
- 更新日期：2026-12-24
- 覆盖范围：`bin/`, `src/`, `scripts/`（排除：`dist/`, `node_modules/`, `.tmp/`）

## protocol

### protocol-contract-and-transport

- **覆盖路径**：`src/protocol/types.ts`, `src/protocol/ndjson.ts`, `src/protocol/socket-engine.ts`, `src/protocol/mock-engine.ts`, `src/protocol/locale.ts`, `tests/protocol/`
- **F（职责）**：定义前后端共享强类型 RPC 契约、事件流与错误码（`ProtocolError`），提供 `0600` Unix Domain Socket NDJSON 帧收发、客户端引擎、无头 `MockEngine` 及终端 locale 检测；零 `@deepseek-ai/*` 依赖。
- **R（关系）**：被 `src/cli/`、`src/tui/`、`src/bridge/` 共同依赖；边界由 `scripts/check-boundaries.mjs` 与 `tests/protocol/boundaries.test.ts` 机械守护。
- **A（动作与入口）**：`NdjsonSocketServer`、`createSocketClientEngine`、`MockEngine`、`detectTerminalLocale`。
- **S（约束与状态）**：Socket 目录 `0700`、socket 文件 `0600` 且控制短路径防 macOS `sun_path` 截断；断连与非断连 RPC 错误须按错误码区分。

## cli

### cli-entry-and-settings

- **覆盖路径**：`bin/dst.js`, `src/index.ts`, `src/cli/args.ts`, `src/cli/settings-store.ts`, `src/cli/browser-open.ts`, `tests/cli/args.test.ts`, `tests/cli/browser-open.test.ts`
- **F（职责）**：CLI 主入口、参数解析与五级优先级裁决、统一 `settings.json` / legacy prefs 读写、`dst login`/`dst logout`/`dst setting` 子命令分流、默认上一次 Provider 记忆与确定性回退、首次无可用 Provider 引导编排及跨平台无 shell 浏览器拉起；不直接渲染对话 TUI。
- **R（关系）**：编排 `mcp-compiler`、`supervisor`、`DshTuiApp`、`DshSettingApp` 与 `DshOnboardingApp`；版本号仅从 `package.json` 动态读取。
- **A（动作与入口）**：`runCli()`、`parseCliArgs()`、`readCliVersion()`、`loadUserSettings()`、`saveUserSettings()`、`upsertUserProvider()`、`removeUserProvider()`、`deriveProviderApiKeyEnv()`、`openUrlInBrowser()`。
- **S（约束与状态）**：参数校验、MCP 编译、后端握手与会话建立全部成功后才进入 TTY raw mode；`ephemeral` 单次覆写禁止回写用户配置。

### cli-mcp-and-supervisor

- **覆盖路径**：`src/cli/mcp-compiler.ts`, `src/cli/patch-builder.ts`, `src/cli/profile-bootstrap.ts`, `src/cli/supervisor.ts`, `tests/cli/mcp-compiler.test.ts`, `tests/cli/patch-builder.test.ts`, `tests/cli/supervisor.test.ts`
- **F（职责）**：跨 `--cwd` 多层项目 MCP 发现与 `${credential:VAR}` 零明文编译、私有 `dsh-cli` profile / runtime patch 生成，以及 POSIX 进程组托管 `dsh` 子进程。
- **R（关系）**：通过 `src/protocol/socket-engine.ts` 与 `src/bridge/` 建立 Unix Socket 握手；由 `tests/smoke/` 与 `tests/e2e/` 验证真实进程组回收。
- **A（动作与入口）**：`compileProjectMcp()`、`buildRuntimePatch()`、`ensureBaseProfile()`、`DshSupervisor`。
- **S（约束与状态）**：永不修改 `~/.dsh/cordis.patch.yml`、`~/.dsh/.credentials.yaml` 或其他 profile；退出与后端崩溃时向 `-pgid` 统一回收孙进程并清理临时目录。

## bridge

### bridge-cordis-anticorruption

- **覆盖路径**：`src/bridge/index.ts`, `src/bridge/session-adapter.ts`, `src/bridge/control-adapter.ts`, `src/bridge/dsh-types.ts`, `tests/bridge/history-steps.test.ts`, `tests/bridge/control-adapter.test.ts`, `tests/smoke/bridge-smoke.test.ts`
- **F（职责）**：唯一允许引用 `@deepseek-ai/*` 的防腐层 Cordis 插件，隔离 DSH 内部服务（sessions、approval、userQuestions、llm、deepseekAccount、webServer、skills、credentials、MCP），对外暴露 NDJSON RPC（含 `account.*` OAuth PKCE 适配与 `logoutGraceMs` 宽限、`provider.discoverModels`、`runtime.refreshProviders` 并行共享超时）；`foldHistory()` 保留 `tool/call` 入参与事件交替顺序（`steps`），`normalizeLocalizedText()` 归一化审批多语言 `displayReason`。
- **R（关系）**：仅依赖 `src/protocol/` 契约与 DSH 运行时服务；严禁被 `src/cli/`、`src/tui/`、`src/protocol/` 或 `bin/` 直接导入。
- **A（动作与入口）**：Cordis 插件 `dsh-cli-bridge`（`Config` / `inject`）、`createSessionAdapter()`、`createControlAdapter()`。
- **S（约束与状态）**：所有内部异常与断连须转换为强类型 `ProtocolError`；禁止在 `package.json` 声明 `@deepseek-ai/*` 依赖。

## tui

### tui-inline-app-and-chrome

- **覆盖路径**：`src/tui/app.ts`, `src/tui/renderers.ts`, `src/tui/diff-lines.ts`, `src/tui/activity-wave.ts`, `src/tui/process-store.ts`, `src/tui/process-inspector.ts`, `src/tui/autocomplete.ts`, `src/tui/overlays.ts`, `src/tui/status-bar.ts`, `src/tui/banner.ts`, `src/tui/input-parser.ts`, `src/tui/theme.ts`, `tests/tui/ansi-flicker.test.ts`, `tests/tui/activity-wave.test.ts`, `tests/tui/process-store.test.ts`, `tests/tui/process-inspector.test.ts`, `tests/tui/autocomplete.test.ts`, `tests/tui/input-parser.test.ts`, `tests/tui/renderers.test.ts`
- **F（职责）**：基于 `@earendil-works/pi-tui` `TuiMainScreen` 的 Inline 对话前端，负责 Codex 风格排版（1 行阶段汇总、过程区零空行、用户底色带、助手 `• ` 挂缩进）、`B1 Gentle Surf` 连续相位 3 色 4 韵律拍岸浪花与 3s 滞回单行活动栏、2 行自适应底栏（动态 `ctrl+t 展开过程` 与 `context`/`ctx` 10 格进度条）、`Ctrl+T` Alternate Screen 过程详单工作台（`ProcessInspectorController`）、Kitty Key Release 全入口拦截、可变带预算、补全、浮层与不可变 Banner。
- **R（关系）**：通过 `ClientEngine` 消费后端事件，集成 `TurnProcessStore`、`ProcessInspectorController`（`Ctrl+T`）与 `quote-store` / `quote-review`（`Ctrl+L`，互斥双副屏）。
- **A（动作与入口）**：`DshTuiApp`、`DshEditor`、`TranscriptContainer`、`LiveActivityBar`、`TurnProcessStore`、`ProcessInspectorController`、`renderBeachSurfWave()`、`computeMutableBandBudget()`、`StatusBar`。
- **S（约束与状态）**：固定尺寸主屏严格维持 `clear2J=0, clear3J=0`（由 `ansi-flicker.test.ts` 回归锁定，含副屏期间冻结活动块与 `deferredMainOps` 队列防清屏）；底部 2 行状态栏在 `rows <= 9` 或卡片态自动降级为 1 行守住 `rows - 1` 预算。

### tui-quote-review

- **覆盖路径**：`src/tui/quote-store.ts`, `src/tui/quote-review.ts`, `tests/tui/quote.test.ts`
- **F（职责）**：引用草稿篮状态管理、标准 Markdown blockquote 组装，以及 Alternate Screen 响应式分栏批注工作台（左右/上下自适应、SGR 鼠标拖选与滚轮、键盘行选、双向锚点联动、防误碰二次确认清理）。
- **R（关系）**：挂载于 `DshTuiApp`（`Ctrl+L` / Kitty `Cmd+L` 进出）与 `DshEditor` 顶边 `Quote` 徽标；依赖 `Terminal` 接口以支持 `MemoryTerminal` 无头测试。
- **A（动作与入口）**：`QuoteStore`、`assembleQuotesMarkdown()`、`QuoteReviewController`、`isQuoteTriggerKey()`。
- **S（约束与状态）**：DEC 2026 同步更新必须成对闭合 `\x1b[?2026h`/`\x1b[?2026l`；激活期间主屏后台渲染必须静音；退出/dispose 必须完整关闭鼠标追踪、显示光标并退回主屏。

### tui-setting-app

- **覆盖路径**：`src/tui/setting-app.ts`, `src/tui/onboarding.ts`, `tests/tui/setting-app.test.ts`, `tests/tui/onboarding.test.ts`
- **F（职责）**：独立 `dst setting` Inline 配置管理 TUI（DeepSeek OAuth 账号 + 自定义 4 协议服务商二元管理、自动派生 `apiKeyEnv`、模型自动发现与降级手填、提交期原子写凭据）与首次启动无可用 Provider 的 Inline 引导工作流（`DshOnboardingApp`）。
- **R（关系）**：由 `src/index.ts` 在 `dst setting` 与首次启动引导下启动，读写复用 `src/cli/settings-store.ts`、`src/cli/browser-open.ts` 与 `src/protocol/locale.ts`。
- **A（动作与入口）**：`DshSettingApp`、`DshOnboardingApp`、`runOnboarding()`、`startAccountSignInFlow()`、`buildSettingPathEntries()`。
- **S（约束与状态）**：保持零闪烁 Inline 渲染；`dst setting path` 不得拉起后端 `dsh` 进程。

## guardrails

### repo-check-scripts

- **覆盖路径**：`scripts/check-boundaries.mjs`, `scripts/check-changelog.mjs`, `scripts/check-integration.mjs`
- **F（职责）**：机械拦截跨层/禁包引用、`CHANGELOG.md` `Unreleased` 规范（中文无 Emoji）与真实 `dsh` 集成测试入口。
- **R（关系）**：由 `mise.toml` 与 `package.json` 的 `check` / `check:static` / `check:integration` 统一触发。
- **A（动作与入口）**：`checkBoundaries()`、`mise run check`、`mise run check:integration`。
- **S（约束与状态）**：缺真实 `dsh` 二进制时 `check:integration` 必须显式失败，严禁静默跳过。
