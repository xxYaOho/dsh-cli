<div align="center">

<h1>dsh-cli</h1>

<p>面向 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 的轻量终端交互客户端</p>

<p>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-ESM-3178c6?style=flat-square" />
  <img alt="Node" src="https://img.shields.io/badge/Node-%3E%3D24.22.3-339933?style=flat-square" />
<!-- dsh-compat:badge:start -->
  <img alt="DSH" src="https://img.shields.io/badge/DSH-0.4.0--rc.1-3377ff?style=flat-square" />
<!-- dsh-compat:badge:end -->
  <img alt="License" src="https://img.shields.io/badge/License-MIT-555555?style=flat-square" />
</p>

<p>
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>
</p>

</div>

---

如果你习惯常驻终端写代码，又想直接用上 DeepSeek Harness 的原生能力，`dsh-cli`（命令 `dsc`）就是为这个场景准备的。它把 `dsh` 隔离在独立后台进程组中运行，前台以克制、低噪音、适配浅色与深色终端的界面承接长对话与工程协作——对话运行期不改写全局 `cordis.patch.yml` 或其他 profile，退出时连同项目级 MCP 子进程一并回收干净。

<p align="center">
  <img src="./images/dsh-cli-launcher.png" alt="dsh-cli 启动界面预览" width="820" />
</p>

## 特别设计

### 引用与批注（Quote）

当模型回复很长、你想同时对其中多处细节逐条提意见，又不想来回复制粘贴拼成一大段消息时，可以直接用 Quote 像做批注一样推进对话。在主屏拖选任意文字或复制片段后按 `Ctrl+L`（或 `Cmd+L`），引用立即以 `[quote-N]` 占位追加到输入框，附带一行截断预览，光标落在随后的评论行；按 `Ctrl+P` / `Ctrl+N` 可直接拾取最近助手回复段落或切换段落，可连续添加多条后直接发送。模型会收到带 `[quote-map]` 原文与来源映射的消息，`[quote-N]` 编号每轮从 1 开始、同轮内插话顺延并在下一轮重置；对话流默认折叠原文，按 `Ctrl+O` 可展开或收起，草稿存在引用时也可展开原文与来源。原文与来源查看都留在对话流里，`Shift+→` 打开的侧边栏只负责过程明细。`!` Shell 草稿不接受引用，需要先发送命令或去掉 `!` 前缀。

### 运行中插话

模型运行期间按 `Ctrl+Enter` 或 `Ctrl+S`，输入框草稿会立即插话到当前轮，在下一步边界读取，不打断正在进行的工具调用；`Enter` 则把消息排到当前轮结束之后。不支持扩展按键的终端可按 `Ctrl+X` 再按 `Ctrl+S`。空闲时这些都等同于 `Enter`。`dsc` 以 raw mode 运行并关闭终端流控；若异常环境中 `Ctrl+S` 导致画面冻结，按 `Ctrl+Q` 恢复。

### 本地 Shell 命令

在输入框以 `!` 开头输入命令即可在当前会话工作目录本地执行，不发送给模型。输入 `!` 时输入框切换为洋红色 `Shell` 全包框提示，删除前缀或按 `Esc` 即可取消草稿恢复普通输入框。执行期间流式显示输出与状态，结束后展示退出码，长输出折叠并可用 `/shell` 全屏查看；输入焦点未被卡片或浮层占用时，`Esc` 或 `Ctrl+C` 可中断本地命令。完成后的命令与输出会以清晰标注进入下一条消息的上下文，方便继续让模型分析。

---

## 安装

### 前置要求

- 操作系统：macOS 或 Linux（暂不支持 Windows）
- `git`
- Node.js `^24.22.3 || >=26.13.1`（已安装 `pnpm >= 10` 时优先使用，否则自动回退 `npm`）
<!-- dsh-compat:range:start -->
- `@deepseek-ai/dsh`（兼容范围 `>=0.4.0-alpha.1 <0.4.1`，推荐基线 `0.4.0-rc.1`）
<!-- dsh-compat:range:end -->
- 支持 Truecolor 与 DEC Mode 2026 的现代终端（推荐 Ghostty）

### 一键安装（推荐）

自动完成环境校验、拉取最新正式发布版本（`vX.Y.Z` tag）至 `~/.local/share/dsh-cli`、依赖构建、软链至 `~/.local/bin/dsc` 并写入当前 Shell 补全；缺少或不兼容 `dsh` 时会询问是否切换至推荐版本：

安装或更新至最新稳定版
```bash
curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash
```

卸载 dsh-cli（保留 dsh 本体与 ~/.dsh 配置）
```bash
curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash -s -- --uninstall
```

| 参数                                                           | 说明                        |
|--------------------------------------------------------------|---------------------------|
| `--yes`                                                      | 非交互自动安装缺失的 `dsh`          |
| `--upgrade-dsh`                                              | 将不兼容的 `dsh` 切换至推荐版本       |
| `--skip-dsh`                                                 | 跳过 `dsh` 检查               |
| `--dir <path>`<br>`--bin-dir <dir>` | 安装目录与 `dsc` 软链目录 |
| `--ref <tag\|branch>` | 安装指定 tag 或分支 |
| `--nightly` | 安装 `main` 分支最新开发版，不能与 `--ref` 同时使用 |
| `--proxy <url>` | 下载代理地址，优先于代理环境变量与系统代理 |

> 已安装后可使用 `dsc update --nightly` 获取最新开发版。
> 更新下载会自动检测 `--proxy` / `DSC_PROXY`（兼容 `DST_PROXY`）、`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`（含小写）与 `NO_PROXY`，macOS 还会读取手动配置的 HTTP/HTTPS 系统代理（不含 SOCKS 与 PAC）；代理失败时自动回退直连。

> **目录与副作用说明**：
> - 切换全局 `dsh` 前，脚本会自动备份 `~/.dsh/storages/workspace.json`（及存在的 `schedule.json`）至 `.compat-backup/`；若与旧版 Desktop 共享 `~/.dsh`，启动主对话时可通过 `--dsh-home <path>` 隔离数据目录。
> - `dsc` 自身配置写入 `$DSH_HOME/config/dsh-cli/settings.json` 与独立 profile `$DSH_HOME/profiles/dsh-cli/`；仅在主动执行 `dsc login` / `dsc logout` 或 `dsc setting provider` 时通过 DSH 凭据服务读写 `~/.dsh/.credentials.yaml`，绝不修改全局 `cordis.patch.yml` 或其他 profile。

### 手动安装

适合希望自行掌控安装路径、审查每一步操作或参与本地开发的用户：

**1. 安装 DeepSeek Harness 运行时（若尚未安装）**

<!-- dsh-compat:install:start -->
```bash
npm install -g @deepseek-ai/dsh@0.4.0-rc.1
dsh --version
```
<!-- dsh-compat:install:end -->

**2. 克隆仓库并安装构建**

```bash
git clone https://github.com/xxYaOho/dsh-cli.git
cd dsh-cli
pnpm install
pnpm build
```

> 如未安装 `pnpm`，可使用 `npm install --no-package-lock && npm run build`。

**3. 将 `dsc` 命令注册到 `PATH`（二选一）**

```bash
# 方式 A：通过 pnpm 全局链接
pnpm link --global .

# 方式 B：手动软链到已在 PATH 中的目录
mkdir -p ~/.local/bin
ln -sf "$(pwd)/bin/dsc.js" ~/.local/bin/dsc
```

### 验证与首次启动

```bash
dsc --version
dsc --help

# 可选：启用 Shell Tab 补全（一键安装会自动写入当前 Shell 补全文件）
dsc completion zsh > ~/.zsh/completions/_dsc

# 可选：先登录 DeepSeek 账号或配置自定义服务商（直接运行 dsc 也会自动引导）
dsc login
dsc setting provider

# 在任意项目目录启动
dsc
```

---

## 使用手册

更详细的配置与参考文档位于 [`documents/`](./documents/)：

- [CLI 参数、设置与提供商](./documents/cli-reference.md) — `dsc login` / `dsc logout` / `dsc setting` / `dsc update`、默认 Provider 裁决顺序、`$DSH_HOME/config/dsh-cli/settings.json` 与凭据隔离
- [项目与共享 MCP 配置](./documents/mcp.md) — DSH 原生 > `.dsh/mcp.json` > `.agents/mcp*.json` > `.mcp.json` > `~/.agents/mcp*.json` 合并发现、零明文凭据编译与进程组回收边界
- [终端交互参考](./documents/interactive.md) — 内置命令、运行中插话、`!` 本地 Shell 命令、内联引用与 Sidebar、`/mode`、`/plan`、技能与文件补全、自定义像素 Logo

变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 开发与验证

本项目使用 `mise` 与 `pnpm` 管理开发任务：

```bash
mise run check              # 静态检查 + 边界/Changelog 门禁 + protocol/bridge/cli/tui 测试
mise run check:integration  # 真实 dsh Bridge 冒烟测试 + 端到端集成测试
```

## 许可证

[MIT](./LICENSE)
