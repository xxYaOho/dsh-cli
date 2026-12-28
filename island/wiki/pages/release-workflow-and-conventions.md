---
title: 发版流程、版本管理与 CHANGELOG 规范
type: decision
created: 2026-12-24
updated: 2026-12-25
sources: []
topic: 工程基线
tags: [release, changelog, versioning, mise, tag]
status: current
context: 2
---

# 发版流程、版本管理与 CHANGELOG 规范

本文档定义 `dsh-cli`（`dsc`）的版本单源、宽松版本节奏、`CHANGELOG.md` 写作硬约束及发版检查流程，对齐 Island 全局发版约定并结合本仓实际门禁现状。

## 1. 版本单源与宽松版本模式

- **唯一版本定义**：`package.json` 的 `version` 字段为仓库唯一版本源（格式 `major.minor.patch`）；`dsc --version`、启动 Banner 与其余代码全部从该来源动态读取，禁止在多处手写固定版本号。
- **宽松版本语义**：`dsh-cli` 为 `"private": true` 终端应用，版本号仅标记发布节奏，不承诺库级 SemVer 兼容性：
  - `patch`：一次日常迭代发布，可包含多项功能、优化与修复；
  - `minor`：值得写进对外发布标题的一批结构性变化（如 `v0.2.0` 社区公开版本），切 `minor` 的时机由 Human 最终确认；
  - `major`：破坏性大版本，升级前须经 Human 明确确认。
- **展示规则**：向用户展示版本号时，默认省略值为 `0` 的 `patch`（仅在内部校验与 git tag 中保留完整 `v<major.minor.patch>`）。

## 2. `CHANGELOG.md` 写作与机械校验契约

### 结构约定
- **未发布段落**：开发期在 `CHANGELOG.md` 顶部维护 `## [Unreleased]`，由 `scripts/check-changelog.mjs` 机械校验（发版归档后允许暂留 `- 暂无未发布变更。` 占位行）。`Unreleased` 段以 `## [Unreleased]` 起到下一个匹配 `/^##\s+(?:\[|v?\d)/` 的标题（`## [...]`、`## v<version>` 或数字版本标题）为止，不再把后续已发布段落的条目借作 Unreleased 内容。
- **正式版本标题（H2）**：使用 `## v<major.minor.patch> (YYYY-MM-DD)`；版本段落内部不再使用 H2。
- **可选分组（H3）**：按需使用 `### 新增功能`、`### 体验优化`、`### 问题修复`、`### 其它`、`### 升级步骤`，无内容则省略整节。

### ASD-STE100 单条硬约束
- 禁用 Emoji 与图形符号（由 `scripts/check-changelog.mjs` 机械拦截）。
- 每条只陈述一个用户可观测的变化，列表标记 `- ` 后的正文**不超过 50 字**，使用 1–2 个短句。
- 禁用括号插叙与多层分号（脚本对 `Unreleased` 内每条 `- ` 正文机械拦截：超过 50 字、含中英文圆括号、分号出现 ≥2 处、不含汉字、未以明确动作动词开头；动作动词白名单为常见中文变更动词，`- 暂无未发布变更。` 占位行豁免动词检查）。
- 不写内部重构、实现机制、完整参数或快捷键枚举、文件名与 commit hash，细节统一留给 `documents/` 使用手册。
- 以「新增 / 修改 / 优化 / 修复 / 移除」等明确动作动词开头，升级步骤用祈使句；命令与路径用反引号包裹，条件放在动作前，不用模糊修饰语。

## 3. 标准发版流程

1. **验证基线**：在干净工作区运行 `mise run check`（涉及 Bridge、托管、凭据/MCP 或核心 TUI 架构变动时补跑 `mise run check:integration`），确认全部通过且 `git status --porcelain` 为空；涉及 DSH 兼容元数据时先运行 `node scripts/sync-dsh-metadata.mjs` 并确认 `--check` 门禁通过（相关决策见 [DSH 0.4.0-alpha.1 跟进、兼容门禁与流式重置](dsh-0.4-follow-compat-and-stream-reset.md)）。
2. **升版与整理日志**：更新 `package.json` 的 `version`，在 `CHANGELOG.md` 中将待发布条目按第 2 节硬约束整理归档为 `## v<version> (YYYY-MM-DD)`，运行 `pnpm run check:static` 与 `node bin/dsc.js --version` 核验版本号与门禁。
3. **发版提交**：创建仅含 `package.json` 与 `CHANGELOG.md` 的单次原子提交 `chore(release): release v<version>`。
4. **本地打标**：在当前 `HEAD` 创建带注释标签 `git tag -a v<version> -m "Release v<version>"`，核对 `git show --no-patch --oneline v<version>`。
5. **显式推送**：由维护者确认后推送分支与标签（`git push origin main && git push origin v<version>`）。

## 4. 分发通道与对外发布规范（Release Spec）

- **Trunk-Based 与稳定版/开发版分离**：
  - 仓库维护单一 `main` 主干分支，持续保持可构建与门禁全绿，但 `main` 上的未打标提交不自动面向外部用户放量。
  - 正式稳定版以带注释标签 `v<major>.<minor>.<patch>`（不含 prerelease 后缀）界定。
  - `install.sh` 与 `dsc update` 默认通过 `git ls-remote --tags --refs` 解析并安装最新正式 `vX.Y.Z` tag（无正式 tag 时回退 `main`）；显式传入 `--nightly`（`dsc update --nightly` 或 `install.sh --nightly`）可切换至最新开发版；`--ref` 用于其它指定 tag/分支，且与 `--nightly` 互斥。
- **分发形态与平台边界**：
  - 短期内保持 `"private": true`，不发布 npm 包，统一走 `install.sh` 一键安装与 Git 手动构建。
  - 仅声明支持 macOS 与 Linux；Windows 暂不支持（依赖 POSIX 进程组与 bash 安装脚本）。
  - 面向社区作为独立第三方终端客户端分享（GitHub Discussions / Issues），不改造为 DSH 插件市场 `dsh.bundle`。
- **对外口径与信任信号**：
  - 文档按动作界定 `~/.dsh` 写边界：对话运行期仅管理 `$DSH_HOME/profiles/dsh-cli/` 与 `$DSH_HOME/config/dsh-cli/settings.json`，绝不改写 `cordis.patch.yml` 或其他 profile；仅在用户主动执行 `dsc login` / `dsc logout` 或 `dsc setting provider` 时通过 DSH 凭据服务读写 `~/.dsh/.credentials.yaml`。
  - 切换全局 `dsh` 前自动备份 `workspace.json`（及存在的 `schedule.json`），文档须明确说明副作用及 `--dsh-home` 隔离方式。
  - GitHub Actions（`.github/workflows/ci.yml`）在 `push` 到 `main` 与 PR 时于 `ubuntu-latest` 自动执行 `git diff --check && pnpm run check`，配合 `.github/ISSUE_TEMPLATE/bug_report.yml` 形成最小验证与反馈闭环。

## 5. 事后修正与当前自动化边界

- **不可变标签原则**：已对外推送的发版 tag 原则上视为不可变历史，不强推或移动；事后调整已发版本日志措辞时，向 `main` 追加文档提交并同步 Release 正文（仅在刚发布且确认无外部消费时，经 Human 明确授权方可删标重打）。
- **当前自动化现状**：已接入 `.github/workflows/ci.yml` 自动门禁；尚未配置 GitHub Actions 自动创建 Release 工作流，也未在 `mise.toml` 中封装 `mise run release` 自动打标任务，发版按第 3 节顺序执行。
