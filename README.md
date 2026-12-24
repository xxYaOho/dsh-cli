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

如果你习惯常驻终端写代码，又想直接用上 DeepSeek Harness 的原生能力，`dsh-cli`（命令 `dst`）就是为这个场景准备的。它把 DSH 隔离在独立后台进程里，前台用轻量 Inline 终端承接对话——不破坏 Ghostty 的原生滚动与框选复制，不改写全局 `~/.dsh` 配置，退出时连同项目级 MCP 子进程一并清理干净。

<p align="center">
  <img src="./images/dsh-cli-launcher.png" alt="dsh-cli 启动界面预览" width="820" />
</p>

## 特性

### 引用与评论

选中文本, `ctrl + l` 将文字加入引用列表并进行评论, 根据

## 快速开始

### 前置要求

- `git`
- Node.js `^24.22.3 || >=26.13.1`（如已安装 `pnpm >= 10` 会优先使用，否则自动回退 `npm`）
- `@deepseek-ai/dsh`（兼容范围 `>=0.3.0-rc.0 <0.4.0`，缺失时安装脚本会询问是否全局安装推荐版本）
- 支持 Truecolor 与 DEC Mode 2026 的现代终端（推荐 Ghostty）

### 一键安装、更新与卸载

```bash
# 安装或更新（默认克隆至 ~/.local/share/dsh-cli，软链至 ~/.local/bin/dst）
curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash

# 安装后日常更新（自动拉取在线最新 install.sh）
dst update

# 仅卸载 dsh-cli（保留 dsh 本体与 ~/.dsh 配置）
curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash -s -- --uninstall
```

常用参数：`--yes`（非交互自动安装缺失的 `dsh`）、`--upgrade-dsh`（检测到不兼容 `dsh` 时切换至推荐版本）、`--dir <path>`、`--bin-dir <dir>`、`--ref <branch|tag>`。

<details>
<summary>手动源码安装（开发模式）</summary>

```bash
git clone https://github.com/xxYaOho/dsh-cli.git
cd dsh-cli
pnpm install
pnpm build

# 将 dst 暴露到 PATH（二选一）
pnpm link --global
# 或软链到已在 PATH 中的目录：
ln -sf "$(pwd)/bin/dst.js" ~/.local/bin/dst
```

</details>

验证安装并在任意项目目录启动：

```bash
dst --version
dst --help
dst
```

## 使用手册

更详细的配置与参考文档位于 [`documents/`](./documents/)：

- [CLI 参数、设置与提供商](./documents/cli-reference.md) — `dst setting`、`$DSH_HOME/config/dsh-cli/settings.json`、环境变量优先级、自定义提供商与凭据隔离
- [项目与共享 MCP 配置](./documents/mcp.md) — DSH 原生 > `.dsh/mcp.json` > `.agents/mcp*.json` > `.mcp.json` > `~/.agents/mcp*.json` 合并发现、零明文凭据编译与进程组回收边界
- [终端交互参考](./documents/interactive.md) — 内置命令、DSH 预设模式（`/mode`）、`/plan`、技能与文件补全、自定义像素 Logo

变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 开发与验证

本项目使用 `mise` 与 `pnpm` 管理开发任务：

```bash
mise run check              # 静态检查 + 边界/Changelog 门禁 + protocol/cli/tui 测试
mise run check:integration  # 真实 dsh Bridge 冒烟测试 + 端到端集成测试
```

## 许可证

[MIT](./LICENSE)
