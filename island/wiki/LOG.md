# LOG

> [!IMPORTANT]
> 倒序添加, 最新日志在上方. Headline 2 为日期, 内部收纳多条日志.
> ~~~
> ## YYYY-MM-DD
> - <ingest|lint|code> | <主题或页面> | <一句话说明>
> ~~~

## 2026-12-31
- ingest | DSH 0.4.0-alpha.1 跟进、兼容门禁与流式重置 | 补充真实 dsh 集成测试中 `turn.finished` 异步到达与慢路径掩盖竞态注记及对应 raw 源材料
- code | code/INDEX.md | 同步 ER 计划 A/B/C 与 yes-garden 收尾后的代码地图至 a3502cd（含单次 git rev-parse 缓存、四控制器拆解与 src/tui 无拒错 Promise 静态门禁）

## 2026-12-30
- code | code/INDEX.md 与过程详单/AltScreen 协同页 | 同步代码地图至 d542048（补齐 update/install 代理探测与回退直连、process-lifecycle 进程组回收与 session-lock 锁持有者区分、Ctrl+S 插话、Caps Lock Ctrl 归一化与侧栏终端原生 chrome/nav rail 重设计），同步两篇 TUI 决策页并校准 context 漂移
- code | code/INDEX.md 与引用/过程详单/AltScreen 协同页 | 修复同 turn 插话引用撞号：`activeTurnQuoteIndexes` 在当前运行 turn 内避让编号、`turn.finished`/断连/会话切换清空，补齐初始消息+连续两条插话及 foldHistory 恢复展开回归；顺带统一 Shell 提示清除文档与历史绑定 200 条容量上限
- code | code/INDEX.md 与引用/过程详单/AltScreen 协同页 | 移除独立 Quote Mode：Ctrl+L/Ctrl+P/Ctrl+N 直接追加 [quote-N] 块并定位评论行，编号按消息重置并在历史召回时恢复每轮映射，临时提示自动清理，`!` Shell 草稿阻止引用；同步测试、文档与 CHANGELOG，`raw/` 保持原样
- code | code/INDEX.md 与引用/过程详单/AltScreen 协同页 | 归档侧栏 Quotes tab（抽屉仅保留 Process，移除 QuoteStore/引用篮/只读镜像/g 跳转与头部计数，引用统一输入框内联、原文来源走对话流 Ctrl+O 与 findQuoteLine 来源行），`!` Shell 草稿禁用 Ctrl+L 并给出本地化提示，同步测试与文档；`raw/` 保持原样

## 2026-12-28
- code | code/INDEX.md | 同步 Sidebar 抽屉化改造：`SidebarPanel`/`DrawerController` overlay 与 `f` full-window、删除 `ProcessInspectorController`/`Ctrl+T`、底色 token 与 `g` 来源跳转、测试清单更新
- ingest | 过程详单并入抽屉双模式决策 / inline-tui-alternate-screen-coexistence / tui-process-folding-and-continuous-wave / pi-tui-kitty-release-and-approval-crash-pitfalls | 回写抽屉双模式决策撤销原 7 组分化、`/about` 独占冻结延迟与抽屉 overlay 实时渲染、Kitty Release 当前入口

## 2026-12-25
- code | code/INDEX.md | v0.1.4 发版后同步验证快照 revision 至 399b9bc
- code | code/INDEX.md | 清理 tui-alt-screen-app-and-chrome 覆盖路径中重复的 tests/tui/overlay-bounds.test.ts
- ingest | 过程详单双屏共享纯模型与 UX 分化保留决策 / pi-tui 截断 ANSI 收尾与过程详单测试夹具避坑 | 收录共享纯模型 6 符号边界与 7 组 UX 分化禁统一决策，以及 truncateToWidth 双 reset 字节规则与过程测试夹具避坑（2 raw 编译进 2 新页）
- ingest | 技能门禁脚本调用防假绿（plan-graph 软链接与 code-check 退出码） | 收录 dsh-cli 调用 go-spec plan-graph 软链接 isDirect 静默假绿与 code-check 退出码的规避纪律（脚本本体修复交技能源仓负责人）
- ingest | 配置无损回环与上游默认值透传规范 / TUI 行宽差分假绿 | 收录配置写者全集无损回环、上游默认值省略透传与 TuiMainScreen 窄屏测试假绿三条长期踩坑（1 raw 编译进 1 新页并更新 1 已有页）
- lint | release-workflow-and-conventions 等 4 页与 code/INDEX.md | 同步 check-changelog ASD-STE100 硬检查与 check-boundaries dst 扫描现状、LiveActivityBar 替代已删兼容类、清理 QuoteReviewController/ViewportSpacer 过时指针并校准 INDEX context

## 2026-12-24
- code | code/INDEX.md | 同步代码地图至 27ceb3b（覆盖 dshCompat 单源、--dsh-home、流式 attempt 重置、辅助模型覆盖与上游跟进脚本）
- ingest | DSH 0.4.0-alpha.1 跟进、兼容门禁与流式重置 | 收录 dshCompat 单源、存储备份、辅助模型 primary 覆盖与 attempt 重置长期决策及未验证边界
- lint | release-workflow-and-conventions 等 | 修正 wiki 中过时 dst/bin/dst.js 名称，补充 check-changelog 版本边界说明并修正 context 漂移
- ingest | release-workflow-and-conventions | 建立 dsh-cli 发版流程、宽松版本管理与 ASD-STE100 CHANGELOG 规范页
- ingest | dsh-cordis-optional-service-and-deepseek-oauth-pitfalls | 收录 Cordis 可选服务 Proxy 抛错根因与 DSH DeepSeek OAuth 集成避坑及对应 raw 源材料
- code | code/INDEX.md | 同步代码地图至 2dfa8d0（覆盖 dst login/logout、DeepSeek OAuth Bridge、4 协议自定义向导与首次启动引导）

## 2026-12-23
- code | code/INDEX.md | 同步代码地图至 1784a1d（覆盖 bridge control-adapter 测试、阶段折叠、连续相位浪花与动态 2 行底栏）
- ingest | TUI 架构 | 收录 Codex 过程折叠与连续相位浪花架构、Kitty Key Release 与 DSH 审批静默崩溃避坑两篇知识页及对应 raw 源材料
- code | code/INDEX.md | 建立 dsh-cli 语义模块级代码地图（protocol / cli / bridge / tui / guardrails，snapshot f81d25d）
- ingest | TUI 架构 | 收录 Quote Split Review 架构决策与 Alternate Screen 终端协议避坑两篇知识页及对应 raw 源材料
