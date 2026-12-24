# Code Wiki INDEX

- 验证快照：revision `4a6d887`（working-tree: clean）
- 更新日期：2026-12-24
- 覆盖范围：`bin/`, `src/`, `scripts/`（排除：`dist/`, `node_modules/`, `.tmp/`）

## protocol

### protocol-contract-and-transport

- **覆盖路径**：`src/protocol/types.ts`, `src/protocol/ndjson.ts`, `src/protocol/socket-engine.ts`, `src/protocol/mock-engine.ts`, `src/protocol/locale.ts`, `tests/protocol/`
- **F（职责）**：定义前后端共享强类型 RPC 契约、事件流与错误码（`ProtocolError`），提供 `0600` Unix Domain Socket NDJSON 帧收发、客户端引擎、无头 `MockEngine` 及终端 locale 检测；零 `@deepseek-ai/*` 依赖。
- **R（关系）**：被 `src/cli/`、`src/tui/`、`src/bridge/` 共同依赖；边界由 `scripts/check-boundaries.mjs` 与 `tests/protocol/boundaries.test.ts` 机械守护。
- **A（动作与入口）**：`NdjsonSocketServer`、`createSocketClientEngine`、`MockEngine`、`detectTerminalLocale`。
- **S（约束与状态）**：Socket 目录 `0700`、socket 文件 `0600` 且控制短路径防 macOS `sun_path` 截断；断连与非断连 RPC 错误须按错误码区分；`McpServerSpec`（stdio/streamable-http 双 transport）暴露可选 `startupTimeoutMs`/`reconnect`/`toolLoading` 策略字段，`toolLoading` 联合类型 `'eager' | 'on-demand'` 与上游 DSH `mcp-manager` schema 对齐（`'lazy'` 已移除）。

## cli

### cli-entry-and-settings

- **覆盖路径**：`bin/dsc.js`, `src/index.ts`, `src/cli/args.ts`, `src/cli/settings-store.ts`, `src/cli/browser-open.ts`, `tests/cli/args.test.ts`, `tests/cli/browser-open.test.ts`, `tests/cli/settings-store.test.ts`, `tests/cli/provider-selection.test.ts`
- **F（职责）**：CLI 主入口、参数解析与五级优先级裁决、统一 `settings.json` / legacy prefs 读写、`dsc login`/`dsc logout`/`dsc setting [section]`（含 `dsc completion`）子命令分流、默认上一次 Provider 记忆与确定性回退、首次无可用 Provider 引导编排及跨平台无 shell 浏览器拉起；不直接渲染对话 TUI。
- **R（关系）**：编排 `mcp-compiler`、`supervisor`、`DshTuiApp`、`DshSettingApp` 与 `DshOnboardingApp`；版本号仅从 `package.json` 动态读取。
- **A（动作与入口）**：`runCli()`、`parseCliArgs()`、`readCliVersion()`、`loadUserSettings()`、`saveUserSettings()`、`upsertUserProvider()`、`removeUserProvider()`、`resetUserDefaultKey()`、`deriveProviderApiKeyEnv()`、`openUrlInBrowser()`、`resolveDefaultProviderSelection()`、`probeStartupAvailability()`。
- **S（约束与状态）**：参数校验、MCP 编译、后端握手与会话建立全部成功后才进入 TTY raw mode；`ephemeral` 单次覆写禁止回写用户配置；settings 顶层/`defaults`/`providers[].models[]` 的未知键读入保留且在保存、默认项重置（`resetUserDefaultKey`）、删服务商（`removeUserProvider`）时无损回写、空 `defaults`/`providers` 容器不落盘（legacy 扁平 defaults 键迁移入 `defaults`），已知字段仍严格校验并抛 `SettingsStoreError`；`cliOverride.model` 在 project/user/account/firstCustom 各回退分支均作为首选模型；`probeStartupAvailability` 失败即抛出而不伪装 `signed-out`/空凭据，`runCli` 外层 `catch` 经 `closeAll()` 关停后端后重抛。

### cli-mcp-and-supervisor

- **覆盖路径**：`src/cli/mcp-compiler.ts`, `src/cli/patch-builder.ts`, `src/cli/profile-bootstrap.ts`, `src/cli/supervisor.ts`, `tests/cli/mcp-compiler.test.ts`, `tests/cli/patch-builder.test.ts`, `tests/cli/supervisor.test.ts`
- **F（职责）**：跨 `--cwd` 多层项目 MCP 发现与 `${credential:VAR}` 零明文编译、私有 `dsh-cli` profile / runtime patch 生成，以及 POSIX 进程组托管 `dsh` 子进程。
- **R（关系）**：通过 `src/protocol/socket-engine.ts` 与 `src/bridge/` 建立 Unix Socket 握手；由 `tests/smoke/` 与 `tests/e2e/` 验证真实进程组回收。
- **A（动作与入口）**：`compileProjectMcp()`、`buildRuntimePatch()`、`ensureBaseProfile()`、`DshSupervisor`。
- **S（约束与状态）**：永不修改 `~/.dsh/cordis.patch.yml`、`~/.dsh/.credentials.yaml` 或其他 profile；退出与后端崩溃时向 `-pgid` 统一回收孙进程并清理临时目录；MCP 编译对未设置的 `startupTimeoutMs`/`reconnect`/`toolLoading` 一律省略出 spec，交由上游 DSH `mcp-manager` 默认值生效，本地不做数值兜底；显式值严格校验并抛 `INVALID_MCP_FIELD`（`startupTimeoutMs` 正安全整数、`reconnect.maxAttempts` 安全整数且 `>= 1`、`initialDelayMs`/`maxDelayMs` 有限数且 `>= 1`、`toolLoading` 仅 `'eager' | 'on-demand'`）；stdio 与 streamable-http 双 transport 共享同一 `McpReconnectOptions` 策略直通。

## bridge

### bridge-cordis-anticorruption

- **覆盖路径**：`src/bridge/index.ts`, `src/bridge/session-adapter.ts`, `src/bridge/control-adapter.ts`, `src/bridge/dsh-types.ts`, `tests/bridge/history-steps.test.ts`, `tests/bridge/control-adapter.test.ts`, `tests/smoke/bridge-smoke.test.ts`
- **F（职责）**：唯一允许引用 `@deepseek-ai/*` 的防腐层 Cordis 插件，隔离 DSH 内部服务（sessions、approval、userQuestions、llm、deepseekAccount、webServer、skills、credentials、MCP），对外暴露 NDJSON RPC（含 `account.*` OAuth PKCE 适配与 `logoutGraceMs` 宽限、`provider.discoverModels`、`runtime.refreshProviders` 并行共享超时）；`foldHistory()` 保留 `tool/call` 入参与事件交替顺序（`steps`），`normalizeLocalizedText()` 归一化审批多语言 `displayReason`。
- **R（关系）**：仅依赖 `src/protocol/` 契约与 DSH 运行时服务；严禁被 `src/cli/`、`src/tui/`、`src/protocol/` 或 `bin/` 直接导入。
- **A（动作与入口）**：Cordis 插件 `dsh-cli-bridge`（`Config` / `inject`）、`createSessionAdapter()`、`createControlAdapter()`。
- **S（约束与状态）**：所有内部异常与断连须转换为强类型 `ProtocolError`；禁止在 `package.json` 声明 `@deepseek-ai/*` 依赖；模式目录过滤 `preset.id === 'cordis'` 与 `preset.broken !== undefined` 的坏预设（`DshAgentPresetInfo` 为 `{ id, name?, description?, broken? }`），内建模式保留中文 `MODE_METADATA`，未知预设回退上游 `preset.name ?? preset.id` 与 `preset.description`。

## tui

### tui-alt-screen-app-and-chrome

- **覆盖路径**：`src/tui/app.ts`, `src/tui/renderers.ts`, `src/tui/diff-lines.ts`, `src/tui/activity-wave.ts`, `src/tui/process-store.ts`, `src/tui/sidebar.ts`, `src/tui/process-inspector.ts`, `src/tui/autocomplete.ts`, `src/tui/overlays.ts`, `src/tui/status-bar.ts`, `src/tui/banner.ts`, `src/tui/input-parser.ts`, `src/tui/theme.ts`, `tests/tui/ansi-flicker.test.ts`, `tests/tui/activity-wave.test.ts`, `tests/tui/process-store.test.ts`, `tests/tui/process-inspector.test.ts`, `tests/tui/autocomplete.test.ts`, `tests/tui/input-parser.test.ts`, `tests/tui/renderers.test.ts`, `tests/tui/overlay-bounds.test.ts`
- **F（职责）**：主对话屏基于 `DshAltScreenTui`（`TuiAltScreen`）+ `VStack` 布局：上方 `ScrollView(transcript, { follow: 'end', primary: true })` 独立滚动区（上滚暂停跟底并渲染 `renderScrollToEndIndicator()` 回底提示），下方 `bottomDock`（`WindowedToolBox` 浪花 + `InlineCardSlot` 卡片 + `DshEditor` + `StatusBar`）物理固定在视口底部；负责 Codex 风格过程折叠、`B1 Gentle Surf` 拍岸浪花与 3s 滞回、2 行自适应底栏、`Ctrl+L` 底部 Quote Mode（优先消费主屏活跃选区）、`Shift+→` 通用 `SidebarController`（`Quotes`/`Process` Tab）与 `Ctrl+T` `ProcessInspectorController`、Kitty Key Release 拦截、补全与浮层。
- **R（关系）**：通过 `ClientEngine` 消费后端事件；`assistant-delta` 经 `StreamCoalescer`（40ms）合帧，非流式主屏写入经统一顺序屏障先 `flushNow()`；打开 Sidebar/Inspector 前调用 `tui.suspendForSubscreen()` 并以 `manageAltScreen: false` 共享同一 AltScreen，关闭后 `tui.resumeFromSubscreen()` 恢复；退出时 `tui.stop({ preserveScreen: true })`（副屏打开中退出走 `forceExitAltScreen()`）。
- **A（动作与入口）**：`DshTuiApp`、`DshAltScreenTui`、`DshEditor`、`TranscriptContainer`、`WindowedToolBox`、`renderScrollToEndIndicator()`、`computeMutableBandBudget()`、`StatusBar`、`SidebarController`、`ProcessInspectorController`。
- **S（约束与状态）**：启动期与运行期严格 `clear2J=0, clear3J=0`（含副屏共享 AltScreen 交接往返零 `1049h`/`1049l`/`2J`），DEC 2026 `\x1b[?2026h`/`\x1b[?2026l` 成对闭合，浪花 80ms 跳帧不改写上方 `ScrollView` 行，上滚后后台流式不抢 `scrollTop`；退出含 `\x1b[?1049l` 且不向主屏倾倒对话；副屏期间仍冻结 `activeAssistantMd` 并以 `deferredMainOps` 延迟重放；底部状态栏在 `rows <= 9` 或卡片态降级为 1 行。窄终端渲染不变量（T9）：`SidebarController` 发射帧行数 `<= max(1, floor(真实行))`、每行宽度 `<= max(1, floor(真实列))`（`0`/`NaN` 收敛为 1 而非回落 100x30；内部 20x6 虚拟网格不变，常规终端输出字节级一致）；`bottomLeftOverlayOptions` 宽度 `<= max(1, floor(termWidth)||1)`，各浮层组件 `render(width)` 与 `DshEditor` Quote 框输出行均 `truncateToWidth` 到传入宽度；`QuestionCard` 自定义输入按码点封顶 500 字（`Array.from`，不拆 surrogate 对），超限且编辑中时在头部追加可见警示 ` · [已达 500 字上限]`。独立 `dsc setting`（`setting-app.ts`）与 `onboarding.ts` 仍使用 `TuiMainScreen` Inline。

### tui-alt-screen-primitives

- **覆盖路径**：`src/tui/alt-screen-tui.ts`, `src/tui/stream-coalescer.ts`, `src/tui/clipboard.ts`, `tests/tui/alt-screen-primitives.test.ts`
- **F（职责）**：提供 `DshAltScreenTui` 子类（副屏共享 AltScreen 交接、`onBeforeRender` 钩子、`readActiveSelectionText()` 受控读取选区、`forceExitAltScreen()` 与交接期 `process.on('exit')` 同步退屏兜底）、`StreamCoalescer` 流式合帧器与 `writeSystemClipboard()` 原生剪贴板写入（macOS `pbcopy` / Linux `wl-copy`/`xclip`/`xsel`，供调用方回退 OSC 52）。
- **R（关系）**：`DshAltScreenTui` 继承 `@earendil-works/pi-tui` `TuiAltScreen`，通过临时包装 `terminal.write` 在交接期剥离 `1049h`/`1049l`（恢复时连同 `2J`）但完整执行父类 `stop`/`start` 状态机；同步退屏优先调用 `terminal.restoreOnExit(prefix, suffix)`，无该方法时回退同步写完整重置序列。
- **A（动作与入口）**：`DshAltScreenTui`（`suspendForSubscreen` / `resumeFromSubscreen` / `forceExitAltScreen` / `readActiveSelectionText` / `renderNow`）、`StreamCoalescer`（`push` / `flushNow` / `clear` / `dispose`）、`writeSystemClipboard()`。
- **S（约束与状态）**：`onBeforeRender` 只在 `renderNow()` 触发（不在 16ms `doRender` 循环内透支合帧窗口）；`StreamCoalescer` 默认 `intervalMs = 40` 且定时器 `unref()`；退屏恢复序列覆盖 `2026l`、鼠标追踪 `1000/1002/1003/1006l`、`1004l`、`7h`、`25h`、`2004l`、Kitty `<u` / modifyOtherKeys `>4;0m` 与 `1049l`。

### tui-quote-review

- **覆盖路径**：`src/tui/quote-store.ts`, `src/tui/input-parser.ts`, `src/tui/clipboard.ts`, `src/tui/sidebar.ts`, `tests/tui/quote.test.ts`, `tests/tui/input-parser.test.ts`
- **F（职责）**：引用草稿篮状态管理与标准 Markdown blockquote 组装；当前 `DshTuiApp` 的 Quote 交互为「主屏底部输入框 Quote Mode（`Ctrl+L` 进入，Kitty `108;...u` 经 `isQuoteTriggerKey()` 判定）+ `Shift+→` 通用 `SidebarController`（`Quotes`/`Process` Tab）」；旧 `QuoteReviewController` 分栏评审已随 `quote-review.ts` 整体删除，其触发键判定逻辑并入 `input-parser.ts`。
- **R（关系）**：`QuoteStore` 挂载于 `DshTuiApp` 与 `SidebarController`；Quote Mode 取词优先级为主屏 `readActiveSelectionText()` > `classifyQuoteCapture()` 读系统剪贴板 > `extractHistorySnippets()`（`Ctrl+P`/`Ctrl+N`），发送时 Quotes 与编辑器草稿以 `---` 拼接。
- **A（动作与入口）**：`QuoteStore`、`assembleQuotesMarkdown()`、`isQuoteTriggerKey()`、`classifyQuoteCapture()`、`readSystemClipboard()`、`SidebarController`、`DshTuiApp.enterOrRefreshQuoteMode()`。
- **S（约束与状态）**：Quote Mode 空输入或 `Esc` 退出并恢复主屏草稿（350ms 防连击冷却），评论 `Enter` 仅存 Quote 列表；发送后或从主屏/Sidebar 发出时清空对应草稿并清理选区防复用；剪贴板引用按码点（`Array.from`）封顶 `MAX_QUOTE_CAPTURE_CHARS = 8_000` 并 `.trimEnd()`，仅封顶时置 `truncated: true` 且在状态栏提示「剪贴板引用已截断至 8000 字」；与 `lastQuotedClipboard` 去重使用封顶后的 `quoteText`（与已存引用口径一致），会话历史匹配使用完整清洗文本，截断只影响 `quoteText`。

### tui-setting-app

- **覆盖路径**：`src/tui/setting-app.ts`, `src/tui/onboarding.ts`, `tests/tui/setting-app.test.ts`, `tests/tui/onboarding.test.ts`
- **F（职责）**：独立 `dsc setting` Inline 配置管理 TUI（DeepSeek OAuth 账号 + 自定义 4 协议服务商二元管理、自动派生 `apiKeyEnv`、模型自动发现与降级手填、提交期原子写凭据）与首次启动无可用 Provider 的 Inline 引导工作流（`DshOnboardingApp`）。
- **R（关系）**：由 `src/index.ts` 在 `dsc setting` 与首次启动引导下启动，读写复用 `src/cli/settings-store.ts`、`src/cli/browser-open.ts` 与 `src/protocol/locale.ts`。
- **A（动作与入口）**：`DshSettingApp`、`DshOnboardingApp`、`runOnboarding()`、`startAccountSignInFlow()`、`buildSettingPathEntries()`。
- **S（约束与状态）**：保持零闪烁 Inline 渲染；`dsc setting path` 不得拉起后端 `dsh` 进程；`CustomProviderWizard` 编辑既有服务商时以 `baseProvider` 为基座合并（服务商级 `defaultContextWindow`/`defaultMaxTokens`/`defaultInput`/`reasoning`/`compat` 及未知字段、模型级 `compat` 及未知字段全部保留，`reasoningEfforts` 以向导草稿为准）；`SettingScreenView.render` 内部布局宽度保持 `>=20`，但所有输出行统一 `truncateToWidth(..., max(1, floor(width)||1))`，防止窄终端宽度溢出。

## guardrails

### repo-check-scripts

- **覆盖路径**：`scripts/check-boundaries.mjs`, `scripts/check-changelog.mjs`, `scripts/check-integration.mjs`, `tests/protocol/boundaries.test.ts`
- **F（职责）**：机械拦截跨层/禁包引用、`CHANGELOG.md` `Unreleased` 规范（中文无 Emoji，`## [Unreleased]` 段截止于下一个 `## [...]` 或 `## v...`/数字版本标题）与真实 `dsh` 集成测试入口。
- **R（关系）**：由 `mise.toml` 与 `package.json` 的 `check` / `check:static` / `check:integration` 统一触发。
- **A（动作与入口）**：`checkBoundaries()`、`checkChangelog()`、`mise run check`、`mise run check:integration`。
- **S（约束与状态）**：缺真实 `dsh` 二进制时 `check:integration` 必须显式失败，严禁静默跳过；`check-changelog.mjs` 以 `/^##\s+(?:\[|v?\d)/` 判定 Unreleased 段边界，空 Unreleased 不再借历史版本条目误判通过（`tests/protocol/boundaries.test.ts` 以 `empty-v.md`/`ok-v.md` 固件守护）。
