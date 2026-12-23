# 项目级 MCP 配置参考

`dsh-cli`（`dst`）在启动后台 `dsh` 进程前自动编译当前项目的 MCP 配置，并通过临时 `--patch` 注入运行时；明文密钥不会写入磁盘，退出时同进程组下的本地子进程一并回收。

---

## 自动发现与多层合并规则

`dst` 基于 `--cwd` 解析后的工作目录（默认为当前目录）向上逐级查找最近的 `.git` 目录，将其作为项目根目录 `projectRoot`；若直到文件系统根目录仍未找到 `.git`，则以解析后的工作目录本身作为 `projectRoot`。

MCP 配置遵循「**DSH 原生规范 > `.agents/` 通用目录 > 根级/用户回退**」，**按服务名合并**（高优先级覆盖同名服务，低优先级保留不冲突服务）：

1. **DSH 原生配置（最高优先级）**：`$DSH_HOME/cordis.patch.yml` 与 `$DSH_HOME/profiles/dsh-cli/cordis.patch.yml`（由 DSH 自动加载，不被 `dst` 覆写）
2. `<projectRoot>/.dsh/mcp.json`（`project-dsh`）
3. `<projectRoot>/.agents/mcp.json` 与 `<projectRoot>/.agents/mcp_config.json`（`project-agents`）
4. `<projectRoot>/.mcp.json`（`project-root`）
5. `$DSH_AGENTS_HOME/mcp.json` 与 `$DSH_AGENTS_HOME/mcp_config.json`（`user-agents`，默认 `~/.agents/`）

注入机制采用 `@deepseek-ai/dsh-mcp-manager/server` 独立服务器行（而非覆写 `mcp-manager.config.servers`），因此：

- DSH 全局/profile 配好的 MCP 始终完整保留，同名冲突时 DSH 原生配置优先；
- 单台外部服务配置错误不会拖垮其他正常服务；
- 可通过 `dst setting mcp` 或 `dst setting path` 查看每台服务的来源层与命中状态。

若任一已存在的 JSON 配置文件语法错误或 schema 校验失败，将在进入交互界面前直接报错退出。

---

## 配置 Schema

配置文件根节点必须是 JSON 对象，服务列表放在 `mcpServers`（或 `servers`，优先读取 `mcpServers`）对象下，键名为服务名称。每个服务条目必须指定 `command`（`stdio` 传输）或 `url`（`streamable-http` 传输）；若同时存在，优先按 `stdio` 处理。

### 通用字段

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | 是否启用该服务 |
| `disabled` | `boolean` | — | 若显式设置，`!disabled` 将覆盖 `enabled` |
| `startupTimeoutMs` | `number` | `8000` | 启动超时毫秒数（须为正整数） |

### `stdio` 服务字段

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `command` | `string` | 必填 | 启动命令 |
| `args` | `string[]` | — | 命令参数列表，支持环境变量模板编译 |
| `env` | `Record<string, string>` | — | 环境变量键值对，支持环境变量模板编译 |
| `envRefs` | `Record<string, string>` | — | 纯变量名引用映射（键为注入环境变量名，值为源环境变量名） |
| `cwd` | `string` | `projectRoot` | 工作目录；相对路径基于 `projectRoot` 解析 |
| `reconnect` | `object` | 见下表 | 断线重连策略配置 |

`reconnect` 子字段：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | 是否启用自动重连 |
| `initialDelayMs` | `number` | `100` | 首次重连延迟（须 `> 0`） |
| `maxDelayMs` | `number` | `1000` | 最大重连延迟（须 `> 0`） |
| `maxAttempts` | `number` | `3` | 最大重试次数（须 `>= 0`） |

所有项目级 `stdio` 服务编译时默认采用 `toolLoading: "eager"`。

### `streamable-http`（HTTP/SSE）服务字段

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `url` | `string` | 必填 | 服务端点 URL，支持环境变量模板编译 |
| `headers` | `Record<string, string>` | — | 请求头键值对，支持环境变量模板编译 |

注：`envRefs` 与 `reconnect` 仅适用于 `stdio` 服务。

### 配置示例

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "envRefs": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "GITHUB_TOKEN"
      },
      "reconnect": {
        "enabled": true,
        "initialDelayMs": 200,
        "maxDelayMs": 2000,
        "maxAttempts": 3
      }
    },
    "local-tools": {
      "command": "node",
      "args": ["./scripts/mcp-server.js", "--token=${TOOL_TOKEN}"],
      "cwd": ".",
      "env": {
        "API_ENDPOINT": "https://internal.example.com",
        "API_KEY": "${INTERNAL_API_KEY}"
      },
      "startupTimeoutMs": 5000
    },
    "remote-docs": {
      "url": "https://mcp.example.com/sse",
      "headers": {
        "Authorization": "Bearer ${DOCS_API_TOKEN}"
      }
    }
  }
}
```

---

## 零明文 `${credential:VAR}` 编译

为避免敏感凭据落盘，编译器在生成临时 `runtime.patch.json`（文件权限 `0600`）时不会展开环境变量的明文值，而是统一改写为 DSH 原生的 `${credential:VAR}` 引用模板：

- **替换范围**：
  - `stdio` 服务的 `args` 元素与 `env` 值；
  - `stdio` 服务的 `envRefs`（要求值为合法环境变量名 `[A-Za-z_][A-Za-z0-9_]*`，直接编译为 `${credential:VAR}`；若与 `env` 键名冲突，`envRefs` 覆盖 `env`）；
  - `streamable-http` 服务的 `url` 与 `headers` 值。
- **语法规则**：
  - `${VAR}` 与 `$VAR` 均会被改写为 `${credential:VAR}`（`VAR` 须满足 `[A-Za-z_][A-Za-z0-9_]*`）；
  - 已写好的 `${credential:VAR}` 会原样保留；
  - 转义形式如 `\$VAR` 或 `$$VAR` 不会被替换。

---

## 使用 `--env-credentials` 防止遮蔽

DSH 默认会读取 `~/.dsh/.credentials.yaml` 来解析 `${credential:VAR}`。如果该文件中残留了同名凭据引用，即使你在当前项目 Shell 中导出了新的环境变量（例如通过 `direnv` 或 `.env`），仍可能被全局文件静默遮蔽。

运行项目级 MCP 时建议搭配 `--env-credentials`（或 `DSH_CLI_ENV_CREDENTIALS=true`）：

```bash
dst --env-credentials
```

该参数会让 DSH 仅读取一份空凭据文件，确保所有 `${credential:VAR}` 模板严格从当前进程环境变量解析。

---

## 查看状态与重启服务

在交互界面中提供以下内置命令：

- `/mcp`：列出当前所有已配置的 MCP 服务状态、可用工具数量（`toolCount`）及最近一次错误信息（`lastError`）。
- `/mcp restart <name>`：向后端请求重启指定名称的 MCP 服务，等待状态收敛（单次等待上限 8000 ms）后刷新显示最新状态。

启动阶段如发现处于 `failed` 状态的 MCP 服务，Bridge 会在总启动预算内自动尝试一次有界重启；运行期间服务状态变化也会实时同步到客户端。

---

## POSIX 进程组清理边界

`dst` 通过 `DshSupervisor` 以 `detached: true` 启动 `dsh` 后台进程，使其成为独立 POSIX 进程组的组长（`pgid === pid`），并将后端 `stdout`/`stderr` 重定向到临时日志文件以保持 TTY 隔离。

在以下任意退出路径中，supervisor 都会执行回收流程：

- 正常退出（双击 `Ctrl+C` 或服务端关闭）
- 收到 `SIGINT`、`SIGTERM`、`SIGHUP`
- 未捕获异常或启动超时/失败

回收顺序为：尝试通过 RPC 通知 `dsh` 优雅关闭（最多等待 3000 ms） -> 向整个进程组发送 `kill(-pgid, 'SIGTERM')`（宽限 1200 ms） -> 若进程组仍存活则发送 `kill(-pgid, 'SIGKILL')` 并确认进程组退出 -> 删除临时运行目录。

**清理边界说明**：

- **可回收范围**：所有与 `dsh` 位于同一进程组（`pgid`）内的 `stdio` MCP 子进程，即使 `dsh` 意外崩溃或被强杀也能彻底清理，不会残留孤儿进程。
- **范围之外**：若第三方 MCP 服务在启动后主动调用 `setsid()`（或自行 `setpgid` 创建新会话/新进程组）将其自身守护进程化，该进程已脱离 `dsh` 的 `pgid`，不在 `dsh-cli` 的进程组回收范围之内。
