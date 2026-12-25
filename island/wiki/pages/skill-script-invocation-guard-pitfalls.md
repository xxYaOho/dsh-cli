---
title: 技能门禁脚本调用防假绿（plan-graph 软链接与 code-check 退出码）
type: pitfall
created: 2026-12-25
updated: 2026-12-25
sources: [raw/2026-12-25-skill-script-invocation-guard-pitfalls.md]
topic: 工程基线
tags: [go-spec, yes-wiki, plan-graph, code-check, symlink, exit-code, pitfall]
status: current
context: 1
---

# 技能门禁脚本调用防假绿（plan-graph 软链接与 code-check 退出码）

溯源：[调用技能门禁脚本的假绿规避与根因凭证（dsh-cli 侧）](../raw/2026-12-25-skill-script-invocation-guard-pitfalls.md)。技能脚本本体的修复由后续负责人在技能源仓处理；本页锁定 `dsh-cli` 调用侧的强制规避纪律。

## 1. `go-spec` `split.sh` / `plan-graph.mjs` 必须走 realpath 并核对产物

- 原因：本机技能目录经软链接 `/Users/teatao/dotfiles_private/agent/skills` 访问，而 `plan-graph.mjs` 的 `isDirect` 比较未解析 `realpath`，导致 `main()` 不执行却以退出码 0 静默结束，`split.sh` 仍报“切片已物化”但不产 `waves.json`（重跑还可能留旧文件）。
- 调用纪律：用 `realpath`（或 Python `os.path.realpath`）解析技能 `scripts/` 真实物理路径后再调用 `split.sh`（当前实测物理路径为 `/Users/teatao/Projects/skill_island-by-yatu/skills/go-spec/scripts/split.sh`）；执行后必须检查 `waves.json` 存在且 Milestone 列表、`conflicts: []`、`errors: []` 与当前计划一致，不相信单独的 `split.sh` 成功日志。

## 2. `code-check.sh` 作门禁时必须逐字段 `grep -qx` 断言

- 原因：`yes-wiki` 的 `code-check.sh` 检出缺失路径、模块漂移或 INDEX 超限时仍退出 0。
- 调用纪律：捕获输出后用 here-string 断言（已在 `dsh-cli` 实测）：

  ```bash
  CODE_CHECK_OUT=$(/Users/teatao/dotfiles_private/agent/skills/yes-wiki/scripts/code-check.sh --detail) && grep -qx "CODE_MISSING_PATHS=0" <<< "$CODE_CHECK_OUT" && grep -qx "CODE_CHANGED_MODULES=none" <<< "$CODE_CHECK_OUT" && grep -qx "CODE_WORKING_TREE=clean" <<< "$CODE_CHECK_OUT" && grep -qx "CODE_INDEX_OVERSIZED=false" <<< "$CODE_CHECK_OUT"
  ```

  按验收场景裁剪所需字段（如提交前中间态允许 `dirty` 时不要断言 `CODE_WORKING_TREE=clean`）；禁止用 `printf "$OUT" | grep -q` 在 `pipefail` 下引入生产者 SIGPIPE 风险。
