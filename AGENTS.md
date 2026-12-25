# to Agent

## First Time
- 改代码、做设计或排查非显而易见问题前，先查 `docs/simple-wiki/code/INDEX.md`（若存在）与 `docs/simple-wiki/wiki/INDEX.md`，再按需读源码或明细页。
- 日常提交与静态/单测门禁：`mise run check`; 涉及 Bridge、启动托管、凭据/MCP 或 `dsh` 升级时：`mise run check:integration`
- 永不修改用户全局 `~/.dsh/cordis.patch.yml`、`~/.dsh/.credentials.yaml` 或其他 profile（仅管理 `~/.dsh/profiles/dsh-cli`）

## Who am i

- DeepSeek Harness CLI by Yatu (dsc)
- 底层核心由 DSH 提供支持, dsc 则专注上层 TUI 和特性功能
- 跟上 DSH 变更, 保持最新的支持

## Release and Changelog

- 版本号仅在 `package.json` 定义，其他位置动态读取
- 完整流程与 Release Spec 见 `docs/simple-wiki/wiki/release-workflow-and-conventions.md`：
  - 采用 Trunk-Based（单 `main` 开发 + 正式 `vX.Y.Z` tag 发版）；`install.sh` 与 `dsc update` 默认拉取最新正式 tag，显式 `--ref main` 为开发版。
  - 宽松版本模式：日常迭代用 `patch`，切 `minor`（如对外社区发布 `v0.2.0`）与 `major` 均须 Human 确认；短期不发 npm，仅声明支持 macOS 与 Linux。
- `CHANGELOG.md` 遵循 ASD-STE100 硬约束：中文、无 Emoji、每条不超过 50 字且只写一个用户可观测变化、禁用括号插叙与多层分号、不写内部实现与文件/参数枚举。
- 发版须在干净工作区通过验证门禁后单次原子提交并打 annotated tag `v<version>`；已推送 tag 视为不可变历史，事后仅追加文档提交修正。

## Simple Wiki

本项目在 `docs/simple-wiki/` 维护可复用知识与代码地图（一次性日志、临时输出与未验证猜测不入库）：

- 收录长期可复用决策/调研/踩坑、大范围查阅或健康维护时，调用 `/yes-wiki`；`raw/` 正文不可修改。
- 查阅中发现矛盾或过时内容，先向 Human 确认，再写入 `docs/simple-wiki/LINT.md`（`## ESCALATE` 区块仅人工裁决后清理）。