# Changelog

本文件记录 `dsh-cli`（`dst`）的重要变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [Unreleased]

- （暂无未发布变更）

## [0.1.1] - 2026-12-24

### Changed

- 主对话屏从 Inline Normal Buffer（`TuiMainScreen`）切换为 `@earendil-works/pi-tui` `TuiAltScreen`（`DshAltScreenTui`）：通过 `VStack` 将视口划分为上方 `ScrollView` 独立滚动区（`follow: 'end'`，上滚自动暂停跟底并显示回底提示）与下方物理固定底栏（活动浪花、审批/问卷卡片、输入框与自适应状态栏），长文上滚阅读时底栏始终固定在视口末行；启动期与运行期均保持零 `2J`/`3J` 清屏、DEC 2026 同步帧严格成对闭合，退出 `dst` 离开 Alternate Screen 且不向原 shell 倾倒对话文本（独立子命令 `dst setting` 与首次启动引导继续保持 Inline Normal Buffer）。
- 主屏流式输出引入 `StreamCoalescer` 40ms（约 25fps）合帧节流与统一顺序屏障：所有非流式正文写入（过程/工具块、卡片、回合结束、断连、本地取消或发送失败回退、运行中命令输出、进入副屏）及 `renderNow()` 执行前统一同步 `flushNow()` 保序，消除高频 token 逐字抖动并确保零丢字、零乱序。
- 主屏支持应用级鼠标拖选复制与划词直达 Quote Mode：拖选松手写入系统剪贴板（macOS `pbcopy`、Linux `wl-copy`/`xclip`/`xsel`，失败回退 OSC 52）；保留活跃选区时按 `Ctrl+L` 直接以选中文本进入底部 Quote Mode（取词优先级：主屏活跃选区、系统剪贴板、`Ctrl+P`/`Ctrl+N` 历史段落），无选区沿用既有回退链路。
- 副屏（`Shift+→` 通用 Sidebar 与 `Ctrl+T` Process Inspector）改为共享主屏 Alternate Screen（`manageAltScreen: false`）：主屏与副屏往返切换零 `1049h`/`1049l` 闪回、零 `2J` 清屏；副屏交接期间通过同步 `process.on('exit')` 钩子与 `forceExitAltScreen()` 执行完整退屏恢复序列，`process.exit()` 或异常退出时可同步恢复鼠标追踪、autowrap、光标显隐与键盘协议并退出 Alternate Screen。

### Added

- 独立 `dst login` / `dst logout` 账号命令：`dst login` 以 `enableWebServer: true` 启动后端，先订阅 `account.updated` 缓冲再发起 `accountSignIn` 并按 `attemptId` 对账，自动打印授权链接并通过可注入 `openUrl` 拉起浏览器；已登录直接提示账号状态退出 0，成功、失败、取消或过期均输出清晰中文原因并干净回收进程组。`dst logout` 立即清除本机账号凭据、经 Bridge 内置宽限窗口尽力通知平台撤销后干净退出。
- 首次无可用 Provider 时的原地 Inline 引导（「登录 DeepSeek 账号」/「添加模型服务商」）：创建 `DshOnboardingApp` 前确保 `webServer` 就绪（必要时先干净 `shutdown` 旧后端再以 `enableWebServer: true` 重启，信号处理始终指向最新活跃后端引用）；登录成功后调用 `refreshProviders` 刷新目录并以 `deepseek-account` 直接进入对话，添加自定义服务商成功后写入 `defaults.provider` 与默认模型、重载新后端进入对话，取消则回收后端退出 0。非 TTY 环境直接输出 `dst login` / `dst setting provider` 指引并以退出码 1 干净退出。
- 内置只读手册技能 `dst-manual`（`skills/dst-manual/SKILL.md` + `src/bridge/bundled-skills.ts`）：在 Bridge 层以 `BUNDLED_SKILL_RANK`（600）挂载至 DSH 全局技能目录，平时仅暴露极简触发描述，用户提及配置模型/Provider、DeepSeek OAuth、MCP、更新卸载或排错时可由 Agent 自动按需加载或通过 `/dst-manual` 手动呼出，并动态附带 `documents/` 真实绝对路径作为单一事实源。
- 一键安装、更新与卸载脚本 `install.sh` 及在线更新子命令 `dst update`：默认通过 HTTPS 克隆至 `${XDG_DATA_HOME:-$HOME/.local/share}/dsh-cli` 并软链至 `~/.local/bin/dst`，自动校验 `git` 与 Node.js 版本、优先 `pnpm >= 10` 并支持无 `pnpm` 自动回退 `npm --no-package-lock`、内置 `@deepseek-ai/dsh` 兼容范围检查（推荐基线 `0.3.0-rc.4`，兼容 `>=0.3.0-rc.0 <0.4.0` 且严格排除 `0.4.0-*` 预发布；缺失询问安装、过旧/过高分别提示并默认保留用户固定版本、`dsh` 安装升级失败不阻断 `dsh-cli` 本体更新）、更新采用 `git merge --ff-only` 与脏工作区拦截、`--uninstall` 仅卸载 `dsh-cli` 且绝不触碰 `dsh` 本体与 `~/.dsh`。
- Codex 风格过程流 TUI：主屏 1 行阶段汇总（`Thought for Xs` / `Worked for Xs · N commands · M reads · J skills`）、单行文件编辑 Diff 摘要与失败报错显露、过程块内部零空行，以及 2 行自适应底栏（模型/分支/路径 + 权限/Plan/Mode，第 2 行左动态显隐 `ctrl+t 展开过程`/瞬时提示、右自适应 `context`/`ctx` 10 格 `U+25AE`/`U+25AF` 进度条，矮屏自动降级 1 行）。
- `Ctrl+T` 过程详单工作台（Alternate Screen）：完整展示思考原文、工具参数、`skill`/`bash` 语义摘要、无截断行级 Diff、失败与挂起态，实时会话与 `/resume` 历史完全同构，副屏期间冻结主屏活动块并延迟重放后台事件以维持零清屏（`clear2J=0, clear3J=0`）。
- 三色四韵律 `B1 Gentle Surf` 连续相位拍岸浪花活动指示：按思考（DSH 蓝舒缓拍岸）、查阅（清透青平缓小浪）、行动（暖琥珀急浪）与等待（清透青平稳涌动海面）切换色板与波形速率，跨状态切换保持相位连续不中断，并内置 3 秒状态滞回缓冲防短暂间隙闪现。
- TUI 分栏引用评论工作台（Quote Split Review）：主屏按 `Ctrl+L`（同时兼容 Kitty 协议 `Cmd+L`/`Super+L`）进入 Alternate Screen 响应式分栏（宽屏左右分栏、窄屏自动上下分栏），支持鼠标拖选与键盘 `v` 行选且不弹窗打断、显式 `Ctrl+L` 生成右侧引用卡、左右锚点双向联动、选择性发送（保留未勾选草稿）、一键全发、防误碰二次确认清理（全清/仅清未勾选），以及主屏输入框右上角 `Quote +N` / `Quote sel/total` 草稿徽标与自动 Markdown 合并发送，同时保持主屏 Inline 零清屏闪烁（`clear2J=0, clear3J=0`）。
- 独立 TypeScript 终端客户端 `dst`（`dsh-cli`），采用 Route B 架构：`@earendil-works/pi-tui` Inline Normal Buffer 前端进程 + 独立 POSIX 进程组托管的 DSH Cordis Bridge 子进程（经 `0600` Unix Domain Socket NDJSON 通信）。
- 底部固定输入区（`ViewportSpacer`）与 Claude Code / Codex 风格布局：顶部保留不可变 `BannerHeader`（内置 Sketch `LOGO-v2` 16x12 半块像素 Logo），底部固定输入框与单行状态栏，全尺寸终端保持零清屏闪烁与 Ghostty 原生滚动复制。
- 独立用户设置文件 `$DSH_HOME/config/dsh-cli/settings.json`（对齐 DSH 单一根目录规范，兼容旧 `~/.config/dsh-cli/prefs.json` 只读回退迁移），统一承载 `defaults`（默认模型、推理强度、权限、预设模式）与持久化 `providers`（内置 pi-ai 目录厂商与自定义兼容网关，零明文密钥）。
- 独立 Inline TUI 设置入口 `dst setting [provider|default|mcp|path]`（别名 `settings`）：支持新增/编辑/删除内置与自定义模型提供商、通过 Bridge 凭据 RPC（`credentials.describe` / `credentials.set`）掩码读写 `~/.dsh/.credentials.yaml`、配置默认偏好、按来源层查看与重启 MCP 服务，以及纯本地秒开路径体检（`dst setting path`）。
- 五级配置优先级裁决（`CLI > DSH_CLI_* > 项目配置 (.dsh/cli.json > .agents/dsh-cli.json > .dsh-cli.json) > 用户设置 ($DSH_HOME/config/dsh-cli/settings.json) > DSH 默认`）、`ephemeral` 单次覆写零回写保护、自定义 `pi-ai` 路由（含 `--models`、`--reasoning-efforts`、`--no-reasoning`）与零明文临时凭据隔离（`--env-credentials`）。
- 多层合并 MCP 自动发现（DSH 原生 `cordis.patch.yml` > `.dsh/mcp.json` > `.agents/mcp*.json` > `.mcp.json` > `$DSH_AGENTS_HOME/mcp*.json`）、`${credential:VAR}` 零明文编译与 `@deepseek-ai/dsh-mcp-manager/server` 独立行无损注入，支持 `/mcp` 状态查看与 `/mcp restart <name>` 重启。
- DSH 原生预设模式 `/mode`（`standard` 默认无底栏标识、`chat`、`ptc`、`minimal`，屏蔽 `cordis`），切换时明确提示将创建新会话并保留上方历史记录。
- 按需 `/plan` 规划模式：关闭时底栏完全隐藏，开启或排队时与权限标记并列以紫色高亮展示；不支持 Plan 的模式（`chat` / `minimal`）给出友好提示。
- `Shift+Tab` 循环切换常用三档权限（`read-only` / `workspace-write` / `auto`），`danger-full-access` 保留给 `/permission` 手动选择防误碰。
- 行内多技能语法 `/skill-a /skill-b`、零 `fd` 依赖 `@files` 模糊补全（过滤 Unix 路径与邮箱）、全宽零穿帮交互面板（`/models` 支持 `Tab` 切提供商与 `←/→` 联动调 Effort，`/effort` 采用 `Faster ─▲─ Smarter` 水平滑块，`/mode` 与 `/permission` 采用两行卡片完整折行排版，以及 `/worktree`、`/resume`）、审批与多问题交互卡片、以及 `Esc` 轮次取消与空闲双击 `Ctrl+C` 优雅退出。
- POSIX 进程组托管回收：正常退出或后端崩溃（`SIGKILL`）时向 `-pgid` 统一回收 `dsh` 及同组 stdio MCP 孙进程并清理私有临时目录。
- Day 0 确定性工程护栏：`mise.toml` 统一入口（`check:static` / `check` / `check:integration`）、物理边界门禁、Changelog 机械校验、精简 `AGENTS.md`、隔离 `DSH_HOME` 14 项 Bridge 冒烟测试与真实 `dsh` 生产链 E2E 回归测试。

### Changed

- 引用评论（Quote）交互重构与通用 Sidebar 升级：`Ctrl+L`（及 Kitty `Cmd+L`）改为在主屏底部复用输入框进入品牌主色完整包裹框的 Quote Mode（自动读取剪贴板并支持 `Ctrl+P`/`Ctrl+N` 拾取历史段落，评论后 `Enter` 仅存入 Quote 列表而不进入对话，空输入或 `Esc` 退出并恢复主屏草稿，内置 350ms 防连击冷却且主屏空输入不再误发 Quotes）；移除输入框顶边冗余 `Quote +N` 徽标，统一由底栏展示 `view quote (N) ⇧→`；新增带顶部 Tab Bar（`Quotes` / `Process`）的通用 Sidebar（`Shift+→` 打开、`Shift+←`/`Esc` 关闭），支持最小宽度保护、小视图整屏覆盖（`< 100` 列）及底部动作栏焦点确认发送（`[send select]` / `[send all]`），同时补充编辑 `Esc` 取消还原与删除单步 `u` 撤销；无论从主屏还是 Sidebar 发送，若输入框同时存在草稿文本，统一以 `---` 分割线拼在 Quotes 之后一并发送并清空输入框。
- TUI 浅色/深色终端色彩适配：提取品牌主色调 `BRAND_PRIMARY_HEX`（`#3377ff`），移除主屏用户消息硬编码深色底条（`#232a34`）以及 Quote Mode、Sidebar 的硬编码深色背景块，统一使用终端默认背景、主色调前景与反色高亮，确保浅色与深色终端视觉一致。
- 常规 `dst` 启动默认 Provider 按确定性顺序裁决（彻底禁用 `deepseek-official`，`agent-default-model` 指向 `deepseek-account`）：`CLI/Env 覆写 > 项目配置 > 上一次 defaults.provider（可用）> deepseek-account（credential-stored）> 按 ID 字典序首个可用自定义 Provider 及其首个模型 > 首次启动引导`；自定义 Provider 可用性校验目录模型非空、无错误及已声明 `apiKeyEnv` 凭据已配置（`credentials.describe`），已删除或已禁用的默认值自动忽略并向下回退。`dst setting`（`path` 分区除外）启动后端时传 `enableWebServer: true`。
- 统一 `DshSupervisor` 运行时与 `install.sh` 的 `dsh` 版本兼容校验口径（`>=0.3.0-rc.0 <0.4.0`，基线升级至实测通过的 `0.3.0-rc.4`），并在后端 `dsh` 探测失败或启动崩溃报错中补充明确归因与排查指引。
- 历史协议保真：`HistoryTurn` 新增 `steps` 顺序记录思考、工具与正文，`HistoryToolEntry` 新增 `argumentsJson` 与 `finished`，区分挂起/中断与失败态。
- 配置与 MCP 发现体系统一对齐「DSH 规范 > `.agents/` 通用目录 > 自建配置」优先级；MCP 注入从覆写 `mcp-manager.config.servers` 升级为逐台 `insert` `@deepseek-ai/dsh-mcp-manager/server` 独立行，完整保留用户全局 MCP。
- TUI `/` 与 `@` 补全移除 `[cmd]`、`[skill]`、`[file]` 标签前缀，改为结构化内部类型判定，并在 skill 描述前增加 `skill: ` 前缀。
- 命令描述（TUI `/` 内置命令补全与 `dst --help`）按终端语言环境（`LC_ALL` > `LC_MESSAGES` > `LANG`）自动适配，默认英文，支持中文（`zh*`），其余不支持语言回退英文。
- 同步 Sketch `LOGO-v2`（`4460F4F3-16AB-4BBB-80C4-5216F0E26235`）最新 16x12 半块像素 Logo 矩阵与调色板（`#144bb8` / `#3377ff` / `#80aaff` / `#b3ccff`）。
- 重构全部 TUI 选择浮层（`/models`、`/effort`、`/mode`、`/permission`、`/worktree`、`/resume`）为全宽零穿帮面板（上下主题蓝分割线，彻底消除底层编辑器残线与 68 列截断），融合 Kimi 排版与 Claude 风格 Effort 水平滑块。

### Removed

- 移除过渡导出 `BUILTIN_PI_AI_PROVIDERS`、`SettingAppContext.builtinProviders` 属性与 `BuiltinProviderPreset` 类型，内置厂商菜单代码引用清零。

### Fixed

- 修复主屏内容超过一屏后底栏（输入区与状态栏）在 autocomplete 开关、多行输入清空、卡片关闭或工具活动行收起时悬空/漂移的问题：`ViewportSpacer` 改为高水位贴底并随 `/clear` 重置；同时移除状态栏权限徽标前的双三角箭头前缀（`U+25B6` 重复两次），为右侧增加对称安全边距避免行尾 pending-wrap 隐患。
- 修复支持 Kitty Keyboard Protocol Flag 2 的终端（如 Ghostty/Rex）中按键松手事件（Key Release）未被主屏与副屏输入监听过滤，导致按 `Ctrl+T` 秒关详单、按 `Space` 秒折叠及单次 `Ctrl+C` 误触发退出的问题。
- 修复 DSH `auto-review` 与 `sandbox` 审批请求携带多语言对象 `displayReason` 导致 `ApprovalCard` 渲染抛出未捕获异常，以及 `onFatal` 与 `bin/dst.js` 退出竞态吞掉错误栈导致静默自动退出的问题。
- 修复启用 `@deepseek-ai/dsh-sdk-preset` 后因 Host 顶层 `skill-filesystem` 被禁用、Bridge 仅在 `runtime.init` 无 `scope` 查询 `ctx.skills.list()` 导致无法加载 `~/.agents/skills` 及项目级技能目录的问题；改为在 `session.create` / `session.resume` / `worktree.action` 携带当前 `scope: agent` 与 `cwd` 拉取并同步刷新 TUI 技能补全目录。
- 修复空闲态键入 `/`（如 `/pro`）及 `@` 时因编辑器预算未同步更新导致补全下拉列表被裁为 0 行的问题。
- 修复 `ephemeral-credentials.yaml` 缺少 DSH `0.3.0-rc.2` 要求的 `version: 1` 头、异步发轮状态竞态、`/new` 与 `/clear` 连续会话 `turnId` 去重碰撞、断连日志路径截断、非断连报错误判及 `waitForSocketAndConnect` 未解包 `ProtocolError.cause` 错误码导致瞬态重试失效等问题。
