# DSH 上游跟版 SOP

本手册说明 `dsc` 跟进 `@deepseek-ai/dsh` 新版本的固定流程：先发现候选精确版本，再通读相邻版本升级指南，只改 `package.json` 一处元数据，用目标二进制跑真实集成门禁，最后按发版规范归档并发布。

## 0. 前置约束

- 推荐版本与兼容范围只定义在根 `package.json` 的 `dshCompat` 字段，`install.sh`、`supervisor.ts` 在运行时读取，README 与手册技能通过同步脚本生成，不手工改写任何版本字符串。
- 上游 dist-tag `alpha`、`next`、`latest` 只用于发现候选版本；`dsc` 始终钉死一个已验证的精确版本，不跟随浮动 tag。
- 不自动改写用户共享的 `~/.dsh` 凭据与全局 patch；全局切换 `dsh` 版本、推送远端和发布 tag 均须先经 Human 确认。

## 1. 发现候选版本

```bash
mise run dsh:upstream
# 需要机器可读输出时
node scripts/check-dsh-upstream.mjs --json
```

脚本读取 `package.json` 的 `dshCompat.recommended`，查询 npm registry 上 `alpha`、`next`、`latest` 三个 dist-tag 指向的版本，打印对比表格与每个版本对应的升级指南目录链接。网络或查询失败时脚本以非零状态退出，此时不得把结果当作「已是最新」，先检查网络或 registry 后重跑。

从输出中选定一个精确版本，下文记为 `<NEW>`；当前推荐版本记为 `<OLD>`。

## 2. 获取目标版本并通读升级指南

把目标版本安装到临时前缀，不触碰全局环境和用户数据：

```bash
NEW=0.4.0-alpha.2
npm install --prefix "/tmp/dsh-$NEW-npm" "@deepseek-ai/dsh@$NEW"
"/tmp/dsh-$NEW-npm/node_modules/.bin/dsh" --version
```

确认输出等于 `<NEW>`。若 npm 跳过 postinstall 导致二进制无法启动，按标准 npm 安装流程补齐脚本后重试，不要用旧版本二进制代替。

升级指南位于已安装包内：

```bash
GUIDE="/tmp/dsh-$NEW-npm/node_modules/@deepseek-ai/dsh/docs/upgrade-guide"
ls "$GUIDE"
```

阅读规则，注意预发布目录边界：

- 目录名 `v<version>` 描述的是「从该版本升级到下一个版本」所需的迁移，不是「升级到该版本」的说明。
- 从 `<OLD>` 升到 `<NEW>`，必须通读所有满足 `v >= <OLD>` 且 `v < <NEW>` 的目录；跨多个预发布版本时逐个读完中间目录，不能只读首尾两个。
- 预发布目录名带完整后缀，例如 `v0.4.0-alpha.1`，不存在笼统的 `v0.4.0` 目录；`v<NEW>` 目录描述的是 `<NEW>` 之后的变化，不属于本次迁移范围，只可作前瞻参考。
- 每个条目目录包含 `guide.md` 与 `guide.zh.md`，优先读 `guide.zh.md`，重点核对 CLI 参数、`cordis.yml` 与 patch 配置结构、持久化数据格式和事件协议的变化。

## 3. 更新元数据并同步文档

只修改 `package.json` 的 `dshCompat` 一处，即 `recommended`、`min`、`maxExclusive`，然后运行：

```bash
node scripts/sync-dsh-metadata.mjs
```

同步脚本更新 README 中英文的 badge、兼容范围说明、手动安装命令和手册技能中的版本描述。`maxExclusive` 沿用下一次适配批次的边界，并保持 `min <= recommended < maxExclusive`。

## 4. 更新版本分类测试

按新的基线更新 `tests/cli/supervisor.test.ts` 与 `tests/cli/update-and-install.test.ts` 的版本分类用例：

- 新基线版本及其后续 alpha、rc 和正式版均判为兼容。
- 低于 `dshCompat.min` 的旧版本判为过旧。
- 达到或高于 `dshCompat.maxExclusive` 的版本判为过新。
- 安装脚本的备份、帮助输出等与版本元数据相关的断言同步更新。

## 5. 用新二进制跑真实门禁

```bash
mise run check
DSH_CLI_DSH_BIN="/tmp/dsh-$NEW-npm/node_modules/.bin/dsh" mise run check:integration
```

输出顶部的 `dsh under test ... --version` 必须等于 `<NEW>`，且 Bridge smoke、生产 CLI 到 TUI 的 E2E、OAuth E2E 全部通过。门禁失败时按下一节排查行为差异，不要通过跳过用例或回退到旧二进制来变绿。

## 6. 处理行为差异

没有编译错误不代表行为兼容。升级时重点检查以下已知漂移面，并核对新版本升级指南中列出的其他变化：

- 会话标题模型：确认标题请求仍跟随当前会话主模型，不会被上游默认策略切到其他账号或模型。
- 流式重试与 attempt 切换：确认请求失败或输出截断重试后，实时显示不会拼接已废弃 attempt 的残留内容，退出重进后内容一致。
- 推理档位等配置序列化：确认 `off` 等取值写入 patch 后仍被新版本 schema 接受。
- 服务启动与凭据：确认缺少凭据、凭据权限异常时的诊断提示仍然清晰可操作。
- 上游新增默认值与事件：若影响用户可见行为，补充对应测试或在升级指南中明确记录。

## 7. 发版与收口

1. 更新 `CHANGELOG.md`，条目遵守现有格式约束：中文、无 Emoji、无括号插叙、每条不超过 50 字、只写一个用户可观测变化、不写文件名与内部实现。
2. 按发版规范提升 `package.json` 的 `version`，patch 或 minor 由 Agent 决定，major 须先由 Human 确认；把 `[Unreleased]` 条目按现有分组归档到新的 `## v<version> (YYYY-MM-DD)` 小节，并保留 `## [Unreleased]` 占位。
3. 运行 `mise run check`、`pnpm run check:static` 与 `node bin/dsc.js --version`，确认版本号与静态检查通过。
4. 用只包含 `package.json` 与 `CHANGELOG.md` 的原子提交归档发版，并打本地 annotated tag。
5. 推送远端、执行全局 `npm install -g` 切换 `dsh` 版本前，先向 Human 汇报验证结果并获得确认；未确认时禁止推送或改动全局环境。

## 8. 共享存储迁移与隔离试用

DSH 0.4 起首次启动会把 `~/.dsh/storages/workspace.json` 从 v2 原地迁移到 v3，旧版本客户端无法安全回读。本机 Desktop、官方 Web 与 `dsc` 共享同一 `DSH_HOME` 时，遵循以下规则：

- 切换全局 `dsh` 版本前，`install.sh` 会把 `storages/workspace.json` 与存在时的 `schedule.json` 只读复制到 `storages/.compat-backup/<时间戳>/`，目录权限 `0700`，文件权限 `0600`；备份只复制不改写原文件，也不删除既有备份。
- 备份失败时安装器中止自动切换，不做无备份强升；手动升级时同样先备份并按上述权限保存。
- 共享 `DSH_HOME` 的 Desktop 或官方 Web 低于 `0.4.0` 时，须同步升级官方客户端，或改用隔离目录运行 `dsc`。
- 隔离试用：使用主对话参数 `--dsh-home <dir>`，或设置环境变量 `DSH_HOME`，指向独立数据目录，并与 `--dsh-bin` 配对指定待测二进制：

```bash
dsc --dsh-bin "/tmp/dsh-$NEW-npm/node_modules/.bin/dsh" --dsh-home /tmp/dsh-trial-home
```

隔离目录内的凭据与存储迁移只影响该目录，不会触碰真实的 `~/.dsh` 凭据、全局 patch 与其他 profile。试用结束后可按需删除该临时目录。
