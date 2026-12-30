---
name: dsc-manual
description: dsh-cli (dsc) 官方使用、配置、维护与排错手册。当用户询问或需要协助配置模型/Provider、DeepSeek 登录、MCP 服务、快捷键、更新卸载或排查 dsc 异常时加载。
whenToUse: 当用户提及 dsh-cli、dsc、设置/配置模型或提供商、DeepSeek OAuth 登录、MCP 接入、dsc setting、dsc update、或排查 dsc 运行与显示问题时，优先加载此手册作为权威参考，切勿猜测配置文件路径或修改全局 ~/.dsh 配置。
---

# dsh-cli (`dsc`) 使用与运维手册

本手册面向 **Agent 协助用户运维** 与 **用户自助查阅**，提供架构边界、路径红线、高频配置流程与排错路径。涉及完整字段 Schema 或全部快捷键时，请按文末「延伸参考文档」按需读取 `documents/` 原文。

---

## 1. 架构与隔离边界

`dsh-cli`（命令 `dsc`）是面向 DeepSeek Harness（`dsh`）的轻量终端客户端，采用前后端分离架构：

- **前台进程（TUI）**：主对话屏基于 `@earendil-works/pi-tui` 的 `TuiAltScreen` 独立滚动区与物理固定底栏，支持鼠标滚轮滚动、主屏划词复制与 `Ctrl+L` 引用评论，退出时保持原 shell 画面干净；`dsc setting` 与首次启动引导保持轻量 Inline 模式。
- **后台进程（Bridge + DSH）**：由 `dsc` 在独立 POSIX 进程组中启动 `dsh`，经 `0600` 权限 Unix Domain Socket（NDJSON）通信；退出或崩溃时按 `-pgid` 统一回收 `dsh` 及项目 MCP 孙进程。
- **配置隔离原则**：`dsc` 只管理自己的配置目录与私有 profile，不改写用户全局 `dsh` 配置。

---

## 2. 路径地图与不可触碰红线

协助用户修改配置前，先核对以下边界（可用 `dsc setting path` 秒查当前机器实际命中路径）：

| 用途 | 路径 | 权限/操作建议 |
| :--- | :--- | :--- |
| 用户全局设置（默认模型、持久化 Provider） | `$DSH_HOME/config/dsh-cli/settings.json`（默认 `~/.dsh/config/dsh-cli/settings.json`） | **可编辑**（或用 `dsc setting` 修改） |
| 项目级配置（覆写模型/权限/Provider） | `.dsh/cli.json` > `.agents/dsh-cli.json` > `.dsh-cli.json` | **可编辑** |
| 项目/共享 MCP 配置 | `.dsh/mcp.json` > `.agents/mcp*.json` > `.mcp.json` > `~/.agents/mcp*.json` | **可编辑**（严禁明文密钥，使用 `${VAR}`） |
| DSH 凭据库 | `~/.dsh/.credentials.yaml` | **不要手改明文**；引导用户运行 `dsc setting provider` 掩码写入 |
| `dsh-cli` 托管安装目录 | `${XDG_DATA_HOME:-$HOME/.local/share}/dsh-cli`（软链 `~/.local/bin/dsc`） | 由 `dsc update` / `install.sh` 管理 |
| DSH 全局补丁 | `~/.dsh/cordis.patch.yml` | **严禁修改** |
| `dsh-cli` 私有 Profile | `~/.dsh/profiles/dsh-cli/` | **严禁手改**（由 `dsc` 启动时自动维护） |

### 凭据与配置红线

1. **严禁明文密钥落盘**：任何 `settings.json`、`cli.json`、`mcp.json` 中不得写入真实 API Key 或 Token；Provider 使用 `apiKeyEnv` 指定环境变量名（由 `~/.dsh/.credentials.yaml` 或进程环境变量提供），MCP 使用 `${VAR}` 模板（由 `dsc` 自动编译为 `${credential:VAR}`）。
2. **五级配置优先级**：`CLI 参数` > `DSH_CLI_* 环境变量` > `项目配置` > `用户 settings.json` > `DSH 默认`。单次 CLI/环境变量覆写处于 `ephemeral` 模式，不会回写 `settings.json`。

---

## 3. 高频任务流程

### 3.1 账号认证与默认回退 Provider（DeepSeek OAuth）

- **命令行登录 / 退出**：
  - `dsc login`：以 `enableWebServer: true` 启动后端，输出授权链接并自动拉起浏览器完成 DeepSeek 账号登录；已登录时直接提示账号状态并退出 0。
  - `dsc logout`：立即清除本机 DeepSeek 账号凭据并在宽限窗口内通知平台撤销登录态。
  - `dsc language [auto|chinese|english]`：查看当前界面语言与来源，或将语言选择持久化到 `settings.json` 的 `language` 字段；`--language` 与 `DSH_CLI_LANGUAGE` 仅临时覆盖当次运行。Auto 优先跟随 DSH 应用语言偏好，再回退系统语言环境；`dsc setting` 设置界面遵循同一套语言解析与临时覆盖。
- **首次无可用 Provider 自动引导**：直接运行 `dsc` 且未配置任何可用 Provider 时，TTY 下自动进入原地引导（「登录 DeepSeek 账号」/「添加模型服务商」），完成后直接进入对话；非 TTY 环境打印 `dsc login` / `dsc setting provider` 指引并退出 1。
- **默认 Provider 确定性裁决**：已彻底禁用 `deepseek-official`，按 `CLI/Env > 项目配置 > 可用 defaults.provider > deepseek-account > 字典序首个可用自定义 Provider > 首次引导` 顺序裁决。

### 3.2 添加或修改模型提供商（Provider）与默认模型

- **推荐方式（交互式，安全写凭据）**：让用户在终端独立运行：
  - `dsc setting provider` — 二元化提供商管理：DeepSeek 账号登录/退出，以及 4 协议自定义服务商向导（`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`），支持自动模型发现与 API Key 掩码写入 `~/.dsh/.credentials.yaml`。
  - `dsc setting default` — 配置默认模型、推理强度、权限预设与模式。
- **文件编辑方式（Agent 可直接协助）**：编辑 `$DSH_HOME/config/dsh-cli/settings.json`，最小结构示例：
  ```json
  {
    "version": 1,
    "defaults": {
      "provider": "my-provider",
      "model": "model-id",
      "effort": "medium"
    },
    "providers": {
      "my-provider": {
        "displayName": "My Provider",
        "api": "openai-completions",
        "baseURL": "https://api.example.com/v1",
        "apiKeyEnv": "MY_PROVIDER_API_KEY",
        "models": ["model-id"]
      }
    }
  }
  ```
  完成后提醒用户通过 `dsc setting provider` 写入对应 `MY_PROVIDER_API_KEY` 凭据（或在启动时导出同名环境变量并附加 `--env-credentials`）。
- **模型切换推理强度**：会话维护一个全局期望档位，来自 `-e/--effort`、`DSH_CLI_EFFORT`、保存的 `defaults.effort` 或手动 `/effort`。切换模型时保持期望档位并钳制到目标支持档位（取不高于期望的最高支持档位，无则取最低支持档位，即从低到高列表的第一个选项）；无法取得期望档位时回退 `low`。`off`/`none` 不会扩散到其他模型，显式启动档位与手动调整不会被切换重置。dsc 不提供逐模型默认档位配置；需要统一默认档位时用 `export DSH_CLI_EFFORT=high` 或 `dsc setting default`。
- **会话内临时切换**：使用 `/models`、`/effort`、`/permission`、`/mode`、`/plan`。
- **本地 Shell 命令**：输入框以 `!` 开头（如 `! git status`）时切换为洋红色 `Shell` 全包框，删除前缀、提交或按 `Esc` 取消草稿后恢复普通输入框；命令在当前会话工作目录本地执行，不发送给模型；执行中流式显示并可用 `Esc`/`Ctrl+C` 中断。完成后显示退出码与耗时，长输出折叠并可用 `/shell` 全屏查看；默认随下一条消息进入上下文。默认超时 120 秒，可用 `DSH_CLI_SHELL_TIMEOUT_MS` 覆盖，且不保留后台子进程。

**辅助模型（会话标题等）配置要点**

- 默认会话标题跟随当前主模型（`primary`），不会静默切到 DeepSeek Flash 产生额外计费。
- 临时覆盖用 shell `export` 传入 `DSH_CLI_AUXILIARY_MODEL`（共享）或 `DSH_CLI_AUXILIARY_TITLE_MODEL` / `DSH_CLI_AUXILIARY_TIMELINE_MODEL` / `DSH_CLI_AUXILIARY_TRANSLATION_MODEL` / `DSH_CLI_AUXILIARY_AUTO_REVIEW_MODEL`（任务级），仅本次启动生效、不回写设置、不触发凭据隔离。
- 持久配置编辑用户级 `$DSH_HOME/config/dsh-cli/settings.json` 的 `auxiliary` 字段（`model` 共享、`reasoningEffort`、`title`/`timeline`/`translation`/`autoReview` 细粒度）；优先级为：任务 env > 任务 settings > 共享 env > 共享 settings > 默认 `primary`。
- 取值支持 `model-id` 或 `/model-id`（省略 provider 时跟随主会话 provider）、`provider/model-id`、关键字 `primary`（共享/任务）、`auxiliary`（仅任务）、`auto`（仅共享）以及 settings 内的 `{ provider, model }` 对象；完整语法与优先级细节见 `documents/cli-reference.md`。
- 配置了模型目录中不存在的模型 id 时不会阻断启动，而是在 TUI transcript 中显示警告并回退到主模型 `primary`。
- **必须用 `export` 传环境变量，不要写进 `~/.dsh/.env` 或项目 `.env`**：DSH `loadLayeredEnv` 拒绝 `.env` 中的 `DSH_` 前缀 bootstrap-only 变量并中止启动。

### 3.3 配置 MCP 服务

1. 项目级 MCP 优先写入 `.dsh/mcp.json`（或兼容共享的 `.agents/mcp.json` / `.mcp.json`）；跨项目共享写入 `~/.agents/mcp.json`。
2. 敏感 Header / Env 一律写成 `${ENV_NAME}` 占位符，由 `dsc` 启动时零明文编译。
3. 会话内用 `/mcp` 查看生效服务与来源层，用 `/mcp restart <name>` 热重启单个服务；若与 DSH 全局 `cordis.patch.yml` 同名，DSH 原生配置优先。

### 3.4 更新与卸载

- **日常更新**：运行 `dsc update`（自动拉取线上最新 `install.sh`，执行 `git merge --ff-only` 与构建；若当前运行在开发者自定义仓库目录会触发保护提示）。开发版使用 `dsc update --nightly`；`--ref <branch|tag>` 用于其它指定 ref，且不能与 `--nightly` 同时使用。更新下载会自动检测 `--proxy` / `DSC_PROXY`（兼容 `DST_PROXY`）、`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`、`NO_PROXY` 与 macOS 手动配置的 HTTP/HTTPS 系统代理，代理失败时回退直连。
- **一键重装/更新**：
  `curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash`
- **仅卸载 `dsh-cli`**：
  `curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash -s -- --uninstall`
  （只删除托管目录与 `dsc` 软链，**保留 `dsh` 本体与 `~/.dsh/` 配置**。）

---

## 4. 排错决策树

| 现象 | 排查步骤 |
| :--- | :--- |
| 提示找不到 `dsh` 或版本不兼容 | <!-- dsh-compat:skill:start -->检查 `dsh --version` 是否在兼容范围（`>=0.4.0-alpha.1 <0.4.1`）；缺失时运行 `npm install -g @deepseek-ai/dsh@0.4.0-rc.1` 或重新运行 `install.sh`。<!-- dsh-compat:skill:end --> |
| 修改了模型/配置但未生效 | 运行 `dsc setting path` 查看实际命中的配置文件；检查是否被更高的 CLI 参数、`DSH_CLI_*` 环境变量或项目 `.dsh/cli.json` 覆盖。 |
| 凭据认证失败 / 401 | 确认 `apiKeyEnv` 名称拼写一致；运行 `dsc setting provider` 检查凭据是否已配置；若依赖 shell 环境变量，确认未忘记 `--env-credentials`。 |
| MCP 服务未出现或连接失败 | 会话内执行 `/mcp` 查看状态与来源层；确认 JSON 格式合法且包含 `transport`（`stdio` 或 `streamable-http`）；执行 `/mcp restart <name>` 重试。 |
| 技能未出现在 `/` 补全中 | 确认技能位于项目 `.dsh/skills` / `.agents/skills` 或全局 `~/.dsh/skills` / `~/.agents/skills`，且 `SKILL.md` 包含合法 YAML frontmatter（`name`、`description`）。 |
| 界面闪烁、配色异常或快捷键异常 | 建议使用支持 Truecolor 与 DEC Mode 2026 的现代终端（如 Ghostty）；`Shift+→` 打开 `Process` 过程抽屉（`f` 切 full-window 过程详单，`Esc` 关闭；`Process` 中聚焦子代理可按 `i` 插话、按 `x` 两次确认中断），`Ctrl+L` 直接把 `[quote-N]` 引用块插入输入框（`Ctrl+P`/`Ctrl+N` 拾取或切换助手段落），`Ctrl+Enter` 或 `Ctrl+S` 运行中插话（不支持扩展键的终端可用 `Ctrl+X` `Ctrl+S`），`Shift+Tab` 切换常用权限。 |
