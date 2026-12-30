# INDEX

> [!IMPORTANT]
> Headline 2 为主题聚类, 无主题内容默认放在 Headline 1 中. 同主题条目达到 3 条时, 为它们创建独立主题.
> 每页一行, 先查阅编译后的知识, 按需查阅源材料:
> `- [title](<file>.md) | <context>k | <一句话描述> | tag, tag`

- [Cordis 可选服务读取与 DSH DeepSeek OAuth 集成避坑](dsh-cordis-optional-service-and-deepseek-oauth-pitfalls.md) | 1k | Cordis 未注入可选服务 Proxy 抛错根因、dsh-deepseek-account 回环 WebServer、watch 旧终态过滤、详情 401 重读、signOut 宽限与本地 Mock Platform 夹具约定 | cordis, bridge, dsh, deepseek-account, oauth, webserver, pitfall
- [DSH 0.4.0-alpha.1 跟进、兼容门禁与流式重置](dsh-0.4-follow-compat-and-stream-reset.md) | 2k | package.json dshCompat 单源与安装器存储备份、--dsh-home 隔离、辅助模型 primary 覆盖、仅按 attemptId 的流式重置与 TUI 未提交段清理及未验证边界 | dsh, dshCompat, upgrade, storage-migration, auxiliary-model, stream-attempt, bridge, tui
- [发版流程、版本管理与 CHANGELOG 规范](release-workflow-and-conventions.md) | 2k | package.json 版本单源、Trunk-Based 稳定 tag 与 --nightly 开发通道、不发 npm 与 macOS/Linux 边界、CI 与 ASD-STE100 CHANGELOG 规范、minor/major 需 Human 确认 | release, changelog, versioning, mise, tag, ci

- [配置无损回环与上游默认值透传规范](settings-roundtrip-and-default-passthrough.md) | 2k | settings 全写者基座展开无损回环与空容器一致、MCP 缺省省略交回上游默认策略与严格校验、model-only CLI 覆盖优先与 preset broken 过滤 | settings, roundtrip, hardcoding, mcp, defaults, cli-override, pitfall

- [技能门禁脚本调用防假绿（plan-graph 软链接与 code-check 退出码）](skill-script-invocation-guard-pitfalls.md) | 1k | dsh-cli 调 go-spec split.sh 须 realpath 并核 waves.json 防 isDirect 软链接静默假绿；code-check.sh 须捕获输出 grep -qx 字段断言防退出码假绿 | go-spec, yes-wiki, plan-graph, code-check, symlink, exit-code, pitfall

## TUI 架构

- [主屏 TuiAltScreen 独立滚动区与共享 Alternate Screen 协同](inline-tui-alternate-screen-coexistence.md) | 3k | 主屏 TuiAltScreen 独立滚动区与固定底栏（取代原 Inline 前提）、40ms 流式合帧与顺序屏障、划词直达 Quote Mode 与内联引用、满高 Process 抽屉 overlay 与主列底栏预留、`/about` 共享 AltScreen 零闪回及同步退屏兜底 | tui, tui-alt-screen, scroll-view, alternate-screen, quote, stream-coalescer
- [Alternate Screen 切换与终端协议避坑](alternate-screen-terminal-pitfalls.md) | 2k | 总结 DEC 2026 闭合序列、后台渲染静音、Ctrl+L/Cmd+L 差异与退出恢复顺序 | tui, ansi, dec2026, mouse, pitfall
- [Codex 风格过程折叠、历史保真与连续相位浪花架构](tui-process-folding-and-continuous-wave.md) | 2k | 主屏 1 行阶段汇总与过程区零空行、方案 B 历史时序回填、`/about` 冻结双缓冲防清屏与抽屉 overlay 实时渲染、连续相位拍岸浪花与 3s 滞回、2 层固定状态栏与主列预留 | tui, codex, folding, wave-motion, process-inspector, history, status-bar
- [pi-tui Kitty Key Release 穿透与 DSH 审批静默崩溃避坑](pi-tui-kitty-release-and-approval-crash-pitfalls.md) | 1k | Ghostty/Kitty Flag 2 松手事件穿透根因与全入口拦截、DSH 多语言 displayReason 崩溃与 onFatal 竞态吞报错解法 | tui, pi-tui, kitty, key-release, approval, dsh, onfatal, pitfall
- [过程详单并入抽屉双模式决策](process-detail-shared-model-and-divergence.md) | 2k | process-tree-model.ts 仅共享 6 个无样式纯符号的边界与时序契约、`SidebarPanel` drawer/zoom 双模式、Process 单页与 Esc 链、抽屉头部键帽与鼠标命中、满高底栏分档与固定两层状态栏、底色 token、对话流来源行定位、表征测试契约 | tui, process-inspector, sidebar, process-tree, shared-model, drawer, zoom, overlay
- [pi-tui 截断 ANSI 收尾与过程详单测试夹具避坑](pi-tui-truncate-and-process-test-pitfalls.md) | 1k | truncateToWidth 截断双 \x1b[0m 包裹省略号、连续 assistant 合并夹具陷阱、Sidebar 无公开 close 与 dist/ 构建边界 | tui, pi-tui, truncateToWidth, ansi, process-tree, test-fixture, dist, pitfall

