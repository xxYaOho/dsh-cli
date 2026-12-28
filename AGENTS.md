# to Agent

## First Time
- 改代码、做设计或排查非显而易见问题前，先查 `island/wiki/code/INDEX.md`（若存在）与 `island/wiki/pages/INDEX.md`，再按需读源码或明细页。
- 日常提交与静态/单测门禁：`mise run check`; 涉及 Bridge、启动托管、凭据/MCP 或 `dsh` 升级时：`mise run check:integration`
- 永不修改用户全局 `~/.dsh/cordis.patch.yml`、`~/.dsh/.credentials.yaml` 或其他 profile（仅管理 `~/.dsh/profiles/dsh-cli`）

## Who am i

- DeepSeek Harness CLI by Yatu (dsc)
- 底层核心由 DSH 提供支持, dsc 则专注上层 TUI 和特性功能
- 跟上 DSH 变更, 保持最新的支持
- 短期内只支持 macOS 和 Linux，暂不发布到 npm

## Release and Changelog

### 版本号

只在 `package.json` 中定义版本号，其他位置动态读取。

### 发版模式

完整流程和 Release Spec 见 `island/wiki/pages/release-workflow-and-conventions.md`。

- 使用 Trunk-Based 模式，只在 `main` 上开发。
- 使用正式 tag `vX.Y.Z` 发版。
- `install.sh` 和 `dsc update` 默认拉取最新的正式 tag。
- 如需使用开发版，显式指定 `--nightly`（`dsc update --nightly` 或 `install.sh --nightly`）。

### 版本升级

- 日常迭代时，升级 `patch`。
- 升级 `minor` 或 `major` 前，先获得 Human 确认。例如：向社区发布 `v0.2.0`。

### CHANGELOG

`CHANGELOG.md` 必须符合以下 ASD-STE100 硬约束：

- 使用中文，不使用 Emoji。
- 每条不超过 50 字，只写一个用户可观测的变化。
- 不使用括号插叙和多层分号。
- 不写内部实现，不枚举文件或参数。

### 发版步骤

1. 确认工作区干净。
2. 通过验证门禁。
3. 将全部发版改动放入一个原子提交。
4. 创建 annotated tag `v<version>`。

### 已推送的 tag

不要更改已推送的 tag，事后修正只追加文档提交。

## Simple Wiki

本项目在 `island/wiki/` 维护可复用知识与代码地图（一次性日志、临时输出与未验证猜测不入库）：

- 收录长期可复用决策/调研/踩坑、大范围查阅或健康维护时，调用 `/yes-wiki`；`raw/` 正文不可修改。
- 查阅中发现矛盾或过时内容，先向 Human 确认，再写入 `island/wiki/LINT.md`（`## ESCALATE` 区块仅人工裁决后清理）。