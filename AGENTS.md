# dsh-cli (`dst`)

面向 DeepSeek Harness（`dsh`）的极简终端交互客户端（`@earendil-works/pi-tui` `TuiAltScreen` 独立滚动区前端 + Unix Domain Socket 轻量 Cordis Bridge）。

## 唯一验证入口

- 日常提交与静态/单测门禁：`mise run check`（等价 `pnpm check`）
- 涉及 Bridge、启动托管、凭据/MCP 或 `dsh` 升级时：`mise run check:integration`（等价 `pnpm check:integration`，缺真实 `dsh` 时直接失败，不静默跳过）

## 目录边界（由 `scripts/check-boundaries.mjs` 机械拦截）

- `src/protocol/`：共享强类型契约与 NDJSON Unix Socket 传输（零 `@deepseek-ai/*` 依赖）
- `src/cli/`：参数裁决、项目 MCP 零明文编译、profile/patch 生成与 POSIX 进程组托管
- `src/bridge/`：唯一允许引用 `@deepseek-ai/*` 的防腐层，隔离全部 DSH 内部契约
- `src/tui/`：主屏基于 `DshAltScreenTui`（继承 `TuiAltScreen`）+ `VStack`/`ScrollView` 上方独立滚动区与物理固定底栏渲染层、补全、底栏与浮层，启动期与运行期零清屏（`clear2J=0, clear3J=0`）；独立子命令 `dst setting` 与首次启动引导仍保持 `TuiMainScreen` Inline Normal Buffer

## 不可妥协红线

- 永不修改用户全局 `~/.dsh/cordis.patch.yml`、`~/.dsh/.credentials.yaml` 或其他 profile（仅管理 `~/.dsh/profiles/dsh-cli`）
- 版本号仅在 `package.json` 定义，其他位置动态读取
- 重要功能与修复记录至 `CHANGELOG.md` 的 `## [Unreleased]`（中文、无 Emoji）

## Simple Wiki

本项目在 `docs/simple-wiki/` 维护可复用知识与代码地图（一次性日志、临时输出与未验证猜测不入库）：

- 改代码、做设计或排查非显而易见问题前，先查 `docs/simple-wiki/code/INDEX.md`（若存在）与 `docs/simple-wiki/wiki/INDEX.md`，再按需读源码或明细页。
- 收录长期可复用决策/调研/踩坑、大范围查阅或健康维护时，调用 `/yes-wiki`；`raw/` 正文不可修改。
- 查阅中发现矛盾或过时内容，先向 Human 确认，再写入 `docs/simple-wiki/LINT.md`（`## ESCALATE` 区块仅人工裁决后清理）。
