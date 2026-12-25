---
date: 2026-12-25
state: 已对齐
dispatch: ~
---

# dsc 辅助模型可配置与环境变量覆盖 Plan

## Problem Statement

DSH `0.4.0-alpha.1` 引入 `auxiliary-model` 服务：会话标题、时间线报告、翻译等辅助请求默认按 `automatic` 候选顺序优先走登录账号或 API Key 的 DeepSeek Flash，只有 `auxiliary-model` 未命中候选时才回退主模型（来源：`packages/llm/auxiliary-model/src/index.ts` README 与源码、repo 事实）。这会把原本跟随主模型的标题请求悄悄切到不同计费对象或不同模型提供方（来源：对话）。

当前 dsc 在 `src/cli/patch-builder.ts` 的 `patchDocument` 顶层写死了 `{ id: 'auxiliary-model-session-title', config: { model: 'primary' } }`（来源：repo 事实），用户无法通过配置或环境变量调整标题或其它辅助任务的模型，同时该固定覆盖行还可能压掉用户在 `~/.dsh/cordis.patch.yml` 或 profile `cordis.patch.yml` 中手写的同名配置（来源：对话与 DSH `readProfilePatches` 层序）。

## Solution

保留「默认跟随主模型（`primary`）」作为未配置时的安全回退值，移除不可变的硬编码语义，改为可配置的继承链（来源：对话拍板）：

- **回退值**：什么都没设置时回退 `primary`（跟随当前会话主模型）。
- **配置项（`settings.json` 的 `auxiliary` 字段）**：支持一个共享辅助模型 `model` 加各任务细粒度覆盖（`title`、`timeline`、`translation`、`autoReview`）；任务未单独设置时继承共享值，共享值未设置时回退 `primary`。`autoReview` 未显式配置时不强行改动上游默认（上游默认已是 `primary`）。
- **环境变量（`DSH_CLI_AUXILIARY_*`）**：仅本次启动生效、不回写 `settings.json`，优先级高于 `settings.json` 中对应字段。命名沿用 dsc 现有 `DSH_CLI_*` 前缀（与 `DSH_CLI_MODEL` 同族），不与未来可能存在的 DSH 官方 CLI 变量冲突。
- **入口**：提供 `settings.json` 完整细粒度配置、全套 5 个环境变量覆盖、以及在 `dsc setting default` 菜单内新增一项简洁的 `Auxiliary Model`（只暴露共享辅助模型这一项核心选择）。不新增 TUI slash 命令、不新增 CLI flag；仅新增一个启动阶段使用的 Bridge 内存配置 RPC `runtime.applyAuxiliary`（用于会话建立后把省略 provider 补全并校验后的值应用到运行中内存，不做面板实时编辑）。

## User Stories

1. 作为默认用户，我什么都不配置时，会话标题仍跟随当前会话主模型（`primary`），不会悄悄切去 DeepSeek Flash 产生额外计费（来源：对话）。
2. 作为使用环境变量临时覆盖的用户，我执行 `DSH_CLI_AUXILIARY_MODEL=deepseek-flash dsc` 时，本次会话的共享辅助模型变为该模型，而标题若已在 `settings.json` 单独设为 `title=model-b`，仍优先用 `model-b`；其它未单独指定的辅助任务用 `model-a`（来源：对话）。
3. 作为省略 provider 的用户，我写 `"model-id"` 或 `DSH_CLI_AUXILIARY_MODEL=model-id` 时，provider 跟随当前主会话解析出的 provider，只把 model id 换掉；写 `"provider/model-id"` 时按指定 provider 查找对应 model（来源：对话）。
4. 作为配置了无效模型 id 的用户（模型目录中找不到该模型），dsc 在启动后明确提示「辅助模型设置无效，已回退到主模型 (primary)」，本次运行对应项回退为 `primary`，且后端不会因此启动失败（来源：对话）。
5. 作为高级配置用户，我在 `settings.json` 的 `auxiliary` 中分别配置 `model`、`title`、`timeline`、`translation`、`autoReview`（值可为 `"model-id"`、`"provider/model-id"`、`"primary"`、`"auxiliary"`、`"auto"` 或 `{ provider, model }`），获得完整细粒度控制（来源：对话）。
6. 作为普通设置用户，我打开 `dsc setting default`，只看到一个额外的 `Auxiliary Model` 菜单项，里面只选「跟随主模型 / 自动 (DSH 默认候选) / 已有模型列表中的某个模型」，界面简洁直接（来源：对话）。
7. 作为在 `~/.dsh/cordis.patch.yml` 或 profile `cordis.patch.yml` 手写过 `auxiliary-model-*` 行的用户，若 dsc 的 env 与 `settings.json` 未配置对应项，dsc 不注入覆盖行压掉我的手写配置（来源：对话拍板）。

## Decisions

- **D1 继承链与回退值**（来源：对话）：
  - 对每个内置任务（`session-title`、`timeline-report`、`translation`、`auto-review`）独立求值，优先级为：`任务自身覆盖值（env 优先于 settings.json）` → `共享 auxiliary.model（env 优先于 settings.json）` → 回退 `'primary'`。
  - `autoReview` 省略规则（定稿无歧义）：仅当 `autoReview` 自身在 env 与 settings.json 均未显式提供值，且共享 `auxiliary.model` 在 env 与 settings.json 也未显式提供值（即只有默认状态或只设了 `reasoningEffort`）时，不注入 `auxiliary-model-auto-review` 覆盖行（保持上游默认 `primary`）。若共享 `auxiliary.model` 被显式设置而 `autoReview` 未单独设置，则 `autoReview` 继承共享值并写对应行。
  - 关键字合法作用域：`'primary'` 在共享与任务级均合法；`'auxiliary'` 仅任务级合法（表示跟随共享辅助模型），共享级写 `'auxiliary'` 视为非法走回退；`'auto'` 仅共享级合法（映射为 DSH 的 `'automatic'`），任务级写 `'auto'` 视为非法走回退（引导任务级写 `'auxiliary'`）。
- **D2 支持的配置值写法与字符串解析**（来源：对话）：
  - 字符串支持三种形态：
    1. `'model-id'`（不含 `/` 的非空字符串）：model = 该字符串，provider 为空 → 继承当前主会话解析出的 provider。
    2. `'/model-id'`（以单个 `/` 开头且 provider 段为空）：与 `'model-id'` 等价。
    3. `'provider/model-id'`（第一个 `/` 前后均非空；model-id 内允许继续包含 `/`）：指定 provider 查找对应 model。
  - 保留关键字 `'primary'`、`'auxiliary'`（仅任务）、`'auto'`（仅共享）优先按关键字识别；要指定字面 id 恰为这些词的模型须写 `provider/model-id`。
  - JSON 对象形式 `{ provider: string, model: string }`（settings.json 内可用，两者 trim 后均非空，不支持空 provider 继承）。
  - 非法字符串（空字符串、`'/'` 等）或畸形对象进入 D4 无效回退并产生警告，绝不抛异常阻断启动。
- **D3 `settings.json` 结构（`auxiliary` 对象）与宽松读入契约**（来源：对话与 strict F3 定稿）：
  ```jsonc
  {
    "version": 1,
    "auxiliary": {
      "model": "deepseek-flash",
      "reasoningEffort": "low",
      "title": "deepseek-account/deepseek-flash",
      "timeline": "primary",
      "translation": { "provider": "deepseek-account", "model": "deepseek-flash" },
      "autoReview": "primary"
    }
  }
  ```
  - `parseSettingsDocument` 对 `auxiliary` 采用「宽松读入、非法忽略，绝不抛 `SettingsStoreError`」：
    - `raw.auxiliary` 非 plain object（数组/null/字符串/数字）时忽略整个 `auxiliary`；
    - 已知模型字段（`model`/`title`/`timeline`/`translation`/`autoReview`）：非空字符串（trim 后非空）保留 trim 后字符串（交给 `resolveAuxiliaryValues` 做语法校验与回退警告）；`{provider, model}` 且两者为 trim 后非空字符串的 plain object 保留 `{provider, model}`（只取这两个键）；空字符串 `""` 视为用户清空而忽略；其它畸形类型或缺字段对象直接忽略该字段，不抛错。
    - `reasoningEffort` 为 trim 后非空字符串时保留，否则忽略。`auxiliary` 中未识别的额外键原样保留（若有）。因为项目级文件也走 `parseSettingsDocument`，此策略保证项目 `.dsh/cli.json` 中有畸形 `auxiliary` 也不会导致启动退出；且项目级 `auxiliary` 不进入运行逻辑（只读用户级 `settings.json` 的 `auxiliary`）。
  - `saveUserSettings` 在 `auxiliary` 非空（含至少一个自有键）时写入，全空对象时省略 `auxiliary` 键；保留文件其它未知顶层字段与 `providers`/`defaults`（`0600` 原子写）。
- **D4 环境变量命名、优先级与回退行为**（来源：对话）：
  - 沿用 dsc 专属 `DSH_CLI_` 前缀（与 `DSH_CLI_MODEL` 同族，避免与未来 DSH 官方 CLI 冲突）。完整支持 5 个环境变量：
    - `DSH_CLI_AUXILIARY_MODEL` → 共享 `auxiliary.model`
    - `DSH_CLI_AUXILIARY_TITLE_MODEL` → `auxiliary.title`
    - `DSH_CLI_AUXILIARY_TIMELINE_MODEL` → `auxiliary.timeline`
    - `DSH_CLI_AUXILIARY_TRANSLATION_MODEL` → `auxiliary.translation`
    - `DSH_CLI_AUXILIARY_AUTO_REVIEW_MODEL` → `auxiliary.autoReview`
  - 优先级：对应 env（trim 后非空）> settings.json 对应字段 > 继承（任务未设 → 共享 → `primary`）。
    - **回退分两级语义（已定稿消除歧义）**：
      - **语法级无效**（env 为空格以外的非法字符串如 `'/'`、非法关键字 `'auto'` 写在任务级等）：在 `resolveAuxiliaryValues` 阶段先做语法分级——任务级 env 语法无效时先回退 `settings.json` 该任务自身语法合法的值（若无则继承已生效共享），共享级 env 语法无效时先回退 `settings.json` 的 `auxiliary.model`（若语法合法），均记录警告。
      - **模型目录未命中**（语法合法但模型 id 在启动后 `catalogProviders` 里找不到，或 provider 省略而主会话 provider 未确定）：在第二阶段 `resolveFinalAuxiliaryRows` 对该最终选定值做目录检查，**找不到时统一回退主模型 `'primary'` 并给出「该设置无效已回退主模型」警告，不再回退其它候选**。理由：写错模型 id 时回退主模型最可预期，避免静默落到另一模型产生意外请求。
  - 这 5 个环境变量只在本次进程生效、绝不回写 `settings.json`；不计入 `hasCliOverride`/`hasEnvOverride`，不改变 `ephemeral`/`routeSource`，绝不触发 `useEphemeralCredentials`；`dsc setting`/`login`/`about` 等子命令不应用这些覆盖。
- **D5 两阶段解析与纯内存 Bridge 应用契约（消除 F1、F2、写盘与残留风险）**（来源：对话、strict F1/F2 核验与 Loader/Cordis 源码事实）：
  - 省略 provider 的 `model-id` 依赖主会话最终 provider（在 `initializeSession` 后由 `initialSession.status.provider` 准确给出），采用两阶段：
    1. 第一阶段（`parseCliArgs` 与初始 `runtime.patch.json`）：`parseCliArgs` 仅把 5 个 env 的 trim 后非空字符串和用户级 `auxiliary` 快照写入 `LaunchConfig`（不校验、不抛错）。初始 `runtime.patch.json` 对需要二次解析的辅助项一律写入保守占位 `'primary'`（尊重 D7 用户手写 patch 不注入项除外；未显式配置的 `autoReview` 等默认不写的行不注入），绝不把未校验的 `{provider, model}` 写进初始 patch。这样即使第二阶段未执行、失败或部分 `missing`，行上残留的也只会是安全的 `'primary'` 或原生值。
    2. 第二阶段（`src/index.ts` 的 `runCli` 主对话内联流程中，`initializeSession()` 拿到 `initialSession.status.provider` 之后、进入 TUI 之前）：以真实主会话 provider 与 `activeBackend.initResult.providers` 做目录和 effort 校验，算出最终目标行配置。
       - 只发送差异行：与初始 patch 已写入（或已应用）的行配置比较，完全相同的行不放进 RPC `rows`；仅当差异非空时调用一次 `engine.applyAuxiliary({ rows })`。若 `diffRows` 为空则不调用 RPC、不产生「未生效」警告（默认未配置用户走初始 patch 即已正确，零额外 RPC）。
       - 若 RPC 返回 `missing` 非空，追加非阻断说明警告（仅针对本次实际发送的 `diffRows` 中出现的 `missing`）。
  - Bridge `runtime.applyAuxiliary` 定位与纯内存提交契约（源码核实定稿）：
    - 按 `options.id` 遍历 `loader.entries()`，禁止裸 `loader.resolve(id)`：已核实真实 DSH 进程根 Loader 下只有一个 `{ id: 'include', name: 'cordis:include' }` entry，5 个辅助行在该 Include 子树中；`loader.resolve('auxiliary-model-...')` 裸 id 必抛 `cannot resolve entry`（strict F1 已用包实证），必须写成 `include:auxiliary-model-...` 或遍历 `loader.entries()`。采用遍历 `ctx.get('loader').entries()` 匹配 `entry.options?.id === row.id` 且校验插件 `entry.options?.name`（`auxiliary-model` 须为 `'@deepseek-ai/dsh-auxiliary-model'`，四个 slot 行须为 `'@deepseek-ai/dsh-auxiliary-model/slot'`），找不到匹配项记入 `missing`。
    - 不使用 `entry.update()`/`loader.update()`/`settings.update()`/`configEditor.edit()`（源码已证实会经 `cordis-plugin-include` 的 `commit` 持久化写回 `cordis.yml` 或 profile patch），也不 import 或 `createRequire` 解析 `@deepseek-ai/cosmokit`（strict F2 已证实 entry 的 `baseUrl` 指向 profile 目录会 MODULE_NOT_FOUND，且仓库根无此包）。
    - 直接用 Volatile 引用的跨副本协议 Symbol 做纯内存提交（已核实 `@deepseek-ai/cosmokit` 源码 `const write = Symbol.for('cosmokit.volatile.write')`，`updateVolatile(target, source)` 等价于 `target[write](source.get())`，`isVolatile` 即检查对象含该 Symbol 属性）：
      1. 本地纯函数 `collectVolatileRefs(value)`：递归遍历 plain object 与数组（用 Set 防循环引用），收集所有「含 `get` 函数且含 `Symbol.for('cosmokit.volatile.write')` 键」的对象引用及其路径键 `path.join('\u0000')`。无需 import 任何 DSH/cosmokit 包。
      2. 单 entry 原子步骤：
         - `entry.disabled === true` 或 `!entry.fiber` 或 `entry.fiber.uid == null` → 记入 `missing` 跳过。
         - 以 `entry.fiber.rawConfig`（若 plain object）浅拷贝并写入 `row.config.model`（以及当 `row.config.reasoningEffort !== undefined` 时的 `reasoningEffort`）得 `mergedRawConfig`（保留 `rawConfig` 中已有的其它字段如 `candidates` 不被抹掉）。
         - 调 `candidate = entry.fiber.resolveConfig(mergedRawConfig)` 做官方 schema 与 `internal/config` 校验；抛错则记入 `missing` 且原引用不动。
         - 取 `oldRefs = collectVolatileRefs(entry.fiber.effectiveConfig)` 与 `newRefs = collectVolatileRefs(candidate)` 按路径键配对：要求两侧 key 集合一致（都是 volatile 路径），收集 `value` 有变化的 `(oldRef, newRef.get())` 列表；若 key 集合不一致则保守记入 `missing` 不提交。
         - 全部校验通过后，循环执行 `oldRef[Symbol.for('cosmokit.volatile.write')](snapshotValue)` 更新内存引用，最后执行 `entry.fiber.rawConfig = mergedRawConfig`（已核实 setter 仅执行 `this.ctx.fiber.config = config` 并 `_configRevision++`，不发 `internal/commit`、不写文件、不重启 Fiber）。
    - `RuntimeApplyAuxiliaryResult` 除 `applied: string[]`、`missing: string[]` 外，附带 `appliedConfigs?: Record<string, AuxiliaryRowConfig>` 返回本次实际生效写入的行配置供调用方核对与 diff 基准。

- **D6 各任务行与共享行的映射与 `reasoningEffort` 校验契约**（来源：D1–D5、strict 修正）：
  - 行 id 映射：`title` → `auxiliary-model-session-title`，`timeline` → `auxiliary-model-timeline-report`，`translation` → `auxiliary-model-translation`，`autoReview` → `auxiliary-model-auto-review`；共享行 id 为 `auxiliary-model`。
  - **自包含任务行展开规则（消除共享行脏值与残留）**：dsc 优先把任务最终值直接展开到任务行本身，只在共享为 `'auto'` 时才使用共享行：
    - 任务最终为具体模型 `{provider, model}`（无论是任务直接指定还是从共享继承后展开的）→ 该任务行 `config.model` 直接写 `{ provider, model }`。
    - 任务最终为 `'primary'`（或任何回退为 `primary` 的情况）→ 该任务行 `config.model` 写 `'primary'`。
    - 任务最终使用 `'auto'`（共享为 `'auto'` 且该任务继承共享，或未来明确跟随共享 auto）→ 共享行 `auxiliary-model` 写 `config: { model: 'automatic' }`（附通过校验的 `reasoningEffort` 若有），该任务行写 `config.model = 'auxiliary'`。凡下发任何 `model: 'auxiliary'` 的任务行时，必须在同一批 `rows`（或初始 patch）中保证共享行同时下发/已存在为正确的 `'automatic'`（计划契约：只要任一输出任务行是 `'auxiliary'`，同一批 `rows` 必含 `auxiliary-model` 的 `'automatic'` 行；第一阶段初始 patch 一律只写 `primary` 占位与共享行不写，故无脏共享行残留）。
    - 任务显式写了 `'auxiliary'` 关键字：若共享显式为 `'auto'` 按上条展开；若共享显式为固定 `{provider, model}` 展开为该固定模型；若共享未显式设置或回退为 `'primary'`，回退为该任务行 `'primary'`。因此除共享 `'auto'` 外，任何任务行都不会写 `'auxiliary'`，也绝不需要写 `auxiliary-model.config.model = 'primary'`（该值非法）。
    - `auxiliary-model` 共享行本身只在存在 `'auxiliary'` 任务行时由 dsc 写入；dsc 不再单独下发「把共享行改回别的值」的清理动作，因为没有任何非 `'auto'` 任务行引用 `'auxiliary'`。
  - **`reasoningEffort` 校验规则（消除 MAJOR 请求失败风险）**：
    - `settings.reasoningEffort` 为非空字符串时，仅在能对照 `initResult.providers` 确认目标模型 `models[].reasoning?.efforts` 列表包含该值时，才写入**具体 `{provider, model}` 目标**的任务行 `config.reasoningEffort`；模型未声明该 `efforts` 或不包含该值时，忽略该 effort 并输出一条警告（如「辅助模型推理强度 `xhigh` 不被 `provider/model` 支持，已忽略」），绝不传给任务行导致 `UNSUPPORTED_REASONING_EFFORT`。
    - 任务行为 `'primary'` 或 `'auxiliary'` 时不附加任务级 `reasoningEffort`；共享行为 `'automatic'` 时可携带 `reasoningEffort`（上游 `inherit` 对不支持等级有「记录警告并沿用默认」容错）。
- **D7 尊重用户已有的 DSH patch 手写配置**（来源：对话拍板）：
  - DSH `readProfilePatches` 层序为 bundle → profile `cordis.patch.yml` → home `~/.dsh/cordis.patch.yml` → `--patch` overlay，dsc 的 runtime patch 优先级最高，因此需检测用户手写行避免压掉。
  - 规则：当某行（共享行或某任务行）在 dsc 的 env 与 `settings.json` 中均未显式提供值时，若只读检测到以下任一文件中配置了对应行 id，则不注入该行的默认/继承覆盖（`auxiliary-model-session-title` 的默认 `primary` 保护也跳过，尊重用户手写）：
    - `${config.dshHome}/cordis.patch.yml`
    - `${config.dshHome}/profiles/dsh-cli/cordis.patch.yml`
  - 只要 env 或 `settings.json` 对该行有显式配置（或共享显式配置了 `model` 驱动继承任务行），则 dsc 的配置优先、正常注入对应行。
  - 扫描器放在独立模块 `src/cli/auxiliary-patch-file.ts`（允许只读文件 I/O，`auxiliary-config.ts` 保持零文件 I/O），不新增 npm 依赖、不执行 `!!js`。识别能力：兼容块映射 `- id: xxx`、`-` 换行后缩进的 `id: xxx`、单/双引号包裹的 id、行尾 `#` 注释，以及单行 flow 形式（如 `- { id: 'xxx', config: ... }`、`{ id: xxx }`）；只收集 5 个白名单 id。文件不存在、不可读或内容为空返回空集合，吞掉读取异常，绝不抛错、绝不写文件。已知边界（写入文档）：极端跨多行 flow 数组或纯 YAML 锚点 `<<: *merge` 间接引用不保证识别；给用户的文档建议用标准 `- id: ...` 写法。已知边界（写入文档）：dsc 初始 `runtime.patch.json` 只写任务行不写共享行；当共享为 `'auto'` 时 Bridge 在运行内存合并 `rawConfig` 基底保留原 `candidates`，且同步重写私有 `runtime.patch.json` 时也把内存 `mergedRawConfig` 的完整配置（含保留的 `candidates`）写回该临时文件，从而保证重挂载后 `candidates` 不丢。
- **D8 `dsc setting default` 面板入口（只暴露核心项，M1 即完整落盘）**（来源：对话与 strict 修正）：
  - 在 `default-list` 菜单 `Agent Mode` 之后加一项 `Auxiliary Model`（描述显示 `Follow main model (primary)` / `Auto (DSH default)` / `provider/model`）。
  - 子菜单只有 4 类项：
    1. `(Reset to default)`：仅删除 `auxiliary.model`（保留 `auxiliary` 中 `title` 等其它已知与未知子键）。
    2. `Follow main model (primary)`：设 `auxiliary.model = 'primary'`。
    3. `Auto (DSH auxiliary default)`：设 `auxiliary.model = 'auto'`。
    4. 平铺 `this.providers` 中现有模型列表（同 `default-model` 循环），选中后设 `auxiliary.model = '<provider>/<model-id>'`。
  - **不在 TUI 展示 `title`/`timeline`/`translation`/`autoReview` 子项**。
  - 回调契约唯一版本（删除必填/可选混写）：`SettingAppContext` 新增必填 `onSaveAuxiliary: (patch: Partial<AuxiliarySettings>) => DshCliSettings` 与 `onResetAuxiliaryModel: () => DshCliSettings`（合并 patch 到 `auxiliary` 保留其它子字段、reset 只删 `model` 键、用 `loadUserSettings`/`saveUserSettings` 持久化并返回最新设置）。**在 M1 内同步修改 `src/index.ts` 的 `runSettingMode` 注入这两个回调**并更新所有构造 `DshSettingApp` 的测试入参，确保 M1 提交即可真实落盘、无半拉子状态。

- **D9 CHANGELOG 与文档**（来源：对话「定 unreleased」）：
  - `package.json` 的 `version` **保持 `0.1.4` 不变**，不打 tag、不 commit 到 release、不 push。
  - `CHANGELOG.md` 在 `## [Unreleased]` 下将 `- 暂无未发布变更。` 替换为正式中文条目（或保留占位再加条目均可——保持现有占位也无碍，推荐替换占位为 1 条「新增功能」：如「新增辅助模型配置，支持环境变量临时覆盖。」不超过 50 字、中文、无 Emoji、无括号插叙）。
  - `documents/cli-reference.md` 的 `DSH_CLI_*` 环境变量表补充 5 个新环境变量及取值语法/回退规则；`skills/dsc-manual/SKILL.md` 补充对应简短说明（若涉及同步脚本管理的行则只改非标记区域）。

## Constraints

- 分层红线：仅 `src/bridge/` 接触 `@deepseek-ai/*` 与 Cordis `loader` / `auxiliaryModel` 运行时类型；`src/protocol/types.ts`、`src/cli/`、`src/tui/`、`src/index.ts` 零 `@deepseek-ai/*` 依赖，`package.json` 不新增依赖（由 `check:boundaries` 守护）。
- 永不修改用户全局 `~/.dsh/cordis.patch.yml`（这里只读）、`~/.dsh/.credentials.yaml` 或任何 profile 的 `cordis.yml` / `cordis.patch.yml`；Bridge 的 `runtime.applyAuxiliary` **只更新运行中 Fiber 的内存 Volatile 引用**（用 `fiber.resolveConfig` 校验 + 引用对象自身的 `Symbol.for('cosmokit.volatile.write')` 写入 + 设置 `fiber.rawConfig` 字段），**严禁**调用 `entry.update`、`loader.update`、`ctx.settings.update`、`ctx.configEditor.edit`（这些 API 都会通过 Include `commit` 写回磁盘配置文件），也不 import cosmokit 包。
- 不新增 TUI `/aux-model` 或类似 slash 命令；不新增 CLI `--aux-model` / `--title-model` 等 flag；不改 `src/cli/completion.ts`。
- 不触发 `useEphemeralCredentials`；不改变 `config.customRoute` 生成逻辑。
- `settings.json` 读写必须保留已有 `providers`、未知顶层 key 与 `auxiliary` 内未知子 key（不回归 v0.1.3 的丢字段修复）。
- 所有测试使用临时目录或隔离 `DSH_HOME`，严禁触碰真实 `~/.dsh`。
- 版本与发版红线：本次只写入 `CHANGELOG.md` 的 `Unreleased` 段落；`package.json` `version` 保持 `0.1.4`，不执行 `git tag`，不 `git push`，不执行全局 `npm install -g`。

## Out of Scope

- 主对话内 `/aux-model` 命令、`/models` 面板加辅助模型分区。
- 运行时用户手动切换主会话模型（`/models`）后辅助模型「省略 provider」值跟着动态切换（本期仅在会话启动建立时解析继承一次主会话 provider；任务配置为 `primary` 或 `'auxiliary'` 跟共享 `automatic` 的仍由 DSH 原生动态行为决定）。
- TUI 设置面板中编辑 title/timeline/translation/autoReview 四个子任务（仅在 `settings.json` 与 env 开放）。
- 项目级 `.dsh/cli.json` 的 `auxiliary` 读取。
- 修改 `session-log-deepseek` 上传开关或自动改用户凭据/全局 patch；发版升版本、打 tag、push 或全局安装 DSH。
- `auxiliary-model` 启动后随文件 HMR 自动重算（DSH HMR 重读 `runtime.patch.json` 时以磁盘上的 patch 文件为准——注意见 Further Notes 中关于 HMR 的一致性行为说明）。

## Testing Decisions

- **纯函数解析单测**（新建 `tests/cli/auxiliary-config.test.ts`）：字符串 `model-id`、`/model-id`、`provider/model-id`（含 model 内嵌套 `/`）、`primary`/`auxiliary`/`auto` 作用域合法性、对象 `{provider, model}`、非法输入（`""`、`"/"`、`"provider/"`）回退；5 个 env 与 settings 优先级矩阵；`sharedExplicit`/`taskExplicit` 标志与 `autoReview` 省略规则；任务级无效回退顺序（env 无效先回退 settings 自身合法值再继承共享）与共享无效回退；自包含任务行展开（非 `'auto'` 时不依赖共享行且绝不产生 `auxiliary-model.config.model = 'primary'`）；`reasoningEffort` 按目标模型 `efforts` 校验，不支持/未声明时忽略并告警、绝不写入行。
- **settings-store 容错单测**（新建 `tests/cli/settings-auxiliary.test.ts`）：`auxiliary` 合法读写往返、未知顶层与未知 `auxiliary` 子字段保留、空对象不写入、空字符串 `""` 视为未设置、畸形类型/缺字段对象忽略且**不抛 `SettingsStoreError`**；在含畸形 `auxiliary` 的项目级 `.dsh/cli.json` 与用户级 `settings.json` 下 `parseSettingsDocument` 与 `parseCliArgs` 均正常返回不退出。
- **patch-builder 单测**（扩展 `tests/cli/patch-builder.test.ts`）：读取 `config.auxiliaryInitialRows` 写入顶层且无重复 id、不放进 `insert`；缺省参数时保留默认 `auxiliary-model-session-title: primary` 兼容旧单测。
- **用户手写 patch 扫描单测**（`tests/cli/auxiliary-patch.test.ts`）：临时目录构造块格式 `- id: ...`、`-` 换行 `id:`、引号、`#` 注释、`insert` 内 id、单行 flow `{ id: ... }`、无关 id、空文件、不存在文件，验证准确收集 5 个白名单 id 且不抛错；验证未显式配置时不压手写、显式 env/settings 时覆盖手写。
- **Bridge RPC 单测**（`tests/bridge/auxiliary-adapter.test.ts`）：假 `ctx.loader.entries()` 模拟「根下只有一个 `options.id: 'include'` 的 entry，5 个辅助行都在嵌套子级」的结构；若代码误调 `loader.resolve` 则 mock 直接抛错使测试失败。断言按 `options.id` + `options.name` 找到嵌套 entry、更新 `Symbol.for('cosmokit.volatile.write')` 引用与 `rawConfig`、返回 `applied`/`missing`/`appliedConfigs`，且 `entry.update`/`loader.update`/`settings.update`/`configEditor.edit` 设为陷阱函数零调用。覆盖非白名单 id、缺插件 name 匹配、entry 禁用/无 fiber、schema `resolveConfig` 抛错均进 `missing` 且不半更新。
- **M2 真实 0.4 集成闸门（`tests/smoke/bridge-smoke.test.ts`）**：在 M2 内即把以下真实断言写进 Bridge smoke 并作为 M2 必过门禁：调用 `engine.applyAuxiliary` 把 `auxiliary-model-session-title` 改为 smoke loopback 中未被其它用例占用的空闲模型（优先用 `model-plain` 并核对其 provider），断言 RPC 返回 `applied` 含该行、`missing` 为空，**随后新建会话发首条消息并等待 mock server 收到发往该目标模型的标题生成请求**（证明后续辅助请求真实改走新 route，不只验快照），然后恢复到启动时初始行配置。全程断言临时 `$DSH_HOME` 下 profile `cordis.yml`、`cordis.patch.yml` 与 home `cordis.patch.yml` 文件字节完全未变（也未新建这些配置文件）。
- **M3 CLI 启动端到端与文档验证**：在隔离临时 `DSH_HOME` 下用 `DSH_CLI_AUXILIARY_MODEL` 传不存在的模型 id 验证启动不崩、回退 `primary` 且有用户可见警告（非 TTY stderr/stdout 断言或 E2E 断言）；`DSH_CLI_AUXILIARY_TITLE_MODEL` 传有效 `provider/model` 断言请求命中指定模型或解析结果正确（若 smoke/e2e mock server 难以区分标题请求，以 M2 smoke 中 slot route 解析断言 + M3 单测验证 E2E 接线参数共同闭环，不硬造不可观测断言）；运行 `mise run check` 与指定 0.4 的 `check:integration` 全绿。

## Further Notes

- **源码已核实事实**：
  - `auxiliary-model` Config schema：`model` 仅接受 `'automatic'` 或 `{provider, model}`（写 `'primary'` 或 `'auxiliary'` 会触发 schema 错误）。`auxiliary-model/slot` 行 Config schema：`model` 为 `'auxiliary'`、`'primary'` 或 `{provider, model}`，字段均 `Volatile`。
  - 根 Loader 与 Include 子树：真实启动经 `mountRootInclude` 只挂 `{ id: 'include' }` 根 entry，业务行在 Include 子树内；`loader.entries()` 遍历返回全部后代 entry，故按 `entry.options.id` + `options.name` 匹配可靠。
  - Loader 持久化与 `rawConfig`：`Entry.update` → `EntryTree.commit` → `Include.commit` 写回 `cordis.yml`；`fiber.rawConfig = x` 仅设置 `fiber.config` 并递增 `_configRevision`；`fiber.update(config, noSave = true)` 虽然可传 `noSave`，但会触发 `internal/update` waterfall 与重挂载判定，不如直接 `resolveConfig` + volatile 引用写入轻量确定。
  - Volatile 协议：cosmokit `const write = Symbol.for('cosmokit.volatile.write')`，引用对象为 `Object.freeze({ get: () => current, [write]: (v) => { current = v } })`，`Symbol.for` 跨包实例通用。Bridge 在仅 `src/bridge/` 内使用这一协议属于对 DSH 内部机制的受控依赖，已通过在 M2 真实 0.4 smoke 中断言「模型路由真实改变 + 配置文件零写盘」来兜底该内部机制未来变更风险；代码中需集中封装在 `src/bridge/auxiliary-adapter.ts` 并注释注明该内部契约依据。
  - `RunningBackend` 在 `src/cli/supervisor.ts` 中暴露 `runDir`（实施前只读核对字段名），私有临时 patch 文件路径为 `path.join(backend.runDir, 'runtime.patch.json')`；主对话流程位于 `src/index.ts` 的 `runCli` 内联分支（仓库无 `runChatMode` 函数）。
- **维护风险说明（记录给 Reviewer 与后续维护者）**：本计划使用 `loader.entries()`、`fiber.resolveConfig`、`fiber.effectiveConfig`、`fiber.rawConfig` 与 `Symbol.for('cosmokit.volatile.write')` 这些 DSH/Cordis 内部接口，目的是满足「绝不写用户 profile/home 配置文件、不重启 Fiber、立即生效」的硬约束（DSH 公开 `settings.update`/`entry.update` 均会写盘）。该依赖风险由以下机制控制：1) 全部收敛在 `src/bridge/auxiliary-adapter.ts` 一处并附源码版本注释；2) `dshCompat.maxExclusive` 锁 `<0.4.1`；3) M2/M3 在真实 `0.4.0-alpha.1` 二进制上做「路由真实生效且 patch 文件零字节变化」集成门禁，若未来 DSH 内部变更会在升级门禁中立即暴露而非静默损坏配置。

## Implement Plan

- **推进拓扑**：`M1 → M2 → M3` 全串行链（单一 worker pane 顺序施工、共享 `dist/` 构建，M2 消费 M1 的类型与解析契约，M3 依赖 M1/M2 的契约做 CLI 启动端到端接线与文档收口）。
- **验证主题地图**：
  - M1：`settings.json` `auxiliary` 宽松无损读写、`auxiliary-config.ts` 纯解析与回退纯函数、`dsc setting default` 的 `Auxiliary Model` 菜单（含 `src/index.ts` 同步注入持久化回调，提交即可落盘）。
  - M2：初始 patch 行映射与用户手写 DSH patch 只读检测、Bridge `runtime.applyAuxiliary` 纯内存 volatile 应用（遍历 `loader.entries()`、Symbol 协议零包依赖），并在 M2 内用真实 0.4 smoke 断言「生效 + 零写盘」作为硬闸门。
  - M3：主对话 `runCli` 启动两阶段接线、差异 RPC 与临时 `runtime.patch.json` 同步重写防重挂载回退、无效配置 `appendNotice` 用户提示、CLI E2E 验证、文档与 `Unreleased` 收口。
- **验证与机械门禁约定**：
  - 常规门禁：`mise run check`。
  - 真实后端门禁：`DSH_CLI_DSH_BIN=/tmp/dsh-0.4.0-npm/node_modules/.bin/dsh mise run check:integration`（确认 `dsh under test` 输出 `0.4.0-alpha.1`）。M2 与 M3 核验基线都必须跑此真实门禁。
  - 若 `/tmp/dsh-0.4.0-npm/node_modules/.bin/dsh` 不存在，先用 `npm install --prefix /tmp/dsh-0.4.0-npm @deepseek-ai/dsh@0.4.0-alpha.1` 恢复；严禁拿全局 `0.3.0-rc.4` 充当证据。
- **Git 基线与提交纪律**：
  - 开工基线为派发时 lead 指定的 `main` HEAD；计划文档由 lead 持有，worker 不提交计划文档。
  - 每个 Milestone 原子提交 owned 改动、只含本 Milestone 可动文件范围、Conventional Commits；禁止 `git push`、禁止改写历史；测试全部用临时隔离 `DSH_HOME`，严禁写入真实 `~/.dsh` 任何文件。
  - `package.json` `version` 全程保持 `0.1.4`，不新增依赖、不打 tag；只在 `CHANGELOG.md` 的 `Unreleased` 维护条目。

- **MAJOR 台账（strict Round 2 PASS 遗留项，均在施工前由 lead 定稿关闭或纳入 Milestone 闸门）**：
  | 编号 | 问题 | 处置与责任 | 状态 |
  | --- | --- | --- | --- |
  | M-1 | 分级回退在目录找不到时与 D4 表述矛盾 | 已在施工前由 lead 定稿为「语法级分级回退，目录找不到统一回 `primary`」，D4 与 Testing Decisions 已同步改写一致 | RESOLVED |
  | M-2 | 原 smoke 只看内存快照，未验证后续辅助请求真实走新 route | 已将「新建会话发首条消息，mock server 收到发往目标模型的标题生成请求」写入 M2 必过核验基线与 smoke 验收 | RESOLVED（M2 闸门复核） |

## Milestone-1

辅助模型配置契约、宽松持久化、纯函数解析与设置菜单落盘

- 验证主题：`settings.json` 的 `auxiliary` 宽松读入（非法不抛错）并无损读写；5 个 env 与 settings 按继承链解析与分级回退；`dsc setting default` 提供简洁的 `Auxiliary Model` 入口且 M1 提交时保存即真实写入 `settings.json`。
- 核验基线：`mise run check` 退出码 0；`node --test tests/cli/auxiliary-config.test.ts tests/cli/settings-auxiliary.test.ts tests/tui/setting-app.test.ts` 全部通过。
- 依赖：无
- 可动文件范围：`src/protocol/types.ts`, `src/cli/auxiliary-config.ts`, `src/cli/settings-store.ts`, `src/tui/setting-app.ts`, `src/index.ts`, `tests/cli/auxiliary-config.test.ts`, `tests/cli/settings-auxiliary.test.ts`, `tests/tui/setting-app.test.ts`
- 来源：Decisions D1、D2、D3、D4、D8

### Task-1

类型契约、宽松 settings 持久化与解析纯函数（来源：Decisions D1、D2、D3、D4）

- 验收标准：
  - `src/protocol/types.ts` 导出：`AuxiliaryModelTarget = string | { provider: string; model: string }`、`AuxiliarySettings { model?: AuxiliaryModelTarget; reasoningEffort?: string; title?: AuxiliaryModelTarget; timeline?: AuxiliaryModelTarget; translation?: AuxiliaryModelTarget; autoReview?: AuxiliaryModelTarget }`；`DshCliSettings` 增加 `auxiliary?: AuxiliarySettings`。
  - `settings-store.ts` 的 `parseSettingsDocument` 与 `saveUserSettings` 严格按 D3 宽松契约处理 `auxiliary`：非 plain object 忽略整个字段；模型子字段中非空字符串保留 trim 值、`{provider, model}` 合法对象保留两字段、空字符串 `""` 忽略、其它畸形值忽略；`reasoningEffort` 非空字符串保留；未知 `auxiliary` 子键原样保留；`auxiliary` 任何情况下都不抛 `SettingsStoreError`；`saveUserSettings` 在 `auxiliary` 无自有键时不写入该键并保留其它未知顶层键与 `providers`/`defaults`。
  - 新建 `src/cli/auxiliary-config.ts`（纯函数、零文件 I/O、零 `@deepseek-ai/*` 依赖），导出：
    - `AUXILIARY_ENV_KEYS`（常量映射：`shared` → `'DSH_CLI_AUXILIARY_MODEL'`，`title` → `'DSH_CLI_AUXILIARY_TITLE_MODEL'`，`timeline` → `'DSH_CLI_AUXILIARY_TIMELINE_MODEL'`，`translation` → `'DSH_CLI_AUXILIARY_TRANSLATION_MODEL'`，`autoReview` → `'DSH_CLI_AUXILIARY_AUTO_REVIEW_MODEL'`）；`type AuxiliaryTaskKey = 'title' | 'timeline' | 'translation' | 'autoReview'`；`type ResolvedAuxiliaryValue = { kind: 'primary' } | { kind: 'auxiliary' } | { kind: 'auto' } | { kind: 'model'; provider?: string; model: string }`。
    - `parseAuxiliaryTarget(raw: unknown, scope: 'shared' | 'task'): { value: ResolvedAuxiliaryValue } | { error: string }`：
      - `'primary'` → `{ kind: 'primary' }`（两域合法）；`'auxiliary'` → `{ kind: 'auxiliary' }`（仅 `task` 域合法，`shared` 域返回 error）；`'auto'` → `{ kind: 'auto' }`（仅 `shared` 域合法，`task` 域返回 error）。
      - 无 `/` 的字符串（非保留字且 trim 非空）→ `{ kind: 'model', model: 字符串 }`（provider undefined）；`'/model-id'`（单个前导 `/` 后接非空 model）→ 同上 `{ kind: 'model', model }`；`'provider/model-id'`（第一个 `/` 前后 trim 均非空，model 可含后续 `/`）→ `{ kind: 'model', provider, model }`；`'/'`、`'provider/'`、空串、`'/model'`（注意：`'/model'` 属于 provider 空 + model `'model'`，按 D2 规则 2 是合法的 `'/model-id'` 形态，返回 provider undefined、model `'model'`）等边界严格按此规则：`'/'` 本身（trim 后只有一个 `/`）返回 error。
      - `{provider, model}` 对象且两者 trim 后非空 → `{ kind: 'model', provider, model }`；其余返回 `{ error }`。
    - `resolveAuxiliaryValues(input: { settings?: AuxiliarySettings; env?: Record<string, string | undefined> }): { shared: { value: ResolvedAuxiliaryValue; fromEnv: boolean; warnings: string[] }; sharedExplicit: boolean; taskExplicit: Record<AuxiliaryTaskKey, boolean>; tasks: Record<AuxiliaryTaskKey, { value: ResolvedAuxiliaryValue; source: 'env' | 'settings' | 'shared' | 'default'; warnings: string[] }>; reasoningEffort?: string }`：
      - env 变量 trim 后非空才算提供（空字符串/纯空白视为未设置）。`sharedExplicit` = 共享 env 提供值或 `settings.model !== undefined`；`taskExplicit[k]` = 对应任务 env 提供值或 `settings[k] !== undefined`（settings 中字段为 undefined 时算 false）。
      - 共享求值：env 值若合法则采用（`fromEnv: true`）；env 非法则 warnings 记录原因并尝试 `settings.model`；settings.model 合法则采用，非法或缺失则回退 `{ kind: 'primary' }`（settings 非空字符串非法时也记 warning）。若 env 与 settings 均未提供则 value 为 `{ kind: 'primary' }` 且 `fromEnv: false`。
      - 任务求值：先算有效共享结果 `sharedEffective`；任务 env 合法则用之（`source: 'env'`），env 非法则 warnings 记录原因、若有合法 `settings[k]` 则用（`source: 'settings'`），否则继承 `sharedEffective`（`source: sharedExplicit ? 'shared' : 'default'`）；任务 env 未提供时若有合法 `settings[k]` 用之（`source: 'settings'`），若 `settings[k]` 为非空非法字符串则 warning 并继承 `sharedEffective`，否则直接继承 `sharedEffective`。
      - `reasoningEffort` 仅当 `settings.reasoningEffort` 为 trim 后非空字符串时返回该值，否则 `undefined`（其具体模型支持性校验在 M2 第二阶段完成）。
- 可动文件范围：`src/protocol/types.ts`, `src/cli/auxiliary-config.ts`, `src/cli/settings-store.ts`, `tests/cli/auxiliary-config.test.ts`, `tests/cli/settings-auxiliary.test.ts`
- 依赖：无
- 固有风险：把 `'/'` 或空字符串解析成合法 model；settings 宽松读入时把非法对象抛成 `SettingsStoreError`；`taskExplicit`/`sharedExplicit` 标志不准导致 M2 无法判定 `autoReview` 省略。
- [ ] 先写两个新测试文件覆盖全部分支与「项目级文件含畸形 auxiliary 时 parseSettingsDocument 不抛错」（红；`parseCliArgs` 集成断言在 M3 `tests/cli/args.test.ts` 补充）
- [ ] 实现类型、`settings-store` 宽松读写与 `auxiliary-config.ts` 纯函数（绿）
- [ ] 运行 `mise run check`（基线）

### Task-2

`dsc setting default` 面板 `Auxiliary Model` 菜单并同步接线持久化（来源：Decisions D8）

- 验收标准：
  - `SettingAppContext` 新增两个必填回调 `onSaveAuxiliary: (patch: Partial<AuxiliarySettings>) => DshCliSettings` 与 `onResetAuxiliaryModel: () => DshCliSettings`；`src/index.ts` 的 `runSettingMode` 在本 Milestone 内同步实现并注入这两个回调（基于 `loadUserSettings`/`saveUserSettings`，合并 patch 到现有 `auxiliary` 保留其它子字段、reset 只删 `model` 键、空对象时清理 `auxiliary` 键，直接持久化到 `settings.json` 不受 `ephemeral` 影响），所有构造 `DshSettingApp` 的测试同步传入 mock 回调使 `mise run check` 编译通过。
  - `default-list` 菜单在 `Agent Mode` 后增加 `{ value: 'auxiliary', label: 'Auxiliary Model', description }`；点击进入新视图 `auxiliary-model`（加入 `SettingView` 类型与 switch 分支），仅含：Reset to default（调用 `onResetAuxiliaryModel`）、Follow main model (primary)（`onSaveAuxiliary({ model: 'primary' })`）、Auto (DSH auxiliary default)（`onSaveAuxiliary({ model: 'auto' })`）、以及按 `default-model` 相同循环平铺的 `this.providers` 模型（选中后 `onSaveAuxiliary({ model: `${p.id}/${m.id}` })`）。
  - 菜单中不出现 title/timeline/translation/autoReview 子项；选择后更新 `this.settings` 为回调返回的最新对象并给出成功提示。
- 可动文件范围：`src/tui/setting-app.ts`, `src/index.ts`, `tests/tui/setting-app.test.ts`
- 依赖：Task-1
- 固有风险：直接修改 `auxiliary.model` 时丢弃 `title` 等其它子字段；`src/index.ts` 新增必填回调漏传导致 typecheck 失败。
- [ ] 先扩展 `tests/tui/setting-app.test.ts`（含验证保留其它子字段、无子任务菜单项、回调被正确调用）（红）
- [ ] 实现菜单视图与 `src/index.ts` 回调接线（绿）
- [ ] 运行 `mise run check`（基线）
- [ ] 原子提交 `feat(cli): add auxiliary model settings schema and setting menu`

> [!IMPORTANT]
> Milestone-1 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。


## Milestone-2

行映射、手写 patch 只读保护、纯内存 Bridge RPC 与真实 0.4 零写盘验证

- 验证主题：辅助配置可映射为合法的自包含 DSH 行配置并通过目录/effort 校验；用户手写 patch 未显式覆盖时不被压掉；Bridge `runtime.applyAuxiliary` 在真实 0.4 进程中按嵌套 entry 定位成功、立即改变内存辅助模型配置且对所有配置文件零写盘。
- 核验基线：`mise run check` 退出码 0；`DSH_CLI_DSH_BIN=/tmp/dsh-0.4.0-npm/node_modules/.bin/dsh mise run check:integration` 退出码 0，且 smoke 含 `runtime.applyAuxiliary` 在真实 0.4 下 `applied` 成功、`missing` 为空、**后续标题生成请求真实发往目标新模型（mock server 收到 `model` 为该空闲模型的标题请求）** 及配置文件字节不变的断言。
- 依赖：Milestone-1
- 可动文件范围：`src/protocol/types.ts`, `src/protocol/socket-engine.ts`, `src/protocol/mock-engine.ts`, `src/bridge/dsh-types.ts`, `src/bridge/index.ts`, `src/bridge/auxiliary-adapter.ts`, `src/cli/auxiliary-config.ts`, `src/cli/auxiliary-patch-file.ts`, `src/cli/patch-builder.ts`, `tests/protocol/socket-engine.test.ts`, `tests/bridge/auxiliary-adapter.test.ts`, `tests/cli/auxiliary-patch.test.ts`, `tests/cli/patch-builder.test.ts`, `tests/smoke/bridge-smoke.test.ts`
- 来源：Decisions D5、D6、D7、Constraints、Testing Decisions

### Task-1

Bridge `runtime.applyAuxiliary` 纯内存 RPC、协议封装与真实 0.4 smoke 验证（来源：Decisions D5、Constraints）

- 验收标准：
  - `src/protocol/types.ts`：`AuxiliaryRowConfig = { model: 'primary' | 'auxiliary' | 'automatic' | { provider: string; model: string }; reasoningEffort?: string }`；`RuntimeApplyAuxiliaryParams = { rows: Array<{ id: string; config: AuxiliaryRowConfig }> }`；`RuntimeApplyAuxiliaryResult = { applied: string[]; missing: string[]; appliedConfigs?: Record<string, AuxiliaryRowConfig>; effectiveModels?: Record<string, unknown> }`（其中 `effectiveModels` 由 adapter 在应用后读取各目标 entry `entry.fiber.effectiveConfig` 中 `model` 字段若具有 `.get()` 则取快照返回，供测试核对内存配置状态；业务正确性以请求级断言为准）；`BRIDGE_METHODS` 增加 `'runtime.applyAuxiliary'`，`BridgeMethodMap` 注册，`ClientEngine` 增加 `applyAuxiliary(params)`。
  - `src/protocol/socket-engine.ts` 实现 `applyAuxiliary` 客户端调用；`src/protocol/mock-engine.ts` 实现返回 `{ applied: rows.map(r => r.id), missing: [], appliedConfigs: Object.fromEntries(rows.map(r => [r.id, r.config])) }`；扩展 `tests/protocol/socket-engine.test.ts`。
  - `src/bridge/dsh-types.ts` 补充 `DshLoaderLike`（含 `entries(): Iterable<DshLoaderEntry>`）与 `DshLoaderEntry`（含 `options: { id?: string; name?: string; config?: unknown }`、`disabled?: boolean`、`fiber?: { uid?: number | null; rawConfig: unknown; effectiveConfig: unknown; resolveConfig(raw: unknown): unknown }`）结构化类型，通过 `ctx.get('loader')` 安全获取（若 `DshContext` 已有 loader 类型定义则复用对齐）。
  - 新建 `src/bridge/auxiliary-adapter.ts` 实现 `applyAuxiliaryRows(ctx: DshContext, params: RuntimeApplyAuxiliaryParams): Promise<RuntimeApplyAuxiliaryResult>`，严格按 D5 契约：
    - 白名单与期望插件名映射（写死常量）：`auxiliary-model` → `'@deepseek-ai/dsh-auxiliary-model'`，四个 `auxiliary-model-*` slot 行 → `'@deepseek-ai/dsh-auxiliary-model/slot'`。非白名单或 `config.model` 对目标行 schema 明显非法（如给共享行传 `'primary'`/`'auxiliary'`，给 slot 行传 `'automatic'`）的行**直接放入 `missing`** 不调用 entry。
    - 遍历 `loader.entries()` 收集 entry（若 loader 无 `entries` 方法则尝试展开 `loader.root` 树或返回 missing），按 `entry.options?.id` 且 `entry.options?.name` 匹配上述白名单插件名（防止其它同名行误伤）；**严禁调用 `loader.resolve(裸id)`**。
    - 对匹配到的每个 entry 按 D5 五步执行（检查 `disabled`/`fiber`/`uid` → 合并 `rawConfig` 得 `mergedRawConfig` → `entry.fiber.resolveConfig(mergedRawConfig)` 得 `candidate` → 用本地基于 `Symbol.for('cosmokit.volatile.write')` 的 `collectVolatileRefs` 配对 old/candidate 的 volatile 引用并要求路径集合一致 → 先确认无异常再逐个用 Symbol 写入新快照值并设 `entry.fiber.rawConfig = mergedRawConfig`）。**严禁 import `@deepseek-ai/cosmokit`、严禁 `createRequire` 解析任何包、严禁调用 `entry.update`/`loader.update`/`ctx.settings.update`/`ctx.configEditor.edit`**。
    - 成功的行加入 `applied` 和 `appliedConfigs`；未找到/禁用/无 fiber/校验失败/路径集合不一致的行加入 `missing`，单 entry 异常用 try/catch 隔离不影响其它行。
  - `src/bridge/index.ts` 注册 `case 'runtime.applyAuxiliary'`。
  - `tests/bridge/auxiliary-adapter.test.ts`：使用模拟嵌套结构的 fake loader（`entries()` 返回所有节点，`resolve(裸id)` 抛错且设陷阱断言不被调用），并给 entry 设置 `update`/`settings.update`/`configEditor.edit` 抛错陷阱；验证正常命中嵌套 entry 并更新内存 volatile（用本地实现的 mock volatile ref 验证 `get()` 变化）、`appliedConfigs` 正确、各类失败行进入 `missing` 且零写盘 API 调用。
  - **M2 真实 0.4 防假绿集成断言（`tests/smoke/bridge-smoke.test.ts`）**：
    - 在 smoke 测试开头（`launchFixture` 后或 `initRuntime` 后）记录临时 `DSH_HOME` 下 `cordis.patch.yml`、`profiles/<实际 profile 目录名>/cordis.yml` 与 `profiles/<name>/cordis.patch.yml` 的字节内容（存在的文件记录 Buffer，不存在的记录标记；smoke profile 目录名从 fixture 现有变量获取）。
    - 调用 `engine.applyAuxiliary({ rows: [{ id: 'auxiliary-model-session-title', config: { model: { provider: 'smoke-a', model: 'model-plain' } } }] })`（若 smoke fixture 无 `model-plain` 则选 fixture 中确实存在且非默认的模型 id，例如 fixture 中已定义的 `model-low` 之外的可用模型，实施时先核对 fixture 模型列表），断言结果 `applied` 含 `auxiliary-model-session-title` 且 `missing` 为空。
    - **真实请求级生效断言（必须实现，作为 M2 核心防假绿证据）**：在 smoke 中选定一个当前用例未用作主对话模型路由的模型 id（strict 已核实 `tests/smoke/bridge-smoke.test.ts` 的 loopback mock server 已按请求记录 `model: body.model`，且 `model-plain` 未被其它用例作为主路由；实施时先 grep 确认选用 `model-plain` 或其他空闲模型），先记录当前 fixture 会话/列表以便新建一个干净会话（复用 smoke 现有的 `createSession`/`engine.createSession` 方式，避免污染主会话首轮计数），调用 `engine.applyAuxiliary({ rows: [{ id: 'auxiliary-model-session-title', config: { model: { provider: '<该模型所属 smoke provider>', model: '<该空闲模型id>' } } }] })`，断言 `applied` 包含该行、`missing` 为空且 `effectiveModels`（内存快照）与目标一致；随后对该新会话发送首条消息并等待 `turn.finished`，轮询等待 mock server 的 `requests` 列表中出现一次 `body.model === '<该空闲模型id>'` 的**标题生成请求**（strict 提示：标题请求上下文是生成的标题 prompt，与主对话请求内容不同；实施时可先用当前未 apply 时对照跑一次确认标题请求在 mock server 上携带的 model/可区分特征，如 title provider 请求的特征或不含主对话标记文本，确认 loopback server 中标题请求的 `purpose`/messages 特征后精确断言有一条发往该目标模型且属于标题生成的请求）。断言完成后恢复为**调用前记录的该 entry 先前原始配置**（调用 `applyAuxiliary` 前先读取或记录初始值——由于初始 patch 写的是 `primary` 或用户值，恢复为调用 `applyAuxiliary` 之前 entry 的生效配置；可在 adapter 首次读取时或测试先调用恢复为初始 patch 的值 `{ model: 'primary' }` 同时确保无脏残留，并在测试结束前恢复成启动时的初始值）。同时验证 schema 非法行（如对 slot 行传 `config.model = 'automatic'` 字符串）返回在 `missing` 且不影响运行配置。
    - 断言调用前后所有已记录配置文件字节完全一致，未记录的不存在的配置文件仍未被创建（如 Include 写盘创建了新的 `cordis.yml` 也能被发现——**同时断言 profile 目录下 `cordis.yml` 不存在或字节未变**，确保 Include `commit` 未被触发）。
- 可动文件范围：`src/protocol/types.ts`, `src/protocol/socket-engine.ts`, `src/protocol/mock-engine.ts`, `src/bridge/dsh-types.ts`, `src/bridge/index.ts`, `src/bridge/auxiliary-adapter.ts`, `tests/protocol/socket-engine.test.ts`, `tests/bridge/auxiliary-adapter.test.ts`, `tests/smoke/bridge-smoke.test.ts`
- 依赖：无
- 固有风险：误用 `loader.resolve(裸id)`；误调 `entry.update` 触发 Include 写 `cordis.yml`；`rawConfig` 与 `effectiveConfig` 中的 volatile 路径不一致；cosmokit Symbol 误写非 volatile 对象。
- [ ] 先写 `auxiliary-adapter.test.ts`（嵌套 entry + 写盘陷阱 + `resolve` 陷阱）与 socket 测试（红）
- [ ] 实现协议类型、客户端封装、纯内存 adapter 与路由（绿）
- [ ] 在 `tests/smoke/bridge-smoke.test.ts` 加入真实 0.4 生效与配置文件零字节变化断言，运行 `DSH_CLI_DSH_BIN=/tmp/dsh-0.4.0-npm/node_modules/.bin/dsh mise run check:integration` 验证通过（绿 + 真实基线）
- [ ] 运行 `mise run check`（基线）

### Task-2

初始行映射、目录/effort 校验、用户手写 patch 扫描与 `patch-builder`（来源：Decisions D5、D6、D7）

- 验收标准：
  - 在 `src/cli/auxiliary-config.ts`（保持零文件 I/O）新增导出纯函数：
    - `planAuxiliaryRows(input: { settings?: AuxiliarySettings; env?: Record<string, string | undefined>; userPatchRowIds: ReadonlySet<string> }): Array<{ id: string; config: AuxiliaryRowConfig }>` —— 生成**第一阶段初始行**：仅生成需要由 dsc 保护的默认行及 `primary` 占位（绝不写未校验的 `{provider, model}`）：
      - 对 `title`：若用户显式配置了 title 或共享 `model`（`taskExplicit.title || sharedExplicit`）或 `userPatchRowIds` 不含 `auxiliary-model-session-title` → 输出 `{ id: 'auxiliary-model-session-title', config: { model: 'primary' } }`（若用户手写含该行且无显式配置则不输出）。
      - 对 `timeline`、`translation`、`autoReview`：仅当 `taskExplicit[k] || sharedExplicit` 为真时考虑输出；若 `taskExplicit[k]` 为 false 且 `userPatchRowIds` 含该行则跳过不输出，否则输出 `model: 'primary'` 初始占位行（与最终行对同一条件判断保持完全一致的 skip 规则）。
      - 初始行绝不输出 `auxiliary-model` 共享行，绝不写 `'auxiliary'`/`'automatic'`/`{provider, model}` 到任务行（第二阶段差异比较会统一更新）。
    - `resolveFinalAuxiliaryRows(input: { settings?: AuxiliarySettings; env?: Record<string, string | undefined>; initialRows: ReadonlyArray<{ id: string; config: AuxiliaryRowConfig }>; userPatchRowIds: ReadonlySet<string>; catalogProviders: ReadonlyArray<{ id: string; models: ReadonlyArray<{ id: string; reasoning?: { efforts?: Array<{ id: string }> } }> }>; primaryProvider?: string }): { rows: Array<{ id: string; config: AuxiliaryRowConfig }>; warnings: string[] }` —— 生成**第二阶段最终全量行**（调用方负责与 `initialRows` 做 diff）：
      - 先调 `resolveAuxiliaryValues` 得共享与任务值，收集其解析警告（去掉内部英文/技术前缀转为清晰中文警告，或保留原文——统一输出中文可读警告文本）。
      - **共享最终值求值（含目录校验）**：
        - `shared.value` 为 `{ kind: 'model', provider?: string, model }`：先用 `provider ?? primaryProvider` 补全 provider（若 provider 仍缺失则判无效）；在 `catalogProviders` 中检查存在 `id === provider` 且 `models.some(m => m.id === model)`，存在则视为有效固定模型 `sharedFixed = { provider, model }`；不存在则判共享无效，追加警告（包含原 model 字符串与「已回退为主模型 (primary)」字样），令 `sharedFixed = undefined`（回退 primary）。注意：若输入来自 `settings.model` 或 env 的无效字符串已在解析阶段给过 warning，这里只对「语法合法但目录找不到」补 warning，避免重复告警（可接受各一条或合并去重）。
        - `shared.value` 为 `{ kind: 'auto' }`：`sharedAuto = true`；其余（`primary` 或回退）`sharedAuto = false`。
      - 任务值为 `{ kind: 'auxiliary' }`（用户显式写了 `'auxiliary'`）但共享未显式设置或为回退 `'primary'` 时：最终回退写 `'primary'` 并向 `warnings` 追加一条「任务指定跟随共享辅助模型，但共享辅助模型未指定可用模型，已回退主模型 (primary)」的警告。
      - **逐任务生成最终 `config.model`**（遵守用户手写 patch 保护：某任务行若 dsc 未显式驱动（自身无 `taskExplicit[k]` 且 `sharedExplicit` 为 false）且 `userPatchRowIds` 含该行，则不为该行产出最终配置——既不放进初始也不放进最终 rows）：
        - 若 `taskExplicit[k]` 为 true（用户显式配置了该任务）：
          - 任务值为固定 `{provider, model}` → 同样补全 provider 并做目录校验：有效则 `model` 写 `{provider, model}`；无效则 warning 并回退 `'primary'`（**不**回退去继承共享，因为用户明确回退语义中无效模型 id 要求回主模型——任务级 env 无效回退到 settings 自身/共享已在 `resolveAuxiliaryValues` 阶段做过一层；这里仅对通过语法检查但目录找不到的最终 `{provider, model}` 回退 `'primary'`，规则与 D4 用户要求「如果配置的 id 找不到，提示该设置无效，已回到主模型 (primary)」严格一致）。
          - 任务值为 `'primary'` → `'primary'`。
          - 任务值为 `'auxiliary'` → 若 `sharedFixed` 有效则写 `sharedFixed`（自包含）；若 `sharedAuto` 为 true 则写 `'auxiliary'`（并在共享行写 `automatic`）；否则写 `'primary'`。
        - 若 `taskExplicit[k]` 为 false（继承共享）：
          - 若 `sharedFixed` 有效 → 写 `{ provider, model }`（自包含展开）；若 `sharedAuto` 为 true → 写 `'auxiliary'` 并标记需要共享 `'automatic'` 行；若共享为 `'primary'`/回退：
            - `title` → 写 `'primary'`（只要 `auxiliary-model-session-title` 未被手写保护就输出；手写保护已在上面统一跳过）；
            - `timeline`/`translation`/`autoReview` → 若任务在 `initialRows` 中已有占位行则写 `'primary'`（保持初始占位显式为 `primary`），若不在 `initialRows` 中则不输出（遵循 `autoReview` 未配置不写规则）。
      - **共享 `'automatic'` 行**：只要任一任务最终行 `config.model === 'auxiliary'`，就在返回 `rows` 中同时包含 `{ id: 'auxiliary-model', config: { model: 'automatic', ...(effortOk ? { reasoningEffort } : {}) } }`；否则返回的 `rows` **绝不包含** `auxiliary-model` 共享行（若调用方 diff 发现 initial 也没有共享行则完全不碰共享行）。
      - **`reasoningEffort` 附加规则**：当 `resolved.reasoningEffort` 非空时，对每个最终 `config.model` 为具体 `{provider, model}` 的任务行查 `catalogProviders` 中该模型的 `models[].reasoning?.efforts`：若该列表存在且包含 `{ id: reasoningEffort }` 则写入 `config.reasoningEffort`；否则不写入并向 `warnings` 追加一条「reasoningEffort 不被该模型支持，已忽略」的警告（注意同一 effort 不支持时每个受影响行警告一次或合并去重均可，测试固定行为）。`model` 为 `'primary'` 或 `'auxiliary'` 的任务行不写 `reasoningEffort`；共享 `'automatic'` 行可带 `reasoningEffort`（不做单模型校验，走上游容错）。
  - `src/cli/auxiliary-patch-file.ts` 导出 `collectUserConfiguredAuxiliaryRowIds(dshHome: string): Set<string>` 按 D7 实现只读扫描（只读 `${dshHome}/cordis.patch.yml` 与 `${dshHome}/profiles/dsh-cli/cordis.patch.yml`）。
  - `src/cli/patch-builder.ts`：`BuildRuntimePatchOptions` 的 `config` 读取扩展字段 `auxiliaryInitialRows`（在 `src/protocol/types.ts` 的 `LaunchConfig` 中增加可选 `auxiliaryInitialRows?: Array<{ id: string; config: AuxiliaryRowConfig }>`），移除写死数组字面量中的固定 `auxiliary-model-session-title` 行，改为：若 `config.auxiliaryInitialRows` 存在则用其按 id 去重后的行推入 `patchDocument` 顶层，若 `undefined`（未传）则回退写默认 `{ id: 'auxiliary-model-session-title', config: { model: 'primary' } }` 以兼容旧单测；绝不放入 `inserts`，绝无重复 id。
  - `tests/cli/auxiliary-patch.test.ts` 与 `tests/cli/patch-builder.test.ts` 覆盖上述全部分支（含「初始行全为 primary 占位或省略，绝不残留未校验 provider/model」与「目录不存在模型回退 primary 且中文警告含回退说明」以及 `efforts` 不支持时不写 effort）。
- 可动文件范围：`src/cli/auxiliary-config.ts`, `src/cli/auxiliary-patch-file.ts`, `src/cli/patch-builder.ts`, `src/protocol/types.ts`, `tests/cli/auxiliary-patch.test.ts`, `tests/cli/patch-builder.test.ts`
- 依赖：Task-1
- 固有风险：`taskExplicit` 与 `userPatchRowIds` 组合条件遗漏导致压掉手写 patch；把 `'primary'` 写进共享行；diff 逻辑不一致导致默认启动多调 RPC。
- [ ] 先扩展 `tests/cli/auxiliary-patch.test.ts` 与 `tests/cli/patch-builder.test.ts`（红）
- [ ] 实现纯映射/校验函数、`auxiliary-patch-file.ts` 与 `patch-builder` 改造（绿）
- [ ] 运行 `mise run check` 与指定 0.4 的 `mise run check:integration`（基线）
- [ ] 原子提交 `feat(bridge,cli): map auxiliary model rows and apply in-memory config`

> [!IMPORTANT]
> Milestone-2 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。

## Milestone-3

主对话两阶段接线、回退警告展示、临时 patch 同步与文档收口

- 验证主题：主对话启动时 env 与 `settings.json` 的辅助配置经真实模型目录校验与主会话 provider 补全后作用于运行中的 0.4 DSH；无效配置给出用户可见回退提示且不留脏路由；私有临时 `runtime.patch.json` 同步为最终生效行以防重挂载回退；文档与 `Unreleased` 合规，`version` 保持 `0.1.4`。
- 核验基线：`mise run check` 退出码 0；`DSH_CLI_DSH_BIN=/tmp/dsh-0.4.0-npm/node_modules/.bin/dsh mise run check:integration` 退出码 0；`node bin/dsc.js --version` 输出 `0.1.4`。
- 依赖：Milestone-2
- 可动文件范围：`src/cli/args.ts`, `src/cli/patch-builder.ts`, `src/cli/auxiliary-config.ts`, `src/cli/auxiliary-patch-file.ts`, `src/bridge/auxiliary-adapter.ts`, `src/index.ts`, `src/tui/app.ts`, `src/protocol/types.ts`, `tests/cli/args.test.ts`, `tests/cli/patch-builder.test.ts`, `tests/cli/auxiliary-patch.test.ts`, `tests/cli/auxiliary-config.test.ts`, `tests/bridge/auxiliary-adapter.test.ts`, `tests/smoke/bridge-smoke.test.ts`, `tests/e2e/dsh-cli-e2e.test.ts`, `documents/cli-reference.md`, `skills/dsc-manual/SKILL.md`, `CHANGELOG.md`
- 来源：Decisions D4、D5、D8、D9、Testing Decisions

### Task-1

`parseCliArgs` 读取辅助 env 与初始行（来源：Decisions D4、D5）

- 验收标准：
  - `LaunchConfig` 增加可选字段 `auxiliaryEnv?: Record<string, string>`（保存 5 个 `DSH_CLI_AUXILIARY_*` 变量 trim 后非空的键值，键用原环境变量全名，如 `{ DSH_CLI_AUXILIARY_MODEL: 'deepseek-flash' }`）和 `auxiliaryInitialRows?: Array<{ id: string; config: AuxiliaryRowConfig }>`（`auxiliary-config.ts` 的 M2 `planAuxiliaryRows` 输入 env 需兼容该键名，在 M3 可将 `auxiliary-config.ts` 的 env 参数统一为按环境变量全名索引的 `Record<string, string | undefined>` 并同步调整 M2 测试，因 `auxiliary-config.ts` 已在本 Milestone 可动范围内）。
  - `src/cli/args.ts` 主对话分支：提取 5 个 env（trim 后非空才记录到 `auxiliaryEnv`），读取 `loadedUser.settings.auxiliary` 存为 `auxiliarySettings?: AuxiliarySettings` 一并放入 `LaunchConfig`；调用 `planAuxiliaryRows`（需先只读读取用户手写 patch id 集合 `collectUserConfiguredAuxiliaryRowIds(dshHome)`）算出 `auxiliaryInitialRows` 放入 `LaunchConfig`。这些新字段**绝不**加入 `hasCliOverride`/`hasEnvOverride`，`ephemeral`、`routeSource`、`useEphemeralCredentials` 保持不变。子命令分支返回的 `LaunchConfig` 不设置 `auxiliaryEnv`/`auxiliaryInitialRows`（或设为 `undefined`）。扩展 `tests/cli/args.test.ts` 断言上述行为。
- 可动文件范围：`src/cli/args.ts`, `src/cli/auxiliary-config.ts`, `src/protocol/types.ts`, `tests/cli/args.test.ts`
- 依赖：无
- 固有风险：误把新 env 放进 `hasEnvOverride`；子命令误带辅助覆盖行改变登录/设置行为。
- [ ] 先扩展 `tests/cli/args.test.ts`（红）
- [ ] 实现 `LaunchConfig` 字段与 `parseCliArgs` 主对话提取（绿）
- [ ] 运行 `mise run check`（基线）

### Task-2

`runCli` 启动二次解析应用、临时 patch 同步与 TUI 警告展示（来源：Decisions D4、D5）

- 验收标准：
  - 纯编排 helper（放在 `src/cli/auxiliary-config.ts` 导出并在 `tests/cli/auxiliary-patch.test.ts` 或新建断言中覆盖）：
    - `diffAuxiliaryRows(initialRows, finalRows)`：按行 id 比较 `JSON.stringify(config)`，返回 `finalRows` 中与 `initialRows` 对应行不同（或 `initialRows` 中不存在）的行列表（保持确定性顺序）。
    - `mergeAuxiliaryRowsIntoPatchDocument(doc: unknown[], finalAppliedRows: Array<{ id: string; config: AuxiliaryRowConfig }>, managedIds: ReadonlySet<string>): unknown[]`：返回一个新数组（不修改入参引用内容），将 `doc` 顶层中 id 属于 5 个辅助白名单（`managedIds`）的行先移除（只移除顶层 `{ id }` 项，**绝不触碰 `{ insert: [...] }` 或任何非辅助行**），再按 `finalAppliedRows` 顺序追加到顶层末尾；同时提供导出常量 `AUXILIARY_MANAGED_ROW_IDS` 供判断哪些辅助行已被 dsc 管理。
  - 在 `src/index.ts` 的 `runCli` 主对话流程中：
    1. 启动 `activeBackend` 时使用带 `auxiliaryInitialRows` 的 config（由于 `parseCliArgs` 已写入 `config.auxiliaryInitialRows`，`DshSupervisor` 原样把 `config` 传给 `buildRuntimePatch` 即生效，无需改 `supervisor.ts`）。
    2. 在 `initializeSession(activeBackend, sessionConfig)` 返回 `initialSession` 之后、`new DshTuiApp(...)` 之前：取 `primaryProvider = initialSession.status.provider`；调用 `collectUserConfiguredAuxiliaryRowIds(activeConfig.dshHome)`（只读临时检查，若后端已启动也未改文件）与 `resolveFinalAuxiliaryRows({ settings: activeConfig.auxiliarySettings, env: activeConfig.auxiliaryEnv, initialRows: activeConfig.auxiliaryInitialRows ?? [], userPatchRowIds, catalogProviders: activeBackend.initResult.providers, primaryProvider })` 得 `{ rows: finalRows, warnings }`。
       - 计算 `diffRows = diffAuxiliaryRows(activeConfig.auxiliaryInitialRows ?? [], finalRows)`；若 `diffRows.length > 0`，调用 `const res = await activeBackend.engine.applyAuxiliary({ rows: diffRows }).catch(() => ({ applied: [], missing: diffRows.map(r => r.id) }))`。若调用抛错或返回 `missing` 非空：把这些失败行从「实际生效行集合」中剔除，并向 `warnings` 追加一条「部分辅助模型配置未能在当前运行环境生效，已保留原有设置」的警告。
       - 追踪实际生效的最终行列表 `effectiveAppliedRows`：初始行中未被本次 diff 替换的行 + 本次 RPC `res.applied` 中成功的行对应最终配置。
       - 同步重写私有临时 `runtime.patch.json` 防重挂载回退：只读核对 `activeBackend`（`RunningBackend`）是否暴露 `runDir`（若字段名不同按 `src/cli/supervisor.ts` 实际字段，已核实 `runDir`）；若存在 `runDir`，读取 `path.join(runDir, 'runtime.patch.json')`（JSON.parse），用 `mergeAuxiliaryRowsIntoPatchDocument` 更新其中由 dsc 管理的辅助行（`managedIds` 取「初始行中出现过的 id ∪ 本次 finalRows 中出现的 id」，注意若某行因用户手写 patch 从一开始未由 dsc 管理则不在 `managedIds` 中、不会被误删），以 `0600` 原子写回（写临时文件再 rename）。重写失败仅追加一条内部调试/警告，不影响主对话启动。
       - `warnings` 传给 `new DshTuiApp(activeBackend.engine, activeBackend.initResult, initialSession, { ..., startupNotices: warnings })`（非空时）。
    3. `src/tui/app.ts` 的 `DshTuiAppOptions` 增加可选 `startupNotices?: readonly string[]`；在 `DshTuiApp` 初始化 `this.transcript` 后遍历该数组调用 `this.transcript.appendNotice(text)` 并 `scheduleRender()`（用现有已核实的 `appendNotice` 方法）。不在进入 TUI 前向 stderr 写警告（避免 AltScreen 污染）。
- 可动文件范围：`src/cli/auxiliary-config.ts`, `src/index.ts`, `src/tui/app.ts`, `src/protocol/types.ts`, `tests/cli/auxiliary-patch.test.ts`
- 依赖：Task-1
- 固有风险：onboarding 分支重启后端后 `activeConfig` 重新 `parseCliArgs` 导致初始行重复计算——由于重跑 `parseCliArgs` 会重新算出相同 `auxiliaryInitialRows`，无碍；`primaryProvider` 为空时省略 provider 的 model-id 已在 `resolveFinalAuxiliaryRows` 回退 `primary` 并警告；`mergeAuxiliaryRowsIntoPatchDocument` 误删 `insert` 内行（测试断言保留 `insert` 原样）。
- [ ] 先在 `tests/cli/auxiliary-patch.test.ts` 补 `diffAuxiliaryRows` 与 `mergeAuxiliaryRowsIntoPatchDocument` 单测（红）
- [ ] 实现 `runCli` 主对话接线与 `DshTuiApp` `startupNotices`（绿）
- [ ] 运行 `mise run check`（基线）

### Task-3

端到端验证、文档与 `Unreleased` 收口（来源：Decisions D7、D9、Testing Decisions）

- 验收标准：
  - `tests/e2e/dsh-cli-e2e.test.ts` 增加隔离临时 `DSH_HOME` 的验证用例：
    - 场景 A：设置 `DSH_CLI_AUXILIARY_MODEL` 为 `"nonexistent/model-does-not-exist"`（或不存在的 model id）运行 dsc（复用现有 `runCli` 测试 harness 的 `runCli` 函数或 spawn 方式），断言进程不崩溃、正常完成启动/握手流程或按预期在测试超时内退出（按现有 E2E 非交互用例模式断言 `exitCode` 符合测试驱动关闭的预期而非配置错误退出），并断言输出/ transcript 或启动记录中体现回退到 `primary`（断言必须用能区分「发生了回退警告」的观测量：strict 已核实 E2E harness 有读取 `app.transcript` 文本的先例，固定断言 transcript 文本包含「回退」或 `primary` 相关的辅助模型警告字样，绝不只断言恒为 `primary` 的配置值）。
    - 场景 B：在临时 `$DSH_HOME/cordis.patch.yml` 写入 `- id: auxiliary-model-session-title
  config:
    model:
      provider: smoke-like
      model: custom-title
`（注意隔离的临时 DSH_HOME，绝不用真实 `~/.dsh`），在无 dsc env/settings 辅助配置时验证 `collectUserConfiguredAuxiliaryRowIds` 或 `planAuxiliaryRows` 不输出该行的 `primary` 覆盖（此纯逻辑已由 M2 覆盖，E2E 中重点验证 dsc 启动不会改写该文件字节——断言 E2E 启动前后该临时 home 的 `cordis.patch.yml` 字节完全一致）。
  - `documents/cli-reference.md`：
    - `DSH_CLI_*` 环境变量表新增 5 个 `DSH_CLI_AUXILIARY_*` 行（变量名、作用、取值与优先级），并在下方说明取值语法（`model-id`、`/model-id` 省略 provider 跟随主会话 provider；`provider/model-id` 指定 provider；`primary`/`auxiliary`/`auto` 关键字适用域；`{provider,model}` 对象用于 settings.json）与无效回退规则（提示无效并回主模型 `primary`）。
    - 补充 `settings.json` 的 `auxiliary` 结构示例（含 `reasoningEffort` 与四个任务细粒度字段）与完整优先级链（env > settings 任务 > settings 共享 > 默认 `primary`），以及手写 `cordis.patch.yml` 保护规则。
    - 明确注意事项：这 5 个环境变量**用 shell `export` 传入**，**不要写进 `~/.dsh/.env` 或项目 `.env`**（DSH `loadLayeredEnv` 会拒绝 `.env` 文件中以 `DSH_` 前缀命名的变量，若把 `DSH_CLI_AUXILIARY_*` 写进 `.env` 会被当作 `DSH_` 前缀变量拒绝并中止启动）；env 不触发凭据隔离且不回写 `settings.json`；TUI 设置面板仅提供共享辅助模型入口；共享模型选择 `auto` 时内存合并保留原有 `candidates` 且同步写回私有临时 patch 保持一致；手写 `cordis.patch.yml` 中的 `auxiliary-model` 共享 `reasoningEffort` 对标题与翻译默认不生效（上游标题/翻译默认用最低推理档），主要影响时间线与自动审查等 `inherit` 任务；slot 任务行的 `config` 按 DSH patch 语义整体替换；当用户在 YAML patch 中使用复杂多行 flow 数组或纯锚点间接引用时窄扫描可能不识别，建议用标准 `- id: ...` 写法。
  - `skills/dsc-manual/SKILL.md`：在非 `dsh-compat` 标记区域内补一段简短说明（5–8 行），介绍默认标题跟随主模型、可用 `DSH_CLI_AUXILIARY_MODEL` 或 `settings.json` `auxiliary` 指定辅助/标题模型及无效回退 `primary`，并提醒用 `export` 而非 `.env` 文件。改后 `node scripts/sync-dsh-metadata.mjs --check` 必须通过。
  - `CHANGELOG.md`：将 `## [Unreleased]` 下的 `- 暂无未发布变更。` 替换为（或整理为 `### 新增功能` 下）`- 新增辅助模型配置，支持环境变量临时覆盖。`（确保 `Unreleased` 至少有一条 `- ` 条目、`check-changelog` 通过、每条 ≤50 字中文无 Emoji 无括号插叙）。
  - 确认 `package.json` 未修改（`version` 仍为 `0.1.4`、无新增依赖），未打新 tag。
- 可动文件范围：`tests/e2e/dsh-cli-e2e.test.ts`, `documents/cli-reference.md`, `skills/dsc-manual/SKILL.md`, `CHANGELOG.md`
- 依赖：Task-2
- 固有风险：误改 `sync-dsh-metadata` 标记块；E2E 断言不可稳定观测导致假失败；CHANGELOG 同时残留占位与条目。
- [ ] 编写 E2E 验证用例并更新 `documents/cli-reference.md`、`skills/dsc-manual/SKILL.md` 与 `CHANGELOG.md` `Unreleased`
- [ ] 运行 `node scripts/sync-dsh-metadata.mjs --check`、`mise run check`、`DSH_CLI_DSH_BIN=/tmp/dsh-0.4.0-npm/node_modules/.bin/dsh mise run check:integration` 与 `node bin/dsc.js --version`（全部按核验基线通过）
- [ ] 原子提交 `feat(cli): support auxiliary model env and config overrides`

> [!IMPORTANT]
> Milestone-3 闸门：按上方验证主题与基线核验；同 Wave 内全部 Milestone 通过后解锁下游依赖节点。
