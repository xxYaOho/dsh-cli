---
class: material
ingested: true
integrated: true
metadata: ~
---

# 调用技能门禁脚本的假绿规避与根因凭证（dsh-cli 侧）

- 日期：2026-12-25
- 场景：在 `dsh-cli` 中使用 `go-spec` 物化 DAG 切片与 `yes-wiki` 检查 Code Wiki 时实测踩到
- 负责人处理说明：两个脚本本体的修复已单独记入技能源仓 wiki 交给后续负责人（本仓不修改技能代码）

## 现象与实测证据

1. 通过软链接 `/Users/teatao/dotfiles_private/agent/skills/go-spec/scripts/split.sh` 物化含 6 个 Milestone 的计划：打印 `split.sh: 切片已物化至 ...`、退出码 0，但**未生成 `waves.json`**，也没有 `plan-graph.mjs: OK ...` 输出。改用真实路径 `/Users/teatao/Projects/skill_island-by-yatu/skills/go-spec/scripts/split.sh` 后输出 `plan-graph.mjs: OK (mixed, ...)` 并正常产出 `waves.json`。
2. 根因：`skills/go-spec/scripts/plan-graph.mjs` 末尾 `isDirect` 比较 `path.resolve(process.argv[1])`（软链接路径）与 `new URL(import.meta.url).pathname`（ESM realpath 物理路径），字符串不等导致 `main()` 不执行并以退出码 0 静默结束；`split.sh` 不检查 `waves.json` 是否生成。
3. 另实测 `yes-wiki` 的 `code-check.sh --detail` 在 `CODE_MISSING_PATHS` 非 0 或 `CODE_CHANGED_MODULES` 非 `none` 等状态下进程退出码仍为 0（脚本末尾只 `printf` 字段，无非零退出分支）。在 `dsh-cli` 发版提交更新 `package.json`/`CHANGELOG.md` 而快照未刷时实测复现。

## 本项目调用侧长期纪律（不依赖上游修复完成也可防假绿）

1. 调用 `go-spec` `split.sh` / `plan-graph.mjs`：必须先解析真实物理路径（`os.path.realpath` 或 `realpath`），禁止直接拿软链接 `SKILL_SCRIPTS_DIR` 拼接执行；执行后检查 `waves.json` 存在且 Milestone 列表与当前计划一致（警惕重跑残留旧 `waves.json`）。
2. 把 `code-check.sh` 用作机械门禁：必须捕获 stdout 字段并用 here-string `grep -qx` 断言目标字段值，禁止只看退出码，也避免 `pipefail` 下 `printf | grep -q` 的 SIGPIPE 风险。
3. 技能源仓负责人笔记位置：`/Users/teatao/Projects/skill_island-by-yatu/docs/simple-wiki/wiki/skill-gate-script-silent-green-pitfalls.md`（溯源 raw 同名在技能仓 `docs/simple-wiki/raw/2026-12-25-skill-gate-script-silent-green-pitfalls.md`）。
