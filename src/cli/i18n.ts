/**
 * Shared locale-aware copy helpers.
 *
 * Both CLI output and the standalone settings TUI use the same translator
 * contract so overlapping labels (account state, sign-in phases, actions)
 * come from one bilingual table and cannot drift apart.
 */

import type { UiLocale } from '../protocol/locale.js'
import type { AccountAttemptSnapshot, AccountStateResult } from '../protocol/types.js'

export type CopyParams = Record<string, string | number>
export type CopyTranslator<K extends string> = (key: K, params?: CopyParams) => string
export type CopyTable<K extends string> = Readonly<Record<UiLocale, Readonly<Record<K, string>>>>

export function interpolateCopy(template: string, params?: CopyParams): string {
  if (!params) return template
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => {
    const value = params[key]
    return value === undefined ? match : String(value)
  })
}

export function createCopyTranslator<K extends string>(
  table: CopyTable<K>,
  locale: UiLocale,
): CopyTranslator<K> {
  return (key, params) => {
    const template = table[locale][key] ?? table.en[key] ?? key
    return interpolateCopy(template, params)
  }
}

const COMMON_EN = {
  'account.deepseek': 'DeepSeek account',
  'account.statusUnknown': 'Status unknown',
  'account.statusSignedOut': 'Signed out',
  'account.statusSignedIn': 'Signed in',
  'account.statusSignedInDetail': 'Signed in ({detail})',
  'account.phaseInitializing': 'Initializing authorization',
  'account.phaseWaitingBrowser': 'Waiting for browser authorization',
  'account.phaseExchanging': 'Exchanging tokens',
  'account.phaseCommitting': 'Saving credentials',
  'account.phaseSucceeded': 'Signed in',
  'account.phaseCancelled': 'Cancelled',
  'account.phaseExpired': 'Authorization expired',
  'account.phaseFailed': 'Sign-in failed',
  'account.phasePreparing': 'Preparing',
  'action.back': 'Back',
  'action.exit': 'Exit',
  'action.quit': 'Quit',
} as const

type CommonCopyKey = keyof typeof COMMON_EN

const COMMON_ZH: Record<CommonCopyKey, string> = {
  'account.deepseek': 'DeepSeek 账号',
  'account.statusUnknown': '状态未知',
  'account.statusSignedOut': '未登录',
  'account.statusSignedIn': '已登录',
  'account.statusSignedInDetail': '已登录（{detail}）',
  'account.phaseInitializing': '初始化授权流程',
  'account.phaseWaitingBrowser': '等待浏览器授权',
  'account.phaseExchanging': '正在交换令牌',
  'account.phaseCommitting': '正在写入凭据',
  'account.phaseSucceeded': '登录成功',
  'account.phaseCancelled': '已取消',
  'account.phaseExpired': '登录已过期',
  'account.phaseFailed': '登录失败',
  'account.phasePreparing': '准备中',
  'action.back': '返回',
  'action.exit': '退出',
  'action.quit': '退出',
}

export const COMMON_COPY = { en: COMMON_EN, zh: COMMON_ZH } as const

export type CommonCopy = CopyTranslator<CommonCopyKey>

export function createCommonCopy(locale: UiLocale): CommonCopy {
  return createCopyTranslator<CommonCopyKey>(COMMON_COPY, locale)
}

export function formatAccountStatusLabel(
  state: AccountStateResult | null | undefined,
  locale: UiLocale = 'zh',
): string {
  const t = createCommonCopy(locale)
  if (!state) return t('account.statusUnknown')
  if (state.status !== 'credential-stored') return t('account.statusSignedOut')
  const detail = [state.profile?.name ?? '', state.profile?.contact ?? ''].filter(Boolean).join(' · ')
  return detail ? t('account.statusSignedInDetail', { detail }) : t('account.statusSignedIn')
}

export function formatAccountPhaseLabel(
  phase: AccountAttemptSnapshot['phase'] | undefined,
  locale: UiLocale = 'zh',
): string {
  const t = createCommonCopy(locale)
  switch (phase) {
    case 'initializing':
      return t('account.phaseInitializing')
    case 'waiting-browser':
      return t('account.phaseWaitingBrowser')
    case 'exchanging':
      return t('account.phaseExchanging')
    case 'committing':
      return t('account.phaseCommitting')
    case 'succeeded':
      return t('account.phaseSucceeded')
    case 'cancelled':
      return t('account.phaseCancelled')
    case 'expired':
      return t('account.phaseExpired')
    case 'failed':
      return t('account.phaseFailed')
    default:
      return t('account.phasePreparing')
  }
}
