/**
 * Local `!` shell commands: parsing helpers live in input-parser, while this
 * module owns the local process runner, sanitized output capture, transcript
 * block rendering, full-output viewer, and the clearly-tagged context block
 * attached to the next model message.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import {
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
} from '@earendil-works/pi-tui'
import type { UiLocale } from '../protocol/locale.js'
import { paint, semantic } from './theme.js'

export const DEFAULT_SHELL_TIMEOUT_MS = 120_000
export const SHELL_PREVIEW_LINES = 8
export const MAX_SHELL_OUTPUT_CHARS = 200_000
export const SHELL_CONTEXT_OUTPUT_CHARS = 20_000
export const SHELL_CONTEXT_TOTAL_CHARS = 40_000
export const SHELL_CONTEXT_COMMAND_CHARS = 2_000
export const MAX_SHELL_RECORDS = 20
export const MAX_PENDING_SHELL_CONTEXT = 20

const COPY = {
  zh: {
    running: '运行中',
    exitCode: '退出码 {code}',
    failed: '失败',
    cancelled: '已中断',
    timedOut: '超时 ({limit})',
    spawnFailed: '启动失败',
    signalLabel: '信号 {signal}',
    noOutput: '（无输出）',
    foldedFooter: '… 前 {count} 行已折叠 · /shell {id} 查看完整输出',
    truncatedFooter: '… 输出超过 {limit} 字符，后续未记录 · /shell {id} 查看已记录输出',
    foldedTruncatedFooter: '… 前 {count} 行已折叠，且输出超过 {limit} 字符未全记录 · /shell {id} 查看已记录输出',
    usageHint: '用法：! <命令> · 在会话工作目录本地执行，不发送给模型',
    runningHint: 'Shell 运行中 · Esc 中断',
    queuedHint: 'Shell 排队中（{count}）· Esc 中断当前命令',
    interruptedHint: '已中断本地 Shell 命令',
    cardBlockedHint: '请先处理当前审批或问卷卡片',
    sessionSwitchingHint: '会话切换中，请稍后再执行本地 Shell 命令',
    cleaningUpHint: '本地命令正在清理，请稍候',
    shellRunningBlockHint: 'Shell 命令运行中 · 先按 Esc 中断',
    viewerTitle: '本地 Shell 输出 #{id}',
    viewerUsage: '用法：/shell [last|<id>]（查看最近一次或指定编号本地 Shell 命令的完整输出）',
    viewerEmpty: '还没有本地 Shell 命令记录 · 输入 ! <命令> 开始执行',
    viewerNotFound: '未找到本地 Shell 命令 #{id}',
    viewerTruncated: '输出超过 {limit} 字符，仅记录前 {limit} 字符',
    viewerNoOutput: '（无输出）',
    viewerHint: '↑↓ 滚动 · PgUp/PgDn 翻页 · Esc 关闭',
    viewerCloseHint: 'Esc 关闭',
    viewerPosition: '第 {start}-{end} 行 / 共 {total} 行',
  },
  en: {
    running: 'running',
    exitCode: 'exit {code}',
    failed: 'failed',
    cancelled: 'interrupted',
    timedOut: 'timed out after {limit}',
    spawnFailed: 'failed to start',
    signalLabel: 'signal {signal}',
    noOutput: '(no output)',
    foldedFooter: '… {count} earlier lines folded · /shell {id} to view full output',
    truncatedFooter: '… output exceeded {limit} chars; rest not captured · /shell {id} to view captured output',
    foldedTruncatedFooter: '… {count} earlier lines folded; output exceeded {limit} chars · /shell {id} to view captured output',
    usageHint: 'Usage: ! <command> · runs locally in the session working directory, not sent to the model',
    runningHint: 'Shell running · Esc to interrupt',
    queuedHint: 'Shell queued ({count}) · Esc interrupts the active command',
    interruptedHint: 'Local shell command interrupted',
    cardBlockedHint: 'Resolve the active approval or questionnaire card first',
    sessionSwitchingHint: 'Session switch in progress; try the shell command again shortly',
    cleaningUpHint: 'Local command is finishing cleanup; please wait',
    shellRunningBlockHint: 'A shell command is running · press Esc to interrupt it first',
    viewerTitle: 'Local shell output #{id}',
    viewerUsage: 'Usage: /shell [last|<id>] (view full output of the latest or numbered local shell command)',
    viewerEmpty: 'No local shell commands yet · start with ! <command>',
    viewerNotFound: 'Local shell command #{id} not found',
    viewerTruncated: 'Output exceeded {limit} characters; only the first {limit} were captured',
    viewerNoOutput: '(no output)',
    viewerHint: '↑↓ scroll · PgUp/PgDn page · Esc close',
    viewerCloseHint: 'Esc close',
    viewerPosition: 'lines {start}-{end} of {total}',
  },
} as const

export type ShellCopyKey = keyof typeof COPY.en

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => {
    const value = params[key]
    return value === undefined ? match : String(value)
  })
}

export function getShellCopy(locale: UiLocale = 'en'): (key: ShellCopyKey, params?: Record<string, string | number>) => string {
  const table = locale === 'zh' ? COPY.zh : COPY.en
  return (key, params) => interpolate(table[key] ?? COPY.en[key] ?? key, params)
}

export type ShellCommandStatus =
  | 'running'
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'timed-out'
  | 'spawn-failed'

export interface ShellCommandRecord {
  id: number
  command: string
  cwd: string
  startedAt: number
  timeoutMs: number
  output: string
  outputTruncated: boolean
  revision: number
  status: ShellCommandStatus
  exitCode: number | null
  signal: NodeJS.Signals | null
  durationMs: number
  timedOut: boolean
  cancelled: boolean
  spawnError?: string
}

export interface LocalShellResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  durationMs: number
  timedOut: boolean
  cancelled: boolean
  output: string
  outputTruncated: boolean
  spawnError?: string
}

export interface LocalShellRunOptions {
  command: string
  cwd: string
  env?: NodeJS.ProcessEnv
  shell?: string
  timeoutMs?: number
  maxOutputChars?: number
  /** Grace period between SIGTERM and SIGKILL when cancelling/timing out (default 800ms). */
  killGraceMs?: number
  /** Bounded wait after the shell leader exits before settling when orphan pipes stay open (default 1500ms). */
  exitFallbackMs?: number
  onOutput?: (snapshot: { output: string; outputTruncated: boolean }) => void
}

export interface LocalShellHandle {
  readonly pid: number | undefined
  readonly promise: Promise<LocalShellResult>
  /** Request graceful cancellation; false when the command already exited or timed out. */
  cancel: () => boolean
  /** Immediately SIGKILL the process group (used on application exit). */
  kill: () => void
}

export function resolveLocalShell(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SHELL?.trim()
  return configured && configured.length > 0 ? configured : '/bin/sh'
}

export function resolveLocalShellTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  override?: number,
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.floor(override)
  }
  const raw = env.DSH_CLI_SHELL_TIMEOUT_MS?.trim()
  if (raw) {
    const value = Number(raw)
    if (Number.isFinite(value) && value > 0 && Math.floor(value) === value) return value
  }
  return DEFAULT_SHELL_TIMEOUT_MS
}

/**
 * Incrementally sanitizes command output with a streaming state machine so
 * escape/control sequences spanning chunks stay fully suppressed:
 * - strips 7-bit and C1 CSI/OSC/DCS/APC/PM/SOS sequences (including overlong ones)
 * - drops remaining C0/C1 control characters (U+007F–U+009F), keeping NEL as newline
 * - normalizes CR/CRLF to newlines and expands tabs
 */
export class ShellOutputSanitizer {
  private pendingCR = false
  private state: 'normal' | 'esc' | 'csi' | 'osc' | 'string' = 'normal'
  private stringEsc = false

  write(chunk: string): string {
    if (chunk === '') return ''
    let input = chunk
    let out = ''
    if (this.pendingCR && this.state === 'normal') {
      this.pendingCR = false
      if (input.startsWith('\n')) input = input.slice(1)
      out += '\n'
    }
    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i]!
      const code = ch.charCodeAt(0)
      if (this.state === 'esc') {
        this.state = 'normal'
        if (code === 0x5b) this.state = 'csi'
        else if (code === 0x5d) {
          this.state = 'osc'
          this.stringEsc = false
        } else if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) {
          this.state = 'string'
          this.stringEsc = false
        }
        continue
      }
      if (this.state === 'csi') {
        if (code >= 0x40 && code <= 0x7e) this.state = 'normal'
        continue
      }
      if (this.state === 'osc' || this.state === 'string') {
        if (code === 0x07 || code === 0x9c) {
          this.state = 'normal'
          this.stringEsc = false
          continue
        }
        if (this.stringEsc) {
          this.stringEsc = false
          if (code === 0x5c) {
            this.state = 'normal'
            continue
          }
          if (code === 0x1b) this.stringEsc = true
          continue
        }
        if (code === 0x1b) {
          this.stringEsc = true
          continue
        }
        continue
      }
      if (code === 0x1b) {
        this.state = 'esc'
        continue
      }
      if (code === 0x9b) {
        this.state = 'csi'
        continue
      }
      if (code === 0x9d) {
        this.state = 'osc'
        this.stringEsc = false
        continue
      }
      if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
        this.state = 'string'
        this.stringEsc = false
        continue
      }
      if (code === 0x9c) continue
      if (code === 0x85) {
        out += '\n'
        continue
      }
      if (ch === '\r') {
        if (i === input.length - 1) {
          this.pendingCR = true
          continue
        }
        if (input[i + 1] === '\n') i += 1
        out += '\n'
        continue
      }
      if (ch === '\n') {
        out += '\n'
        continue
      }
      if (ch === '\t') {
        out += '    '
        continue
      }
      if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue
      out += ch
    }
    return out
  }

  finish(): string {
    let out = ''
    if (this.pendingCR) {
      this.pendingCR = false
      out += '\n'
    }
    this.state = 'normal'
    this.stringEsc = false
    return out
  }
}

function trimBrokenSurrogateTail(text: string): string {
  if (text.length === 0) return text
  const code = text.charCodeAt(text.length - 1)
  if (code >= 0xd800 && code <= 0xdbff) return text.slice(0, -1)
  return text
}

function trimBrokenSurrogateHead(text: string): string {
  if (text.length === 0) return text
  const code = text.charCodeAt(0)
  if (code >= 0xdc00 && code <= 0xdfff) return text.slice(1)
  return text
}

function escapeShellContextMarkers(text: string): string {
  return text.replace(/<(\/?local-shell-output\b)/gi, '&lt;$1')
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (!pid) return
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // Process already gone.
    }
  }
}

function isProcessGroupAlive(pid: number | undefined): boolean {
  if (!pid) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function runLocalShellCommand(options: LocalShellRunOptions): LocalShellHandle {
  const env = options.env ?? process.env
  const shell = options.shell ?? resolveLocalShell(env)
  const timeoutMs = options.timeoutMs ?? resolveLocalShellTimeoutMs(env)
  const maxOutputChars = Math.max(1, Math.floor(options.maxOutputChars ?? MAX_SHELL_OUTPUT_CHARS))
  const killGraceMs = Math.max(20, Math.floor(options.killGraceMs ?? 800))
  const exitFallbackMs = Math.max(100, Math.floor(options.exitFallbackMs ?? 1500))
  const startedAt = Date.now()
  const sanitizer = new ShellOutputSanitizer()

  let output = ''
  let outputTruncated = false
  let exitCode: number | null = null
  let signal: NodeJS.Signals | null = null
  let timedOut = false
  let cancelled = false
  let spawnError: string | undefined
  let sawExit = false
  let settled = false
  let settling = false
  let killTimer: ReturnType<typeof setTimeout> | null = null
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null
  let groupPollTimer: ReturnType<typeof setInterval> | null = null

  let resolvePromise!: (result: LocalShellResult) => void
  const promise = new Promise<LocalShellResult>((resolve) => {
    resolvePromise = resolve
  })

  const notifyOutput = (): void => {
    if (!options.onOutput) return
    try {
      options.onOutput({ output, outputTruncated })
    } catch {
      // UI callbacks must never break command completion.
    }
  }

  const appendClean = (clean: string): void => {
    if (clean === '') return
    if (settled || outputTruncated) return
    let text = clean
    if (output.length + text.length > maxOutputChars) {
      const room = maxOutputChars - output.length
      text = room > 0 ? trimBrokenSurrogateTail(text.slice(0, room)) : ''
      outputTruncated = true
    }
    if (text.length > 0) {
      output += text
      notifyOutput()
    } else if (outputTruncated) {
      notifyOutput()
    }
  }

  const appendChunk = (chunk: string): void => {
    if (settled) return
    appendClean(sanitizer.write(chunk))
  }

  const childEnv: NodeJS.ProcessEnv = { ...env, PWD: options.cwd }
  // OSC 7577 security: never pass the terminal's resume token to child processes.
  delete childEnv.OSC7577_TOKEN

  let child: ChildProcess
  try {
    child = spawn(shell, ['-c', options.command], {
      cwd: options.cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    resolvePromise({
      exitCode: null,
      signal: null,
      durationMs: 0,
      timedOut: false,
      cancelled: false,
      output: '',
      outputTruncated: false,
      spawnError: message,
    })
    return { pid: undefined, promise, cancel: () => false, kill: () => {} }
  }

  const cleanup = (): void => {
    if (timeoutTimer) clearTimeout(timeoutTimer)
    if (killTimer) clearTimeout(killTimer)
    if (fallbackTimer) clearTimeout(fallbackTimer)
    if (groupPollTimer) clearInterval(groupPollTimer)
    timeoutTimer = null
    killTimer = null
    fallbackTimer = null
    groupPollTimer = null
  }

  const detachStreams = (): void => {
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue
      stream.removeAllListeners('data')
      stream.destroy()
    }
  }

  const settle = (): void => {
    if (settled || settling) return
    settling = true
    const tail = sanitizer.finish()
    if (tail !== '') appendClean(tail)
    settled = true
    settling = false
    cleanup()
    detachStreams()
    resolvePromise({
      exitCode,
      signal,
      durationMs: Math.max(0, Date.now() - startedAt),
      timedOut,
      cancelled,
      output,
      outputTruncated,
      ...(spawnError !== undefined ? { spawnError } : {}),
    })
  }

  const armFallback = (ms: number): void => {
    if (fallbackTimer) return
    fallbackTimer = setTimeout(() => {
      settle()
    }, ms)
  }

  const terminate = (): void => {
    killProcessGroup(child, 'SIGTERM')
    if (killTimer) return
    killTimer = setTimeout(() => {
      killProcessGroup(child, 'SIGKILL')
    }, killGraceMs)
  }

  const finishWhenGroupGone = (): void => {
    if (settled) return
    const pid = child.pid
    if (pid && isProcessGroupAlive(pid) && (sawExit || timedOut || cancelled)) {
      if (!groupPollTimer) {
        groupPollTimer = setInterval(() => {
          if (settled) return
          if (!isProcessGroupAlive(pid)) {
            if (groupPollTimer) clearInterval(groupPollTimer)
            groupPollTimer = null
            settle()
          }
        }, 25)
      }
      return
    }
    settle()
  }

  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => appendChunk(chunk))
  child.stderr?.on('data', (chunk: string) => appendChunk(chunk))

  child.on('error', (err: Error) => {
    if (spawnError !== undefined) return
    spawnError = err.message
    if (!sawExit) settle()
  })

  child.on('exit', (code, sig) => {
    sawExit = true
    exitCode = code
    signal = sig
    if (!timedOut && !cancelled && isProcessGroupAlive(child.pid)) {
      // Leader exited normally: give co-processes in the group a bounded TERM grace.
      killProcessGroup(child, 'SIGTERM')
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killProcessGroup(child, 'SIGKILL')
        }, killGraceMs)
      }
    }
    armFallback(timedOut || cancelled ? 3000 : exitFallbackMs)
  })

  child.on('close', (code, sig) => {
    if (!sawExit) {
      exitCode = code
      signal = sig
    }
    if (!settled) {
      const tail = sanitizer.finish()
      if (tail !== '') appendClean(tail)
    }
    finishWhenGroupGone()
  })

  timeoutTimer = setTimeout(() => {
    if (settled || sawExit || cancelled) return
    timedOut = true
    terminate()
    armFallback(3000)
  }, timeoutMs)

  const cancel = (): boolean => {
    if (settled || sawExit || timedOut) return false
    if (cancelled) return true
    cancelled = true
    terminate()
    armFallback(3000)
    return true
  }

  const kill = (): void => {
    if (settled) return
    cancelled = true
    if (timeoutTimer) {
      clearTimeout(timeoutTimer)
      timeoutTimer = null
    }
    if (killTimer) {
      clearTimeout(killTimer)
      killTimer = null
    }
    killProcessGroup(child, 'SIGKILL')
    if (fallbackTimer) {
      clearTimeout(fallbackTimer)
      fallbackTimer = null
    }
    armFallback(Math.min(500, killGraceMs + 200))
  }

  return {
    get pid() {
      return child.pid
    },
    promise,
    cancel,
    kill,
  }
}

export function splitShellOutputLines(output: string): string[] {
  if (output === '') return []
  const lines = output.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

export function formatShellDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '0ms'
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`
  const totalSeconds = Math.round(durationMs / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}m${seconds}s`
}

export function formatShellTimeoutLimit(timeoutMs: number): string {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return '0s'
  if (timeoutMs < 1000) return `${Math.max(1, Math.round(timeoutMs))}ms`
  const seconds = Math.max(1, Math.round(timeoutMs / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds % 60 === 0) return `${seconds / 60}m`
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`
}

export function formatShellMeta(record: ShellCommandRecord, locale: UiLocale): string {
  const t = getShellCopy(locale)
  if (record.status === 'running') return t('running')
  const parts: string[] = []
  if (record.status === 'cancelled') parts.push(t('cancelled'))
  else if (record.status === 'timed-out') {
    parts.push(t('timedOut', { limit: formatShellTimeoutLimit(record.timeoutMs) }))
  } else if (record.status === 'spawn-failed') parts.push(t('spawnFailed'))
  else if (record.status === 'failed') parts.push(t('failed'))
  if (record.exitCode !== null && Number.isInteger(record.exitCode)) {
    parts.push(t('exitCode', { code: record.exitCode }))
  } else if (
    record.signal &&
    (record.status === 'failed' || record.status === 'success' || record.status === 'spawn-failed')
  ) {
    parts.push(t('signalLabel', { signal: record.signal }))
  }
  parts.push(formatShellDuration(record.durationMs))
  return parts.join(' · ')
}

function compactCommand(command: string): string {
  return command.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
}

export function formatShellBlockLines(record: ShellCommandRecord, locale: UiLocale): string[] {
  const t = getShellCopy(locale)
  const lines: string[] = []
  const failed = record.status === 'failed' || record.status === 'timed-out' || record.status === 'spawn-failed'
  const icon = failed
    ? semantic.error('✗')
    : record.status === 'success'
      ? semantic.success('✓')
      : record.status === 'cancelled'
        ? semantic.warning('■')
        : semantic.accent('…')
  const command = paint(`! ${compactCommand(record.command)}`, { bold: true })
  const meta = formatShellMeta(record, locale)
  const metaStyled = failed ? paint(` · ${meta}`, { color: 1 }) : semantic.muted(` · ${meta}`)
  lines.push(`${icon} ${command}${metaStyled}`)

  if (record.status === 'spawn-failed') {
    if (record.spawnError !== undefined && record.spawnError !== '') {
      lines.push(paint(`  ${record.spawnError}`, { color: 1 }))
    }
    return lines
  }

  const allLines = splitShellOutputLines(record.output)
  if (allLines.length === 0) {
    if (record.status !== 'running') lines.push(semantic.muted(`  ${t('noOutput')}`))
    return lines
  }
  const preview = allLines.slice(-SHELL_PREVIEW_LINES)
  for (const line of preview) lines.push(`  ${line}`)
  const omitted = allLines.length - preview.length
  if (omitted > 0 && record.outputTruncated) {
    lines.push(
      semantic.muted(
        `  ${t('foldedTruncatedFooter', { count: omitted, limit: MAX_SHELL_OUTPUT_CHARS, id: record.id })}`,
      ),
    )
  } else if (omitted > 0) {
    lines.push(semantic.muted(`  ${t('foldedFooter', { count: omitted, id: record.id })}`))
  } else if (record.outputTruncated) {
    lines.push(
      semantic.muted(`  ${t('truncatedFooter', { limit: MAX_SHELL_OUTPUT_CHARS, id: record.id })}`),
    )
  }
  return lines
}

export class ShellCommandBlock implements Component {
  private cachedKey = ''
  private cached: readonly string[] = []

  constructor(
    private readonly record: ShellCommandRecord,
    private readonly locale: UiLocale,
  ) {}

  invalidate(): void {
    this.cachedKey = ''
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, Math.floor(width) || 1)
    const key = `${w}|${this.record.revision}|${this.record.status}`
    if (key === this.cachedKey) return this.cached
    this.cachedKey = key
    this.cached = formatShellBlockLines(this.record, this.locale).map((line) =>
      truncateToWidth(line, w, '…'),
    )
    return this.cached
  }
}

function contextStatus(record: ShellCommandRecord): string {
  if (record.cancelled) return 'interrupted'
  if (record.spawnError !== undefined) return 'failed to start'
  if (record.timedOut) return `timed out after ${record.timeoutMs}ms`
  if (record.status === 'success' || record.exitCode === 0) return 'completed'
  if (record.signal) return `failed (signal ${record.signal})`
  if (record.exitCode !== null) return `failed (exit ${record.exitCode})`
  return 'failed'
}

function capContextOutput(record: ShellCommandRecord): string {
  let text = record.output.replace(/\n+$/, '')
  let prefix = ''
  if (text.length > SHELL_CONTEXT_OUTPUT_CHARS) {
    text = trimBrokenSurrogateHead(text.slice(-SHELL_CONTEXT_OUTPUT_CHARS))
    prefix = `[earlier output omitted; showing last ${SHELL_CONTEXT_OUTPUT_CHARS} characters]\n`
  }
  text = escapeShellContextMarkers(text)
  if (record.outputTruncated) {
    text += `${text.length > 0 ? '\n' : ''}[output capture stopped at ${MAX_SHELL_OUTPUT_CHARS} characters]`
  }
  return `${prefix}${text.length > 0 ? text : '(no output)'}`
}

function formatContextCommand(command: string): { value: string; truncated: boolean } {
  const normalized = command
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
  const escaped = escapeShellContextMarkers(normalized)
  if (escaped.length <= SHELL_CONTEXT_COMMAND_CHARS) {
    return { value: escaped, truncated: false }
  }
  const head = trimBrokenSurrogateTail(escaped.slice(0, SHELL_CONTEXT_COMMAND_CHARS))
  return { value: `${head}…`, truncated: true }
}

function formatShellContextEntry(record: ShellCommandRecord): string {
  const command = formatContextCommand(record.command)
  const cwd = escapeShellContextMarkers(record.cwd.replace(/[\r\n]+/g, ' '))
  const lines = [
    `<local-shell-output id="${record.id}">`,
    `command: ${command.value}`,
    `cwd: ${cwd}`,
    `status: ${contextStatus(record)}`,
    `exit_code: ${record.exitCode === null ? 'null' : record.exitCode}`,
    `duration_ms: ${Math.round(record.durationMs)}`,
  ]
  if (command.truncated) lines.push('command_truncated: true')
  if (record.signal) lines.push(`signal: ${record.signal}`)
  if (record.outputTruncated) lines.push('output_truncated: true')
  lines.push('output:', capContextOutput(record), '</local-shell-output>')
  return lines.join('\n')
}

export function formatShellContextBlock(
  records: readonly ShellCommandRecord[],
  omittedBefore = 0,
): string {
  if (records.length === 0 && omittedBefore === 0) return ''
  const selected: ShellCommandRecord[] = []
  let total = 0
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]
    if (!record) continue
    const commandHead =
      record.command.length > SHELL_CONTEXT_COMMAND_CHARS
        ? record.command.slice(0, SHELL_CONTEXT_COMMAND_CHARS)
        : record.command
    const commandMarkers = commandHead.match(/<\/?local-shell-output/gi)?.length ?? 0
    const estimatedCommand = Math.min(
      commandHead.length + commandMarkers * 3 + 1,
      SHELL_CONTEXT_COMMAND_CHARS + 1,
    )
    const outputTail =
      record.output.length > SHELL_CONTEXT_OUTPUT_CHARS
        ? record.output.slice(-SHELL_CONTEXT_OUTPUT_CHARS)
        : record.output
    const outputMarkers = outputTail.match(/<\/?local-shell-output/gi)?.length ?? 0
    const estimatedOutput = outputTail.length + outputMarkers * 3
    const size = estimatedOutput + estimatedCommand + 256
    if (selected.length > 0 && total + size > SHELL_CONTEXT_TOTAL_CHARS) break
    selected.unshift(record)
    total += Math.min(size, SHELL_CONTEXT_TOTAL_CHARS)
  }
  const blocks = selected.map(formatShellContextEntry)
  const omitted = Math.max(0, omittedBefore) + (records.length - selected.length)
  if (omitted > 0) blocks.unshift(`[${omitted} earlier local shell outputs omitted]`)
  return blocks.join('\n\n')
}

function padFullLine(line: string, width: number): string {
  const clipped = truncateToWidth(line, width, '')
  const gap = Math.max(0, width - visibleWidth(clipped))
  return gap > 0 ? clipped + ' '.repeat(gap) : clipped
}

export interface ShellOutputViewerOptions {
  locale: UiLocale
  getRows: () => number
  onClose: () => void
  requestRender: () => void
}

export class ShellOutputViewer implements Component, Focusable {
  focused = false
  private top = 0
  private pageSize = 1
  private cachedKey = ''
  private cached: readonly string[] = []
  private wrappedKey = ''
  private wrapped: string[] = []

  constructor(
    private readonly record: ShellCommandRecord,
    private readonly options: ShellOutputViewerOptions,
  ) {}

  invalidate(): void {
    this.cachedKey = ''
    this.wrappedKey = ''
  }

  private ensureWrapped(width: number): string[] {
    const contentWidth = Math.max(1, width - 2)
    const key = `${width}|${this.record.revision}|${this.record.status}|${this.record.output.length}`
    if (key === this.wrappedKey) return this.wrapped
    const rawLines = splitShellOutputLines(this.record.output)
    const lines: string[] = []
    if (rawLines.length === 0) {
      if (this.record.status === 'spawn-failed' && this.record.spawnError) {
        for (const seg of wrapTextWithAnsi(this.record.spawnError, contentWidth)) lines.push(seg)
      } else {
        lines.push(getShellCopy(this.options.locale)('viewerNoOutput'))
      }
    } else {
      for (const raw of rawLines) {
        if (raw === '') {
          lines.push('')
          continue
        }
        const segments = wrapTextWithAnsi(raw, contentWidth)
        if (segments.length === 0) lines.push('')
        else for (const seg of segments) lines.push(seg)
      }
    }
    this.wrappedKey = key
    this.wrapped = lines
    return lines
  }

  private clampTop(top: number, total: number, bodyRows: number): number {
    const maxTop = Math.max(0, total - bodyRows)
    return Math.max(0, Math.min(maxTop, top))
  }

  handleInput(data: string): void {
    if (data === '' || isKeyRelease(data)) return
    const printable = decodePrintableKey(data)
    const key = printable ?? data
    if (data === '\x1b' || matchesKey(data, 'escape') || key === 'q') {
      this.options.onClose()
      return
    }
    const total = this.wrapped.length
    if (total === 0) return
    let next = this.top
    if (matchesKey(data, 'up') || key === 'k') next -= 1
    else if (matchesKey(data, 'down') || key === 'j') next += 1
    else if (data === '\x1b[5~' || matchesKey(data, 'pageUp')) next -= this.pageSize
    else if (data === '\x1b[6~' || matchesKey(data, 'pageDown')) next += this.pageSize
    else if (matchesKey(data, 'home') || data === '\x1b[H' || data === '\x1b[1~') next = 0
    else if (matchesKey(data, 'end') || data === '\x1b[F' || data === '\x1b[4~') {
      next = Math.max(0, total - this.pageSize)
    } else return
    const clamped = this.clampTop(next, total, this.pageSize)
    if (clamped === this.top) return
    this.top = clamped
    this.options.requestRender()
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, Math.floor(width) || 1)
    const rows = Math.max(1, Math.floor(this.options.getRows()) || 1)
    const key = `${w}|${rows}|${this.top}|${this.record.revision}|${this.record.status}|${this.record.output.length}`
    if (key === this.cachedKey) return this.cached
    const t = getShellCopy(this.options.locale)
    const content = this.ensureWrapped(w)
    const failed = this.record.status === 'failed' || this.record.status === 'timed-out' || this.record.status === 'spawn-failed'
    const titleRaw = `${t('viewerTitle', { id: this.record.id })} · ${formatShellMeta(this.record, this.options.locale)}`
    const title = failed ? semantic.error(titleRaw) : semantic.primaryBold(titleRaw)
    const commandLine = paint(`! ${compactCommand(this.record.command)}`, { bold: true })
    const header: string[] = [padFullLine(title, w), padFullLine(commandLine, w)]
    if (this.record.outputTruncated) {
      header.push(
        padFullLine(
          semantic.warning(t('viewerTruncated', { limit: MAX_SHELL_OUTPUT_CHARS })),
          w,
        ),
      )
    }
    if (rows >= 8) header.push(padFullLine(semantic.muted(`cwd: ${this.record.cwd}`), w))
    if (rows >= 10) header.push(padFullLine(semantic.muted('─'.repeat(Math.max(1, w))), w))

    if (rows <= header.length + 1) {
      const fallback = [padFullLine(title, w), padFullLine(semantic.muted(t('viewerHint')), w)].slice(0, rows)
      this.cachedKey = key
      this.cached = fallback
      return fallback
    }

    const bodyRows = Math.max(1, rows - header.length - 1)
    this.pageSize = bodyRows
    this.top = this.clampTop(this.top, content.length, bodyRows)
    const start = content.length === 0 ? 0 : this.top + 1
    const end = Math.min(content.length, this.top + bodyRows)
    const position =
      content.length === 0 ? '' : t('viewerPosition', { start, end, total: content.length })
    const footerCandidates = [
      position === '' ? t('viewerHint') : `${position} · ${t('viewerHint')}`,
      position === '' ? t('viewerCloseHint') : `${position} · ${t('viewerCloseHint')}`,
      t('viewerCloseHint'),
    ]
    const footer =
      footerCandidates.find((candidate) => visibleWidth(candidate) <= w) ??
      footerCandidates[footerCandidates.length - 1] ??
      ''

    const lines: string[] = [...header]
    for (let index = 0; index < bodyRows; index += 1) {
      const text = content[this.top + index]
      lines.push(padFullLine(text === undefined ? '' : `  ${text}`, w))
    }
    lines.push(padFullLine(semantic.muted(truncateToWidth(footer, w, '…')), w))
    this.cachedKey = key
    this.cached = lines
    return lines
  }
}
