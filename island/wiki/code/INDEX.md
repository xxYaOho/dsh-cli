# Code Wiki INDEX

- 验证快照：revision `a3502cd`（working-tree: clean）
- 更新日期：2026-12-31
- 覆盖范围：`bin/`, `src/`, `scripts/`, `tests/`, `install.sh`, `package.json`, `mise.toml`, `skills/`, `documents/`, `docs/upstream-follow-sop.md`（排除：`dist/`, `node_modules/`, `.tmp/`）

## protocol

### protocol-contract-and-transport

- **覆盖路径**：`src/protocol/`, `tests/protocol/`
- **F（职责）**：定义前后端共享强类型 RPC 契约、事件流与错误码（`ProtocolError`），拆分基础公共类型（`shared-types.ts`）、配置/服务商类型（`config-types.ts`）与双语模式元数据（`mode-metadata.ts`），提供 `0600` Unix Domain Socket NDJSON 帧收发、声明式 RPC 映射客户端、无头 `MockEngine`、模型/effort 策略及终端 locale 检测；零 `@deepseek-ai/*` 依赖。
- **R（关系）**：被 `src/cli/`、`src/tui/`、`src/bridge/` 共同依赖；边界由 `scripts/check-boundaries.mjs` 与 `tests/protocol/boundaries.test.ts` 机械守护。
- **A（动作与入口）**：`NdjsonSocketServer`（含 `onRequestMap`）、`CLIENT_RPC_SPECS`、`createSocketClientEngine`、`MockEngine`、`detectTerminalLocale`、`BridgeEvent`（含 `turn.stream-reset`）、`LaunchConfig`、`MODE_METADATA`。
- **S（约束与状态）**：Socket 目录 `0700`、socket 文件 `0600` 且控制短路径防 macOS `sun_path` 截断，服务端不跨 `await` 改 `umask`，断连时销毁 socket 并守护在途 `handleMessage`；`CLIENT_RPC_SPECS` 编译期保证与 `ClientEngineRpcMethods` 1-to-1 双射；`TurnSendParams` 已移除 Wire `files` 字段；`MockEngine` 从 `package.json` `dshCompat.recommended` 动态读版本并与真 Bridge 对齐 `status.updated` 语义；`McpServerSpec` 透传可选 `startupTimeoutMs`/`reconnect`/`toolLoading`（`'eager' | 'on-demand'`）；协议层严禁反向依赖 CLI/TUI/Bridge 实现。

## cli

### cli-entry-and-settings

- **覆盖路径**：`bin/dsc.js`, `src/index.ts`, `src/cli/cli-spec.ts`, `src/cli/args.ts`, `src/cli/cli-copy.ts`, `src/cli/i18n.ts`, `src/cli/language.ts`, `src/cli/lifecycle.ts`, `src/cli/settings-store.ts`, `src/cli/yaml-utils.ts`, `src/cli/auxiliary-config.ts`, `src/cli/auxiliary-patch-file.ts`, `src/cli/multimodal.ts`, `src/cli/browser-open.ts`, `src/cli/completion.ts`, `src/cli/proxy.ts`, `src/cli/update.ts`, `tests/cli/args.test.ts`, `tests/cli/cli-spec-parity.test.ts`, `tests/cli/lifecycle.test.ts`, `tests/cli/language.test.ts`, `tests/cli/auxiliary-config.test.ts`, `tests/cli/auxiliary-patch.test.ts`, `tests/cli/settings-auxiliary.test.ts`, `tests/cli/browser-open.test.ts`, `tests/cli/completion.test.ts`, `tests/smoke/entry-auth-unit.test.ts`, `tests/cli/settings-store.test.ts`, `tests/cli/provider-selection.test.ts`, `tests/cli/update-proxy.test.ts`
- **F（职责）**：CLI 主入口（命令名 `dsc`）、单一事实源命令规格（`cli-spec.ts`）、表驱动参数解析与五级优先级裁决、四模式统一信号与异常生命周期（`lifecycle.ts`）、统一双语文案表（`cli-copy.ts`/`i18n.ts`）、`settings.json` / legacy prefs 读写与辅助模型配置解析、子命令分流（`login`/`logout`/`setting`/`update`/`completion`/`about`）、默认 Provider 记忆与回退、首次引导编排、跨平台无 shell 浏览器拉起，以及三 shell 补全脚本生成与 `dsc update` 在线自更新（含代理探测与失败回退直连）。
- **R（关系）**：编排 `mcp-compiler`、`supervisor`、`session-lock`、`DshTuiApp`、`DshSettingApp`、`DshOnboardingApp` 与 `about-screen`；`args.ts` 与 `completion.ts` 同源消费 `cli-spec.ts`；版本号仅从 `package.json` 动态读取；`update.ts` 复用 `proxy.ts` 并委托线上 `install.sh` 执行；YAML 转义统一复用 `yaml-utils.ts`。
- **A（动作与入口）**：`runCli()`、`CLI_SPEC`、`parseCliArgs()`、`parseCliArgsWithSelection()`、`createManagedLifecycle()`、`readCliVersion()`、`formatHelpText()`、`loadUserSettings()`、`saveUserSettings()`、`patchUserDefaults()`、`patchUserAuxiliary()`、`resetUserAuxiliaryModel()`、`upsertUserProvider()`、`removeUserProvider()`、`resetUserDefaultKey()`、`resolveDefaultProviderSelection()`、`resolveAuxiliaryConfig()`、`probeStartupAvailability()`、`openUrlInBrowser()`、`runUpdateCommand()`、`resolveUpdateProxy()`、`generateCompletionScript()`。
- **S（约束与状态）**：参数校验、MCP 编译、后端握手与会话建立全部成功后才进入 TTY raw mode；`ManagedLifecycle` 统一接管主对话/setting/auth/about 四模式的 `SIGINT`/`SIGTERM`/`SIGHUP` 与未捕获异常清理；`login`/`logout`/`setting` 隔离主对话自定义路由与临时环境变量，`runAboutMode`/`runAuthMode` 跳过 MCP 编译并防关闭后异步残留；`ephemeral` 单次覆写禁止回写用户配置；`--dsh-home` 仅允许主对话使用，支持前置 `--language <mode> <subcommand>` 与从左到右后值覆盖；`DSH_CLI_CONFIG_DIR` 同时隔离 `settings.json` 与 legacy prefs，`CONFIG_READ_ERROR` 与 `MCP_READ_ERROR` 独立上报；`settings.json` 未知键无损保留，但 `defaults`/`providers`/`language`/`auxiliary.*` 已知字段均严格校验并抛 `SettingsStoreError('INVALID_CONFIG')`（`DSH_CLI_AUXILIARY_*` 环境变量保持告警回退）；`update` 默认拒绝更新非托管目录，代理 URL 仅允许 `http://`/`https://` 且日志脱敏、15s 超时或代理错误回退直连 45s、显式代理经 `DSC_PROXY` 传入 `install.sh`；`about` 非 TTY 直接输出静态卡片不启后端。

### cli-mcp-and-supervisor

- **覆盖路径**：`src/cli/mcp-compiler.ts`, `src/cli/patch-builder.ts`, `src/cli/profile-bootstrap.ts`, `src/cli/supervisor.ts`, `src/cli/process-lifecycle.ts`, `src/cli/session-lock.ts`, `src/cli/dsh-compat.ts`, `tests/cli/mcp-compiler.test.ts`, `tests/cli/patch-builder.test.ts`, `tests/cli/supervisor.test.ts`, `tests/cli/process-lifecycle.test.ts`, `tests/cli/fail-closed.test.ts`, `tests/smoke/bridge-smoke.test.ts`, `tests/e2e/`
- **F（职责）**：跨 `--cwd` 多层项目 MCP 发现与 `${credential:VAR}` 零明文编译、私有 `dsh-cli` profile / runtime patch 生成、POSIX 进程组托管 `dsh` 子进程、fail-closed 孤儿后端登记与回收（`process-lifecycle.ts`）、`session.lock` 占用者辨别与孤儿锁安全回收（`session-lock.ts`），以及 `dshCompat` 兼容元数据读取与版本分类；不修改用户全局配置。
- **R（关系）**：通过 `src/protocol/` 与 `src/bridge/` 建立 Unix Socket 握手；`supervisor.ts` 与 `session-lock.ts` 复用 `process-lifecycle.ts`，`src/index.ts` 与 `src/tui/app.ts` 通过 `resumeSessionWithReclaim()` 恢复会话；`dsh-compat.ts` 从根 `package.json` 读取 `dshCompat`，被 `supervisor.ts`、`install.sh` 与 `scripts/sync-dsh-metadata.mjs` 共享；由 `tests/smoke/`、`tests/e2e/` 与 `tests/cli/fail-closed.test.ts` 验证真实进程组与孤儿锁回收。
- **A（动作与入口）**：`compileProjectMcp()`、`buildRuntimePatch()`、`ensureBaseProfile()`、`DshSupervisor`、`probeDshVersion()`、`readProcessInfo()`、`killProcessGroup()`/`killProcessGroupSync()`、`writeBackendRecord()`/`reapOrphanedBackends()`、`cleanupBackendRunDir()`、`inspectSessionLock()`、`reclaimOrphanedSessionLock()`、`resumeSessionWithReclaim()`、`readDshCompatMetadata()`、`classifyDshVersion()`。
- **S（约束与状态）**：`dshCompat` 缺失、非法或违背 `min <= recommended < effectiveMax` 均硬报错，无硬编码版本回退；`probeDshVersion()` 透传自定义 `env`，对超版本返回警告并 best-effort 继续，找不到二进制抛 `DSH_NOT_FOUND`；启动子进程前剥离 `OSC7577_TOKEN` 且 `logFd` 单次安全关闭；进程检查与回收严格 fail-closed（Linux 读 `/proc`，macOS 用 `ps -ww`，`session-lock` 单次检查内缓存 `ps` 快照，仅 PID/PGID/startTime/runDir 完整匹配且为进程组长时发信号，登记目录须为当前 UID 所有真实 `0700` 非符号链接）；`session-lock` 绝不误杀活跃进程，重试后的 `resumeSession` RPC 是锁可用性唯一裁决；永不修改 `~/.dsh/cordis.patch.yml`、`~/.dsh/.credentials.yaml` 或其他 profile；退出或崩溃时向 `-pgid` 回收孙进程并清理临时目录；MCP 编译省略未设置的 `startupTimeoutMs`/`reconnect`/`toolLoading` 交由上游默认生效，显式值严格校验抛 `INVALID_MCP_FIELD`。

## distribution

### distribution-install-and-upstream

- **覆盖路径**：`install.sh`, `package.json`, `mise.toml`, `scripts/sync-dsh-metadata.mjs`, `scripts/check-dsh-upstream.mjs`, `docs/upstream-follow-sop.md`, `README.md`, `README.en.md`, `tests/cli/update-and-install.test.ts`, `tests/cli/update-install-proxy.test.ts`
- **F（职责）**：提供 `dsc` 一键安装/更新/卸载脚本（代理探测与超时回退直连、`dsh` 推荐版本安装或切换、shell 补全安装、遗留 `dst` 软链清理）与 DSH 上游跟版工具链：根 `package.json` 的 `dshCompat` 与 `engines.node` 为唯一版本元数据源，同步脚本以标记区块刷新 README、技能手册与 `install.sh`，上游检查脚本对比 npm dist-tag。
- **R（关系）**：`package.json` 同时被 `src/cli/dsh-compat.ts`、`src/cli/supervisor.ts`、`src/protocol/mock-engine.ts` 与 `install.sh` 消费；`install.sh` 内嵌代理求值器与 `src/cli/proxy.ts` 保持口径同步；`mise run dsh:upstream` 调用 `check-dsh-upstream.mjs`；`node scripts/sync-dsh-metadata.mjs --check` 纳入 `check:static`。
- **A（动作与入口）**：`install.sh [--yes|--upgrade-dsh|--skip-dsh|--dir|--bin-dir|--nightly|--ref|--proxy|--repo|--uninstall]`、`resolve_network_proxy()`、`load_dsh_compat()`、`backup_dsh_storages()`、`node scripts/sync-dsh-metadata.mjs [--check]`、`node scripts/check-dsh-upstream.mjs [--json]`、`mise run dsh:upstream`。
- **S（约束与状态）**：`install.sh` 无硬编码版本回退，`DSH_*` 环境变量覆盖优先于 `package.json`；网络操作走代理优先 + 15s 看门狗（`-pgid` 回收）+ 失败回退直连，日志脱敏且 trap 清理临时文件；切换全局 `dsh` 前只读备份 `storages/workspace.json` 与 `schedule.json` 到 `.compat-backup/<时间戳>/`（`0700`/`0600`），备份失败中止切换；卸载保留 `dsh` 与 `~/.dsh`；`sync-dsh-metadata` 校验 `min <= recommended < effectiveMax` 并同步 `NODE_ENGINE_DESC`；`check-dsh-upstream` 失败必须非零退出；全局切换 `dsh`、推送与打 tag 须经 Human 确认。

## bridge

### bridge-cordis-anticorruption

- **覆盖路径**：`src/bridge/`, `skills/dsc-manual/`, `documents/`, `tests/bridge/`, `tests/smoke/bridge-smoke.test.ts`
- **F（职责）**：唯一允许引用 `@deepseek-ai/*` 的防腐层 Cordis 插件，隔离 DSH 内部服务并对外暴露 NDJSON RPC；按职责拆分为总装配（`index.ts`）、共享工具与错误映射（`bridge-utils.ts`）、会话域（`session-adapter.ts`、`dsh-event-normalizer.ts`、`history-fold.ts`、`subagent-tracker.ts`、`session-metrics.ts`、`image-attachments.ts`）、控制面域（`control-adapter.ts`、`account-adapter.ts`、`worktree-adapter.ts`、`catalog-adapter.ts`、`auxiliary-adapter.ts`）、上游类型声明（`dsh-types.ts`）及内置技能注册（`bundled-skills.ts`，`dsc-manual` rank 600）。
- **R（关系）**：仅依赖 `src/protocol/` 契约与 DSH 运行时服务；严禁被 `src/cli/`、`src/tui/`、`src/protocol/` 或 `bin/` 直接导入；`index.ts` 通过 `onRequestMap(BridgeHandlerMap)` 零类型断言分发全部 RPC；`skills/dsc-manual/SKILL.md` 版本标记区由 `sync-dsh-metadata.mjs` 同步。
- **A（动作与入口）**：Cordis 插件 `dsh-cli-bridge`、`createSessionAdapter()`、`createControlAdapter()`、`createAccountAdapter()`、`createWorktreeAdapter()`、`createCatalogAdapter()`、`createAuxiliaryAdapter()`、`mapBridgeError()`、`abortableDelay()`、`mapTurnEndReason()`、`foldHistory()`、`registerBundledSkills()`。
- **S（约束与状态）**：全部 RPC 内部异常经 `mapBridgeError` 映射为强类型 `ProtocolError` 并脱敏凭据（`catalog-adapter.ts` `setCredential` 同时脱敏原始值与 trim 后值）；禁止在 `package.json` 声明 `@deepseek-ai/*`；`buildStatus()` 将 3 次 git 子进程合并为单次 `git rev-parse --abbrev-ref HEAD --show-toplevel --git-dir --git-common-dir`，辅以按 `cwd` 的 2s TTL 缓存、同 `cwd` single-flight 去重及 `create`/`resume`/`worktree.action` 显式 `{ fresh: true }` 失效；Bridge 全部定时器均调用 `unref?.()` 防阻止退出；`session-adapter.ts` 过滤非当前会话 `subagent/catalog`，`turn.stream-reset` 仅在同 turn `attemptId` 切换且旧 attempt 已发 delta 时触发；`auxiliary-adapter.ts` 省略 `reasoningEffort` 时显式删除字段并在半写入失败时回滚易失配置；模式目录过滤 `cordis` 与 `broken` 预设，内建模式按 locale 提供双语标签。

## tui

### tui-alt-screen-app-and-chrome

- **覆盖路径**：`src/tui/app.ts`, `src/tui/controllers/`, `src/tui/layout-utils.ts`, `src/tui/tui-copy.ts`, `src/tui/local-shell.ts`, `src/tui/terminal-protocols.ts`, `src/tui/image-input.ts`, `src/tui/renderers.ts`, `src/tui/diff-lines.ts`, `src/tui/activity-wave.ts`, `src/tui/process-store.ts`, `src/tui/sidebar.ts`, `src/tui/process-tree-model.ts`, `src/tui/autocomplete.ts`, `src/tui/overlays.ts`, `src/tui/status-bar.ts`, `src/tui/banner.ts`, `src/tui/input-parser.ts`, `src/tui/theme.ts`, `src/tui/about-screen.ts`, `tests/tui/`
- **F（职责）**：主对话屏基于 `DshAltScreenTui`（`TuiAltScreen`）+ `VStack`（上方 `ScrollView(transcript)` 独立滚动，下方 `bottomDock` 固定底部），负责过程折叠、`B1 Gentle Surf` 浪花、固定两层状态栏、贴右抽屉与 full-window 过程详单（`SidebarPanel`/`DrawerController` + 纯模型 `process-tree-model.ts`）、`/about` 与 `dsc about` 关于屏、OSC 7501 状态与 OSC 7577 恢复协议（`terminal-protocols.ts`）、本地 `!` shell（`local-shell.ts`）、双语文案（`tui-copy.ts`）、共享布局/列表基元（`layout-utils.ts`、`PanelListComponent`）与四个会话域控制器（`controllers/{quote,image,steer,local-shell}-controller.ts` + `session-controller.ts`）。
- **R（关系）**：通过 `ClientEngine` 消费后端事件；`assistant-delta` 经 `StreamCoalescer`（40ms）合帧；抽屉经 non-capturing overlay 合成，主列底栏由 `currentDrawerInset()` 对齐；`/about` 经 `suspendForSubscreen()`/`resumeFromSubscreen()` 共享 AltScreen，独立 `dsc about` 自管 AltScreen；主对话层严禁导入 `setting-app.ts` 或 `onboarding.ts`（`check-boundaries.mjs` 守护）。
- **A（动作与入口）**：`DshTuiApp`（含 `canSwitchSession()`、`beginSessionSwitch()`、`mountActiveOverlay()`、`openSidebar()`、`openAboutScreen()`、`resetActiveStreamAttempt()`）、`SessionScopedController`、`QuoteController`、`ImageController`、`SteerTracker`、`LocalShellController`、`TranscriptContainer`（`appendLogical` O(1) 增量追加、`removeAssistantMarkdown`、`findQuoteLine`）、`SidebarPanel`/`DrawerController`、`PanelListComponent`、`AboutScreenController`、`TerminalProtocolReporter`、`stripOsc7577Token()`。
- **S（约束与状态）**：启动与运行期严格 `clear2J=0, clear3J=0`，DEC 2026 成对闭合，退出含 `\x1b[?1049l` 不向主屏倾倒对话；`beginSessionSwitch()` 在首个 `await` 前同步递增 `sessionEpoch` 与 `switchEpoch` 并重置全部 `SessionScopedController` 及活跃 overlay，`overlayRequestSeq` 丢弃过期浮层响应，`Shift+Tab`/`Ctrl+O` 受活跃模态守卫，`probeTerminalAppearance` 具 `disposed` 守卫；`sidebar.ts` 拦截关闭后异步 toast；`local-shell.ts` 剥离 `OSC7577_TOKEN`；`diff-lines.ts` 单遍扫描，主屏与控制器零硬编码中文且禁用手写 `function interpolate(`；`addInputListener` 先经 `normalizeCapsLockedCtrl()` 归一 Caps Lock 下 CSI-u Ctrl 键；`turn.stream-reset` 仅回滚当前未提交尝试块；回合本地收尾统一由 `settleLocalTurn()` 推进 `flushNextQueuedTurn()`；`handleEvent`/`runBuiltinCommand`/`dispatchMainOp` 保留编译期 `never` 穷尽检查。

### tui-alt-screen-primitives

- **覆盖路径**：`src/tui/alt-screen-tui.ts`, `src/tui/stream-coalescer.ts`, `src/tui/clipboard.ts`, `tests/tui/alt-screen-primitives.test.ts`
- **F（职责）**：提供 `DshAltScreenTui` 子类（副屏共享 AltScreen 交接、`startWithoutClear()` 无清屏启动、`onBeforeRender` 钩子、`readActiveSelectionText()`、`forceExitAltScreen()` 与 `process.on('exit')` 同步退屏兜底）、`StreamCoalescer` 流式合帧器与 `writeSystemClipboard()` 原生剪贴板写入。
- **R（关系）**：`DshAltScreenTui` 继承 `@earendil-works/pi-tui` `TuiAltScreen`，交接期临时过滤 `1049h`/`1049l`（恢复时连同 `2J`）同时完整执行父类状态机；同步退屏优先调用 `terminal.restoreOnExit()`。
- **A（动作与入口）**：`DshAltScreenTui`（`startWithoutClear` / `suspendForSubscreen` / `resumeFromSubscreen` / `forceExitAltScreen` / `readActiveSelectionText` / `renderNow`）、`StreamCoalescer`（`push` / `flushNow` / `clear` / `dispose`）、`writeSystemClipboard()`。
- **S（约束与状态）**：`onBeforeRender` 只在 `renderNow()` 触发；`StreamCoalescer` 默认 `intervalMs = 40` 且定时器 `unref()`；退屏恢复序列覆盖 `2026l`、鼠标追踪 `1000/1002/1003/1006l`、`1004l`、`7h`、`25h`、`2004l`、Kitty `<u` / modifyOtherKeys `>4;0m` 与 `1049l`。

### tui-quote-review

- **覆盖路径**：`src/tui/controllers/quote-controller.ts`, `src/tui/quote-draft.ts`, `src/tui/quote-copy.ts`, `src/protocol/quote-refs.ts`, `src/protocol/prompt-maps.ts`, `src/tui/input-parser.ts`, `src/tui/clipboard.ts`, `src/tui/autocomplete.ts`, `src/tui/renderers.ts`, `scripts/preview-quote.mjs`, `tests/tui/inline-quotes.test.ts`, `tests/tui/quote.test.ts`, `tests/tui/bang-shell.test.ts`, `tests/tui/input-parser.test.ts`, `tests/protocol/quote-refs.test.ts`, `tests/bridge/quote-map-history.test.ts`
- **F（职责）**：输入框内联引用机制（无独立 Quote Mode 与侧栏引用页）：`Ctrl+L` 取主屏选区或剪贴板原文并分配 `[quote-N]`，`Ctrl+P`/`Ctrl+N` 拾取助手回复段落并在末尾空评论时原地切换；状态管理由 `QuoteController` 封装；`!` Shell 草稿阻止追加引用并给本地化提示。
- **R（关系）**：`QuoteController` 实现 `SessionScopedController` 托管 `quoteCatalog`/`activeTurnQuoteIndexes`/`historyQuoteBindings`（封顶 200 条），与 `DshEditor` 历史导航和草稿变化回调联动；发送路径经 `collectInlineQuoteBlockIndexes()` 与 `appendQuoteMapBlock()` 附加 `[quote-map]`，`UserMessageBlock` 渲染折叠/展开引用页脚。
- **A（动作与入口）**：`QuoteController`、`isQuoteTriggerKey()`、`isShellCommandDraft()`、`hasInlineQuoteBlock()`、`parseInlineQuoteDraft()`、`collectInlineQuoteBlockIndexes()`、`appendQuoteBlockToDraft()`、`appendQuoteMapBlock()`、`classifyQuoteCapture()`、`readSystemClipboard()`、`extractHistorySnippets()`。
- **S（约束与状态）**：编号在草稿内从 1 递增且删除不回收，与 `[image-N]` 独立；同 turn 内 `activeTurnQuoteIndexes` 防止 initial 与 steer 编号重复，回合结束或切换会话后清空；剪贴板捕获按码点封顶 `MAX_QUOTE_CAPTURE_CHARS = 8_000` 并 `.trimEnd()`，去重使用封顶后文本，历史匹配使用完整清洗文本；临时提示按 source/truncated/shell 三类精确清除。

### tui-setting-app

- **覆盖路径**：`src/tui/setting-app.ts`, `src/tui/setting-copy.ts`, `src/tui/account-signin-flow.ts`, `src/tui/inline-screen-view.ts`, `src/tui/custom-provider-wizard.ts`, `src/tui/onboarding.ts`, `tests/tui/setting-app.test.ts`, `tests/tui/setting-contract.test.ts`, `tests/tui/onboarding.test.ts`, `tests/tui/m1-i18n.test.ts`
- **F（职责）**：独立 `dsc setting` Inline 配置管理 TUI（DeepSeek OAuth 账号、自定义 4 协议服务商向导、辅助模型配置、提交期原子写凭据）与首次启动无可用 Provider 的 Inline 引导工作流（`DshOnboardingApp`），拆分出共享账号登录流（`account-signin-flow.ts`）、Inline 视图壳（`inline-screen-view.ts`）、服务商向导（`custom-provider-wizard.ts`）与双语文案（`setting-copy.ts`）。
- **R（关系）**：由 `src/index.ts` 启动，复用 `src/cli/settings-store.ts`、`src/cli/browser-open.ts` 与 `src/protocol/locale.ts`；与 `about-screen.ts`、主对话 TUI 独立，不导入 `src/bridge/` 或 `@deepseek-ai/*`；`setting-app.ts` 保留对外兼容 re-export 契约（由 `setting-contract.test.ts` 锁定）。
- **A（动作与入口）**：`DshSettingApp`、`DshOnboardingApp`、`runOnboarding()`、`startAccountSignInFlow()`、`CustomProviderWizard`、`InlineScreenView`、`buildSettingPathEntries()`。
- **S（约束与状态）**：保持零闪烁 Inline 渲染（`clear2J=0, clear3J=0`）；`dsc setting path` 不启后端；`setting`/`login`/`logout` 拒绝 `--dsh-home`；异步变更统一经 `runSettingsMutation`/`MutationOutcome` 并在 `await` 后做视图身份校验防竞态串页；`onboarding.ts` 全链路透传 locale；`CustomProviderWizard` 编辑既有服务商以 `baseProvider` 合并保留高级与未知字段；`InlineScreenView` 输出统一 `truncateToWidth` 防窄屏溢出。

## guardrails

### repo-check-scripts

- **覆盖路径**：`scripts/check-boundaries.mjs`, `scripts/check-changelog.mjs`, `scripts/check-integration.mjs`, `tests/setup-state-dir.mjs`, `tests/setup-state-dir.d.mts`, `CHANGELOG.md`, `tests/protocol/boundaries.test.ts`
- **F（职责）**：机械拦截分层越界/禁包引用、主屏反向导入 setting/onboarding、手写 `interpolate(`、`src/tui/` 无拒错处理的 `void Promise.resolve(...)`、小写 `dst` 残留（word-boundary 判定）、`CHANGELOG.md` ASD-STE100 规范，提供测试环境隔离预加载（`tests/setup-state-dir.mjs`）与真实 `dsh` 集成测试入口。
- **R（关系）**：由 `mise.toml` 与 `package.json` 的 `check`/`check:static`/`check:integration` 统一触发（含 `sync-dsh-metadata.mjs --check`）；`tests/setup-state-dir.mjs` 由单元测试预加载；`tests/protocol/boundaries.test.ts` 与 `tests/e2e/`、`tests/smoke/` 共同守护。
- **A（动作与入口）**：`checkBoundaries()`、`mise run check`、`mise run check:static`、`mise run check:integration`、`node scripts/check-integration.mjs --probe-only`。
- **S（约束与状态）**：`tests/setup-state-dir.mjs` 强制隔离 `DSH_HOME`/`DSH_CLI_CONFIG_DIR`/`DSH_AGENTS_HOME`/`DSC_BACKEND_STATE_DIR` 并默认 `LANG=C`（仅 `DSC_TEST_PRESERVE_LOCALE=1` 保留宿主 locale），防止测试污染宿主 `~/.dsh`；`check-integration.mjs` 未设 `DSH_CLI_DSH_BIN` 时依次探测 `/opt/homebrew/bin/dsh` 与 `PATH`，缺二进制或 `--version` 为空必须显式失败；`check-changelog.mjs` 以 `/^##\s+(?:\[|v?\d)/` 界定 Unreleased 段并逐条校验 ≤50 字、无括号、分号 <2、含汉字且动作动词开头。
