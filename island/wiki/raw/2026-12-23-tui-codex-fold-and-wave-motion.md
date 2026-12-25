---
class: material
ingested: true
integrated: true
metadata: ~
---

# Codex 对齐的 Inline 过程折叠、历史保真与连续相位拍岸浪花设计记录

- 日期：2026-12-23
- 适用仓库：`dsh-cli`（`dst`）
- 关联计划：`docs/island/plans/2026-12-23-tui-codex-layout-and-fold.md`
- 关键提交：`0f4025a`、`69a3e54`、`3286374`、`2d99dd3`、`3d34386`、`1741407`、`9079695`、`18916e6`、`ca0e779`、`531e8b7`

## 1. 主屏 1 行阶段汇总与过程区零空行

在 Inline Normal Buffer（`clear2J=0, clear3J=0`）约束下，已滚出视口的历史块不可原位改行数。将多段思考、连续只读探索（`read`/`read_image`/`glob`/`grep`/`web_search`/`web_fetch`）、成功执行的 `bash`/`pwsh`、`skill` 加载与其他普通工具调用在内存中按阶段聚合，仅在状态屏障（助手正文首字符到达、审批/问卷卡片弹出、回合结束/取消/断连）一次性 append-only 落盘：

- 纯思考阶段：输出单行 `▸ Thought for Xs`。
- 含工具阶段：输出单行 `▸ Worked for Xs · N commands · M reads · K searches · J skills · L tools`（仅输出计数 > 0 的维度；`<1s` 显示 `for <1s`，历史未知耗时省略 `for Xs`）。
- 高信号项紧贴在汇总行下方单独拎出：带 `diffs` 的成功文件编辑输出单行 `• Edited <path> +A -D`；失败工具输出单行 `✗ <tool><target>: <error>`（`bash` 展示命令、`skill` 展示技能名，不 dump 原始 stdout 或 `<skill_content>`）。
- `TranscriptContainer` 区分 `process` 块与 `content` 块：相邻 `process` 块之间 0 空行，大区块边界（Banner / User / Process 区块 / Assistant 正文 / Divider）之间保持 1 行空白呼吸感。

## 2. 方案 B 历史保真（实时与 `/resume` 同构）

官方 DSH 会话日志完整保存每次 `tool/call` 的 `arguments` 与原始事件顺序。为避免实时会话与 `/resume` 在 `Ctrl+T` 详单中割裂：

- 向后兼容扩展 `HistoryToolEntry`（新增 `argumentsJson?: string`、`finished?: boolean`）与 `HistoryTurn`（新增 `steps?: HistoryStep[]`）。
- `session-adapter.ts` 的 `foldHistory()` 在 `tool/call` 到达时立即按调用顺序插入 `{ kind: 'tool', tool }` step（初始 `finished: false, ok: false, summary: ''`），在 `tool/result` 到达时按 `callId` 原地回填 `finished: true, ok, summary, diffs, error`；孤儿 `tool/result` 补建 `name: 'unknown', finished: true` step。
- 由此精确区分未完成挂起调用（`finished: false`）与成功空输出（`finished: true, ok: true, summary: ''`），并保真 `call A → thinking #2 → result A` 与并行乱序完成顺序。

## 3. `Ctrl+T` 副屏冻结与双缓冲防清屏

通过 `MemoryTerminal` 实证：若副屏打开期间仅静音绘制但仍对主屏已挂载的活动 `Markdown` 调用 `setText()`，一旦后台到达 Markdown 引用定义（`[id]: https://example.com`），会回头重算视口上方段落导致 `firstChanged < previousViewportTop`，关闭副屏返回主屏时触发 `clear2J=1, clear3J=1`。

根治机制：
- `DshTuiApp` 显式分离 `assistantTurnText`（写给 `sessionHistory` 与 `TurnProcessStore` 的完整连续正文，永不因冻结清零）与 `activeAssistantSegmentText`（仅服务于当前主屏活跃 `Markdown` 块）。
- 进入 `Ctrl+T`（或 `Ctrl+L`）前冻结 `activeAssistantMd = null` 并重置 `activeAssistantSegmentText = ''`，静音主屏渲染与计时器；副屏期间后台事件正常更新内存态并刷新副屏，面向主屏的新增块入 `deferredMainOps` 队列；退出副屏恢复终端后按序纯尾部 append-only 重放队列。

## 4. 连续相位积分拍岸浪花（`B1 Gentle Surf`）与 3 秒状态滞回

- **几何与语义**：采用 6 格 Braille（12x4 亚像素）合成单股浪花「涌来 → 拍岸轻沫 → 薄水缓退 → 短停呼吸」四段节奏；色彩收拢为 3 色、韵律区分 4 态：思考中（DSH 蓝 · 舒缓拍岸 `speed=1.0`）、查阅中（清透青 · 平缓小浪 `speed=0.95`）、行动中（暖琥珀 · 急浪 `speed=1.55`）、等待中（同安全色清透青 · 平稳涌动海面 `speed=0.65`）。
- **连续相位积分器**：摒弃 `tick % Math.round(34 / speed)`（状态切换改变 `speed` 会导致相位跳变/倒退，正在拍岸的浪花被硬截断），改为单调累加 `phase = (phase + speed / 34) % 1`；切状态时色彩立即变化、当前浪花沿连续相位以新速率顺畅拍完，切入/切出 `waiting` 通过 `calmMix ∈ [0, 1]`（每帧步进 `0.18`）做浪高与亮度平滑插值。
- **3 秒滞回缓冲（`WAITING_HOLD_MS = 3000`）**：运行中子行为结束后前 3s 保持上一活跃状态与波浪不跳动，3s 内有新思考/工具直接无缝承接，满 3s 无新状态才平滑落入 `Waiting…`。

## 5. 2 行自适应底栏与动态 `ctrl+t` 提示

- 常规高度（`rows >= 10` 且非 `card`/`tiny`）`computeMutableBandBudget` 分配 `statusBarRows = 2`，极矮终端（`rows <= 9`）或卡片态降级为 1 行，严格守住 `totalMutableRows <= Math.max(1, rows - 1)`。
- 第 1 行左 `model · effort · branch/wt shortCwd`，右 `Permission · Plan · Mode`；第 2 行左按优先级 `hint > hasProcessDetails ? "ctrl+t 展开过程" : ""` 动态显隐（空白会话零噪音），右独立展示 `context`/`ctx` 自适应标签 + 10 格 Unicode 竖向矩形进度条（实心 `▮` `U+25AE` / 空心 `▯` `U+25AF`）。
