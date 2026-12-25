# Code Wiki INDEX

- 验证快照：revision `1732226`（working-tree: clean）
- 更新日期：2026-12-25
- 覆盖范围：`bin/`, `src/`, `scripts/`, `tests/`, `install.sh`, `package.json`, `mise.toml`, `skills/`, `documents/`, `docs/upstream-follow-sop.md`（排除：`dist/`, `node_modules/`, `.tmp/`）

## protocol

### protocol-contract-and-transport

- **覆盖路径**：`src/protocol/types.ts`, `src/protocol/ndjson.ts`, `src/protocol/socket-engine.ts`, `src/protocol/mock-engine.ts`, `src/protocol/locale.ts`, `tests/protocol/`
- **F（职责）**：定义前后端共享强类型 RPC 契约、事件流与错误码（`ProtocolError`），提供 `0600` Unix Domain Socket NDJSON 帧收发、客户端引擎、无头 `MockEngine` 及终端 locale 检测；零 `@deepseek-ai/*` 依赖。事件流新增 `turn.stream-reset`，命令参数新增 `CompletionShell`/`CompletionCommandOptions`，`LaunchConfig` 新增 `aboutCommand`/`completionCommand`。
- **R（关系）**：被 `src/cli/`、`src/tui/`、`src/bridge/` 共同依赖；边界由 `scripts/check-boundaries.mjs` 与 `tests/protocol/boundaries.test.ts` 机械守护。
- **A（动作与入口）**：`NdjsonSocketServer`、`createSocketClientEngine`、`MockEngine`、`detectTerminalLocale`、`BridgeEvent`（含 `turn.stream-reset`）、`LaunchConfig`。
- **S（约束与状态）**：Socket 目录 `0700`、socket 文件 `0600` 且控制短路径防 macOS `sun_path` 截断；断连与非断连 RPC 错误须按错误码区分；协议类型不得反向依赖 CLI/TUI/Bridge 实现。；`McpServerSpec`（stdio/streamable-http 双 transport）暴露可选 `startupTimeoutMs`/`reconnect`/`toolLoading` 策略字段，`toolLoading` 联合类型 `'eager' | 'on-demand'` 与上游 DSH `mcp-manager` schema 对齐（`'lazy'` 已移除）。

## cli

### cli-entry-and-settings

- **覆盖路径**：`bin/dsc.js`, `src/index.ts`, `src/cli/args.ts`, `src/cli/settings-store.ts`, `src/cli/browser-open.ts`, `src/cli/completion.ts`, `src/cli/update.ts`, `tests/cli/args.test.ts`, `tests/cli/browser-open.test.ts`, `tests/cli/completion.test.ts`, `tests/smoke/entry-auth-unit.test.ts`, `tests/cli/settings-store.test.ts`, `tests/cli/provider-selection.test.ts`
- **F（职责）**：CLI 主入口（命令名 `dsc`）、参数解析与五级优先级裁决、统一 `settings.json` / legacy prefs 读写、子命令分流（`login`/`logout`/`setting`/`update`/`completion`/`about`）、默认上一次 Provider 记忆与确定性回退、首次无可用 Provider 引导编排、跨平台无 shell 浏览器拉起，以及 `dsc completion` 三 shell 静态补全脚本生成与 `dsc update` 在线自更新；不直接渲染对话 TUI（`about` 的 TUI 屏由 `about-screen.ts` 提供）。
- **R（关系）**：编排 `mcp-compiler`、`supervisor`、`DshTuiApp`、`DshSettingApp`、`DshOnboardingApp` 与 `about-screen`；版本号仅从 `package.json` 动态读取；`update.ts` 下载线上 `install.sh` 并委托 `install.sh` 执行；补全脚本内容覆盖 `completion.ts` 中定义的子命令、setting 分区与枚举选项。
- **A（动作与入口）**：`runCli()`、`parseCliArgs()`、`readCliVersion()`、`formatHelpText()`、`formatUpdateHelpText()`、`loadUserPrefs()`/`saveUserPrefs()`、`loadUserSettings()`、`saveUserSettings()`、`upsertUserProvider()`、`removeUserProvider()`、`deriveProviderApiKeyEnv()`、`openUrlInBrowser()`、`runUpdateCommand()`、`resolveInstallScriptUrl()`、`resolveManagedInstallDir()`、`buildInstallScriptArgs()`、`generateCompletionScript()`、`parseCompletionShell()`、`detectCompletionShell()`、`formatCompletionHelpText()`、`resetUserDefaultKey()`、`resolveDefaultProviderSelection()`、`probeStartupAvailability()`。
- **S（约束与状态）**：参数校验、MCP 编译、后端握手与会话建立全部成功后才进入 TTY raw mode；`ephemeral` 单次覆写禁止回写用户配置；`--dsh-home` 仅允许主对话使用（`setting`/`login`/`logout` 拒绝），通过覆写 `DSH_HOME` 解析数据根且不触发临时凭据隔离；`completion` 省略 shell 时按 `$SHELL` 推断，无法推断则报错退出 1；`update` 默认拒绝更新非托管开发目录（显式 `--dir`/`DSC_INSTALL_DIR` 或 `--force` 放行），脚本先落到私有临时目录 `0700` 校验 `#!` 后以继承 stdio 执行并在 `finally` 清理；`about` 在非 TTY 下直接打印静态卡片，不启动后端；帮助文本与提示统一使用 `dsc` 命名并保留 `DST_*` 环境变量兼容；settings 顶层/`defaults`/`providers[].models[]` 的未知键读入保留且在保存、默认项重置（`resetUserDefaultKey`）、删服务商（`removeUserProvider`）时无损回写、空 `defaults`/`providers` 容器不落盘（legacy 扁平 defaults 键迁移入 `defaults`），已知字段仍严格校验并抛 `SettingsStoreError`；`cliOverride.model` 在 project/user/account/firstCustom 各回退分支均作为首选模型；`probeStartupAvailability` 失败即抛出而不伪装 `signed-out`/空凭据，`runCli` 外层 `catch` 经 `closeAll()` 关停后端后重抛。

### cli-mcp-and-supervisor

- **覆盖路径**：`src/cli/mcp-compiler.ts`, `src/cli/patch-builder.ts`, `src/cli/profile-bootstrap.ts`, `src/cli/supervisor.ts`, `src/cli/dsh-compat.ts`, `tests/cli/mcp-compiler.test.ts`, `tests/cli/patch-builder.test.ts`, `tests/cli/supervisor.test.ts`, `tests/smoke/bridge-smoke.test.ts`
- **F（职责）**：跨 `--cwd` 多层项目 MCP 发现与 `${credential:VAR}` 零明文编译、私有 `dsh-cli` profile / runtime patch 生成、POSIX 进程组托管 `dsh` 子进程，以及 `dshCompat` 兼容元数据的单一事实源读取与版本分类；不负责修改用户全局配置。
- **R（关系）**：通过 `src/protocol/ndjson.ts` / `socket-engine.ts` 与 `src/bridge/` 建立 Unix Socket 握手；`dsh-compat.ts` 从根 `package.json` 读取 `dshCompat`（`recommended`/`min`/`maxExclusive`），被 `supervisor.ts`、`install.sh` 与 `scripts/sync-dsh-metadata.mjs` 共同消费；由 `tests/smoke/` 与 `tests/e2e/` 验证真实进程组回收，`tests/cli/supervisor.test.ts` 覆盖版本分类与拒绝畸形元数据。
- **A（动作与入口）**：`compileProjectMcp()`、`buildRuntimePatch()`、`ensureBaseProfile()`、`DshSupervisor`、`probeDshVersion()`、`readDshCompatMetadata()`、`parseSemver()`、`compareSemver()`、`classifyDshVersion()`、`DSH_COMPAT_MIN`/`DSH_COMPAT_MAX_EXCLUSIVE`/`DSH_RECOMMENDED_VERSION`。
- **S（约束与状态）**：`dshCompat` 缺失、非法或 `min >= maxExclusive` 均硬报错，无硬编码版本回退；`probeDshVersion()` 对 `too-old`/`too-new`/`unknown` 返回警告并 best-effort 继续，无法执行 `--version` 抛 `DSH_NOT_FOUND`；`maxExclusive` 按半开区间处理（正式版 `X.Y.Z` 实际排除 `>= X.Y.(Z+1)-0`）；persisted provider 与自定义路由仅在显式配置时输出 `contextWindow`/`maxTokens`；永不修改 `~/.dsh/cordis.patch.yml`、`~/.dsh/.credentials.yaml` 或其他 profile；退出与后端崩溃时向 `-pgid` 统一回收孙进程并清理临时目录；凭据启动失败附加 `0600` 与备份恢复提示；MCP 编译对未设置的 `startupTimeoutMs`/`reconnect`/`toolLoading` 一律省略出 spec，交由上游 DSH `mcp-manager` 默认值生效，本地不做数值兜底；显式值严格校验并抛 `INVALID_MCP_FIELD`（`startupTimeoutMs` 正安全整数、`reconnect.maxAttempts` 安全整数且 `>= 1`、`initialDelayMs`/`maxDelayMs` 有限数且 `>= 1`、`toolLoading` 仅 `'eager' | 'on-demand'`）；stdio 与 streamable-http 双 transport 共享同一 `McpReconnectOptions` 策略直通。

## distribution

### distribution-install-and-upstream

- **覆盖路径**：`install.sh`, `package.json`, `mise.toml`, `scripts/sync-dsh-metadata.mjs`, `scripts/check-dsh-upstream.mjs`, `docs/upstream-follow-sop.md`, `README.md`, `README.en.md`, `tests/cli/update-and-install.test.ts`
- **F（职责）**：提供 `dsc` 一键安装/更新/卸载脚本（含 `dsh` 推荐版本安装或切换、shell 补全安装、遗留 `dst` 软链清理）与 DSH 上游跟版工具链：根 `package.json` 的 `dshCompat` 是唯一版本元数据源，同步脚本以标记区块刷新 README 与手册技能，上游检查脚本对比 npm dist-tag 并打印升级指南链接；不负责业务运行时代码。
- **R（关系）**：`package.json` 的 `dshCompat` 同时被 `src/cli/dsh-compat.ts`、`src/cli/supervisor.ts` 与 `install.sh` 读取；`mise run dsh:upstream` 调用 `check-dsh-upstream.mjs`；`node scripts/sync-dsh-metadata.mjs --check` 已加入 `pnpm run check:static`；`docs/upstream-follow-sop.md` 描述完整跟版流程；`tests/cli/update-and-install.test.ts` 覆盖安装器沙箱 E2E、兼容元数据单一来源与文档同步。
- **A（动作与入口）**：`install.sh [--yes|--upgrade-dsh|--skip-dsh|--dir|--bin-dir|--ref|--repo|--uninstall]`、`load_dsh_compat()`、`backup_dsh_storages()`、`check_dsh_semver_compat()`、`install_shell_completion()`、`remove_legacy_dst_link()`、`node scripts/sync-dsh-metadata.mjs [--check]`、`node scripts/check-dsh-upstream.mjs [--json]`、`mise run dsh:upstream`。
- **S（约束与状态）**：`install.sh` 无硬编码版本回退，`DSH_RECOMMENDED_VERSION`/`DSH_COMPAT_MIN`/`DSH_COMPAT_MAX_EXCLUSIVE` 环境变量覆盖优先于 `package.json`；切换全局 `dsh` 版本前只读备份 `storages/workspace.json` 与存在的 `schedule.json` 到 `.compat-backup/<时间戳>/`（目录 `0700`、文件 `0600`，不删既有备份），备份失败则中止自动安装/切换；卸载仅移除 `dsc` 软链、托管目录与含 `Generated by dsc completion` 标记的补全文件，保留 `dsh` 与 `~/.dsh`；`sync-dsh-metadata` 要求每个标记恰好一对否则失败；`check-dsh-upstream` 查询失败必须非零退出，不得误报「已是最新」；上游 tag 只用于发现候选，`dshCompat` 始终钉死精确版本；`min <= recommended < maxExclusive`；全局切换 `dsh`、推送远端与打 tag 须先经 Human 确认。

## bridge

### bridge-cordis-anticorruption

- **覆盖路径**：`src/bridge/index.ts`, `src/bridge/session-adapter.ts`, `src/bridge/control-adapter.ts`, `src/bridge/dsh-types.ts`, `src/bridge/bundled-skills.ts`, `skills/dsc-manual/`, `documents/`, `tests/bridge/`, `tests/smoke/bridge-smoke.test.ts`
- **F（职责）**：唯一允许引用 `@deepseek-ai/*` 的防腐层 Cordis 插件，隔离 DSH 内部服务（sessions、approval、userQuestions、llm、deepseekAccount、webServer、skills、credentials、MCP），对外暴露 NDJSON RPC（含 `account.*` OAuth PKCE 适配与 `logoutGraceMs` 宽限、`provider.discoverModels`、`runtime.refreshProviders` 并行共享超时）；`foldHistory()` 保留 `tool/call` 入参与事件交替顺序（`steps`），`normalizeLocalizedText()` 归一化审批多语言 `displayReason`；流式事件按 `attemptId` 追踪并在重试切换 attempt 时发出 `turn.stream-reset`；`turn/end` 由 `mapTurnEndReason()` 映射结束原因（`max-tokens` 转为带截断说明的错误）；`compact` 成功后尽力发出刷新后的 `status.updated`；内置技能提供器注册 `dsc-manual`（rank 600）并向技能正文追加 `documents/*.md` 绝对路径参考。
- **R（关系）**：仅依赖 `src/protocol/` 契约与 DSH 运行时服务；严禁被 `src/cli/`、`src/tui/`、`src/protocol/` 或 `bin/` 直接导入；`tests/bridge/session-runtime-events.test.ts`、`turn-end-reason.test.ts`、`bundled-skills.test.ts` 覆盖尝试重置、结束原因与技能注册；`skills/dsc-manual/SKILL.md` 的版本标记区由 `scripts/sync-dsh-metadata.mjs` 同步。
- **A（动作与入口）**：Cordis 插件 `dsh-cli-bridge`（`Config` / `inject`）、`createSessionAdapter()`、`createControlAdapter()`、`mapTurnEndReason()`、`foldHistory()`、`registerBundledSkills()`、`parseBundledSkillMarkdown()`、`resolvePackageRoot()`。
- **S（约束与状态）**：所有内部异常与断连须转换为强类型 `ProtocolError`；禁止在 `package.json` 声明 `@deepseek-ai/*` 依赖；`turn.stream-reset` 仅当同一 turn 内 `attemptId` 切换且旧 attempt 已发出过 delta（文本/推理/工具参数）时触发，空或缺失 `attemptId` 保持旧行为，`turn/start`、`turn/end` 与会话切换重置追踪且不跨会话泄漏；`compact` 状态刷新失败静默且仍返回成功；内置技能 rank 600 低于项目/用户技能，同名冲突时项目/用户技能优先，`resourceBase` 指向安装目录 `documents/`；模式目录过滤 `preset.id === 'cordis'` 与 `preset.broken !== undefined` 的坏预设（`DshAgentPresetInfo` 为 `{ id, name?, description?, broken? }`），内建模式保留中文 `MODE_METADATA`，未知预设回退上游 `preset.name ?? preset.id` 与 `preset.description`。

## tui

### tui-alt-screen-app-and-chrome

- **覆盖路径**：`src/tui/app.ts`, `src/tui/renderers.ts`, `src/tui/diff-lines.ts`, `src/tui/activity-wave.ts`, `src/tui/process-store.ts`, `src/tui/sidebar.ts`, `src/tui/process-inspector.ts`, `src/tui/process-tree-model.ts`, `src/tui/autocomplete.ts`, `src/tui/overlays.ts`, `src/tui/status-bar.ts`, `src/tui/banner.ts`, `src/tui/input-parser.ts`, `src/tui/theme.ts`, `src/tui/about-screen.ts`, `tests/tui/ansi-flicker.test.ts`, `tests/tui/activity-wave.test.ts`, `tests/tui/process-store.test.ts`, `tests/tui/process-inspector.test.ts`, `tests/tui/autocomplete.test.ts`, `tests/tui/input-parser.test.ts`, `tests/tui/renderers.test.ts`, `tests/tui/about-screen.test.ts`, `tests/tui/stream-attempt-reset.test.ts`, `tests/tui/overlay-bounds.test.ts`, `tests/tui/turn-settle-queue.test.ts`, `tests/tui/overlay-bounds.test.ts`, `tests/tui/sidebar-process.test.ts`, `tests/tui/process-inspector-characterization.test.ts`, `tests/tui/process-tree-model.test.ts`
- **F（职责）**：主对话屏基于 `DshAltScreenTui`（`TuiAltScreen`）+ `VStack` 布局：上方 `ScrollView(transcript, { follow: 'end', primary: true })` 独立滚动区（上滚暂停跟底并渲染 `renderScrollToEndIndicator()` 回底提示），下方 `bottomDock`（`LiveActivityBar` 浪花 + `InlineCardSlot` 卡片 + `DshEditor` + `StatusBar`）物理固定在视口底部；负责 Codex 风格过程折叠、`B1 Gentle Surf` 拍岸浪花与 3s 滞回、2 行自适应底栏、`Ctrl+L` 底部 Quote Mode（优先消费主屏活跃选区）、`Shift+→` 通用 `SidebarController`（`Quotes`/`Process` Tab）与 `Ctrl+T` `ProcessInspectorController`、`/about` 关于屏与独立 `dsc about` 关于屏（30 列浪花卡片、时段昼夜主题、OSC 11/`COLORFGBG` 明暗探测）、Kitty Key Release 拦截、补全与浮层；`turn.stream-reset` 到达时回滚未提交的流式尝试（撤下未提交 Markdown 块、丢弃未启动工具 delta 与当前尝试段、恢复此前已提交文本）；`SidebarController` Process Tab 与 `ProcessInspectorController` 两屏过程详单共享 `src/tui/process-tree-model.ts` 的无样式纯模型（`ProcessTreeNode`/`buildProcessTreeNodes` 节点切分、连续 assistant 拼接与 id 公式、纯文本标题 `processTreeNodeTitle`、文本清洗 `sanitizeProcessText`/`inlineProcessText`、视口滚动夹紧 `computeProcessViewportScroll`），两控制器各自保留焦点、展开、滚动状态与分组头、节点行、详情渲染、键位及 toggle 策略差异。
- **R（关系）**：通过 `ClientEngine` 消费后端事件；`assistant-delta` 经 `StreamCoalescer`（40ms）合帧，非流式主屏写入经统一顺序屏障先 `flushNow()`；打开 Sidebar/Inspector/About 前调用 `tui.suspendForSubscreen()` 并以 `manageAltScreen: false` 共享同一 AltScreen，关闭后 `tui.resumeFromSubscreen()` 恢复；独立 `dsc about` 使用 `AboutScreenController` 自管 AltScreen（`manageAltScreen: true`）并异步探测 `dsh --version`；退出时 `tui.stop({ preserveScreen: true })`（副屏打开中退出走 `forceExitAltScreen()`）。
- **A（动作与入口）**：`DshTuiApp`（含 `openAboutScreen()`、`resetActiveStreamAttempt()`、`turn.stream-reset` 处理）、`DshAltScreenTui`、`DshEditor`、`TranscriptContainer`（含 `removeAssistantMarkdown()`）、`LiveActivityBar`（含 `discardUnstartedToolDeltas()`）、`TurnProcessStore.discardCurrentAttemptSegment()`、`renderScrollToEndIndicator()`、`computeMutableBandBudget()`、`StatusBar`、`SidebarController`、`ProcessInspectorController`、`AboutScreenController`、`SurfWaveEngine`、`renderAboutCardLines()`、`formatStaticAboutText()`、`probeCoreVersion()`、`detectAppearanceFromEnv()`、`parseOsc11Appearance()`、`computeAboutNightWeight()`、`formatVersionTag()`。
- **S（约束与状态）**：启动期与运行期严格 `clear2J=0, clear3J=0`（含副屏共享 AltScreen 交接往返零 `1049h`/`1049l`/`2J`，启动改用 `tui.startWithoutClear()`），DEC 2026 `\x1b[?2026h`/`\x1b[?2026l` 成对闭合，浪花 80ms 跳帧不改写上方 `ScrollView` 行，上滚后后台流式不抢 `scrollTop`；退出含 `\x1b[?1049l` 且不向主屏倾倒对话；副屏/关于屏期间仍冻结 `activeAssistantMd` 并以 `deferredMainOps` 延迟重放；`turn.stream-reset` 忽略过期 `turnId`、空闲态与其他 turn，不删除更早轮次与已提交工具步骤；`uncommittedAssistantBlocks` 冻结引用使重试可精确移除刚插入的 Markdown 块并重建分隔符；`TranscriptContainer.removeAssistantMarkdown()` 删除目标块及其分隔符且不留下空块；关于屏只接受 Esc/q/Enter/Ctrl+C 关闭，忽略 Kitty Key Release、SGR 鼠标事件并消费异步 OSC 11 探测响应；底部状态栏在 `rows <= 9` 或卡片态降级为 1 行。窄终端渲染不变量：`SidebarController` 发射帧行数 `<= max(1, floor(真实行))`、每行宽度 `<= max(1, floor(真实列))`（`0`/`NaN` 收敛为 1 而非回落 100x30；内部 20x6 虚拟网格不变，常规终端输出字节级一致）；`bottomLeftOverlayOptions` 宽度 `<= max(1, floor(termWidth)||1)`，各浮层组件 `render(width)` 与 `DshEditor` Quote 框输出行均 `truncateToWidth` 到传入宽度；`QuestionCard` 自定义输入按码点封顶 500 字（`Array.from`，不拆 surrogate 对），超限且编辑中时在头部追加可见警示 ` · [已达 500 字上限]`。回合本地收尾统一由 `settleLocalTurn()` 复位运行状态/卡片/工具区，正常 `turn.finished`（含 error）、取消未生效的本地兜底与 `sendTurn` 失败路径均推进 `flushNextQueuedTurn()`（断连 `handleDisconnect` 清空队列不发送）；`maybeSavePrefs` 的同步抛错与异步 rejection 统一在 transcript 追加可见 `保存偏好失败` notice；`handleEvent`/`runBuiltinCommand`/`dispatchMainOp` 的封闭联合 switch 均含编译期 `never` 穷尽检查（`account.updated` 在主屏显式忽略但触发末尾刷新）。独立 `dsc setting`（`setting-app.ts`）与 `onboarding.ts` 仍使用 `TuiMainScreen` Inline。`src/tui/process-tree-model.ts` 共享层禁止放入样式渲染、焦点恢复与 toggle 差异策略；`tests/tui/sidebar-process.test.ts`、`tests/tui/process-inspector-characterization.test.ts`、`tests/tui/process-tree-model.test.ts` 表征与契约基线文件由汇合门禁约束为冻结只读，改动须回流原创建 Milestone。

### tui-alt-screen-primitives

- **覆盖路径**：`src/tui/alt-screen-tui.ts`, `src/tui/stream-coalescer.ts`, `src/tui/clipboard.ts`, `tests/tui/alt-screen-primitives.test.ts`
- **F（职责）**：提供 `DshAltScreenTui` 子类（副屏共享 AltScreen 交接、`startWithoutClear()` 无清屏启动、`onBeforeRender` 钩子、`readActiveSelectionText()` 受控读取选区、`forceExitAltScreen()` 与交接期 `process.on('exit')` 同步退屏兜底）、`StreamCoalescer` 流式合帧器与 `writeSystemClipboard()` 原生剪贴板写入（macOS `pbcopy` / Linux `wl-copy`/`xclip`/`xsel`，供调用方回退 OSC 52）。
- **R（关系）**：`DshAltScreenTui` 继承 `@earendil-works/pi-tui` `TuiAltScreen`，通过临时包装 `terminal.write` 在交接期剥离 `1049h`/`1049l`（恢复时连同 `2J`）但完整执行父类 `stop`/`start` 状态机；`startWithoutClear()` 仅在 `super.start()` + `renderNow()` 期间过滤 `2J`；同步退屏优先调用 `terminal.restoreOnExit(prefix, suffix)`，无该方法时回退同步写完整重置序列。
- **A（动作与入口）**：`DshAltScreenTui`（`startWithoutClear` / `suspendForSubscreen` / `resumeFromSubscreen` / `forceExitAltScreen` / `readActiveSelectionText` / `renderNow`）、`StreamCoalescer`（`push` / `flushNow` / `clear` / `dispose`）、`writeSystemClipboard()`。
- **S（约束与状态）**：`onBeforeRender` 只在 `renderNow()` 触发（不在 16ms `doRender` 循环内透支合帧窗口）；`StreamCoalescer` 默认 `intervalMs = 40` 且定时器 `unref()`；退屏恢复序列覆盖 `2026l`、鼠标追踪 `1000/1002/1003/1006l`、`1004l`、`7h`、`25h`、`2004l`、Kitty `<u` / modifyOtherKeys `>4;0m` 与 `1049l`。

### tui-quote-review

- **覆盖路径**：`src/tui/quote-store.ts`, `src/tui/input-parser.ts`, `src/tui/clipboard.ts`, `src/tui/sidebar.ts`, `tests/tui/quote.test.ts`, `tests/tui/input-parser.test.ts`, `tests/tui/overlay-bounds.test.ts`
- **F（职责）**：引用草稿篮状态管理与标准 Markdown blockquote 组装；当前 `DshTuiApp` 的 Quote 交互为「主屏底部输入框 Quote Mode（`Ctrl+L` 进入，Kitty `108;...u` 经 `isQuoteTriggerKey()` 判定）+ `Shift+→` 通用 `SidebarController`（`Quotes`/`Process` Tab）」；旧 `QuoteReviewController` 分栏评审已随 `quote-review.ts` 整体删除，其触发键判定逻辑并入 `input-parser.ts`。
- **R（关系）**：`QuoteStore` 挂载于 `DshTuiApp` 与 `SidebarController`；Quote Mode 取词优先级为主屏 `readActiveSelectionText()` > `classifyQuoteCapture()` 读系统剪贴板 > `extractHistorySnippets()`（`Ctrl+P`/`Ctrl+N`），发送时 Quotes 与编辑器草稿以 `---` 拼接。
- **A（动作与入口）**：`QuoteStore`、`assembleQuotesMarkdown()`、`isQuoteTriggerKey()`、`classifyQuoteCapture()`、`readSystemClipboard()`、`SidebarController`、`DshTuiApp.enterOrRefreshQuoteMode()`。
- **S（约束与状态）**：Quote Mode 空输入或 `Esc` 退出并恢复主屏草稿（350ms 防连击冷却），评论 `Enter` 仅存 Quote 列表；发送后或从主屏/Sidebar 发出时清空对应草稿并清理选区防复用；剪贴板引用按码点（`Array.from`）封顶 `MAX_QUOTE_CAPTURE_CHARS = 8_000` 并 `.trimEnd()`，仅封顶时置 `truncated: true` 且在状态栏提示「剪贴板引用已截断至 8000 字」；与 `lastQuotedClipboard` 去重使用封顶后的 `quoteText`（与已存引用口径一致），会话历史匹配使用完整清洗文本，截断只影响 `quoteText`。

### tui-setting-app

- **覆盖路径**：`src/tui/setting-app.ts`, `src/tui/onboarding.ts`, `tests/tui/setting-app.test.ts`, `tests/tui/onboarding.test.ts`
- **F（职责）**：独立 `dsc setting` Inline 配置管理 TUI（DeepSeek OAuth 账号 + 自定义 4 协议服务商二元管理、自动派生 `apiKeyEnv`、模型自动发现与降级手填、提交期原子写凭据）与首次启动无可用 Provider 的 Inline 引导工作流（`DshOnboardingApp`）；界面与提示统一使用 `dsc` 品牌命名。
- **R（关系）**：由 `src/index.ts` 在 `dsc setting` 与首次启动引导下启动，读写复用 `src/cli/settings-store.ts`、`src/cli/browser-open.ts` 与 `src/protocol/locale.ts`；与 `about-screen.ts`、主对话 TUI 分别独立，不导入 `src/bridge/` 或 `@deepseek-ai/*`。
- **A（动作与入口）**：`DshSettingApp`、`DshOnboardingApp`、`runOnboarding()`、`startAccountSignInFlow()`、`buildSettingPathEntries()`。
- **S（约束与状态）**：保持零闪烁 Inline 渲染（`clear2J=0, clear3J=0`）；`dsc setting path` 不得拉起后端 `dsh` 进程；`dsc setting`/`dsc login`/`dsc logout` 不接受 `--dsh-home`，凭据写入沿用 `~/.dsh/.credentials.yaml` 的掩码流程；`formatAccountStatusLabel` 对 `null`/`undefined`（尚未读到或首次读取失败）返回 `状态未知`，仅明确 `signed-out` 返回 `未登录`；`CustomProviderWizard` 编辑既有服务商时以 `baseProvider` 为基座合并（服务商级 `defaultContextWindow`/`defaultMaxTokens`/`defaultInput`/`reasoning`/`compat` 及未知字段、模型级 `compat` 及未知字段全部保留，`reasoningEfforts` 以向导草稿为准）；`SettingScreenView.render` 内部布局宽度保持 `>=20`，但所有输出行统一 `truncateToWidth(..., max(1, floor(width)||1))`，防止窄终端宽度溢出。

## guardrails

### repo-check-scripts

- **覆盖路径**：`scripts/check-boundaries.mjs`, `scripts/check-changelog.mjs`, `scripts/check-integration.mjs`, `CHANGELOG.md`, `tests/protocol/boundaries.test.ts`
- **F（职责）**：机械拦截跨层/禁包引用、`CHANGELOG.md` `Unreleased` 规范（中文无 Emoji，`## [Unreleased]` 段截止于下一个 `## [...]` 或 `## v...`/数字版本标题）与真实 `dsh` 集成测试入口；`check-integration.mjs` 在 `DSH_CLI_DSH_BIN` 未设置时默认探测 `/opt/homebrew/bin/dsh`，打印 `dsh under test` 版本并将解析后的二进制通过 `DSH_CLI_DSH_BIN`/`DSH_BIN` 注入 `build`、`test:smoke`、`test:e2e`。 `check-boundaries.mjs` 另在 `src/`、`bin/` 按大小写敏感拦截小写 `dst` 残留（大写 `DST_*` 兼容环境变量不受影响）。
- **R（关系）**：由 `mise.toml` 与 `package.json` 的 `check` / `check:static` / `check:integration` 统一触发（`check:static` 还包含 `sync-dsh-metadata.mjs --check`）；`tests/protocol/boundaries.test.ts` 与 `tests/e2e/`、`tests/smoke/` 共同验证。
- **A（动作与入口）**：`checkBoundaries()`、`mise run check`、`mise run check:static`、`mise run check:integration`、`node scripts/check-integration.mjs --probe-only`。
- **S（约束与状态）**：缺真实 `dsh` 二进制或 `--version` 输出为空时 `check:integration` 必须显式失败，严禁静默跳过；集成测试始终使用探测到的同一 `dsh` 二进制；`check-changelog.mjs` 以 `/^##\s+(?:\[|v?\d)/` 判定 Unreleased 段边界，空 Unreleased 不借历史版本条目误判通过（`tests/protocol/boundaries.test.ts` 以 `empty-v.md`/`ok-v.md` 固件守护）；`Unreleased` 内每条 `- ` 条目机械校验 ≤50 字、无中英文圆括号、分号 <2 处、含汉字、动作动词开头（`- 暂无未发布变更。` 占位豁免动词），校验脚本规则见 `release-workflow-and-conventions.md`。
