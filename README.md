# dsh-cli (`dst`)

简体中文 | [English](./README.en.md)

面向 [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) 的极简、无闪烁终端交互客户端。

## 特性

- **原生滚动与零闪烁渲染**：基于 `@earendil-works/pi-tui` Inline 模式与 DEC Mode 2026 同步输出，保留终端（如 Ghostty）原生滚动回看与框选复制。
- **克制的底部固定交互**：顶部显示自适应标题头，底部固定输入区与单行状态栏；支持行内多技能调用（`/skill-a /skill-b`）、零 `fd` 依赖 `@files` 模糊补全与左下角选择浮层。
- **复用 DSH 原生能力**：支持 `standard` / `chat` / `ptc` / `minimal` 预设模式、按需 `/plan` 规划模式、`/worktree`、`/compact`、审批与交互问卷，以及 `-c` / `-r` 会话续接。
- **零污染单次路由与项目级 MCP**：CLI 参数与环境变量覆写均不改写 `~/.dsh`；自动加载项目根目录 `.dsh/mcp.json` 或 `.mcp.json`，密钥通过 `${credential:VAR}` 零明文传递。
- **干净的进程组回收**：后台 `dsh` 运行在独立 POSIX 进程组中，正常退出或异常崩溃时统一回收 `dsh` 及同组 stdio MCP 子进程与临时文件。

## 快速开始

### 前置要求

- Node.js `^24.22.3 || >=26.13.1`
- `pnpm >= 10`
- 已全局安装 `@deepseek-ai/dsh`（基线测试版本 `0.3.0-rc.*`）
- 支持 Truecolor 与 DEC Mode 2026 的现代终端（推荐 Ghostty）

### 安装与运行

```bash
git clone git@github.com:xxYaOho/dsh-cli.git
cd dsh-cli
pnpm install
pnpm build

# 将 dst 暴露到 PATH（二选一）
pnpm link --global
# 或软链到已在 PATH 中的目录：
ln -sf "$(pwd)/bin/dst.js" ~/.local/bin/dst
```

验证安装并在任意项目目录启动：

```bash
dst --version
dst --help
dst
```

## 常用交互

### 快捷键与行内语法

- **`Shift+Tab`**：在常用三档权限间快速循环（`read-only` → `workspace-write` → `auto`）
- **`Shift+Enter`**：输入框内换行
- **`Esc` / `Ctrl+C`**：模型运行中仅取消当前轮次；空闲态 1.5 秒内双击 `Ctrl+C` 优雅退出
- **`/skill-a /skill-b 任务说明`**：在同一条提示词任意位置调用多个 DSH 技能
- **`@path/to/file`**：触发工作区相对路径模糊补全（自动忽略 Unix 路径与邮箱）

### 内置斜杠命令

| 命令 | 说明 |
| --- | --- |
| `/models` | 切换 provider 与模型（按目标模型能力自动校验或回退 effort） |
| `/effort` | 切换当前模型支持的推理档位 |
| `/mode` | 切换 DSH 预设模式（`standard` / `chat` / `ptc` / `minimal`，切换将创建新会话） |
| `/plan` | 开启或关闭 Plan 规划模式（仅 `standard` / `ptc` 支持，开启时底栏紫色高亮） |
| `/permission` | 切换权限预设（`read-only` / `workspace-write` / `auto` / `danger-full-access`） |
| `/worktree` | 查看、创建、进入或退出 git worktree |
| `/new` / `/clear` | 创建新会话（`/new` 保留历史滚动，`/clear` 清屏并重绘标题头） |
| `/resume` | 选择并恢复历史会话 |
| `/compact` | 触发 DSH 原生上下文压缩（仅空闲态） |
| `/status`（`/context`） | 查看当前模型、模式、上下文用量与能力状态 |
| `/mcp` | 查看 MCP 状态，或执行 `/mcp restart <name>` 重启服务 |

## CLI 参数与自定义路由

配置优先级由高到低：

`CLI 参数 > DSH_CLI_* 环境变量 > .dsh-cli.json > ~/.config/dsh-cli/prefs.json > DSH 默认配置`

单次通过 CLI 或 `DSH_CLI_*` 传入的覆写均为临时生效，不会回写用户偏好文件。完整参数见 `dst --help`，常用选项如下：

| 参数 | 环境变量 | 说明 |
| --- | --- | --- |
| `-c, --continue` | — | 续接最近一次会话（无历史时自动新建） |
| `-r, --resume <id>` | — | 恢复指定会话 ID |
| `--provider <id>` | `DSH_CLI_PROVIDER` | 指定本次运行的 provider |
| `-m, --model <id>` | `DSH_CLI_MODEL` | 指定本次运行的模型 |
| `-e, --effort <level>` | `DSH_CLI_EFFORT` | 指定推理强度 |
| `--permission <preset>` / `--auto` | `DSH_CLI_PERMISSION` | 指定初始权限预设 |
| `--worktree [name]` | — | 启动时进入已有或新建 git worktree |
| `--cwd <dir>` | — | 指定工作目录与项目 MCP 查找目录 |
| `--base-url <url>` / `--api-key-env <NAME>` | `DSH_CLI_BASE_URL` / `DSH_CLI_API_KEY_ENV` | 接入自定义 OpenAI 兼容 / `pi-ai` 路由（密钥不落盘） |
| `--models <csv>` / `--reasoning-efforts <csv>` / `--no-reasoning` | `DSH_CLI_MODELS` / `DSH_CLI_REASONING_EFFORTS` | 声明自定义路由下的模型列表与推理档位 |
| `--env-credentials` | `DSH_CLI_ENV_CREDENTIALS=1` | 强制从进程环境变量解析凭据，跳过 `~/.dsh/.credentials.yaml` 同名遮蔽 |

### 自定义上游路由示例

```bash
CUSTOM_API_KEY="sk-..." dst \
  --provider custom-openai \
  -m my-model \
  -e high \
  --reasoning-efforts low,high \
  --api-key-env CUSTOM_API_KEY \
  --base-url https://api.example.com/v1
```

## 项目级 MCP 配置

从 `--cwd` 向上查找最近 `.git` 根目录，按优先级读取 `.dsh/mcp.json` 或 `.mcp.json`：

```json
{
  "mcpServers": {
    "local-tool": {
      "command": "node",
      "args": ["scripts/mcp.mjs"],
      "env": {
        "API_TOKEN": "${MY_MCP_TOKEN}"
      }
    }
  }
}
```

配置中的 `${VAR}`、`$VAR` 或 `envRefs` 会自动编译为 DSH 原生 `${credential:VAR}` 引用，避免明文密钥落盘。若需优先使用进程环境变量覆盖全局凭据中的同名条目，可附加 `--env-credentials`。

## 开发与验证

本项目使用 `mise` 与 `pnpm` 管理开发任务：

```bash
mise run check              # 静态检查 + 边界/Changelog 门禁 + protocol/cli/tui 测试
mise run check:integration  # 真实 dsh Bridge 冒烟测试 + 端到端集成测试
```

自定义标题头像素 Logo 可直接修改 `src/tui/banner.ts` 中的 `DEFAULT_LOGO_MATRIX`。变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 许可证

[MIT](./LICENSE)
