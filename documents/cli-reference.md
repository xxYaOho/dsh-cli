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
dsc language [mode]             # 查看或保存界面语言（auto|chinese|english）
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
| `dsc language [mode]` | — | 无参数查看当前语言与来源；传 `auto`、`chinese` 或 `english` 将选择写入 `$DSH_HOME/config/dsh-cli/settings.json` 的 `language` 字段，重启后保持 |
| `dsc update` | — | 通过线上最新 `install.sh` 以 `git merge --ff-only` 更新托管安装并重编（支持 `--nightly`、`--upgrade-dsh`、`--skip-dsh`、`--yes`） |
| `dsc completion` | — | 生成 `zsh` / `bash` / `fish` 的 Shell Tab 菜单补全脚本（省略参数时按 `$SHELL` 自动推断） |

### 开发版更新（`--nightly`）

- `dsc update` 默认安装最新正式 tag；`dsc update --nightly` 安装 `main` 分支最新开发版，等价于向 `install.sh` 传递 `main` 分支引用，并沿用相同的校验、安装与提示流程。
- `install.sh` 同样支持 `--nightly` 安装 `main` 分支开发版。
- `--ref <branch|tag>` 保留用于其它指定 ref；`--nightly` 与 `--ref` 同时给出会直接报错。

### 更新下载与网络代理

- 代理优先级：显式配置（`--proxy <url>`、`DSC_PROXY` 或兼容别名 `DST_PROXY`）> 环境变量 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`（大小写均识别）> macOS 手动配置的 HTTP/HTTPS 系统代理（`scutil --proxy`，不含 SOCKS 与 PAC）> 直连。
- `NO_PROXY` / `no_proxy` 命中的目标会跳过环境代理与系统代理直连；支持域名、通配符、端口、IPv4 CIDR 与 IPv6（含裸 `::1`）。`--proxy` / `DSC_PROXY` / `DST_PROXY` 属于显式配置，优先于 `NO_PROXY`。
- 下载脚本、`install.sh` 中的 Git 同步与依赖安装均优先走代理；代理连接失败（网络错误、超时或 407/502/503/504）时自动回退直连，并输出所用代理（脱敏为 `协议://主机:端口`）与回退原因。Git/依赖安装的非网络失败（如分支不存在、依赖冲突）直接报错，不误报代理失败也不重试。
- 代理尝试有超时上限：`dsc update` 下载脚本时代理尝试 15 秒、直连 45 秒；`install.sh` 的 Git 代理尝试使用 `http.lowSpeedLimit=1` 与 `http.lowSpeedTime=15`，npm/pnpm 代理尝试设置 `fetch-timeout=15000` 与 `fetch-retries=0`（同时兼容 npm、pnpm 10 与 pnpm 12 的环境变量名），并由 15 秒 watchdog 兜底终止超时进程组后回退直连；回退直连时恢复默认配置。
- 子进程会继承合并后的 `NO_PROXY` 列表，按各自访问的主机决定是否绕过代理；`dsc update` 通过环境变量 `DSC_PROXY` 向 `install.sh` 传递显式代理，代理凭据不会出现在命令行参数中。
- 日志不会输出代理凭据或完整下载 URL；`install.sh` 的临时错误/网络日志使用 `0600` 的 `mktemp` 文件并在正常退出或中断时清理，代理解析结果不落盘。无效的代理地址会被警告并忽略（`--proxy` 非法时直接报错退出），随后按优先级尝试下一个来源或直连。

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
| `--multimodal` | 为当前选中的模型开启图片输入（等价 `input: ["text", "image"]`） | 临时覆盖（ephemeral）；可用 `--multimodal=false`；与 `--input`/`DSH_CLI_INPUT` 互斥 |
| `--no-multimodal` | 为当前选中的模型关闭图片输入（等价 `input: ["text"]`） | 临时覆盖（ephemeral）；与 `--input`/`DSH_CLI_INPUT` 互斥 |
| `--input <csv>` | 高级用法：为自定义路由的全部模型显式声明输入能力 | 可选 `text`、`image`；覆盖目录与 `defaultInput`；也可覆盖 settings.json 中已配置 provider 的模型 |
| `--default-input <csv>` | 高级用法：为自定义路由或已配置 provider 声明回退输入能力 | 可选 `text`、`image`；仅在模型未声明 `input` 且未命中内置目录时生效 |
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
| `--language <mode>` | 临时覆盖本次运行的界面语言 | `auto` / `chinese` / `english`（兼容 `zh` / `en`）；不写入 `settings.json` |
| `--dsh-bin <path>` | 指定 `dsh` 可执行文件路径 | 默认 `dsh` |
| `--dsh-home <path>` | 指定本次运行的 DSH 数据根目录（仅主对话；`about`/`setting`/`language`/`login`/`logout` 不支持） | 优先于 `DSH_HOME`，缺省 `~/.dsh`；不触发凭据隔离 |
| `--startup-timeout-ms <n>` | 启动总超时时间（正整数，毫秒） | 默认 `25000` |
| `-v, --version` | 输出版本号并退出 | 读取 `package.json` |
| `-h, --help` | 输出帮助信息并退出 | — |

说明：

- 除 `--worktree` 外，所有接收值的选项在缺失值或紧跟以 `-` 开头的下一个参数时均会报错退出。
- `-c/--continue` 与 `-r/--resume` 不能同时使用。
- 使用 `-c/--continue` 或 `-r/--resume` 恢复会话时，若此前 `dsc` 异常退出留下无属主的后台 `dsh` 占用会话锁，`dsc` 会自动回收该孤儿进程并重试恢复；若会话正被另一个活跃的 `dsc` 使用，会报错并指出占用进程 PID，请先在对应终端退出该会话，或去掉 `-c/-r` 启动新会话。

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
| `DSH_CLI_MULTIMODAL` | `--multimodal` / `--no-multimodal` | 布尔多模态开关：`true` 等价 `--multimodal`，`false` 等价 `--no-multimodal`；CLI 优先；与 `DSH_CLI_INPUT` 互斥 |
| `DSC_MULTIMODAL` | `--multimodal` / `--no-multimodal` | 兼容别名，与 `DSH_CLI_MULTIMODAL` 同义；同时设置且取值不同会报冲突 |
| `DSH_CLI_INPUT` | `--input` | 高级用法：自定义路由模型输入能力（`text,image`） |
| `DSH_CLI_DEFAULT_INPUT` | `--default-input` | 高级用法：自定义路由或已配置 provider 的回退输入能力 |
| `DSH_CLI_REASONING_EFFORTS` | `--reasoning-efforts` | 自定义路由允许的推理强度列表 |
| `DSH_CLI_PERMISSION` | `--permission` | 初始权限预设 |
| `DSH_CLI_ENV_CREDENTIALS` | `--env-credentials` | 布尔值：`1`、`true`、`yes`、`on`（不区分大小写）视为开启 |
| `DSH_CLI_DSH_BIN` | `--dsh-bin` | `dsh` 可执行文件路径 |
| `DSH_CLI_LANGUAGE` | `--language` | 临时覆盖界面语言：`auto` / `chinese` / `english`（兼容 `zh` / `en`）；不写入 `settings.json` |
| `DSH_CLI_STARTUP_TIMEOUT_MS` | `--startup-timeout-ms` | 启动总超时（正整数，毫秒） |
| `DSH_CLI_SHELL_TIMEOUT_MS` | — | 本地 `!` Shell 命令超时（正整数，毫秒，默认 `120000`） |
| `DSH_CLI_CONFIG_DIR` | — | 覆盖用户配置目录（默认 `$DSH_HOME/config/dsh-cli`） |
| `DSH_CLI_AUXILIARY_MODEL` | 共享辅助模型覆盖（无 CLI 选项） | 取值为模型写法或 `primary`/`auto`；优先于 `auxiliary.model` 设置，低于任务级覆盖 |
| `DSH_CLI_AUXILIARY_TITLE_MODEL` | 会话标题辅助模型覆盖 | 取值见下节；优先于共享模型与 `auxiliary.title`，仅本次启动生效 |
| `DSH_CLI_AUXILIARY_TIMELINE_MODEL` | 时间线报告辅助模型覆盖 | 取值见下节；优先于共享模型与 `auxiliary.timeline`，仅本次启动生效 |
| `DSH_CLI_AUXILIARY_TRANSLATION_MODEL` | 翻译辅助模型覆盖 | 取值见下节；优先于共享模型与 `auxiliary.translation`，仅本次启动生效 |
| `DSH_CLI_AUXILIARY_AUTO_REVIEW_MODEL` | 自动审查辅助模型覆盖 | 取值见下节；优先于共享模型与 `auxiliary.autoReview`，仅本次启动生效 |
| `DSH_HOME` | — | 覆盖 DSH 主目录（默认 `~/.dsh`），同时传递给后台 `dsh` 进程；主对话传 `--dsh-home` 时以参数为准 |
| `DSH_AGENTS_HOME` | — | 覆盖共享 `.agents` 根目录（默认 `~/.agents`），同时传递给后台 `dsh` 进程 |

注：`--no-reasoning`、`--context-window`、`--max-tokens`、`--auto`、`-c/--continue`、`-r/--resume`、`--worktree` 与 `--cwd` 仅通过命令行参数提供，没有对应的 `DSH_CLI_*` 环境变量。5 个 `DSH_CLI_AUXILIARY_*` 变量同样没有对应 CLI 参数，且仅主对话生效（`dsc setting`/`login`/`about` 等子命令忽略）。

### 辅助模型配置（`auxiliary`）

DSH `0.4` 的辅助任务（会话标题 `title`、时间线报告 `timeline`、翻译 `translation`、自动审查 `autoReview`）默认由 `auxiliary-model` 候选自动选路。dsc 默认注入 `auxiliary-model-session-title: { model: 'primary' }` 使会话标题跟随主模型；其余辅助项未配置时不注入覆盖，保留上游默认行为。

**取值语法**

- `'model-id'`（不含 `/`）：指定 model id，省略 provider；provider 在会话建立时取主会话最终解析出的 provider（`initialSession.status.provider`）补全。
- `'/model-id'`（单个前导 `/` 且 model 段非空）：与 `'model-id'` 完全等价。
- `'provider/model-id'`：指定 provider 与 model（model id 内部可继续包含 `/`；若模型字面 id 恰为 `primary`/`auxiliary`/`auto`，须用此形式避免被当作关键字）。
- 关键字：`'primary'`（共享与任务级均合法，跟随主模型）；`'auxiliary'`（仅任务级合法，表示跟随共享辅助模型；共享级写 `'auxiliary'` 视为非法）；`'auto'`（仅共享级合法，映射为 DSH 的 `'automatic'` 自动候选；任务级写 `'auto'` 视为非法，任务级应写 `'auxiliary'`）。
- 对象形式（仅 `settings.json` 内）：`{ "provider": "...", "model": "..." }`，两者 trim 后均须非空，不支持空 provider 继承。

**优先级与继承链**

对每个辅助任务独立求值，完整优先级从高到低为：

```text
任务级环境变量（DSH_CLI_AUXILIARY_<TASK>_MODEL）
  > 任务级 settings.json（auxiliary.title / timeline / translation / autoReview）
    > 共享环境变量（DSH_CLI_AUXILIARY_MODEL）
      > 共享 settings.json（auxiliary.model）
        > 回退值 'primary'（跟随当前主模型）
```

- `autoReview` 省略规则：仅当 `autoReview` 与共享 `model` 在 env 和 `settings.json` 中都未显式配置时，不注入 `auxiliary-model-auto-review` 覆盖行（上游默认即 `primary`）；共享 `model` 显式配置时 `autoReview` 继承共享值。
- 两阶段应用：启动 patch 先写入保守占位 `'primary'`（不写未校验的模型对象）；会话建立后用真实模型目录与主会话 provider 做目录校验并补全 provider，仅把与初始行有差异的行通过内存 RPC 一次性应用到运行中的后端，并同步重写 dsc 私有临时 `runtime.patch.json`（`0600` 原子替换），防止后续重挂载回退。差异为空时不发 RPC、不重写临时文件。

**无效回退规则**

- **语法级无效**（如 `'/'`、`'//x'`、空 provider、任务级写 `'auto'`、共享级写 `'auxiliary'`）：先按语法分级回退——任务级 env 语法无效时先回退 `settings.json` 该任务自身语法合法的值，无合法任务值则继承当前已生效的共享值；共享级 env 语法无效时先回退 `settings.json` 的 `auxiliary.model`（若语法合法），再回 `primary`。每次回退产生警告。
- **模型目录未命中**（语法合法但模型 id 不在启动后的 `catalogProviders` 目录中，或 provider 省略而主会话 provider 缺失）：统一回退主模型 `'primary'`，不再回退其它候选，也不因该配置导致后端启动失败。进入 TUI 后 transcript 中会出现「辅助模型设置 ... 已回退为主模型 (primary)」警告提示。
- 运行期内存应用若部分行未生效，同样保留安全设置并在 TUI 内提示「部分辅助模型配置未能在当前运行环境生效，已保留原有设置」。`auxiliary` 字段在 `settings.json`（及项目级 `.dsh/cli.json`）中采用宽松读入，非法字段被忽略而不会导致参数解析报错退出；项目级配置中的 `auxiliary` 不进入运行逻辑（只读取用户级 `settings.json`）。

**`settings.json` 的 `auxiliary` 结构示例**

```jsonc
{
  "version": 1,
  "auxiliary": {
    "model": "deepseek-flash",
    "reasoningEffort": "low",
    "title": "deepseek-account/deepseek-flash",
    "timeline": "primary",
    "translation": { "provider": "deepseek-account", "model": "deepseek-flash" },
    "autoReview": "primary"
  }
}
```

- `dsc setting default` 设置面板仅提供共享项 `Auxiliary Model`（跟随主模型 / Auto / 模型列表选择 / 重置 `auxiliary.model`），四个子任务只能在 `settings.json` 或环境变量中配置。
- `settings.json` 中的 `reasoningEffort`：仅当目标具体模型 `models[].reasoning.efforts` 声明包含该档位时才写入具体模型任务行；模型不支持或未声明该档位时忽略该值并输出警告（绝不因非法 effort 导致辅助请求报 `UNSUPPORTED_REASONING_EFFORT`）。任务行为 `'primary'` 或 `'auxiliary'` 时不附加任务级 `reasoningEffort`；共享行为 `'automatic'` 时可携带 `reasoningEffort`。

**环境变量传递方式（重要：`export` 而非 `.env`）**

这 5 个 `DSH_CLI_AUXILIARY_*` 环境变量**必须用 shell `export` 传入**（如 `export DSH_CLI_AUXILIARY_MODEL=deepseek-flash && dsc`），**不要写进 `~/.dsh/.env` 或项目目录 `.env` 文件**。

原因：后台 `dsh` 启动时会调用 `dsh-app-boot` 的 `loadLayeredEnv` 读取项目 `.env` 与 `$DSH_HOME/.env`。其中 `isBootstrapOnly` 的前缀黑名单 `BOOTSTRAP_PREFIXES` 包含 `'DSH_'`（比较时转为大写，大小写不敏感），因此所有 `DSH_` 前缀变量都属于 bootstrap-only 变量；`loadLayeredEnv` 对 home 层 `.env` 的豁免名单 `isHomeLayerRouteName` 只包含 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 与 `DEEPSEEK_BASE_URL`/`DEEPSEEK_SEARCH_BASE_URL`，不包含任何 `DSH_` 变量。只要任一 `.env` 文件声明了 `DSH_CLI_AUXILIARY_*`，`loadLayeredEnv` 就会抛出「sets ... which only the launching environment may set ... export ... instead of putting it in a .env file」错误并中止 `dsh` 启动。通过 shell `export` 继承的进程环境不在拒绝范围内。

**其它边界与手写 patch 保护**

- **不触发凭据隔离、不回写设置**：`DSH_CLI_AUXILIARY_*` 不计入 `hasCliOverride`/`hasEnvOverride`，不改变 `ephemeral`、`routeSource` 与 `useEphemeralCredentials`，也不回写 `settings.json`；仅本次进程启动生效。
- **手写 `cordis.patch.yml` 保护**：当某辅助行（共享行或任务行）在 dsc 的 env 与 `settings.json` 中均未显式配置时，若 `$DSH_HOME/cordis.patch.yml` 或 `$DSH_HOME/profiles/dsh-cli/cordis.patch.yml` 配置了对应行 id，dsc 不注入该行覆盖（含标题默认 `'primary'` 行也跳过）；一旦 env 或 `settings.json` 对对应项有显式配置（或共享显式配置 `model` 驱动继承任务），dsc 配置优先注入。扫描器建议手写标准 `- id: ...` 块格式：复杂跨多行 flow 数组或纯 YAML 锚点 `<<: *merge` 间接引用可能不被窄扫描识别。
- **共享 `auto` 与 `candidates` 一致性**：共享模型选择 `'auto'` 时，Bridge 在运行内存以原 `rawConfig` 为基底合并更新（保留原有 `candidates`），且重写私有临时 `runtime.patch.json` 时把内存中合并后的完整配置（含保留的 `candidates`）一并写回，使后续重挂载读取临时 patch 时配置保持一致。整个过程只改内存与私有临时 patch，绝不写用户的 `cordis.patch.yml`。
- **手写共享行 `reasoningEffort` 的作用域**：手写在 `cordis.patch.yml` 共享行 `auxiliary-model` 上的 `reasoningEffort` 对标题与翻译默认不生效（上游标题与翻译任务默认 `defaultEffort: 'lowest'`，即默认用最低推理档而非 `inherit`），主要影响时间线与自动审查等 `inherit` 任务。
- **patch `config` 整体替换**：slot 任务行的 `config` 按 DSH patch 语义整体替换（非逐字段深合并），因此 dsc 任务行写出的 `config` 自包含最终 `model`（非共享 `auto` 场景不依赖共享行）。
- **provider 继承解析一次**：省略 provider 的 `model-id` 只在本次会话建立时按主会话 provider 解析一次；之后用 `/models` 切换主会话模型不会动态重算省略 provider 的辅助值（`model: 'primary'` 的任务仍由 DSH 原生动态跟随主模型）。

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
  "language": "auto",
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
      "multimodal": true,
      "models": [
        {
          "id": "gpt-4o",
          "name": "GPT-4o",
          "contextWindow": 128000,
          "maxTokens": 8192,
          "reasoningEfforts": ["low", "medium", "high"],
          "multimodal": true
        }
      ]
    }
  }
}
```

`multimodal` 为布尔开关，映射为 DSH 的 `input` / `defaultInput` 数组；高级用法仍可直接使用数组字段，但同一 provider 或模型不能同时写布尔值与数组（见下文“输入能力声明”）。

### 界面语言与持久化

- 语言选项为 `Auto`、`Chinese`、`English`（`settings.json` 顶层 `language` 规范值为 `auto` / `zh` / `en`，配置文件与命令行也接受 `chinese` / `english` 与 `zh` / `en` 别名）。
- 生效优先级：`--language` > `DSH_CLI_LANGUAGE` > `settings.json` 的 `language` > `Auto`。`--language` 与 `DSH_CLI_LANGUAGE` 仅覆盖当前进程，不回写 `settings.json`；持久化请用 `dsc language <auto|chinese|english>`。
- `Auto` 先读取 DSH 应用语言偏好 `locale.preference`（`$DSH_HOME/cordis.patch.yml`，其次 `profiles/desktop`、`profiles/web` 的 `cordis.patch.yml`，最后旧版 `settings.yaml`）；未设置或为 `null` 时回退终端 locale（`LC_ALL` > `LC_MESSAGES` > `LANG`），仅 `zh*` 解析为中文，其余与未设置均回退英文。
- CLI 帮助、状态/错误提示、`dsc language` 命令输出与 `dsc setting` 独立设置界面（菜单、提示、按钮、校验错误与路径页）均使用解析后的语言；DSH 偏好为非中英文语言时回退英文。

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

1. **何时处于 Ephemeral 模式**：只要本次启动传入了任意路由、模型、推理强度、权限、自定义路由或凭据隔离相关的 CLI 参数或 `DSH_CLI_*` 环境变量（`--cwd`、`--dsh-bin`、`--dsh-home`、`--startup-timeout-ms`、`-c`、`-r`、`--worktree` 以及全部 `DSH_CLI_AUXILIARY_*` 辅助模型变量均不计入），本次运行即标记为 ephemeral。
2. **禁止回写 `settings.json`**：在 ephemeral 模式下，交互过程中通过 `/models`、`/effort`、`/permission` 或 `Shift+Tab` 所做的调整仅对当前会话有效，**不会**写回 `$DSH_HOME/config/dsh-cli/settings.json`。
3. **非 Ephemeral 模式**：未通过 CLI 或环境变量做上述覆盖时，交互中切换模型、推理强度或权限会将结果合并保存至 `settings.json` 的 `defaults`（完整保留已配置的 `providers`）。
4. **对 `~/.dsh` 的写边界**：`dsc` 仅在 `$DSH_HOME/profiles/dsh-cli/package.json` 幂等准备一个最小运行 profile，运行时通过 `--patch` 传入权限为 `0600` 的临时补丁文件（退出即删除），绝不修改 `$DSH_HOME/cordis.patch.yml` 或其他已有的 DSH profile；仅在用户显式执行 `dsc login` / `dsc logout` 或 `dsc setting provider` 时通过 DSH 凭据服务读写 `$DSH_HOME/.credentials.yaml`。

---

## 自定义 OpenAI-compatible / `pi-ai` 路由

当指定了 `--api-key-env`、`--base-url`、`--api`（或对应 `DSH_CLI_*` 环境变量）中的任意一项时，`dsc` 会为本次运行注入临时 `@deepseek-ai/dsh-llm-pi-ai/provider` 路由配置：

- **必填字段**：触发自定义路由后，必须能解析出完整的 `provider`、`model`、`baseURL` 与 `apiKeyEnv`（可组合自 CLI、`DSH_CLI_*` 或项目/用户配置中的 `provider`/`model`），缺失任一项都会在启动前报错退出。
- **推理强度策略**：
  - 未指定 `--reasoning-efforts` 且未传入 `--no-reasoning` 时，默认开启 `low,medium,high`。
  - 若同时传入 `-e <level>`（或 `DSH_CLI_EFFORT`）且 `<level>` 属于合法 `pi-ai` 级别（`off,minimal,low,medium,high,xhigh,max`），会自动将其纳入可用列表；若同时指定了 `--reasoning-efforts`，则 `-e` 必须位于该列表中，否则报错。
  - 来自 `.dsh-cli.json` 或 `prefs.json` 的旧 `effort` 若不兼容当前自定义路由约束，会被自动忽略而不会中断启动。
- **推理强度继承与切换**：dsc 为每个会话维护一个全局期望档位，取自启动时生效的推理强度（`-e/--effort`、`DSH_CLI_EFFORT`、`settings.json` 的 `defaults.effort` 或启动选择的有效档位）或用户手动调整（`/effort` 或 `/models` 面板）。通过 `/models` 切换模型且未在面板中手动指定档位时，保持该期望档位不变并钳制到目标模型支持档位：取不高于期望档位的最高支持档位；若不存在则取最低支持档位（DSH 按从低到高提供档位，即列表第一个选项）。切回支持该期望档位的模型会恢复原档位，目标模型不支持推理时仅清空当前档位显示而不清除期望档位。继承与 `low` 回退不会选中 `off`/`none`，某个模型包含或手动选择 `off`/`none` 不会使其他模型默认变成 `off`/`none`；只有实际在该模型上选择过 `off`/`none` 时切回才恢复。显式启动档位与手动调整的档位按会话保持，不会被模型切换重置；恢复会话时不带显式覆盖会保留该会话的期望档位，带显式覆盖选择恢复会以覆盖后的有效档位重建；期望档位记忆保存在 Bridge 进程内，跨进程重启恢复会话时以恢复出的有效档位重新初始化。dsc 不提供逐模型默认档位配置，统一期望档位由启动参数、`DSH_CLI_EFFORT`、保存的默认值或手动选择确定。
  - 通过环境变量注入示例（适合启动器统一传入全局期望档位）：
  ```bash
  export DSH_CLI_EFFORT=high
  dsc --provider my-gateway -m claude-sonnet-5-6 --models claude-opus-5-5,gpt-5 \
    --base-url https://api.example.com/v1 --api-key-env CUSTOM_GATEWAY_KEY
  ```
  - 持久化默认档位可用 `dsc setting default` 写入 `settings.json` 的 `defaults.effort`；启动器也可直接传 `-e high` 或 `DSH_CLI_EFFORT=high`。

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

### 输入能力声明（`multimodal` / `input` / `defaultInput`）

图片输入能力沿用 DSH `llm-pi-ai` 的 `input` / `defaultInput` 声明。日常使用推荐布尔开关 `multimodal`：`true` 等价于 `["text", "image"]`，`false` 等价于 `["text"]`；内部会映射为 DSH 的 `input` / `defaultInput`，模型级声明优先于 provider 级默认值。高级用法仍可直接写数组。

生效优先级（高到低）：

1. 本次运行的布尔开关：`--multimodal` / `--no-multimodal`（也接受 `--multimodal=true|false`），或环境变量 `DSH_CLI_MULTIMODAL=true|false`（兼容别名 `DSC_MULTIMODAL`）。只作用于当前选中的模型；CLI 优先于环境变量，两个环境变量同时设置且取值不同会报冲突。
2. 模型级配置：`settings.json` 的 `providers.<id>.models[].multimodal`（或高级 `input`），覆盖内置目录能力。
3. 内置 pi-ai 目录能力：provider id 命中已安装目录（如 `kimi-coding`、`moonshotai`）且对应模型在目录中时自动继承，无需重复声明。
4. provider / 路由级默认：`settings.json` 的 `providers.<id>.multimodal`（或高级 `defaultInput`），以及自定义路由的 `--default-input` / `DSH_CLI_DEFAULT_INPUT`。
5. 以上均未声明时，未命中目录的自定义 provider 按纯文本处理，不默认发送图片。

说明与示例：

- **互斥规则**：同一 provider 不能同时写 `multimodal` 与 `defaultInput`；同一模型不能同时写 `multimodal` 与 `input`。命令行布尔开关（或 `DSH_CLI_MULTIMODAL`）与 `--input` / `DSH_CLI_INPUT` 互斥；与 `--default-input` 可同时使用，此时模型级开关优先。
- **作用范围**：`--multimodal` / `--no-multimodal` 作用于当前选中的模型。自定义路由只改写主模型 `-m`，`--models` 追加的模型不自动改写；`settings.json` 中已配置的 dsh-cli provider 必须在 `models[]` 中列出该模型，且运行时只覆盖本次启动副本，不写回 `settings.json`。未在 dsh-cli `settings.json` 中配置的 provider（如 DeepSeek 账号或直接继承 DSH 目录的内置 provider）无法用 CLI 开关改写能力，请通过 `settings.json` 的 provider / 模型配置调整。
- **默认策略**：不盲目把所有路由默认声明为 `text+image`。若上游实际不支持图片却声明支持，请求会因携带 `image_url` 被上游以 400 拒绝，且图片会留在会话历史中，导致后续纯文本消息也持续失败。因此默认继承目录能力，未命中的自定义路由默认只支持文本，并在用户携带图片时提前拦截提示。
- **自定义路由**：需要图片能力时推荐 `--multimodal`；高级用法可用 `--default-input text,image`（或 `--input text,image` 强制覆盖目录能力）：
  ```bash
  dsc --provider my-gateway -m vision-model \
    --base-url https://api.example.com/v1 --api-key-env CUSTOM_GATEWAY_KEY \
    --multimodal
  ```
  也可临时通过环境变量开启：`DSH_CLI_MULTIMODAL=true dsc ...`。
- **持久化 provider**：在 `settings.json` 的 provider 上写 `"multimodal": true` 作为默认，或对具体模型条目写 `"multimodal": true/false` 覆盖 provider 默认与目录能力（`dsc setting provider` 编辑时会保留已有字段）；高级用法仍可用 `defaultInput` / `input` 数组。也可在启动时用 `--multimodal` / `--no-multimodal` 临时覆盖当前选中的 dsh-cli provider。
- **声明后仍被拦截**：若模型明确声明不支持图片（例如目录中的纯文本模型），在 `dsc` 输入框粘贴或拖入图片路径后发送会被拦截并提示切换模型或调整能力声明；Bridge 的 `turn.send` 也会返回 `MODEL_DOES_NOT_SUPPORT_IMAGES`，不会把图片转交给模型或写入占位文本。

---

## `--env-credentials` 凭据隔离

默认情况下，DSH 的 `credentials` 服务会读取 `$DSH_HOME/.credentials.yaml`。如果该全局文件中已经记录了与当前环境变量同名的凭据引用，全局文件可能会静默遮蔽你在当前终端新导出的密钥。

启用 `--env-credentials`（或 `DSH_CLI_ENV_CREDENTIALS=true`）后：

1. `dsc` 在本次运行的临时目录（权限 `0700`）生成一份空的 `ephemeral-credentials.yaml`（权限 `0600`，内容为 `version: 1\nrefs: {}\n`）。
2. 通过 `--patch` 将 DSH `credentials` 服务的读取路径指向该临时文件，从而彻底忽略 `$DSH_HOME/.credentials.yaml`。
3. 所有 API Key 与 MCP 凭据引用均严格从当前进程环境变量读取，且临时目录中不落地任何明文密钥。

注意：只要使用了自定义 `pi-ai` 路由（`--base-url` / `--api-key-env` / `--api`），`dsc` 会**自动启用**凭据隔离，无需重复传入 `--env-credentials`；对于原生内置路由，显式传入 `--env-credentials` 即可开启同样保护。
