---
class: material
ingested: true
integrated: true
metadata: ~
---

# 配置无损回环、上游默认值透传与 TUI 渲染测试避坑

- 日期：2026-12-25
- 适用仓库：`dsh-cli`（`dsc`）
- 来源：ER 薄简化与挂起事项收口实践（`5b742f7` 硬编码截断修复之后的一轮全仓审计与收口提交）

## 1. 「白名单重建对象」的多写者漏改导致配置静默丢失

### 现象与根因

`settings.json` 解析层曾用固定字段白名单从空对象重建 `SettingsProviderConfig`，导致用户手写的 `headers`、`retryPolicy`、`modelOverrides` 等上游合法字段在读取时就被剥离，随后任何保存操作把删减后的对象写回磁盘。第一轮修复只在 `saveUserSettings` / `saveUserDefaults` 路径保留了未知键，delivery `quality-auditor` 复查发现另外两条独立写路径仍在重建 `{ version: 1, ... }` 字面量而漏掉基座展开：

- `removeUserProvider()`（删除服务商）未展开 `...loaded.settings`，丢失顶层未知字段，且最后一个 provider 被删时内存返回值与落盘空容器处理不一致；
- `src/index.ts` 闭包 `resetDefaultKey`（设置页重置默认项）重建 `next` 时同样未展开 `...current`，丢失顶层未知字段。

### 规则与落地

1. 持久化层禁止从空对象白名单重建整份文档后再落盘；统一以已加载原对象为基座展开（`...loaded`），仅对已识别字段做严格校验、归一化后覆盖回基座，未识别字段原样保留。
2. 同一数据有多个写者时必须机械枚举全部写入点（全仓搜 `saveUserSettings` / 落盘函数全部调用方），不能只修主保存函数。分散在入口文件闭包里的 JSON 拼装应收口回持久化模块（如 `resetUserDefaultKey`）以便直接单测。
3. 空容器（空 `defaults`、空 `providers`）在返回对象与磁盘 JSON 中保持一致地省略；legacy 根级平铺键迁移入 `defaults` 时不能携带文档其他键进入 `defaults`（平铺解析与嵌套解析分离）。

## 2. 上游已有目录/默认协商机制的字段禁止本地写死兜底

### 现象与根因

多轮迭代中客户端多次用本地字面量兜底覆盖上游 DSH 默认值或上游类型契约：

- custom route 曾写死 `contextWindow ?? 128_000`、`maxTokens ?? 8_192`，覆盖 DSH 模型目录并导致输出截断（`5b742f7` 修复）；
- MCP 编译器在未配置时写死 `startupTimeoutMs: 8000`、`reconnect`（100ms / 1000ms / 3 次），而上游默认是 30s 与 500ms / 30s / 10 次，导致慢 MCP 被提前判失败、网络抖动重试不足；同时允许 `maxAttempts: 0` 而上游要求正整数，把本应在编译期拦截的坏配置推到后端 zod 失败；
- 本地 `DshAgentPresetInfo` 写死 `error` 字段，而上游 `presets.list()` 实际返回 `broken?: string` 与 `name`/`description`，导致损坏预设进入菜单且自定义名称丢失（硬编码了错误的本地接口形状）。

### 规则与落地

- 上游 schema 已有默认值与协商机制的字段（超时、重连、上下文窗口、输出上限等），客户端在用户未显式配置时应**省略字段不写入补丁**，让上游默认与目录生效；不要为了「本地类型必填」在边界补本地数值。
- 显式配置值在客户端编译边界做严格形状与基本范围校验（如 `maxAttempts >= 1`、正数延迟），跨字段组合关系交由上游 schema/policy 解析器裁决，避免本地复制第二份默认值。
- 防腐层对接上游对象时以真实上游 `.d.ts`/源码字段为准（如 `broken`、`name`、`description`），新增协议枚举时同步校验消费端 switch 穷尽性，不靠静默默认分支吸收未知值。

## 3. pi-tui 行宽断言仅在差分路径触发导致窄屏测试假绿

### 现象与根因

pi-tui `TuiMainScreen` 的超宽报错 `Rendered line ... exceeds terminal width` 只写在差分渲染循环里；`fullRender` 循环不做宽度检查，会把超宽行原样写给终端造成物理折行与画面错位。

而 `tui.renderNow(true)` 会先 `resetRenderState()` 清空 `previousLines`，使每次渲染都走 `fullRender`，因此使用 `renderNow(true)` 的窄屏测试永远不进差分断言分支，在未修代码时也能通过（假绿）。同时宽度断言抛错前会写 `pi-tui-crash.log` 并调用 `this.stop()`。

### 规则与落地

1. 组件级契约测试直接断言 `component.render(width)` 返回的每一行 `visibleWidth(line) <= width`（适用于任意宽度参数）。
2. 对真实 `TuiMainScreen` 集成测试须走**非 force** 渲染（`renderNow(false)` 或正常渲染调度）：首帧建立 `previousLines` 后通过输入事件改变局部内容，再连续触发渲染进入差分路径。覆盖 1、2、10、19 列及 `0`/`NaN` 等退化尺寸。
3. 组件内部布局可用最小内部宽度计算避免负 `.repeat()`，但在 return / 终端发射边界统一按真实传入宽度 `truncateToWidth` 截断、按真实行数收敛发射行数与光标定位。
