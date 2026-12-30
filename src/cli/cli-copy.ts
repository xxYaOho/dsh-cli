/**
 * Bilingual copy table for the CLI domain (help, language status, auxiliary
 * model diagnostics). Built on the shared `createCopyTranslator` contract so
 * every CLI module can render locale-specific copy from one table.
 */

import type { UiLocale } from '../protocol/locale.js'
import {
  createCopyTranslator,
  type CopyTable,
  type CopyTranslator,
} from './i18n.js'

const CLI_COPY_EN = {
  'heading.usage': 'Usage:',
  'heading.examples': 'Examples:',
  'heading.options': 'Options:',
  'heading.notes': 'Notes:',
  'heading.modes': 'Modes:',
  'heading.sections': 'Sections:',
  'heading.commonCommands': 'Common Commands:',
  'heading.otherCommands': 'Other Commands:',
  'heading.account': 'Account:',
  'heading.settings': 'Settings:',
  'heading.maintenance': 'Maintenance:',
  'heading.info': 'Info:',

  'help.root.description': 'Minimalist terminal client for DeepSeek Harness',
  'help.root.command.chat': 'Start an interactive session',
  'help.root.command.continue': 'Continue the latest session',
  'help.root.command.setting': 'Open the settings manager',
  'help.root.command.login': 'Sign in to DeepSeek',
  'help.root.command.logout': 'Sign out of DeepSeek',
  'help.root.command.settingProvider': 'Manage model providers and credentials',
  'help.root.command.settingDefault': 'Set default model, effort, permission, and mode',
  'help.root.command.settingMcp': 'Inspect or restart MCP servers',
  'help.root.command.settingPath': 'Inspect config, MCP, and DSH paths',
  'help.root.command.language': 'Show or change the language (Auto/Chinese/English)',
  'help.root.command.update': 'Update dsh-cli from the latest release',
  'help.root.command.completion': 'Generate shell completion (zsh, bash, fish)',
  'help.root.command.about': 'Show version and about information',

  'help.title.login': 'dsc login (v{version}) — Sign in to DeepSeek',
  'help.title.logout': 'dsc logout (v{version}) — Sign out of DeepSeek',
  'help.title.setting': 'dsc setting (v{version}) — Open the settings manager',
  'help.title.about': 'dsc about (v{version}) — Show version and about information',
  'help.title.update': 'dsc update (v{version}) — Fetch the latest installer and update dsh-cli',
  'help.title.completion': 'dsc completion (v{version}) — Generate a shell completion script',
  'help.title.language': 'dsc language (v{version}) — Show or save the interface language',

  'help.completion.shell': 'Shell to generate: zsh, bash, or fish (default: $SHELL)',
  'help.completion.note.zsh':
    '  zsh: add "fpath=(~/.zsh/completions $fpath)" to ~/.zshrc before compinit.',
  'help.completion.note.detect':
    '  Omitting shell detects it from $SHELL; install.sh installs completion automatically.',
  'help.completion.note.reopen': '  Open a new terminal after installing the script.',
  'help.language.note.saved':
    '  Saved modes persist in $DSH_HOME/config/dsh-cli/settings.json.',
  'help.language.note.override':
    '  --language and DSH_CLI_LANGUAGE override this run only.',

  'language.mode.auto': 'Follow the DSH app language, then the system locale',
  'language.mode.chinese': 'Use Chinese',
  'language.mode.english': 'Use English',

  'language.status.current': 'Current language: {label} ({locale})',
  'language.status.saved': 'Saved language: {label}',
  'language.status.savedNow': 'Language saved: {label}',
  'language.status.autoDsh': 'Auto follows: DSH app language ({raw}) — {path}',
  'language.status.autoSystem': 'Auto follows: System locale ({locale})',
  'language.status.overrideCli': 'Temporary override: --language {value}',
  'language.status.overrideEnv': 'Temporary override: DSH_CLI_LANGUAGE={value}',
  'language.status.options': 'Options: Auto, Chinese, English',
  'language.status.change': 'Change: dsc language <auto|chinese|english>',
  'language.option.auto': 'Auto',
  'language.option.zh': 'Chinese',
  'language.option.en': 'English',
  'language.locale.zh': 'Chinese',
  'language.locale.en': 'English',

  'setting.section.provider': 'Manage model providers and credentials',
  'setting.section.default': 'Set default model, effort, permission, and mode',
  'setting.section.mcp': 'Inspect and restart MCP servers',
  'setting.section.path': 'Inspect config, MCP, and DSH paths',

  'command.login.desc': 'Sign in to DeepSeek account (opens browser)',
  'command.logout.desc': 'Sign out of DeepSeek account',
  'command.setting.desc': 'Open inline TUI settings manager',
  'command.language.desc': 'Show or save the interface language',
  'command.update.desc': 'Fetch latest online install.sh and update dsh-cli',
  'command.completion.desc': 'Generate shell Tab completion script',
  'command.about.desc': 'Show about screen and version info',

  'completion.shell.zsh': 'Generate Zsh completion script',
  'completion.shell.bash': 'Generate Bash completion script',
  'completion.shell.fish': 'Generate Fish completion script',

  'option.provider': 'Provider ID for this run (default: saved)',
  'option.model': 'Model ID for this run (default: saved)',
  'option.effort': 'Reasoning effort for this run (default: saved)',
  'option.permission':
    'Permission preset: read-only, workspace-write, auto, danger-full-access',
  'option.auto': 'Shorthand for --permission auto',
  'option.continue': 'Continue the latest session',
  'option.resume': 'Resume a session by ID',
  'option.worktree': 'Start in a new or existing Git worktree',
  'option.cwd': 'Working directory for session and project config (default: .)',
  'option.language': 'Temporary language override: auto, chinese, english',
  'option.dshBin': 'Path to the dsh binary (default: dsh)',
  'option.dshHome': 'DSH data root for this run (default: DSH_HOME or ~/.dsh)',
  'option.startupTimeoutMs': 'Startup timeout in milliseconds (default: 25000)',
  'option.apiKeyEnv': 'Env var holding the API key for a custom route',
  'option.baseUrl': 'Base URL for a custom route',
  'option.api': 'API protocol for a custom route (default: openai-completions)',
  'option.models': 'Extra model IDs for a custom route',
  'option.multimodal': 'Enable image input for the current model (text+image)',
  'option.noMultimodal': 'Disable image input for the current model (text only)',
  'option.input':
    'Advanced: explicit input types for custom route models: text, image',
  'option.defaultInput':
    'Advanced: default input types when a model declares none: text, image',
  'option.reasoningEfforts':
    'Allowed reasoning levels: off, minimal, low, medium, high, xhigh, max',
  'option.noReasoning': 'Disable reasoning for a custom route',
  'option.contextWindow': 'Context window size for a custom route',
  'option.maxTokens': 'Max output tokens for a custom route',
  'option.envCredentials':
    'Use environment credentials only (ignore ~/.dsh/.credentials.yaml)',
  'option.yes': 'Non-interactive mode; auto-confirm installing missing dsh',
  'option.upgradeDsh': 'Switch an incompatible dsh to the recommended version',
  'option.skipDsh': 'Skip dsh presence and version checks',
  'option.nightly':
    'Update to the latest main branch development build (cannot be combined with --ref)',
  'option.ref': 'Git tag or branch to update to (default: latest release tag)',
  'option.proxy':
    'Proxy URL for update downloads (http/https; overrides proxy env; falls back to direct on failure)',
  'option.dir': 'Override install directory',
  'option.binDir': 'Override dsc symlink directory',
  'option.repo': 'Override Git repository URL',
  'option.scriptUrl': 'Override online install.sh URL',
  'option.force': 'Allow updating the managed install from a custom checkout',
  'option.help': 'Show this help and exit',
  'option.version': 'Print version and exit',

  'auxiliary.error.empty': 'Auxiliary model setting cannot be empty',
  'auxiliary.error.auxiliaryTaskOnly':
    "'auxiliary' is only allowed for task-level auxiliary model settings, not shared settings",
  'auxiliary.error.autoSharedOnly':
    "'auto' is only allowed for the shared auxiliary model setting; use 'auxiliary' for task settings",
  'auxiliary.error.missingModel': 'Invalid model reference "{raw}": missing model id',
  'auxiliary.error.multipleLeadingSlash':
    'Invalid model reference "{raw}": multiple leading slashes are not allowed',
  'auxiliary.error.missingProvider': 'Invalid model reference "{raw}": missing provider',
  'auxiliary.error.invalidTarget':
    'Auxiliary model setting must be a model id, provider/model-id, valid keyword, or {provider, model} object',
  'auxiliary.warning.modelNotFound':
    'Auxiliary model setting "{label}" is not in the available model catalog or is missing a provider; fell back to the primary model (primary)',
  'auxiliary.warning.sharedUnavailable':
    'Task follows the shared auxiliary model, but no usable shared auxiliary model is configured; fell back to the primary model (primary)',
  'auxiliary.warning.reasoningEffortUnsupported':
    'reasoningEffort is not supported by this model and was ignored ({model}: {effort})',
  'auxiliary.warning.applyIncomplete':
    'Some auxiliary model settings could not be applied in this runtime; existing settings were kept',
  'auxiliary.warning.patchSyncFailed':
    'Failed to sync the temporary auxiliary model patch file; hot reload may restore initial values',

  'error.completion.detectShell':
    'Could not detect shell from $SHELL; specify explicitly: dsc completion zsh | bash | fish',
  'onboarding.noProvider':
    'No usable model provider is configured yet. Get started:\n  1. Sign in to DeepSeek: dsc login\n  2. Or add a custom provider: dsc setting provider',

  'auth.logout.success':
    'Signed out of DeepSeek: local credentials were removed and the platform revocation request was sent.',
  'auth.alreadySignedIn': 'Already signed in to DeepSeek. Run "dsc logout" to sign out.',
  'auth.alreadySignedInWithContact':
    'Already signed in to DeepSeek ({contact}). Run "dsc logout" to sign out.',
  'auth.starting': 'Starting DeepSeek sign-in authorization...',
  'auth.progress': 'Sign-in progress: {label} ({phase})',
  'auth.authorizeLink':
    'Authorization link: {url}\nIf the browser did not open, copy the link above and complete sign-in in your browser.',
  'auth.success':
    'Signed in to DeepSeek; credentials were saved to the local credential store.',
  'auth.incomplete': 'Sign-in did not complete: {reason}',
  'auth.commandFailed': 'dsc {command} failed: {message}',
  'auth.failure.cancelled':
    'Authorization was cancelled. Run "dsc login" to try again.',
  'auth.failure.expired':
    'The authorization link expired or sign-in timed out. Run "dsc login" to try again.',
  'auth.failure.failed':
    'Authorization failed (error code: {code}). Run "dsc login" to try again.',
  'auth.failure.signedOut':
    'No valid sign-in credentials were found. Run "dsc login" to try again.',
  'auth.failure.notCompleted': 'Sign-in did not complete ({state}).',
  'auth.failure.unknownErrorCode': 'unknown',
  'auth.failure.noActiveAuthorization': 'no active authorization',

  'fatal.error': 'dsc fatal error: {message}',
  'fatal.settingError': 'dsc setting fatal error: {message}',
  'fatal.authError': 'dsc auth fatal error: {message}',
  'fatal.aboutError': 'dsc about fatal error: {message}',
} as const

export type CliCopyKey = keyof typeof CLI_COPY_EN

const CLI_COPY_ZH: Readonly<Record<CliCopyKey, string>> = {
  'heading.usage': '用法:',
  'heading.examples': '示例:',
  'heading.options': '选项:',
  'heading.notes': '说明:',
  'heading.modes': '模式:',
  'heading.sections': '分区:',
  'heading.commonCommands': '常用命令:',
  'heading.otherCommands': '其它命令:',
  'heading.account': '账号:',
  'heading.settings': '设置:',
  'heading.maintenance': '维护:',
  'heading.info': '信息:',

  'help.root.description': '面向 DeepSeek Harness 的极简终端客户端',
  'help.root.command.chat': '启动交互会话',
  'help.root.command.continue': '继续最近一次会话',
  'help.root.command.setting': '打开设置面板',
  'help.root.command.login': '登录 DeepSeek 账号',
  'help.root.command.logout': '退出 DeepSeek 账号',
  'help.root.command.settingProvider': '管理模型服务商与凭据',
  'help.root.command.settingDefault': '设置默认模型、推理强度、权限与模式',
  'help.root.command.settingMcp': '查看或重启 MCP 服务',
  'help.root.command.settingPath': '检查配置、MCP 与 DSH 路径',
  'help.root.command.language': '查看或切换界面语言（Auto/Chinese/English）',
  'help.root.command.update': '更新 dsh-cli',
  'help.root.command.completion': '生成 Shell 补全脚本（zsh、bash、fish）',
  'help.root.command.about': '查看版本与关于信息',

  'help.title.login': 'dsc login (v{version}) — 登录 DeepSeek 账号',
  'help.title.logout': 'dsc logout (v{version}) — 退出 DeepSeek 账号',
  'help.title.setting': 'dsc setting (v{version}) — 打开设置面板',
  'help.title.about': 'dsc about (v{version}) — 查看版本与关于信息',
  'help.title.update': 'dsc update (v{version}) — 拉取在线安装脚本并更新 dsh-cli',
  'help.title.completion': 'dsc completion (v{version}) — 生成 Shell 自动补全脚本',
  'help.title.language': 'dsc language (v{version}) — 查看或保存界面语言',

  'help.completion.shell': '要生成的 Shell：zsh、bash 或 fish（默认：$SHELL）',
  'help.completion.note.zsh':
    '  zsh：请在 ~/.zshrc 中先加入 "fpath=(~/.zsh/completions $fpath)" 并启用 compinit。',
  'help.completion.note.detect':
    '  省略 shell 时按 $SHELL 自动推断；一键安装脚本会自动安装当前 Shell 补全。',
  'help.completion.note.reopen': '  安装脚本后请重开终端或执行 source 使其生效。',
  'help.language.note.saved':
    '  保存的模式写入 $DSH_HOME/config/dsh-cli/settings.json。',
  'help.language.note.override':
    '  --language 和 DSH_CLI_LANGUAGE 仅临时覆盖本次运行。',

  'language.mode.auto': '跟随 DSH 应用语言，否则跟随系统语言环境',
  'language.mode.chinese': '使用中文',
  'language.mode.english': '使用英文',

  'language.status.current': '当前语言：{label} ({locale})',
  'language.status.saved': '已保存语言：{label}',
  'language.status.savedNow': '已保存语言：{label}',
  'language.status.autoDsh': 'Auto 来源：DSH 应用语言 ({raw}) — {path}',
  'language.status.autoSystem': 'Auto 来源：系统语言环境 ({locale})',
  'language.status.overrideCli': '临时覆盖：--language {value}',
  'language.status.overrideEnv': '临时覆盖：DSH_CLI_LANGUAGE={value}',
  'language.status.options': '可选：Auto, Chinese, English',
  'language.status.change': '切换：dsc language <auto|chinese|english>',
  'language.option.auto': 'Auto',
  'language.option.zh': 'Chinese',
  'language.option.en': 'English',
  'language.locale.zh': '中文',
  'language.locale.en': '英文',

  'setting.section.provider': '管理模型服务商与凭据',
  'setting.section.default': '设置默认模型、推理强度、权限与模式',
  'setting.section.mcp': '查看并重启 MCP 服务',
  'setting.section.path': '检查配置、MCP 与 DSH 路径',

  'command.login.desc': '登录 DeepSeek 账号（打开浏览器）',
  'command.logout.desc': '退出 DeepSeek 账号',
  'command.setting.desc': '打开内嵌 TUI 设置面板',
  'command.language.desc': '查看或保存界面语言',
  'command.update.desc': '拉取在线 install.sh 并更新 dsh-cli',
  'command.completion.desc': '生成 Shell Tab 补全脚本',
  'command.about.desc': '查看关于屏与版本信息',

  'completion.shell.zsh': '生成 Zsh 补全脚本',
  'completion.shell.bash': '生成 Bash 补全脚本',
  'completion.shell.fish': '生成 Fish 补全脚本',

  'option.provider': '本次运行的 Provider ID（默认：已保存）',
  'option.model': '本次运行的模型 ID（默认：已保存）',
  'option.effort': '本次运行的推理强度（默认：已保存）',
  'option.permission':
    '权限预设：read-only、workspace-write、auto、danger-full-access',
  'option.auto': '--permission auto 的简写',
  'option.continue': '继续最近一次会话',
  'option.resume': '按会话 ID 恢复会话',
  'option.worktree': '在新建或已有 Git worktree 中启动',
  'option.cwd': '会话工作目录及项目配置目录（默认：.）',
  'option.language': '临时覆盖语言：auto、chinese、english',
  'option.dshBin': 'dsh 可执行文件路径（默认：dsh）',
  'option.dshHome': '本次运行的 DSH 数据根目录（默认：DSH_HOME 或 ~/.dsh）',
  'option.startupTimeoutMs': '启动超时毫秒数（默认：25000）',
  'option.apiKeyEnv': '自定义路由读取 API Key 的环境变量名',
  'option.baseUrl': '自定义路由的基础 URL',
  'option.api': '自定义路由的 API 协议（默认：openai-completions）',
  'option.models': '自定义路由的额外模型 ID',
  'option.multimodal': '开启当前模型的图片输入（text+image）',
  'option.noMultimodal': '关闭当前模型的图片输入（仅 text）',
  'option.input': '高级用法：自定义路由模型的显式输入类型：text、image',
  'option.defaultInput': '高级用法：模型未声明输入类型时的默认值：text、image',
  'option.reasoningEfforts':
    '允许的推理档位：off、minimal、low、medium、high、xhigh、max',
  'option.noReasoning': '禁用自定义路由的推理能力',
  'option.contextWindow': '自定义路由的上下文窗口大小',
  'option.maxTokens': '自定义路由的最大输出 Token 数',
  'option.envCredentials':
    '仅使用环境变量凭据（忽略 ~/.dsh/.credentials.yaml）',
  'option.yes': '非交互模式，自动确认安装缺失的 dsh',
  'option.upgradeDsh': 'dsh 不兼容时切换到推荐版本',
  'option.skipDsh': '跳过 dsh 检查与版本校验',
  'option.nightly':
    '更新到 main 分支最新开发版（不能与 --ref 同时使用）',
  'option.ref': '更新的 Git 标签或分支（默认：最新正式 tag）',
  'option.proxy':
    '更新下载使用的代理地址（http/https，优先于代理环境变量，失败时回退直连）',
  'option.dir': '指定安装目录',
  'option.binDir': '指定 dsc 软链目录',
  'option.repo': '覆盖 Git 仓库地址',
  'option.scriptUrl': '覆盖在线安装脚本地址',
  'option.force': '允许从非托管开发目录更新托管安装',
  'option.help': '显示此帮助信息并退出',
  'option.version': '显示版本号并退出',

  'auxiliary.error.empty': '辅助模型设置不能为空字符串',
  'auxiliary.error.auxiliaryTaskOnly':
    "'auxiliary' 仅可用于任务级辅助模型设置，共享级不支持",
  'auxiliary.error.autoSharedOnly':
    "'auto' 仅可用于共享辅助模型设置，任务级请使用 'auxiliary'",
  'auxiliary.error.missingModel': '无效的模型写法 "{raw}"：缺少 model id',
  'auxiliary.error.multipleLeadingSlash':
    '无效的模型写法 "{raw}"：不允许多个前导斜杠',
  'auxiliary.error.missingProvider': '无效的模型写法 "{raw}"：缺少 provider',
  'auxiliary.error.invalidTarget':
    '辅助模型设置必须是 model-id、provider/model-id、合法关键字或 {provider, model} 对象',
  'auxiliary.warning.modelNotFound':
    '辅助模型设置 "{label}" 不在可用模型目录中或 provider 缺失，已回退为主模型 (primary)',
  'auxiliary.warning.sharedUnavailable':
    '任务指定跟随共享辅助模型，但共享辅助模型未指定可用模型，已回退主模型 (primary)',
  'auxiliary.warning.reasoningEffortUnsupported':
    'reasoningEffort 不被该模型支持，已忽略 ({model}: {effort})',
  'auxiliary.warning.applyIncomplete':
    '部分辅助模型配置未能在当前运行环境生效，已保留原有设置',
  'auxiliary.warning.patchSyncFailed':
    '辅助模型临时补丁文件同步失败，配置热重载时可能恢复初始值',

  'error.completion.detectShell':
    '无法从 $SHELL 自动识别终端类型，请显式指定：dsc completion zsh | bash | fish',
  'onboarding.noProvider':
    '当前尚未配置可用的模型服务，请先完成初始化：\n  1. 登录 DeepSeek 账号：dsc login\n  2. 或添加自定义模型服务商：dsc setting provider',

  'auth.logout.success':
    '已退出 DeepSeek 账号登录：本机账号凭据已清除，并已尽力通知平台撤销。',
  'auth.alreadySignedIn':
    '当前已登录 DeepSeek 账号，无需重复登录。使用 dsc logout 可退出登录。',
  'auth.alreadySignedInWithContact':
    '当前已登录 DeepSeek 账号（{contact}），无需重复登录。使用 dsc logout 可退出登录。',
  'auth.starting': '正在发起 DeepSeek 账号登录授权…',
  'auth.progress': '登录进度：{label} ({phase})',
  'auth.authorizeLink':
    '授权链接：{url}\n若浏览器未自动打开，请复制上方链接在浏览器中完成授权。',
  'auth.success': 'DeepSeek 账号登录成功，凭据已写入本机凭据库。',
  'auth.incomplete': '登录未完成：{reason}',
  'auth.commandFailed': 'dsc {command} 失败：{message}',
  'auth.failure.cancelled': '本次授权已取消，可重新执行 dsc login 重试。',
  'auth.failure.expired': '授权链接已过期或登录超时，可重新执行 dsc login 重试。',
  'auth.failure.failed': '授权失败（错误码：{code}），请重新执行 dsc login 重试。',
  'auth.failure.signedOut': '未获取到有效登录凭据，请重新执行 dsc login 重试。',
  'auth.failure.notCompleted': '登录未处于成功状态（{state}）。',
  'auth.failure.unknownErrorCode': '未知',
  'auth.failure.noActiveAuthorization': '无进行中授权',

  'fatal.error': 'dsc 致命错误：{message}',
  'fatal.settingError': 'dsc setting 致命错误：{message}',
  'fatal.authError': 'dsc auth 致命错误：{message}',
  'fatal.aboutError': 'dsc about 致命错误：{message}',
}

export const CLI_COPY: CopyTable<CliCopyKey> = {
  en: CLI_COPY_EN,
  zh: CLI_COPY_ZH,
}

export type CliCopy = CopyTranslator<CliCopyKey>

export function createCliCopy(locale: UiLocale): CliCopy {
  return createCopyTranslator<CliCopyKey>(CLI_COPY, locale)
}
