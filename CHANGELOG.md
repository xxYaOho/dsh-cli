# Changelog

本文件记录 `dsh-cli`（`dst`）的重要变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [Unreleased]

### Added

- TUI 分栏引用评论工作台（Quote Split Review）：主屏按 `Ctrl+L`（同时兼容 Kitty 协议 `Cmd+L`/`Super+L`）进入 Alternate Screen 响应式分栏（宽屏左右分栏、窄屏自动上下分栏），支持鼠标拖选与键盘 `v` 行选且不弹窗打断、显式 `Ctrl+L` 生成右侧引用卡、左右锚点双向联动、选择性发送（保留未勾选草稿）、一键全发、防误碰二次确认清理（全清/仅清未勾选），以及主屏输入框右上角 `Quote +N` / `Quote sel/total` 草稿徽标与自动 Markdown 合并发送，同时保持主屏 Inline 零清屏闪烁（`clear2J=0, clear3J=0`）。
- 独立 TypeScript 终端客户端 `dst`（`dsh-cli`），采用 Route B 架构：`@earendil-works/pi-tui` Inline Normal Buffer 前端进程 + 独立 POSIX 进程组托管的 DSH Cordis Bridge 子进程（经 `0600` Unix Domain Socket NDJSON 通信）。
- 底部固定输入区（`ViewportSpacer`）与 Claude Code / Codex 风格布局：顶部保留不可变 `BannerHeader`（内置 Sketch `LOGO-v2` 16×12 半块像素 Logo），底部固定输入框与单行状态栏，全尺寸终端保持零清屏闪烁与 Ghostty 原生滚动复制。
- CLI 五级优先级裁决（`CLI > DSH_CLI_* > .dsh-cli.json > ~/.config/dsh-cli/prefs.json > DSH default`）、`ephemeral` 单次覆写零回写保护、自定义 `pi-ai` 路由（含 `--models`、`--reasoning-efforts`、`--no-reasoning`）与零明文临时凭据隔离（`--env-credentials`）。
- 跨 `--cwd` 项目级 MCP 自动发现（`.dsh/mcp.json` > `.mcp.json`）与 `${credential:VAR}` 零明文编译，支持 `/mcp` 状态查看与 `/mcp restart <name>` 重启。
- DSH 原生预设模式 `/mode`（`standard` 默认无底栏标识、`chat`、`ptc`、`minimal`，屏蔽 `cordis`），切换时明确提示将创建新会话并保留上方历史记录。
- 按需 `/plan` 规划模式：关闭时底栏完全隐藏，开启或排队时与权限标记并列以紫色高亮展示；不支持 Plan 的模式（`chat` / `minimal`）给出友好提示。
- `Shift+Tab` 循环切换常用三档权限（`read-only` / `workspace-write` / `auto`），`danger-full-access` 保留给 `/permission` 手动选择防误碰。
- 行内多技能语法 `/skill-a /skill-b`、零 `fd` 依赖 `@files` 模糊补全（过滤 Unix 路径与邮箱）、`bottom-left` 左对齐选择浮层（`/models`、`/effort`、`/mode`、`/worktree`、`/permission`、`/resume`）、审批与多问题交互卡片、以及 `Esc` 轮次取消与空闲双击 `Ctrl+C` 优雅退出。
- POSIX 进程组托管回收：正常退出或后端崩溃（`SIGKILL`）时向 `-pgid` 统一回收 `dsh` 及同组 stdio MCP 孙进程并清理私有临时目录。
- Day 0 确定性工程护栏：`mise.toml` 统一入口（`check:static` / `check` / `check:integration`）、物理边界门禁、Changelog 机械校验、精简 `AGENTS.md`、隔离 `DSH_HOME` 14 项 Bridge 冒烟测试与真实 `dsh` 生产链 E2E 回归测试。

### Fixed

- 修复空闲态键入 `/`（如 `/pro`）及 `@` 时因编辑器预算未同步更新导致补全下拉列表被裁为 0 行的问题。
- 修复 `ephemeral-credentials.yaml` 缺少 DSH `0.3.0-rc.2` 要求的 `version: 1` 头、异步发轮状态竞态、`/new` 与 `/clear` 连续会话 `turnId` 去重碰撞、断连日志路径截断、非断连报错误判及 `waitForSocketAndConnect` 未解包 `ProtocolError.cause` 错误码导致瞬态重试失效等问题。
