/**
 * Terminal status (OSC 7501) and program resume (OSC 7577) protocol encoder
 * and stateful reporter for Rex and other supporting terminals.
 *
 * Specs:
 * - Program Status Protocol (OSC 7501): https://www.superlogical.com/rex/docs/build/program-status
 * - Program Resume Protocol (OSC 7577): https://www.superlogical.com/rex/docs/build/program-resume
 */

import { createHash } from 'node:crypto'

export const TERMINAL_STATUS_APP = 'pi'
export const OSC_7577_TOKEN_ENV = 'OSC7577_TOKEN'

export const OSC_7501_MAX_SEQ_BYTES = 4096
export const OSC_7501_MAX_TITLE_DECODED_BYTES = 192
export const OSC_7501_MAX_MSG_DECODED_BYTES = 2048

export const OSC_7577_MAX_SEQ_BYTES = 2048
export const OSC_7577_MAX_ARGV = 64

const OSC_PREFIX_7501 = '\x1b]7501;'
const OSC_PREFIX_7577 = '\x1b]7577;'
const OSC_ST = '\x1b\\'

const APP_ID_RE = /^[A-Za-z0-9_.+-]{1,32}$/
const SEGMENT_RE = /^[A-Za-z0-9_.+-]{1,32}$/
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/

export type ProgramStatusState = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear'
export type ProgramBlockedKind = 'permission' | 'question' | 'auth'

export interface ProgramStatusReport {
  state: ProgramStatusState
  app?: string
  id?: string
  kind?: ProgramBlockedKind
  progress?: number
  title?: string
  msg?: string
}

export interface ProgramResumeReportInput {
  token: string
  pid: number
  argv: readonly string[]
  cwd?: string
  time?: number
}

export interface ProgramResumeClearInput {
  token: string
  pid: number
  time?: number
}

function isValidStatusId(id: string): boolean {
  if (id.length === 0 || id.length > 128) return false
  const segments = id.split('/')
  if (segments.length > 8) return false
  return segments.every((seg) => SEGMENT_RE.test(seg))
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let out = ''
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return out
}

/**
 * Collapses whitespace/newlines to single spaces, strips all C0/C1/DEL control
 * characters forbidden by OSC 7501/7577, and truncates safely by UTF-8 byte length.
 */
export function sanitizeOscText(text: string, maxBytes: number): string {
  const collapsed = text
    .replace(/[\r\n\t]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return truncateUtf8Bytes(collapsed, maxBytes)
}

export function sanitizeStatusSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.+-]/g, '_').slice(0, 32)
  return cleaned.length > 0 ? cleaned : 'task'
}

export function stripOsc7577Token(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!(OSC_7577_TOKEN_ENV in env)) return env
  const copy: NodeJS.ProcessEnv = { ...env }
  delete copy[OSC_7577_TOKEN_ENV]
  return copy
}

export function encodeOsc7501(report: ProgramStatusReport): string | null {
  if (report.id !== undefined && !isValidStatusId(report.id)) {
    return null
  }

  const pairs: string[] = [`state=${report.state}`]

  if (report.id !== undefined) {
    pairs.push(`id=${report.id}`)
  }

  if (report.state !== 'clear') {
    if (report.state === 'blocked' && report.kind !== undefined) {
      pairs.push(`kind=${report.kind}`)
    }
    if (
      (report.state === 'working' || report.state === 'blocked') &&
      report.progress !== undefined &&
      Number.isInteger(report.progress) &&
      report.progress >= 0 &&
      report.progress <= 100
    ) {
      pairs.push(`progress=${report.progress}`)
    }
    if (report.app !== undefined && APP_ID_RE.test(report.app)) {
      pairs.push(`app=${report.app}`)
    }
    if (report.title !== undefined) {
      const cleanTitle = sanitizeOscText(report.title, OSC_7501_MAX_TITLE_DECODED_BYTES)
      if (cleanTitle.length > 0) {
        pairs.push(`title=${Buffer.from(cleanTitle, 'utf8').toString('base64')}`)
      }
    }
    if (report.msg !== undefined) {
      const cleanMsg = sanitizeOscText(report.msg, OSC_7501_MAX_MSG_DECODED_BYTES)
      if (cleanMsg.length > 0) {
        const baseSeqLen =
          OSC_PREFIX_7501.length +
          pairs.join(':').length +
          ':msg='.length +
          OSC_ST.length
        const maxEncodedBytes = OSC_7501_MAX_SEQ_BYTES - baseSeqLen
        if (maxEncodedBytes >= 4) {
          const maxDecodedBytes = Math.min(
            OSC_7501_MAX_MSG_DECODED_BYTES,
            Math.floor(maxEncodedBytes / 4) * 3,
          )
          const fitted = truncateUtf8Bytes(cleanMsg, maxDecodedBytes)
          if (fitted.length > 0) {
            pairs.push(`msg=${Buffer.from(fitted, 'utf8').toString('base64')}`)
          }
        }
      }
    }
  }

  const seq = `${OSC_PREFIX_7501}${pairs.join(':')}${OSC_ST}`
  if (Buffer.byteLength(seq, 'utf8') > OSC_7501_MAX_SEQ_BYTES) {
    return null
  }
  return seq
}

function isAbsolutePosixOrWindowsPath(value: string): boolean {
  if (value.startsWith('/')) return true
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (value.startsWith('\\\\')) return true
  return false
}

function isValidResumeProgram(program: string): boolean {
  if (program.length === 0 || CONTROL_CHAR_RE.test(program)) return false
  if (isAbsolutePosixOrWindowsPath(program)) return true
  if (program.startsWith('-')) return false
  if (program.includes('/') || program.includes('\\') || program.includes(':')) return false
  return true
}

function computeOsc7577Mac(body: string, token: string): string {
  return createHash('sha256').update(`${body}:${token}`, 'utf8').digest('hex')
}

export function encodeOsc7577Report(input: ProgramResumeReportInput): string | null {
  const { token, pid, argv, cwd } = input
  if (!token || !Number.isSafeInteger(pid) || pid <= 0) return null

  const time = input.time ?? Math.floor(Date.now() / 1000)
  if (!Number.isSafeInteger(time) || time <= 0) return null

  if (argv.length === 0 || argv.length > OSC_7577_MAX_ARGV) return null
  if (!isValidResumeProgram(argv[0]!)) return null
  for (const arg of argv) {
    if (CONTROL_CHAR_RE.test(arg)) return null
  }

  if (cwd !== undefined) {
    if (cwd.length === 0 || CONTROL_CHAR_RE.test(cwd) || !isAbsolutePosixOrWindowsPath(cwd)) {
      return null
    }
  }

  const encodedArgs = argv.map((arg) => Buffer.from(arg, 'utf8').toString('base64')).join(',')
  const parts = [`pid=${pid}`, `time=${time}`, `argv=${encodedArgs}`]
  if (cwd !== undefined) {
    parts.push(`cwd=${Buffer.from(cwd, 'utf8').toString('base64')}`)
  }

  const body = parts.join(':')
  const mac = computeOsc7577Mac(body, token)
  const seq = `${OSC_PREFIX_7577}${body}:mac=${mac}${OSC_ST}`
  if (Buffer.byteLength(seq, 'utf8') > OSC_7577_MAX_SEQ_BYTES) {
    return null
  }
  return seq
}

export function encodeOsc7577Clear(input: ProgramResumeClearInput): string | null {
  const { token, pid } = input
  if (!token || !Number.isSafeInteger(pid) || pid <= 0) return null

  const time = input.time ?? Math.floor(Date.now() / 1000)
  if (!Number.isSafeInteger(time) || time <= 0) return null

  const body = `pid=${pid}:time=${time}:clear=1`
  const mac = computeOsc7577Mac(body, token)
  return `${OSC_PREFIX_7577}${body}:mac=${mac}${OSC_ST}`
}

export interface TerminalProtocolReporterOptions {
  write: (data: string) => void
  app?: string
  env?: NodeJS.ProcessEnv
  pid?: number
  nowSeconds?: () => number
  resumeCommand?: string
}

export class TerminalProtocolReporter {
  private readonly writeFn: (data: string) => void
  private readonly app: string
  private readonly resumeToken: string | undefined
  private readonly pid: number
  private readonly nowSeconds: () => number
  private readonly resumeCommand: string

  private lastRootStatusSeq: string | null = null
  private readonly activeSubagentIds = new Set<string>()
  private lastResumeKey: string | null = null
  private lastResumeTime = 0
  private hasReportedResume = false

  constructor(options: TerminalProtocolReporterOptions) {
    this.writeFn = options.write
    this.app = options.app ?? TERMINAL_STATUS_APP
    const token = (options.env ?? process.env)[OSC_7577_TOKEN_ENV]?.trim()
    this.resumeToken = token && token.length > 0 ? token : undefined
    this.pid = options.pid ?? process.pid
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000))
    this.resumeCommand = options.resumeCommand ?? 'dsc'
  }

  private safeWrite(seq: string | null): void {
    if (!seq) return
    try {
      this.writeFn(seq)
    } catch {
      // Never throw when terminal output is closed or unavailable.
    }
  }

  private nextMonotonicTime(): number {
    const now = this.nowSeconds()
    const next = now >= this.lastResumeTime ? now : this.lastResumeTime
    this.lastResumeTime = next
    return next
  }

  reportStatus(report: Omit<ProgramStatusReport, 'app' | 'id'>): void {
    const seq = encodeOsc7501({
      ...report,
      ...(report.state !== 'clear' ? { app: this.app } : {}),
    })
    if (!seq || seq === this.lastRootStatusSeq) return
    this.lastRootStatusSeq = seq
    this.safeWrite(seq)
  }

  reportSubagent(
    agentSessionId: string,
    report: Omit<ProgramStatusReport, 'app' | 'id'>,
  ): void {
    const id = `subagent/${sanitizeStatusSegment(agentSessionId)}`
    const seq = encodeOsc7501({ ...report, id })
    if (!seq) return
    if (report.state === 'clear') {
      this.activeSubagentIds.delete(id)
    } else {
      this.activeSubagentIds.add(id)
    }
    this.safeWrite(seq)
  }

  clearSubagents(): void {
    if (this.activeSubagentIds.size === 0) return
    const ids = [...this.activeSubagentIds]
    this.activeSubagentIds.clear()
    for (const id of ids) {
      this.safeWrite(encodeOsc7501({ state: 'clear', id }))
    }
  }

  clearStatus(): void {
    this.activeSubagentIds.clear()
    const seq = encodeOsc7501({ state: 'clear' })
    if (!seq || seq === this.lastRootStatusSeq) return
    this.lastRootStatusSeq = seq
    this.safeWrite(seq)
  }

  reportResume(sessionId: string, cwd: string, extraArgs: readonly string[] = []): void {
    if (!this.resumeToken || !sessionId) return
    const argv = [this.resumeCommand, '--resume', sessionId, ...extraArgs]
    const key = `${cwd}\0${argv.join('\0')}`
    if (key === this.lastResumeKey) return

    const seq = encodeOsc7577Report({
      token: this.resumeToken,
      pid: this.pid,
      argv,
      cwd,
      time: this.nextMonotonicTime(),
    })

    if (!seq) {
      // Spec: if new command exceeds limits or is unreportable, clear previous record.
      this.clearResume()
      return
    }

    this.lastResumeKey = key
    this.hasReportedResume = true
    this.safeWrite(seq)
  }

  clearResume(): void {
    if (!this.resumeToken || !this.hasReportedResume) return
    this.lastResumeKey = null
    this.hasReportedResume = false
    const seq = encodeOsc7577Clear({
      token: this.resumeToken,
      pid: this.pid,
      time: this.nextMonotonicTime(),
    })
    this.safeWrite(seq)
  }
}
