---
title: Codex 风格过程折叠、历史保真与连续相位浪花架构
type: decision
created: 2026-12-23
updated: 2026-12-28
sources: [raw/2026-12-23-tui-codex-fold-and-wave-motion.md]
topic: TUI 架构
tags: [tui, codex, folding, wave-motion, process-inspector, history, status-bar]
status: current
context: 2
---

# Codex 风格过程折叠、历史保真与连续相位浪花架构

在严格守护 `@earendil-works/pi-tui` 零清屏红线（`clear2J=0, clear3J=0`）的前提下，`dsh-cli` 采用「主屏 1 行阶段汇总 + `Shift+→` 贴右抽屉 Process Tab / `f` full-window 过程详单 + 连续相位拍岸浪花 + 2 层固定状态栏」解决长对话过程刷屏与阅读噪音问题，与 [主屏 TuiAltScreen 独立滚动区与共享 Alternate Screen 协同](inline-tui-alternate-screen-coexistence.md) 保持一致的协同架构（2026-12-24 起主屏已由 Inline Normal Buffer 升级为 `TuiAltScreen` 独立滚动区；2026-12-28 起 `Ctrl+T` 与独立 `ProcessInspectorController` 已并入抽屉双模式，见 [过程详单并入抽屉双模式决策](process-detail-shared-model-and-divergence.md)）。

**来源：[Codex 对齐的 Inline 过程折叠、历史保真与连续相位拍岸浪花设计记录](../raw/2026-12-23-tui-codex-fold-and-wave-motion.md)**

## 主屏 1 行阶段汇总与过程区零空行

Inline 历史流严格 append-only，不允许回头改写或折叠已滚出视口的行。因此过程聚合必须在内存缓冲层完成，仅在**状态屏障**（助手正文首字符到达、审批/问卷卡片弹出、回合结束/取消/断连）一次性落盘：

- **阶段 1 行汇总**：同一阶段内的全部 `Thinking`、只读探索（`read`/`read_image`/`glob`/`grep`/`web_search`/`web_fetch`）、成功执行的 `bash`/`pwsh` 与 `skill` 加载聚合为 1 行灰阶摘要：
  - 仅含思考：`▸ Thought for Xs`
  - 含工具：`▸ Worked for Xs · N commands · M reads · K searches · J skills · L tools`（仅显示非零项）
- **高信号项紧贴拎出**：成功且带 `diffs` 的文件编辑输出单行 `• Edited <path> +A -D`；失败工具输出单行 `✗ <tool><target>: <error>`（`bash` 展示命令名、`skill` 展示技能名，不向主屏倾倒 stdout 或 `<skill_content>`）。
- **区块留白收敛**：`TranscriptContainer` 区分 `process` 块与 `content` 块——相邻 `process` 块间 **0 空行**，大区块边界（User / Process 区块 / Assistant 正文 / Divider）保持 **1 行空白呼吸感**。

## 历史保真（实时与 `/resume` 同构）

为保证实时会话与 `/resume` 恢复历史在抽屉 Process / full-window 过程详单中体验一致（不丢失工具入参与交替时序）：

- `HistoryToolEntry` 扩展可选 `argumentsJson?: string` 与 `finished?: boolean`，`HistoryTurn` 扩展可选 `steps?: HistoryStep[]`（保留旧字段向后兼容）。
- `session-adapter.ts` 的 `foldHistory()` 在 `tool/call` 到达时即按调用序插入 step（初始 `finished: false`），`tool/result` 到达时按 `callId` 原地回填；孤儿 `tool/result` 补建 `name: 'unknown', finished: true` step。由此精确区分未完成挂起调用与成功空输出，并保真并行乱序完成与多段交替时序。

## 副屏冻结与双缓冲防清屏

实证发现：副屏打开期间若仅静音绘制但仍对已挂载的活动 `Markdown` 调用 `setText()`，后台延迟到达 Markdown 引用定义（`[id]: url`）会回头重算视口上方段落，导致返回主屏时触发 `2J/3J` 清屏。

- **双缓冲分离**：`assistantTurnText` 保存完整连续正文供 `sessionHistory` 与过程详单使用（永不因冻结清零）；`activeAssistantSegmentText` 仅服务于当前主屏活跃 `Markdown` 块。
- **冻结与延迟重放**：仅在进入 `/about` 全屏副屏（以及 Quote Mode 退出路径的既有处理）前冻结 `activeAssistantMd = null` 并清空 `activeAssistantSegmentText`；副屏期间后台事件正常更新内存态并刷新副屏，主屏新增块写入 `deferredMainOps`；退出副屏恢复终端后纯尾部 append-only 重放队列。`Shift+→` 抽屉是 overlay，打开期间不冻结主屏活跃 Markdown，流式增量与 `turn.stream-reset` 直接走实时渲染管线。

## 连续相位拍岸浪花与 3 秒滞回缓冲

- **三色四韵律（6 格 Braille `B1 Gentle Surf`）**：思考中（DSH 蓝 · 舒缓拍岸 `1.0`）、查阅中（清透青 · 平缓小浪 `0.95`）、行动中（暖琥珀 · 急浪 `1.55`）、等待中（同安全色清透青 · 平稳涌动海面 `0.65`）。
- **连续相位积分器**：禁止用 `tick % Math.round(34 / speed)` 计算相位（切速率会导致相位倒退跳变、截断正在拍岸的浪花）。改用单调累加器 `phase = (phase + speed / 34) % 1`：切状态时色彩立即过渡，当前浪花沿连续相位顺畅拍完，切入/切出 `waiting` 通过 `calmMix ∈ [0, 1]` 平滑插值浪高。
- **3 秒状态滞回（`WAITING_HOLD_MS = 3000`）**：运行中工具或思考暂歇后，前 3s 保持上一活跃状态与波浪不断档；3s 内有新活动直接无缝承接；满 3s 无新活动且回合仍在运行才切入 `Waiting…`，彻底消除子行为间隙活动栏闪现。

## 2 层固定状态栏与动态提示

- 常规高度（`rows >= 10` 且非 `card`/`tiny`）固定分配 `statusBarRows = 2`，极矮或卡片态自动降级为 1 行，严格守住 `totalMutableRows <= Math.max(1, rows - 1)`。
- 底栏遵循「此刻没用的，就不出现」：`HintBar` 仅在存在临时提示或未发送引用时显示一行，否则留空；完成回合的折叠摘要行尾部保留 `⇧→ 过程` 入口提示（不再显示 `ctrl+t 过程`）。`StatusBar` 第一行左侧为模型（加粗）与有效推理强度，右侧为权限徽章与 `plan`/模式徽章；第二行左侧为分支/位置与路径，右侧仅在数据有效时显示 `ctx X%` 与 `cache X%`；`-`、`cache hit --` 与 `ctx --` 等空占位直接隐藏。空间不足时依次省略 effort、`plan`/模式、`cache`、`ctx`，再中点截断路径并保留位置，极端宽度截断模型。
- 抽屉打开且非 full-window 时，`DshTuiApp.currentDrawerInset()` 把抽屉列宽经 `getRightInset` 传给 `StatusBar`/`HintBar`，主列底栏只占左侧主列并在右侧留白；抽屉关闭或 full-window 时恢复整宽。抽屉自身满高，Process 提示行与 Quotes 末两行按钮/提示按内容宽分档，30 列抽屉不截断。
