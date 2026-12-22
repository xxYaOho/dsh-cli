# dsh-cli (`dst`)

面向 DeepSeek Harness（`dsh`）的极简终端交互客户端，基于 TypeScript、`@earendil-works/pi-tui`（Inline `TuiMainScreen`）与 Unix Domain Socket 轻量 Cordis Bridge 构建。

## 运行环境要求

- Node.js `^24.22.3 || >=26.13.1`
- `pnpm >= 10`
- 已全局安装 `@deepseek-ai/dsh`（基线版本 `0.3.0-rc.*`）
- macOS 与支持 DEC Mode 2026 同步输出的现代终端（推荐 Ghostty）

## 构建与全局安装

```bash
pnpm install
pnpm build
pnpm link --global   # 将 `dst` 注册到 PATH
```

验证安装（不会拉起后台 `dsh`）：

```bash
dst --version
dst --help
```

## CLI 参数与环境变量

配置优先级（由高到低）：

`CLI 参数 > DSH_CLI_* 环境变量 > 项目目录 .dsh-cli.json > ~/.config/dsh-cli/prefs.json > DSH 默认模型（agentDefaultModel）`

凡由单次 CLI 参数或 `DSH_CLI_*` 环境变量传入的覆写均标记为 `ephemeral`，不会回写用户偏好文件，也不修改 `~/.dsh`。

| 参数 | 环境变量 | 说明 |
| --- | --- | --- |
| `--provider <id>` | `DSH_CLI_PROVIDER` | 本次运行使用的 provider ID |
| `-m, --model <id>` | `DSH_CLI_MODEL` | 本次运行使用的模型 ID |
| `-e, --effort <level>` | `DSH_CLI_EFFORT` | 本次运行使用的推理强度 |
| `--api-key-env <NAME>` | `DSH_CLI_API_KEY_ENV` | 存放 API Key 的环境变量名（零明文落盘） |
| `--base-url <url>` | `DSH_CLI_BASE_URL` | 自定义 `pi-ai` 路由的上游地址 |
| `--api <protocol>` | `DSH_CLI_API` | 协议类型（默认 `openai-completions`） |
| `--models <csv>` | `DSH_CLI_MODELS` | 自定义路由下额外注册的模型 ID 列表 |
| `--reasoning-efforts <csv>` | `DSH_CLI_REASONING_EFFORTS` | 自定义路由声明支持的 `pi-ai` 档位（`off,minimal,low,medium,high,xhigh,max`） |
| `--no-reasoning` | — | 在自定义路由上关闭推理档位（`reasoningEfforts: false`） |
| `--env-credentials` | `DSH_CLI_ENV_CREDENTIALS=1` | 强制从进程环境变量读取凭据（跳过 `~/.dsh/.credentials.yaml` 同名遮蔽） |
| `--permission <preset>` | `DSH_CLI_PERMISSION` | 权限预设：`read-only` / `workspace-write` / `auto` / `danger-full-access` |
| `--auto` | — | `--permission auto` 的简写 |
| `-c, --continue` | — | 续接最近一次会话（无历史时优雅回落新建） |
| `-r, --resume <id>` | — | 按指定 `sessionId` 恢复历史会话 |
| `--worktree [name]` | — | 启动时进入已有或新建 git worktree |
| `--cwd <dir>` | — | 指定会话工作目录及项目级 MCP 发现目录 |
| `--dsh-bin <path>` | `DSH_CLI_DSH_BIN` | 指定 `dsh` 可执行文件路径（默认 `dsh`） |
| `--startup-timeout-ms <n>` | `DSH_CLI_STARTUP_TIMEOUT_MS` | 后端启动与初始化总超时毫秒数（默认 `25000`） |

### 与 `teatin` 零污染并发分流示例

```bash
TEATIN_KEY="sk-..." dst \
  --provider teatin-openai \
  -m my-model \
  -e high \
  --reasoning-efforts low,high \
  --api-key-env TEATIN_KEY \
  --base-url https://api.example.com/v1
```

该命令仅在私有 `0700` 临时目录中生成 `0600` 临时 patch 与空凭据覆盖层，避免 `TEATIN_KEY` 被 `~/.dsh/.credentials.yaml` 同名条目遮蔽，全程不改写 `~/.dsh`，退出后自动清理临时文件。

## 项目级 MCP 配置

从 `--cwd` 向上查找最近的 `.git` 项目根，按以下优先级读取（不合并）：

1. `<projectRoot>/.dsh/mcp.json`
2. `<projectRoot>/.mcp.json`

示例配置：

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

配置中的 `${VAR}`、`$VAR` 或 `envRefs` 会被编译为 DSH 原生 `${credential:VAR}` 引用，确保密钥不以明文落盘。若仅项目级 MCP 依赖进程环境变量且需防止被全局 `~/.dsh/.credentials.yaml` 同名 ref 遮蔽，可附加 `--env-credentials`。

## 交互指令与多技能语法

- **行内多技能调用**：可在同一条提示词任意位置使用 `/skill-a /skill-b 任务说明`，直接由 DSH 原生 `dsh-tool-skill` 解析并注入多个技能。
- **工作区文件引用**：输入 `@path/to/file` 触发零 `fd` 依赖的工作区模糊补全，规范化相对路径供模型通过原生 `read` 工具读取；Unix 路径（如 `/Users/...`、`src/a/b`）与邮箱（`a@b.com`）不会误触发。
- **行首内置斜杠命令**（所有选择浮层统一锚定在左下角 `bottom-left`）：
  - `/models` — 切换 provider 与模型（按目标模型能力自动校验/回退 effort）
  - `/effort` — 选择当前模型暴露的推理档位
  - `/mode` — 切换 DSH 预设模式（`standard` 默认无底栏标识 / `chat` / `ptc` / `minimal`，不含 `cordis`；切换将创建新会话并保留当前历史）
  - `/worktree` — 列出、创建、进入或退出 git worktree（复用 DSH 原生 `ctx.worktrees`）
  - `/permission`（快捷键 `Shift+Tab` 循环 `read-only` / `workspace-write` / `auto`）— 切换权限预设（`danger-full-access` 仅支持命令手动选择）
  - `/new` — 创建全新会话并追加分隔线（保留终端历史滚动）
  - `/clear` — 创建全新会话、清屏并重绘顶部标题头
  - `/resume` — 选择并恢复历史会话（回放近期对话）
  - `/compact` — 触发 DSH 原生上下文压缩（仅空闲态）
  - `/status`（别名 `/context`）— 查看当前路由来源、预设模式、上下文用量、技能与 MCP 状态
  - `/mcp` — 查看 MCP 连接状态、`lastError` 并支持 `/mcp restart <name>` 重启失败服务
  - `/plan` — 切换 Plan 规划模式（仅 `standard` / `ptc` 支持；关闭时底栏隐藏，开启时与权限并列紫色高亮）
- **安全取消与退出**：模型运行期间按 `Esc` 或 `Ctrl+C` 仅取消当前轮次，不会终止后端；空闲态 1.5 秒内双击 `Ctrl+C` 优雅退出。

## 自定义启动标题头像素 Logo

顶部 `BannerHeader` 采用纯数据驱动的偶数高度像素矩阵渲染（利用 Unicode 半块字符 `▀` / `▄` / `█` 与 Truecolor 十六进制色值，偶数高度 `2N` 对应 `N` 行终端高度；当前内置为 12 行 × 16 列像素，对应 6 行终端高度）。

如需替换为自定义像素 Logo，直接编辑 `src/tui/banner.ts` 中的 `DEFAULT_LOGO_MATRIX` 常量即可，无需改动布局代码。

## POSIX 进程组子进程回收边界

`dst` 以独立 POSIX 进程组（`detached: true`，`pgid = child.pid`）启动 `dsh`，并将后端 `stdout`/`stderr` 重定向到私有日志文件。在正常退出或后端异常崩溃时，`dst` 会向整个 `-pgid` 进程组发送 `SIGTERM`（超时后 `SIGKILL`），统一回收 `dsh` 及同一进程组内的所有标准 stdio MCP 孙进程。

对于故意通过 `fork() + setsid()` 自行守护进程化并脱离父进程组的第三方 MCP 服务，明确不在本客户端的回收边界内，本工具不会对系统执行全局进程扫描或跨组强杀。

## `dsh` 升级后的回归验证

每当全局 `@deepseek-ai/dsh` 升级后，运行以下全量验证命令定位潜在契约变动：

```bash
pnpm check        # 构建 + 类型检查 + 物理边界门禁 + protocol/cli/tui 单元测试
pnpm test:smoke   # 隔离 DSH_HOME 下 12 组真实 dsh Bridge 冒烟测试
pnpm test:e2e     # 完整生产 CLI -> Bridge -> TUI 端到端集成测试
```

## Ghostty 最终真机验收清单

- [ ] 启动标题头清晰显示像素 Logo、`dst` 版本号、当前模型/路由与工作目录
- [ ] `/models`、`/effort`、`/worktree`、`/permission`、`/resume` 浮层均靠左下方对齐，阅读自然
- [ ] macOS 中文输入法（拼音/五笔）在 Kitty 键盘协议下预编辑候选窗跟随正常、上屏无乱码
- [ ] 长流式输出期间保留 Ghostty 原生滚动回看与鼠标框选复制，无清屏闪烁
- [ ] `Shift+Enter` 正常换行；运行中 `Esc` 仅取消当前轮次；空闲双击 `Ctrl+C` 优雅退出且无残留进程
