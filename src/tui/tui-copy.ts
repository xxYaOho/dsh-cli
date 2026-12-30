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
