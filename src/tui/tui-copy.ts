/**
 * Shared bilingual copy table for the TUI domain and built-in agent mode display metadata.
 *
 * Built on the read-only `createCopyTranslator` / `interpolateCopy` contract from
 * `src/cli/i18n.ts` so CLI and TUI copy interpolate placeholders identically.
 * English defines the key set; Chinese is typed `Record<TuiCopyKey, string>` so
 * missing or extra keys fail typecheck.
 */

import {
  COMMON_COPY,
  createCopyTranslator,
  interpolateCopy,
  type CopyTable,
  type CopyTranslator,
} from '../cli/i18n.js'
import type { UiLocale } from '../protocol/locale.js'

export { interpolateCopy }

const TUI_EN = {
  ...COMMON_COPY.en,

  'settings.mutationFailed': 'Failed to save settings: {message}',

  'builtinMode.standard.name': 'Standard',
  'builtinMode.standard.description': 'Default full coding toolkit (files, terminal, skills, Plan)',
  'builtinMode.chat.name': 'Chat',
  'builtinMode.chat.description': 'Chat and web search only; no local file access',
  'builtinMode.ptc.name': 'PTC',
  'builtinMode.ptc.description': 'Standard capabilities + batch tool orchestration',
  'builtinMode.minimal.name': 'Minimal',
  'builtinMode.minimal.description': 'Persistent terminal and image input basics',

  'about.loginLabel': 'Login DeepSeek Account',
  'about.logoutLabel': 'Logout',
  'about.closeLabel': 'Close',
  'about.cancelLabel': 'Cancel',
  'about.loginUnavailable': 'Login is unavailable here',
  'about.signInCancelled': 'Sign-in cancelled',
  'about.signInExpired': 'Sign-in link expired',
  'about.signInFailedDetail': 'Sign-in failed{suffix}',
  'about.signInIncomplete': 'Sign-in did not complete',
  'about.backendUnavailableLogin': 'Backend unavailable; run dsc login',
  'about.backendUnavailableLogout': 'Backend unavailable; run dsc logout',
  'about.exitAndRunLoginHint': 'Exit and run dsc login to sign in',

  'onboarding.homeTitle': 'dsc First-run Setup',
  'onboarding.homeSubtitle':
    'No usable model provider is configured yet. Choose a setup method (or press Esc to configure later)',
  'onboarding.homeHint': '↑↓ select · Enter confirm · Esc / q / Ctrl+C quit',
  'onboarding.homeLoginLabel': 'Sign in to DeepSeek account',
  'onboarding.homeLoginDesc': 'Recommended · Authorize via DeepSeek OAuth and fetch model catalog automatically',
  'onboarding.homeCustomLabel': 'Add model provider',
  'onboarding.homeCustomDesc': 'Configure a custom API gateway (4 protocols · auto-derived key ref · automatic model discovery)',
  'onboarding.wizardTitlePrefix': 'dsc First-run Setup',

  'onboarding.signInTitle': 'dsc First-run Setup · DeepSeek account sign-in',
  'onboarding.signInSubtitle': 'Waiting for OAuth authorization; progress updates live',
  'onboarding.signInHint': 'Esc / q / Ctrl+C cancel sign-in and quit',
  'onboarding.signInStage': 'Current stage: {label}{phase}',
  'onboarding.signInFlowStages': 'Phases: initializing → waiting-browser → exchanging → committing → succeeded',
  'onboarding.signInLink': 'Authorization link: {url}',
  'onboarding.signInLinkHint': 'If the browser did not open, copy the link above to finish authorization',
  'onboarding.signInExpires': 'Authorization link expires at: {time}',

  'onboarding.loginCancelled': 'This sign-in attempt was cancelled; retry or return to home',
  'onboarding.loginExpired': 'Authorization link expired; retry or return to home',
  'onboarding.loginFailedReason': 'Sign-in failed: {reason}; retry or return to home',
  'onboarding.unknownError': 'unknown error',
  'onboarding.loginFailedTitle': 'dsc First-run Setup · DeepSeek sign-in incomplete',
  'onboarding.loginFailedHint': '↑↓ select · Enter confirm · Esc back to home · Ctrl+C quit',
  'onboarding.retryLabel': 'Retry sign-in',
  'onboarding.retryDesc': 'Start a new DeepSeek OAuth authorization sign-in',
  'onboarding.backHomeLabel': 'Back to home',
  'onboarding.backHomeDesc': 'Return to choose account sign-in or add a custom provider',
  'onboarding.missingPersistence': 'Missing settings.json persistence (provide onUpsertProvider or configDir)',

  'effort.unsupportedMsg': 'Current model does not support reasoning effort',
  'effort.unsupportedItemLabel': 'Reasoning effort unsupported',
  'effort.unsupportedItemDesc': 'No ReasoningEffortOption available',
  'effort.faster': 'Faster',
  'effort.smarter': 'Smarter',
  'effort.desc.off': 'Disable extended reasoning for immediate responses.',
  'effort.desc.minimal': 'Minimal reasoning for simple Q&A and quick edits.',
  'effort.desc.low': 'Light reasoning for simple tasks and quick iterations.',
  'effort.desc.medium': 'Balanced speed and reasoning depth for everyday coding.',
  'effort.desc.high': 'Deep reasoning for complex debugging and multi-step design.',
  'effort.desc.xhigh': 'Extra-high reasoning budget for demanding engineering problems.',
  'effort.desc.max': 'Maximum reasoning depth; may use more tokens and longer response time.',
  'effort.title': 'Select thinking effort',
  'effort.hint': '←→ switch · Enter select · Esc cancel',

  'model.title': 'Select a model',
  'model.searchLabel': 'Search:',
  'model.searchPlaceholder': 'Type to filter',
  'model.hintTab': 'Tab switch provider',
  'model.hintNav': '↑↓ navigate',
  'model.hintFilter': 'type to filter',
  'model.hintBackspace': 'Backspace clear',
  'model.hintEffort': '←→ effort',
  'model.hintEnter': 'Enter select',
  'model.hintEsc': 'Esc cancel',
  'model.noMatchTitle': 'No matching models',
  'model.noMatchEditHint': 'Backspace to edit the search',
  'model.noModelsHint': 'No models available',
  'model.effortHeader': 'Effort  (←→ to adjust)',

  'list.navSelectHint': '↑↓ navigate · Enter select · Esc cancel',
  'mode.title': 'Select agent mode',
  'mode.switchWarning': 'Note: Switching mode starts a new session (scrollback is kept).',
  'permission.title': 'Select permission mode',
  'permission.autoRisk': 'Warning: auto-review may approve certain tool actions automatically',
  'worktree.title': 'Manage Git Worktrees',
  'worktree.createLabel': '+ Create and enter worktree',
  'worktree.exitLabel': '↩ Exit current worktree',
  'resume.title': 'Resume a session',
  'resume.hint': '↑↓ navigate · Enter resume · Esc cancel',
  'resume.emptyLabel': '(No previous sessions)',

  'approval.header': 'Approval: {tool}',
  'approval.allowOnce': 'Allow once (allowed-once)',
  'approval.reject': 'Reject (rejected)',
  'approval.compactHint': 'Approval: 1 allow once · 2 reject',
  'approval.footer': '↑↓ select · Enter confirm · 1/2 choose · Esc cancel',
  'question.customOption': 'Custom input…',
  'question.ended': 'Questionnaire ended',
  'question.header': 'Question {index}/{total}',
  'question.multiTag': ' (multi-select)',
  'question.limitReached': '[max {max} chars reached]',
  'question.footer': '↑↓/number select · Space toggle · Enter confirm · Esc cancel',

  'status.detailTitle': 'Session status',
  'status.mcpTitle': 'MCP servers',
  'status.mcpEmpty': '(No MCP servers configured)',

  'render.scrollToEnd': ' ↓ To latest ',
  'render.summaryDrawerHint': '⇧→ process',
  'steer.submitting': 'Steer submitting…',
  'steer.pending': 'Steer queued · applies after the current step',
  'steer.received': 'Steer received · preparing for next step',
  'steer.requeued': 'Steer requeued · waiting for next step',
  'steer.claimed': 'Steer read',
  'steer.discarded': 'Steer not read · cancelled',
  'steer.failed': 'Failed to send steer',
  'image.collapsedOne': '1 image path collapsed · Ctrl+O expand',
  'image.collapsedMany': '{count} image paths collapsed · Ctrl+O expand',
  'image.collapseHint': 'Ctrl+O collapse image paths',
  'sidebar.argsNotRecorded': '(not recorded)',
} as const

export type TuiCopyKey = keyof typeof TUI_EN

const TUI_ZH: Record<TuiCopyKey, string> = {
  ...COMMON_COPY.zh,

  'settings.mutationFailed': '保存设置失败：{message}',

  'builtinMode.standard.name': '标准模式',
  'builtinMode.standard.description': '默认完整编码套件（文件、终端、技能、Plan）',
  'builtinMode.chat.name': '聊天模式',
  'builtinMode.chat.description': '纯对话与联网搜索，不读写本地文件',
  'builtinMode.ptc.name': 'PTC 模式',
  'builtinMode.ptc.description': '标准能力 + 批量工具代码编排',
  'builtinMode.minimal.name': '极简模式',
  'builtinMode.minimal.description': '持久终端与读图基础套件',

  'about.loginLabel': '登录 DeepSeek 账号',
  'about.logoutLabel': '登出',
  'about.closeLabel': '关闭',
  'about.cancelLabel': '取消',
  'about.loginUnavailable': '当前无法在此登录',
  'about.signInCancelled': '已取消授权',
  'about.signInExpired': '授权链接已过期',
  'about.signInFailedDetail': '授权失败{suffix}',
  'about.signInIncomplete': '登录未完成，请重试',
  'about.backendUnavailableLogin': '后端未就绪，请运行 dsc login',
  'about.backendUnavailableLogout': '后端未就绪，请运行 dsc logout',
  'about.exitAndRunLoginHint': '请退出后运行 dsc login 完成登录',

  'onboarding.homeTitle': 'dsc 首次启动引导',
  'onboarding.homeSubtitle': '当前尚未配置可用模型服务，请选择一种方式完成初始化（也可 Esc 稍后配置）',
  'onboarding.homeHint': '↑↓ 选择 · Enter 确认 · Esc / q / Ctrl+C 退出',
  'onboarding.homeLoginLabel': '登录 DeepSeek 账号',
  'onboarding.homeLoginDesc': '推荐 · 通过 DeepSeek 官方 OAuth 授权登录，自动获取模型目录',
  'onboarding.homeCustomLabel': '添加模型服务商',
  'onboarding.homeCustomDesc': '配置自定义 API 网关（4 种协议 · 自动派生密钥引用 · 自动发现模型）',
  'onboarding.wizardTitlePrefix': 'dsc 首次引导',

  'onboarding.signInTitle': 'dsc 首次引导 · 登录 DeepSeek 账号',
  'onboarding.signInSubtitle': '正在等待 OAuth 授权结果，进度将实时刷新',
  'onboarding.signInHint': 'Esc / q / Ctrl+C 取消当前尝试并退出',
  'onboarding.signInStage': '当前阶段：{label}{phase}',
  'onboarding.signInFlowStages': '阶段流转：initializing → waiting-browser → exchanging → committing → succeeded',
  'onboarding.signInLink': '授权链接：{url}',
  'onboarding.signInLinkHint': '若浏览器未自动打开，请复制上方链接在浏览器中完成授权',
  'onboarding.signInExpires': '授权链接有效期至：{time}',

  'onboarding.loginCancelled': '本次登录已取消，可重试或返回首页',
  'onboarding.loginExpired': '授权链接已过期，请重试或返回首页',
  'onboarding.loginFailedReason': '登录失败：{reason}，可重试或返回首页',
  'onboarding.unknownError': '未知错误',
  'onboarding.loginFailedTitle': 'dsc 首次引导 · DeepSeek 账号登录未完成',
  'onboarding.loginFailedHint': '↑↓ 选择 · Enter 确认 · Esc 返回首页 · Ctrl+C 退出',
  'onboarding.retryLabel': '重试登录',
  'onboarding.retryDesc': '重新发起 DeepSeek OAuth 授权登录',
  'onboarding.backHomeLabel': '返回首页',
  'onboarding.backHomeDesc': '返回选择登录或添加自定义服务商',
  'onboarding.missingPersistence': '缺少 settings.json 持久化方式（需提供 onUpsertProvider 或 configDir）',

  'effort.unsupportedMsg': '当前模型不支持推理强度调节',
  'effort.unsupportedItemLabel': '当前模型不支持 effort 调节',
  'effort.unsupportedItemDesc': '该模型无可用 ReasoningEffortOption',
  'effort.faster': 'Faster (更快)',
  'effort.smarter': 'Smarter (更深)',
  'effort.desc.off': '关闭深度思考，直接快速响应。',
  'effort.desc.minimal': '极轻推理，适合简单问答与即时编辑。',
  'effort.desc.low': '轻量推理，适合简单任务与快速迭代。',
  'effort.desc.medium': '均衡推理速度与深度，适合日常开发任务。',
  'effort.desc.high': '深度推理，适合复杂排查、架构设计与多步任务。',
  'effort.desc.xhigh': '超高推理预算，适合极具挑战性的复杂问题。',
  'effort.desc.max': '最高推理深度，可能消耗更多 token 并增加耗时，建议仅用于最难任务。',
  'effort.title': '推理强度 (Effort)',
  'effort.hint': '←→ 调整档位 · Enter 确认 · Esc 取消',

  'model.title': '选择模型',
  'model.searchLabel': '检索:',
  'model.searchPlaceholder': '输入关键词筛选',
  'model.hintTab': 'Tab 切换提供商',
  'model.hintNav': '↑↓ 选择',
  'model.hintFilter': '输入关键词筛选',
  'model.hintBackspace': '退格清空',
  'model.hintEffort': '←→ 调整推理强度',
  'model.hintEnter': 'Enter 确认',
  'model.hintEsc': 'Esc 取消',
  'model.noMatchTitle': '没有匹配的模型',
  'model.noMatchEditHint': '按退格键修改检索词',
  'model.noModelsHint': '当前没有可选模型',
  'model.effortHeader': '推理强度  (←→ 调整)',

  'list.navSelectHint': '↑↓ 选择 · Enter 确认 · Esc 取消',
  'mode.title': '切换预设模式',
  'mode.switchWarning': '注意：切换模式将创建新会话（保留当前历史）',
  'permission.title': '选择权限模式',
  'permission.autoRisk': '风险提示：auto 自动审查会代你放行部分工具操作',
  'worktree.title': '管理 Git Worktree',
  'worktree.createLabel': '+ 新建并进入 worktree',
  'worktree.exitLabel': '↩ 退出当前 worktree',
  'resume.title': '恢复历史会话',
  'resume.hint': '↑↓ 选择 · Enter 恢复 · Esc 取消',
  'resume.emptyLabel': '（没有可恢复的历史会话）',

  'approval.header': '审批请求: {tool}',
  'approval.allowOnce': '允许一次 (allowed-once)',
  'approval.reject': '拒绝 (rejected)',
  'approval.compactHint': '审批: 1 允许一次 · 2 拒绝',
  'approval.footer': '↑↓ 选择 · Enter 确认 · 1/2 直选 · Esc 取消',
  'question.customOption': '自定义输入…',
  'question.ended': '问卷已结束',
  'question.header': '问题 {index}/{total}',
  'question.multiTag': ' (多选)',
  'question.limitReached': '[已达 {max} 字上限]',
  'question.footer': '↑↓/数字 选择 · 空格 多选 · Enter 确认 · Esc 取消',

  'status.detailTitle': '会话状态',
  'status.mcpTitle': 'MCP 服务状态',
  'status.mcpEmpty': '（未配置 MCP server）',

  'render.scrollToEnd': ' ↓ 回到最新 ',
  'render.summaryDrawerHint': '⇧→ 过程',
  'steer.submitting': '插话提交中…',
  'steer.pending': '插话已提交 · 当前步骤结束后生效',
  'steer.received': '插话已接收 · 准备进入下一步',
  'steer.requeued': '插话已退回队列 · 等待下一步',
  'steer.claimed': '插话已读取',
  'steer.discarded': '插话未读取 · 已取消',
  'steer.failed': '插话发送失败',
  'image.collapsedOne': '1 张图片路径已收起 · Ctrl+O 展开',
  'image.collapsedMany': '{count} 张图片路径已收起 · Ctrl+O 展开',
  'image.collapseHint': 'Ctrl+O 收起图片路径',
  'sidebar.argsNotRecorded': '(未记录)',
}

export const TUI_COPY: CopyTable<TuiCopyKey> = { en: TUI_EN, zh: TUI_ZH }

export type TuiCopy = CopyTranslator<TuiCopyKey>

export function createTuiCopy(locale: UiLocale): TuiCopy {
  return createCopyTranslator<TuiCopyKey>(TUI_COPY, locale)
}

export const BUILTIN_MODE_IDS = ['standard', 'chat', 'ptc', 'minimal'] as const
export type BuiltinModeId = (typeof BUILTIN_MODE_IDS)[number]

function isBuiltinModeId(id: string): id is BuiltinModeId {
  return (BUILTIN_MODE_IDS as readonly string[]).includes(id)
}

export function resolveBuiltinModeDisplay<T extends { id: string; name: string; description?: string }>(
  mode: T,
  locale: UiLocale,
): T {
  if (!isBuiltinModeId(mode.id)) return { ...mode }
  const t = createTuiCopy(locale)
  return {
    ...mode,
    name: t(`builtinMode.${mode.id}.name`),
    description: t(`builtinMode.${mode.id}.description`),
  }
}
