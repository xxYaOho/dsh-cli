# CLI 参数与自定义路由参考

本文档说明 `dsh-cli`（命令行入口 `dsc`）的启动参数、环境变量、配置优先级、自定义上游模型路由以及凭据隔离机制。当前测试兼容基线为 DeepSeek Harness（`dsh`）`0.3.0-rc.*`，`dsc` 自身版本号以仓库 `package.json` 及 `dsc --version` 输出为准。

所有命令行参数与配置文件均在进入终端交互模式（TTY raw mode）之前完成校验；参数冲突或格式错误会直接退出并返回错误信息，不会留下残留状态。

---

## 文档说明与命令用法

```bash
dsc [options]                   # 启动交互会话
dsc login                       # DeepSeek 账号 OAuth 浏览器登录
dsc logout                      # 清除本机 DeepSeek 账号凭据并撤销登录态
dsc setting [section] [options] # 打开独立 Inline TUI 设置面板（provider|default|mcp|path）
dsc update [options]            # 拉取最新 install.sh 并更新 dsh-cli
dsc completion [zsh|bash|fish]  # 生成 Shell Tab 补全脚本
```

### 子命令总览

| 子命令 | 别名 | 功能说明 |
| --- | --- | --- |
| `dsc login` | — | 以 `enableWebServer: true` 启动后端，输出授权链接并自动拉起浏览器完成 DeepSeek 账号登录；已登录时直接提示并退出 0 |
| `dsc logout` | — | 立即清除本机 DeepSeek 账号凭据，并在宽限窗口内通知平台撤销登录态 |
| `dsc setting` | `dsc settings` | 打开总览设置面板（Providers / Defaults / MCP / Paths） |
| `dsc setting provider` | `providers` | 二元化提供商管理：DeepSeek 账号登录/退出 + 4 协议自定义 API 服务商向导（自动模型发现 + 掩码写入 `~/.dsh/.credentials.yaml`） |
| `dsc setting default` | `defaults` | 配置默认模型、推理强度、权限预设与 Agent 模式 |
| `dsc setting mcp` | — | 查看生效的 MCP 服务、来源层与工具数，支持回车重启 |
| `dsc setting path` | `paths` | 纯本地体检全部配置/MCP/DSH 路径与命中状态（无需启动后台 `dsh`） |
| `dsc update` | — | 通过线上最新 `install.sh` 以 `git merge --ff-only` 更新托管安装并重编（支持 `--upgrade-dsh`、`--skip-dsh`、`--yes`） |
| `dsc completion` | — | 生成 `zsh` / `bash` / `fish` 的 Shell Tab 菜单补全脚本（省略参数时按 `$SHELL` 自动推断） |

---

## 命令行选项

| 选项 | 说明 | 默认值 / 备注 |
| --- | --- | --- |
| `--provider <id>` | 指定本次运行的 Provider ID | 临时覆盖（ephemeral） |
| `-m, --model <id>` | 指定本次运行的 Model ID | 临时覆盖（ephemeral） |
| `-e, --effort <level>` | 指定本次运行的推理强度 | 临时覆盖（ephemeral） |
| `--api-key-env <ENV_NAME>` | 自定义 `pi-ai` 路由读取 API Key 的环境变量名 | 触发自定义路由与凭据隔离 |
| `--base-url <url>` | 自定义 `pi-ai` 路由的接口基础地址 | 触发自定义路由与凭据隔离 |
| `--api <protocol>` | 自定义 `pi-ai` 路由使用的 API 协议 | 默认 `openai-completions` |
| `--models <csv>` | 为自定义路由追加额外可选模型 ID（逗号分隔） | 主 `--model` 自动置于首位并去重 |
| `--reasoning-efforts <csv>` | 允许的 `pi-ai` 推理强度列表（逗号分隔） | 可选：`off,minimal,low,medium,high,xhigh,max` |
| `--no-reasoning` | 禁用自定义路由的推理能力 | 与 `-e` 及 `--reasoning-efforts` 互斥 |
| `--context-window <n>` | 自定义路由的模型上下文窗口大小（正整数） | 未指定时由后端模型目录或默认值解析 |
| `--max-tokens <n>` | 自定义路由的最大输出 Token 数（正整数） | 未指定时由后端模型目录或默认值解析 |
| `--env-credentials` | 强制从进程环境变量读取凭据 | 忽略 `~/.dsh/.credentials.yaml` |
| `--permission <preset>` | 设置初始权限预设 | `read-only` / `workspace-write` / `auto` / `danger-full-access` |
| `--auto` | `--permission auto` 的简写 | 与 `--permission` 同属临时覆盖 |
| `-c, --continue` | 恢复最近一次历史会话；若无历史则新建会话 | 与 `-r/--resume` 互斥 |
| `-r, --resume <sessionId>` | 按会话 ID 恢复指定历史会话 | 必须提供非 `-` 开头的 `<sessionId>` |
| `--worktree [name]` | 启动时进入或新建 Git worktree | 省略 `name` 时自动创建；指定名称且已存在（匹配名称或分支）则直接进入 |
| `--cwd <dir>` | 指定会话工作目录与项目级 MCP 发现目录 | 默认当前工作目录 `.` |
| `--dsh-bin <path>` | 指定 `dsh` 可执行文件路径 | 默认 `dsh` |
| `--dsh-home <path>` | 指定本次运行的 DSH 数据根目录（仅主对话；`about`/`setting`/`login` 不支持） | 优先于 `DSH_HOME`，缺省 `~/.dsh`；不触发凭据隔离 |
| `--startup-timeout-ms <n>` | 启动总超时时间（正整数，毫秒） | 默认 `25000` |
| `-v, --version` | 输出版本号并退出 | 读取 `package.json` |
| `-h, --help` | 输出帮助信息并退出 | — |

说明：

- 除 `--worktree` 外，所有接收值的选项在缺失值或紧跟以 `-` 开头的下一个参数时均会报错退出。
- `-c/--continue` 与 `-r/--resume` 不能同时使用。

---

## 环境变量

### `DSH_CLI_*` 与 `DSH_HOME` 映射

| 环境变量 | 对应 CLI 选项 / 作用 | 说明 |
| --- | --- | --- |
| `DSH_CLI_PROVIDER` | `--provider` | 临时覆盖 Provider |
| `DSH_CLI_MODEL` | `-m, --model` | 临时覆盖 Model |
| `DSH_CLI_EFFORT` | `-e, --effort` | 临时覆盖推理强度 |
| `DSH_CLI_API_KEY_ENV` | `--api-key-env` | 自定义路由 API Key 环境变量名 |
| `DSH_CLI_BASE_URL` | `--base-url` | 自定义路由 Base URL |
| `DSH_CLI_API` | `--api` | 自定义路由协议 |
| `DSH_CLI_MODELS` | `--models` | 自定义路由额外模型列表（逗号分隔） |
| `DSH_CLI_REASONING_EFFORTS` | `--reasoning-efforts` | 自定义路由允许的推理强度列表 |
| `DSH_CLI_PERMISSION` | `--permission` | 初始权限预设 |
| `DSH_CLI_ENV_CREDENTIALS` | `--env-credentials` | 布尔值：`1`、`true`、`yes`、`on`（不区分大小写）视为开启 |
| `DSH_CLI_DSH_BIN` | `--dsh-bin` | `dsh` 可执行文件路径 |
| `DSH_CLI_STARTUP_TIMEOUT_MS` | `--startup-timeout-ms` | 启动总超时（正整数，毫秒） |
| `DSH_CLI_CONFIG_DIR` | — | 覆盖用户配置目录（默认 `$DSH_HOME/config/dsh-cli`） |
| `DSH_HOME` | — | 覆盖 DSH 主目录（默认 `~/.dsh`），同时传递给后台 `dsh` 进程；主对话传 `--dsh-home` 时以参数为准 |
| `DSH_AGENTS_HOME` | — | 覆盖共享 `.agents` 根目录（默认 `~/.agents`），同时传递给后台 `dsh` 进程 |

注：`--no-reasoning`、`--context-window`、`--max-tokens`、`--auto`、`-c/--continue`、`-r/--resume`、`--worktree` 与 `--cwd` 仅通过命令行参数提供，没有对应的 `DSH_CLI_*` 环境变量。

---

## 5 级配置优先级

`dsc` 遵循「**DSH 规范 > `.agents/` 通用目录 > 自建配置**」原则，按以下顺序解析 `provider`、`model`、`effort`、`permission` 与 `mode`（前者覆盖后者）：

```text
CLI 参数
  > DSH_CLI_* 环境变量
    > 项目级配置 (.dsh/cli.json > .agents/dsh-cli.json > .dsh-cli.json)
      > 用户级设置 ($DSH_HOME/config/dsh-cli/settings.json，旧 ~/.config/dsh-cli/prefs.json 只读回退)
        > DSH 默认配置
```

### 配置文件格式与查找范围

用户级 `settings.json` 与项目级配置文件均采用 JSON（`version: 1`），支持 `defaults` 与 `providers` 两段（同时兼容旧版扁平字段 `{ provider, model, effort, permission }`；JSON 解析失败或字段非法会直接报错退出）：

```json
{
  "version": 1,
  "defaults": {
    "provider": "deepseek-account",
    "model": "deepseek-chat",
    "effort": "high",
    "permission": "workspace-write",
    "mode": "standard"
  },
  "providers": {
    "my-gateway": {
      "displayName": "My Gateway",
      "api": "openai-completions",
      "baseURL": "https://gateway.example/v1",
      "apiKeyEnv": "MY_GATEWAY_API_KEY",
      "models": [
        {
          "id": "gpt-4o",
          "contextWindow": 128000,
          "maxTokens": 8192,
          "reasoningEfforts": ["low", "medium", "high"],
          "input": ["text", "image"]
        }
      ]
    }
  }
}
```

### DeepSeek 账号认证、首次引导与默认 Provider 裁决

`dsh-cli` 彻底禁用旧版 `deepseek-official` 路由，将提供商体系收敛为二元结构（**DeepSeek 账号 OAuth** 与 **自定义 API 服务商**）：

1. **确定性默认 Provider 裁决顺序**：
   ```text
   CLI / DSH_CLI_* 覆写
     > 项目级配置
       > 用户 defaults.provider（校验可用）
         > deepseek-account（已存账号凭据）
           > 按 ID 字典序首个可用自定义 Provider 及其首个模型
             > 首次启动引导
   ```
   自定义 Provider 可用性会同时校验模型目录非空、无加载错误以及已声明 `apiKeyEnv` 凭据已配置；已删除或不可用的历史默认值会自动跳过并向下回退。
2. **首次启动原地引导**：当没有任何可用 Provider 时：
   - **交互式 TTY**：原地拉起引导界面，提供「登录 DeepSeek 账号」与「添加模型服务商（4 协议向导 + 自动模型发现）」两个入口，完成后自动加载新配置直接进入对话；取消则干净回收后端并退出 0。
   - **非 TTY 环境**：直接输出 `dsc login` 与 `dsc setting provider` 指引并以退出码 `1` 退出，不阻塞脚本执行。
3. **4 协议自定义服务商向导（`dsc setting provider`）**：支持 `openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai` 四种协议；支持自动拉取上游模型列表（失败时平滑回退手动 CSV 输入），API Key 掩码录入并在最终确认提交前不落盘。

- **用户级 `settings.json`**：默认位于 `$DSH_HOME/config/dsh-cli/settings.json`（目录权限 `0700`，文件权限 `0600`），严格对齐 DSH 单一根目录规范；若尚未创建新文件且存在旧版 `~/.config/dsh-cli/prefs.json`，自动只读回退读取，下次保存时迁移至新路径。
- **项目级配置**：在项目根（最近 `.git` 祖先，否则为解析后的 `--cwd`）按 `.dsh/cli.json` > `.agents/dsh-cli.json` > `.dsh-cli.json` 顺序命中首个存在文件。
- **持久化 Provider 与零明文密钥**：`providers` 通过 `@deepseek-ai/dsh-llm-pi-ai/provider` 独立行注入，不覆写 `~/.dsh/cordis.patch.yml` 中的全局提供商；配置中仅记录 `apiKeyEnv` 凭据引用，密钥通过 `dsc setting provider` 写入 `~/.dsh/.credentials.yaml` 或从环境变量读取。

---

## Ephemeral 零回写语义

`dsh-cli` 遵循“临时覆盖不污染全局状态”的原则：

1. **何时处于 Ephemeral 模式**：只要本次启动传入了任意路由、模型、推理强度、权限、自定义路由或凭据隔离相关的 CLI 参数或 `DSH_CLI_*` 环境变量（`--cwd`、`--dsh-bin`、`--dsh-home`、`--startup-timeout-ms`、`-c`、`-r`、`--worktree` 不计入），本次运行即标记为 ephemeral。
2. **禁止回写 `settings.json`**：在 ephemeral 模式下，交互过程中通过 `/models`、`/effort`、`/permission` 或 `Shift+Tab` 所做的调整仅对当前会话有效，**不会**写回 `$DSH_HOME/config/dsh-cli/settings.json`。
3. **非 Ephemeral 模式**：未通过 CLI 或环境变量做上述覆盖时，交互中切换模型、推理强度或权限会将结果合并保存至 `settings.json` 的 `defaults`（完整保留已配置的 `providers`）。
4. **对 `~/.dsh` 的零污染边界**：`dsc` 仅在 `$DSH_HOME/profiles/dsh-cli/package.json` 幂等准备一个最小运行 profile，运行时通过 `--patch` 传入权限为 `0600` 的临时补丁文件（退出即删除），绝不修改 `$DSH_HOME/cordis.patch.yml`、`$DSH_HOME/.credentials.yaml` 或其他已有的 DSH profile。

---

## 自定义 OpenAI-compatible / `pi-ai` 路由

当指定了 `--api-key-env`、`--base-url`、`--api`（或对应 `DSH_CLI_*` 环境变量）中的任意一项时，`dsc` 会为本次运行注入临时 `@deepseek-ai/dsh-llm-pi-ai/provider` 路由配置：

- **必填字段**：触发自定义路由后，必须能解析出完整的 `provider`、`model`、`baseURL` 与 `apiKeyEnv`（可组合自 CLI、`DSH_CLI_*` 或项目/用户配置中的 `provider`/`model`），缺失任一项都会在启动前报错退出。
- **推理强度策略**：
  - 未指定 `--reasoning-efforts` 且未传入 `--no-reasoning` 时，默认开启 `low,medium,high`。
  - 若同时传入 `-e <level>`（或 `DSH_CLI_EFFORT`）且 `<level>` 属于合法 `pi-ai` 级别（`off,minimal,low,medium,high,xhigh,max`），会自动将其纳入可用列表；若同时指定了 `--reasoning-efforts`，则 `-e` 必须位于该列表中，否则报错。
  - 来自 `.dsh-cli.json` 或 `prefs.json` 的旧 `effort` 若不兼容当前自定义路由约束，会被自动忽略而不会中断启动。

### 示例：接入自定义 OpenAI-compatible 网关

```bash
export CUSTOM_GATEWAY_KEY="sk-your-key"

dsc \
  --provider my-gateway \
  -m gpt-4o \
  --models gpt-4o-mini,deepseek-chat \
  --base-url https://api.example.com/v1 \
  --api-key-env CUSTOM_GATEWAY_KEY \
  --api openai-completions \
  --reasoning-efforts low,medium,high \
  --context-window 128000 \
  --max-tokens 128000
```

若目标模型不支持推理（纯非推理模型），改用 `--no-reasoning` 即可关闭推理强度选项：

```bash
dsc \
  --provider my-gateway \
  -m custom-chat \
  --base-url https://api.example.com/v1 \
  --api-key-env CUSTOM_GATEWAY_KEY \
  --no-reasoning
```

---

## `--env-credentials` 凭据隔离

默认情况下，DSH 的 `credentials` 服务会读取 `$DSH_HOME/.credentials.yaml`。如果该全局文件中已经记录了与当前环境变量同名的凭据引用，全局文件可能会静默遮蔽你在当前终端新导出的密钥。

启用 `--env-credentials`（或 `DSH_CLI_ENV_CREDENTIALS=true`）后：

1. `dsc` 在本次运行的临时目录（权限 `0700`）生成一份空的 `ephemeral-credentials.yaml`（权限 `0600`，内容为 `version: 1\nrefs: {}\n`）。
2. 通过 `--patch` 将 DSH `credentials` 服务的读取路径指向该临时文件，从而彻底忽略 `$DSH_HOME/.credentials.yaml`。
3. 所有 API Key 与 MCP 凭据引用均严格从当前进程环境变量读取，且临时目录中不落地任何明文密钥。

注意：只要使用了自定义 `pi-ai` 路由（`--base-url` / `--api-key-env` / `--api`），`dsc` 会**自动启用**凭据隔离，无需重复传入 `--env-credentials`；对于原生内置路由，显式传入 `--env-credentials` 即可开启同样保护。
