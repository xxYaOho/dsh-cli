<div align="center">

<h1>dsh-cli</h1>

<p>面向 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 的轻量终端交互客户端</p>

<p>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-ESM-3178c6?style=flat-square" />
  <img alt="Node" src="https://img.shields.io/badge/Node-%3E%3D24.22.3-339933?style=flat-square" />
  <img alt="DSH" src="https://img.shields.io/badge/DSH-0.3.0--rc.*-3377ff?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/License-MIT-555555?style=flat-square" />
</p>

<p>
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>
</p>

</div>

---

如果你习惯常驻终端写代码，又想直接用上 DeepSeek Harness 的原生能力，`dsh-cli`（命令 `dst`）就是为这个场景准备的。它把 `dsh` 隔离在独立后台进程组中运行，前台以克制、低噪音、适配浅色与深色终端的界面承接长对话与工程协作——不改写全局 `~/.dsh` 配置，退出时连同项目级 MCP 子进程一并回收干净。

<p align="center">
  <img src="./images/dsh-cli-launcher.png" alt="dsh-cli 启动界面预览" width="820" />
</p>

## 特别设计

### Quote Mode 与统一侧边栏（引用批注工作流）

长对话中经常需要对模型回复里的多个片段分别提意见，而不是来回复制粘贴拼长消息。`dsh-cli` 为此设计了一套不打断阅读的轻量批注流：

- **原地 Quote Mode（`Ctrl+L` / Kitty `Cmd+L`）**：在主屏独立滚动区直接鼠标拖选回复文字后按 `Ctrl+L`，即在底部复用输入框进入品牌主色包裹框并自动带入选区（无选区时自动读取剪贴板，也支持 `Ctrl+P` / `Ctrl+N` 拾取最近助手回复段落）；写完评论按 `Enter` 只存入引用清单、不立刻发进对话，空输入或 `Esc` 随时退出并无损恢复主屏草稿。
- **统一 Sidebar（`Shift+→` 打开、`Shift+←` 或 `Esc` 关闭）**：提供 `Quotes` 与 `Process` 双 Tab 视图（终端窄于 100 列时自动切换为整屏覆盖）；可集中勾选、编辑（`Esc` 取消还原）、删除（`u` 单步撤销），并由底部动作栏确认发送（`[send select]` / `[send all]`）。
- **草稿自动合流**：无论从主屏还是 Sidebar 触发发送，若输入框同时留有总结或追问草稿，系统会自动以 `---` 分割线拼接在引用列表之后一并发送。

### 过程折叠、`Ctrl+T` 详单与拍岸浪花

- **主屏高信噪比**：同一阶段内的思考与只读探索折叠为 1 行灰阶摘要（如 `Worked for 6s · 2 reads · 1 command`），仅将文件编辑 Diff 摘要与失败报错显露在主屏，避免长链路工具调用刷屏。
- **按需展开过程详单（`Ctrl+T`）**：随时切入完整过程视图，查看思考原文、工具入参、完整行级 Diff 以及失败/挂起状态，实时会话与 `/resume` 恢复历史完全同构。
- **连续相位活动指示**：以 6 格 Braille 拍岸浪花配合 3 秒状态滞回缓冲，按思考、查阅、行动、等待四种节奏平滑过渡，避免子步骤间隙反复闪现。

### DeepSeek 账号直连、4 协议自定义向导与首次引导

- **二元化模型入口**：支持通过 `dst login` 一键浏览器授权登录 DeepSeek 账号，也可通过 `dst setting provider` 的 4 协议向导（`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`）接入任意兼容网关，自动发现模型列表并以掩码写入凭据。
- **首次无配置原地引导**：首次运行 `dst` 且尚无可用 Provider 时，交互式终端会自动弹出引导页（登录 DeepSeek 账号或添加服务商），完成后直接进入对话，无需先手写 JSON。

### 零污染隔离与内置运维手册

- **严守 `~/.dsh` 边界**：绝不修改 `~/.dsh/cordis.patch.yml` 或手改明文凭据；独立管理 `$DSH_HOME/config/dsh-cli/settings.json` 与私有 `dsh-cli` profile。
- **零明文 MCP 与进程组回收**：自动合并发现项目级与共享 `.agents/` MCP 配置，将 `${VAR}` 密钥编译为 `${credential:VAR}` 临时注入；退出或后端崩溃时向 `-pgid` 统一回收 `dsh` 及 stdio MCP 孙进程。
- **内置只读手册技能 `dst-manual`**：遇到模型配置、OAuth 登录、MCP 排错或升级问题，在对话中直接询问 Agent（或调用 `/dst-manual`），即可基于真实文档协助排查。

---

## 安装

### 前置要求

- `git`
- Node.js `^24.22.3 || >=26.13.1`（已安装 `pnpm >= 10` 时优先使用，否则自动回退 `npm`）
- `@deepseek-ai/dsh`（兼容范围 `>=0.3.0-rc.0 <0.4.0`，推荐基线 `0.3.0-rc.4`）
- 支持 Truecolor 与 DEC Mode 2026 的现代终端（推荐 Ghostty）

### 方式一：一键安装（推荐）

自动完成环境校验、仓库克隆至 `~/.local/share/dsh-cli`、依赖构建、软链至 `~/.local/bin/dst`，并在缺少 `dsh` 时询问是否安装推荐版本：

```bash
# 安装或更新
curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash

# 日常更新（自动拉取最新 install.sh 并 fast-forward 升级）
dst update

# 仅卸载 dsh-cli（保留 dsh 本体与 ~/.dsh 配置）
curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash -s -- --uninstall
```

常用参数：`--yes`（非交互自动安装缺失的 `dsh`）、`--upgrade-dsh`（将不兼容的 `dsh` 切换至推荐版本）、`--skip-dsh`（跳过 `dsh` 检查）、`--dir <path>`、`--bin-dir <dir>`、`--ref <branch|tag>`。

### 方式二：分步手动安装

适合希望自行掌控安装路径、审查每一步操作或参与本地开发的用户：

**1. 安装 DeepSeek Harness 运行时（若尚未安装）**

```bash
npm install -g @deepseek-ai/dsh@0.3.0-rc.4
dsh --version
```

**2. 克隆仓库并安装构建**

```bash
git clone https://github.com/xxYaOho/dsh-cli.git
cd dsh-cli
pnpm install
pnpm build
```

> 如未安装 `pnpm`，可使用 `npm install --no-package-lock && npm run build`。

**3. 将 `dst` 命令注册到 `PATH`（二选一）**

```bash
# 方式 A：通过 pnpm 全局链接
pnpm link --global

# 方式 B：手动软链到已在 PATH 中的目录
mkdir -p ~/.local/bin
ln -sf "$(pwd)/bin/dst.js" ~/.local/bin/dst
```

### 验证与首次启动

```bash
dst --version
dst --help

# 可选：先登录 DeepSeek 账号或配置自定义服务商（直接运行 dst 也会自动引导）
dst login
dst setting provider

# 在任意项目目录启动
dst
```

---

## 使用手册

更详细的配置与参考文档位于 [`documents/`](./documents/)：

- [CLI 参数、设置与提供商](./documents/cli-reference.md) — `dst login` / `dst logout` / `dst setting` / `dst update`、默认 Provider 裁决顺序、`$DSH_HOME/config/dsh-cli/settings.json` 与凭据隔离
- [项目与共享 MCP 配置](./documents/mcp.md) — DSH 原生 > `.dsh/mcp.json` > `.agents/mcp*.json` > `.mcp.json` > `~/.agents/mcp*.json` 合并发现、零明文凭据编译与进程组回收边界
- [终端交互参考](./documents/interactive.md) — 内置命令、Quote Mode 与 Sidebar、`/mode`、`/plan`、技能与文件补全、自定义像素 Logo

变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 开发与验证

本项目使用 `mise` 与 `pnpm` 管理开发任务：

```bash
mise run check              # 静态检查 + 边界/Changelog 门禁 + protocol/bridge/cli/tui 测试
mise run check:integration  # 真实 dsh Bridge 冒烟测试 + 端到端集成测试
```

## 许可证

[MIT](./LICENSE)
