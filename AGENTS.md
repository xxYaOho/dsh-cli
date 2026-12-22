# dsh-cli (`dst`)

面向 DeepSeek Harness（`dsh`）的极简终端交互客户端（`@earendil-works/pi-tui` Inline 前端 + Unix Domain Socket 轻量 Cordis Bridge）。

## 唯一验证入口

- 日常提交与静态/单测门禁：`mise run check`（等价 `pnpm check`）
- 涉及 Bridge、启动托管、凭据/MCP 或 `dsh` 升级时：`mise run check:integration`（等价 `pnpm check:integration`，缺真实 `dsh` 时直接失败，不静默跳过）

## 目录边界（由 `scripts/check-boundaries.mjs` 机械拦截）

- `src/protocol/`：共享强类型契约与 NDJSON Unix Socket 传输（零 `@deepseek-ai/*` 依赖）
- `src/cli/`：参数裁决、项目 MCP 零明文编译、profile/patch 生成与 POSIX 进程组托管
- `src/bridge/`：唯一允许引用 `@deepseek-ai/*` 的防腐层，隔离全部 DSH 内部契约
- `src/tui/`：`@earendil-works/pi-tui` Inline 渲染层、补全、底栏与浮层（`clear2J=0, clear3J=0`）

## 不可妥协红线

- 永不修改用户全局 `~/.dsh/cordis.patch.yml`、`~/.dsh/.credentials.yaml` 或其他 profile（仅管理 `~/.dsh/profiles/dsh-cli`）
- 版本号仅在 `package.json` 定义，其他位置动态读取
- 重要功能与修复记录至 `CHANGELOG.md` 的 `## [Unreleased]`（中文、无 Emoji）
