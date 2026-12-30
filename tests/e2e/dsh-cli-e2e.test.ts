import '../setup-state-dir.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { stripTerminalSequences, type ProgramStatus, type Terminal } from '@earendil-works/pi-tui'
import { loadUserPrefs, saveUserPrefs } from '../../dist/cli/args.js'
import { collectUserConfiguredAuxiliaryRowIds } from '../../dist/cli/auxiliary-patch-file.js'
import { runCli, type RunCliResult } from '../../dist/index.js'

const DSH_BIN = process.env.DSH_CLI_DSH_BIN?.trim() || '/opt/homebrew/bin/dsh'
const DSH_VERSION = execFileSync(DSH_BIN, ['--version'], { encoding: 'utf8' }).trim()
const HERE = path.dirname(fileURLToPath(import.meta.url))
const STUBBORN_MCP = path.join(HERE, 'fixtures', 'stubborn-mcp.mjs')
const APPROVAL_GATE = path.resolve(HERE, '../smoke/fixtures/approval-gate.mjs')

function findDshRoot(): string {
  let cursor = fs.realpathSync(DSH_BIN)
  if (fs.statSync(cursor).isFile()) cursor = path.dirname(cursor)
  for (;;) {
    const pkgPath = path.join(cursor, 'package.json')
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: string }
      if (parsed.name === '@deepseek-ai/dsh') return cursor
    } catch {
      // walk up
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) throw new Error('Cannot locate @deepseek-ai/dsh package root')
    cursor = parent
  }
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex')
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function cleanChildEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('DEEPSEEK_') ||
      key.startsWith('OPENAI_') ||
      key.startsWith('ANTHROPIC_') ||
      key.startsWith('DSH_CLI_') ||
      key === 'DSH_HOME'
    ) {
      delete env[key]
    }
  }
  return { ...env, ...extra }
}

class E2eMemoryTerminal implements Terminal {
  columns: number
  rows: number
  kittyProtocolActive = true
  private onInput?: (data: string) => void
  private chunks: string[] = []
  clear2J = 0
  clear3J = 0
  started = false
  stopped = false

  constructor(columns = 100, rows = 30) {
    this.columns = columns
    this.rows = rows
  }

  start(onInput: (data: string) => void, _onResize: () => void): void {
    this.onInput = onInput
    this.started = true
    this.stopped = false
  }

  stop(): void {
    this.stopped = true
    this.onInput = undefined
  }

  async drainInput(): Promise<void> {}

  write(data: string): void {
    this.chunks.push(data)
    const m2 = data.match(/\x1b\[2J/g)
    const m3 = data.match(/\x1b\[3J/g)
    if (m2) this.clear2J += m2.length
    if (m3) this.clear3J += m3.length
  }

  moveBy(_lines: number): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}
  setProgramStatus(_status: ProgramStatus): void {}

  emitInput(data: string): void {
    this.onInput?.(data)
  }

  resetClearCounters(): void {
    this.clear2J = 0
    this.clear3J = 0
  }

  resetRuntimeTracking(): void {
    this.chunks.length = 0
    this.resetClearCounters()
  }

  getAllOutput(): string {
    return this.chunks.join('')
  }
}

interface RecordedReq {
  marker?: string
  model: string
  reasoningEffort: string | null
  authHeader: string
  skillBodies: string[]
  toolResultTexts: string[]
  allUserText: string
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((b) => {
      if (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text') {
        return String((b as { text?: unknown }).text ?? '')
      }
      return ''
    })
    .join('\n')
}

function sendSse(
  res: http.ServerResponse,
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number },
): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-e2e',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(usage ? { usage } : {}),
    })}\n\n`,
  )
}

async function startMockOpenAi(readmePath: string): Promise<{
  port: number
  requests: RecordedReq[]
  close: () => Promise<void>
}> {
  const requests: RecordedReq[] = []
  const MARKERS = [
    'E2E_CUSTOM_TURN',
    'E2E_MCP_TURN',
    'E2E_SKILLS_READ',
    'E2E_STREAM_CANCEL',
    'E2E_AFTER_CANCEL',
    'E2E_NEW_SESSION_MSG',
    'E2E_CLEAR_SESSION_MSG',
    'E2E_APPROVAL_TURN',
    'E2E_DEFAULT_TURN',
    'E2E_PARTIAL_TURN',
    'E2E_RESUME_CROSS',
    'E2E_CONTINUE_TURN',
  ] as const

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8')
      const body = JSON.parse(bodyRaw || '{}') as {
        model?: string
        reasoning_effort?: string
        messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>
      }
      const model = body.model ?? 'unknown'
      const reasoningEffort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : null
      const authHeader = String(req.headers.authorization ?? '')
      const messages = body.messages ?? []

      const userTexts = messages.filter((m) => m.role === 'user').map((m) => extractText(m.content))
      const toolTexts = messages.filter((m) => m.role === 'tool').map((m) => extractText(m.content))
      const allUserText = userTexts.join('\n')

      // Find the last marker present in user messages (ignore background session-title requests)
      let marker: string | undefined
      for (let i = userTexts.length - 1; i >= 0; i -= 1) {
        const txt = userTexts[i] ?? ''
        const found = MARKERS.find((m) => txt.includes(m))
        if (found) {
          marker = found
          break
        }
      }

      const skillBodies: string[] = []
      if (allUserText.includes('SKILL_ALPHA_BODY')) skillBodies.push('SKILL_ALPHA_BODY')
      if (allUserText.includes('SKILL_BETA_BODY')) skillBodies.push('SKILL_BETA_BODY')

      // Only track main user turns (skip background title generator prompts)
      if (marker) {
        requests.push({
          marker,
          model,
          reasoningEffort,
          authHeader,
          skillBodies,
          toolResultTexts: toolTexts,
          allUserText,
        })
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      })

      if (!marker) {
        sendSse(res, model, { role: 'assistant', content: 'E2E Session' })
        sendSse(res, model, {}, 'stop', { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 })
        res.end('data: [DONE]\n\n')
        return
      }

      // Check whether this request already carries the tool result for a given call id
      const hasToolResult = (callId: string): boolean =>
        messages.some((m) => m.role === 'tool' && m.tool_call_id === callId)

      if (marker === 'E2E_MCP_TURN' && !hasToolResult('call_mcp_1')) {
        sendSse(
          res,
          model,
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_mcp_1',
                type: 'function',
                function: {
                  name: 'mcp__e2emcp__echo_token',
                  arguments: JSON.stringify({ label: 'e2e-check' }),
                },
              },
            ],
          },
          'tool_calls',
        )
        res.end('data: [DONE]\n\n')
        return
      }

      if (marker === 'E2E_SKILLS_READ' && !hasToolResult('call_read_1')) {
        sendSse(
          res,
          model,
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_read_1',
                type: 'function',
                function: {
                  name: 'read',
                  arguments: JSON.stringify({ file_path: readmePath }),
                },
              },
            ],
          },
          'tool_calls',
        )
        res.end('data: [DONE]\n\n')
        return
      }

      if (marker === 'E2E_APPROVAL_TURN' && !hasToolResult('call_appr_1')) {
        sendSse(
          res,
          model,
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_appr_1',
                type: 'function',
                function: {
                  name: 'write',
                  arguments: JSON.stringify({
                    file_path: path.join(path.dirname(readmePath), 'smoke-approval-e2e.txt'),
                    content: 'approved-content\n',
                  }),
                },
              },
            ],
          },
          'tool_calls',
        )
        res.end('data: [DONE]\n\n')
        return
      }

      if (marker === 'E2E_STREAM_CANCEL') {
        let count = 0
        sendSse(res, model, { role: 'assistant', content: 'start ' })
        const timer = setInterval(() => {
          count += 1
          if (res.writableEnded || res.destroyed) {
            clearInterval(timer)
            return
          }
          sendSse(res, model, { content: `tok${count} ` })
          if (count >= 40) {
            clearInterval(timer)
            sendSse(res, model, {}, 'stop', { prompt_tokens: 40, completion_tokens: 40, total_tokens: 80 })
            res.end('data: [DONE]\n\n')
          }
        }, 40)
        res.on('close', () => clearInterval(timer))
        return
      }

      if (marker === 'E2E_SKILLS_READ') {
        // High-frequency token stream after read tool completes
        const tokens = Array.from({ length: 24 }, (_, i) => `chunk-${i + 1} `)
        sendSse(res, model, { role: 'assistant', content: 'Read OK: ' })
        let idx = 0
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(timer)
            return
          }
          const tok = tokens[idx]
          idx += 1
          if (tok) {
            sendSse(res, model, { content: tok })
          } else {
            clearInterval(timer)
            sendSse(res, model, {}, 'stop', { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 })
            res.end('data: [DONE]\n\n')
          }
        }, 16)
        res.on('close', () => clearInterval(timer))
        return
      }

      sendSse(res, model, { role: 'assistant', content: `ACK:${marker}` })
      sendSse(res, model, {}, 'stop', { prompt_tokens: 30, completion_tokens: 6, total_tokens: 36 })
      res.end('data: [DONE]\n\n')
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  return {
    port: addr.port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function waitUntil(
  pred: () => boolean,
  timeoutMs = 15_000,
  label: string | (() => string) = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  const desc = typeof label === 'function' ? label() : label
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${desc}`)
}

function initTempGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'E2E_README_SENTINEL_CONTENT\n', 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'e2e@example.com'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'E2E'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
}

test(`full production CLI -> Bridge -> TUI end-to-end suite on real dsh ${DSH_VERSION}`, { timeout: 120_000 }, async () => {
  const dshRoot = findDshRoot()
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-')))
  const repoDir = path.join(tmp, 'repo')
  const outsideCwd = path.join(tmp, 'outside')
  const dshHome = path.join(tmp, 'dsh-home')
  const configDir = path.join(tmp, 'config')
  const mcpPidFile = path.join(tmp, 'stubborn-mcp.pid')
  fs.mkdirSync(outsideCwd, { recursive: true })
  fs.mkdirSync(dshHome, { recursive: true })
  fs.mkdirSync(configDir, { recursive: true })
  initTempGitRepo(repoDir)

  // Add two project skills under .agents/skills
  for (const [name, body] of [
    ['skill-alpha', 'SKILL_ALPHA_BODY'],
    ['skill-beta', 'SKILL_BETA_BODY'],
  ] as const) {
    const dir = path.join(repoDir, '.agents', 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: E2E ${name}\n---\n${body}\n`,
      'utf8',
    )
  }

  // Project-level .mcp.json pointing to stubborn MCP server using ${E2E_MCP_TOKEN}
  fs.writeFileSync(
    path.join(repoDir, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        e2emcp: {
          command: process.execPath,
          args: [STUBBORN_MCP, dshRoot, mcpPidFile],
          env: {
            E2E_MCP_TOKEN: '${E2E_MCP_TOKEN}',
          },
        },
      },
    }),
    'utf8',
  )

  // Seed user prefs to verify ephemeral overrides never overwrite it
  saveUserPrefs(configDir, { provider: 'saved-pref-p', model: 'saved-pref-m' }, { ephemeral: false })

  const mock = await startMockOpenAi(path.join(repoDir, 'README.md'))
  const baseUrl = `http://127.0.0.1:${mock.port}/v1`

  const ACTUAL_P1 = 'actual-p1-secret'
  const ACTUAL_P2 = 'actual-p2-secret'
  const ACTUAL_MCP = 'actual-mcp-secret'
  const SHADOW_VAL = 'shadow-file-secret'
  const DEFAULT_FILE_SECRET = 'default-home-file-secret'

  // Seed isolated $DSH_HOME/.credentials.yaml with colliding shadow refs + default route ref
  fs.writeFileSync(
    path.join(dshHome, '.credentials.yaml'),
    [
      'version: 1',
      'refs:',
      `  E2E_P1_KEY: ${SHADOW_VAL}`,
      `  E2E_P2_KEY: ${SHADOW_VAL}`,
      `  E2E_MCP_TOKEN: ${SHADOW_VAL}`,
      `  E2E_DEFAULT_KEY: ${DEFAULT_FILE_SECRET}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  )

  // Pin agent-default-model + loopback default provider + approval gate in isolated $DSH_HOME/cordis.patch.yml
  // so normal (no-override) mode hits loopback mock and never calls api.deepseek.com
  fs.writeFileSync(
    path.join(dshHome, 'cordis.patch.yml'),
    JSON.stringify(
      [
        {
          id: 'agent-default-model',
          config: {
            provider: 'loopback-default',
            model: 'default-m',
          },
        },
        {
          insert: [
            {
              id: 'e2e-loopback-default-provider',
              name: '@deepseek-ai/dsh-llm-pi-ai/provider',
              config: {
                provider: 'loopback-default',
                displayName: 'Loopback Default',
                apiKeyEnv: 'E2E_DEFAULT_KEY',
                api: 'openai-completions',
                baseURL: baseUrl,
                models: [
                  {
                    id: 'default-m',
                    name: 'Default M',
                    contextWindow: 128_000,
                    maxTokens: 4096,
                    reasoningEfforts: { low: 'low', high: 'high' },
                  },
                ],
              },
            },
            {
              id: 'e2e-approval-gate',
              name: APPROVAL_GATE,
            },
          ],
        },
      ],
      null,
      2,
    ),
    'utf8',
  )

  let activeRun: RunCliResult | null = null

  try {
    // -----------------------------------------------------------------------
    // 1. Custom teatin route + cross-cwd --cwd + MCP + multi-skill + @README.md + Esc cancel + /new + /clear + approval + auto + worktree
    // -----------------------------------------------------------------------
    const term1 = new E2eMemoryTerminal(100, 30)
    const run1 = await runCli(
      [
        '--provider',
        'p1',
        '-m',
        'm1',
        '-e',
        'high',
        '--reasoning-efforts',
        'low,high',
        '--api-key-env',
        'E2E_P1_KEY',
        '--base-url',
        baseUrl,
        '--api',
        'openai-completions',
        '--cwd',
        repoDir,
        '--dsh-bin',
        DSH_BIN,
      ],
      {
        cwd: outsideCwd,
        homedir: tmp,
        terminal: term1,
        attachProcessHandlers: false,
        env: cleanChildEnv({
          DSH_HOME: dshHome,
          DSH_CLI_CONFIG_DIR: configDir,
          E2E_P1_KEY: ACTUAL_P1,
          E2E_MCP_TOKEN: ACTUAL_MCP,
        }),
        presetFiles: ['README.md'],
      },
    )
    activeRun = run1
    assert.ok(run1.app && run1.backend)
    assert.equal(
      run1.backend.initResult.dshVersion,
      execFileSync(DSH_BIN, ['--version'], { encoding: 'utf8' }).trim(),
      'backend-reported dshVersion must match the DSH_BIN under test',
    )

    // Verify Banner & initial status + efforts restricted to low/high + user prefs untouched
    const p1Catalog = run1.backend.initResult.providers.find((p) => p.id === 'p1')
    assert.ok(p1Catalog)
    assert.deepEqual(
      p1Catalog.models[0]?.reasoning?.efforts.map((e) => e.id),
      ['low', 'high'],
    )
    assert.equal(run1.app.status.provider, 'p1')
    assert.equal(run1.app.status.model, 'm1')
    assert.equal(run1.app.status.effort, 'high')
    assert.match(run1.app.status.routeSource, /cli custom \(p1\)/)
    assert.equal(loadUserPrefs(configDir).model, 'saved-pref-m')

    // AltScreen startup enters 1049h once and establishes the initial viewport with 2J; runtime must never clear.
    run1.app.tui.renderNow()
    await new Promise((r) => setTimeout(r, 30))
    assert.ok(term1.getAllOutput().includes('\x1b[?1049h'), 'main TUI enters AltScreen on startup')
    assert.equal(term1.clear2J, 0, 'AltScreen startup paints full rows without ED2 clear2J')
    term1.resetRuntimeTracking()

    // 1a. Custom route turn -> verify env auth (not shadow) & reasoningEffort=high
    await run1.app.submitPrompt('E2E_CUSTOM_TURN hello')
    await waitUntil(() => !run1.app!.isRunning, 15_000, 'E2E_CUSTOM_TURN idle')
    const customReq = mock.requests.find((r) => r.marker === 'E2E_CUSTOM_TURN')
    assert.ok(customReq)
    assert.equal(customReq.model, 'm1')
    assert.equal(customReq.reasoningEffort, 'high')
    assert.equal(customReq.authHeader, `Bearer ${ACTUAL_P1}`)

    // 2. /mcp connected & MCP tool returns SHA-256 of ACTUAL_MCP (not shadow)
    const mcpStatus = await run1.backend.engine.getMcpStatus()
    assert.equal(mcpStatus.servers.find((s) => s.name === 'e2emcp')?.status, 'connected')
    await run1.app.submitPrompt('E2E_MCP_TURN run probe')
    await waitUntil(() => !run1.app!.isRunning, 15_000, 'E2E_MCP_TURN idle')
    const mcpFinalReq = [...mock.requests].reverse().find((r) => r.marker === 'E2E_MCP_TURN')
    assert.ok(mcpFinalReq)
    assert.ok(mcpFinalReq.toolResultTexts.join('\n').includes(sha256(ACTUAL_MCP)))

    // 3. Multi-skill /skill-alpha /skill-beta + @README.md native read + zero-clear streaming
    term1.resetClearCounters()
    await run1.app.submitPrompt('/skill-alpha /skill-beta E2E_SKILLS_READ inspect @README.md')
    await waitUntil(
      () => !run1.app!.isRunning,
      10_000,
      () =>
        `E2E_SKILLS_READ idle (card=${String(run1.app?.getActiveCardKind())}, reqs=${JSON.stringify(mock.requests.map((r) => ({ m: r.marker, tools: r.toolResultTexts.length })))}, tail=${JSON.stringify(term1.getAllOutput().slice(-200))})`,
    )
    const skillReqs = mock.requests.filter((r) => r.marker === 'E2E_SKILLS_READ')
    assert.ok(skillReqs.length >= 2, 'expected read tool round-trip')
    assert.deepEqual(skillReqs[0]?.skillBodies.sort(), ['SKILL_ALPHA_BODY', 'SKILL_BETA_BODY'])
    assert.ok(skillReqs[skillReqs.length - 1]?.toolResultTexts.join('\n').includes('E2E_README_SENTINEL_CONTENT'))
    assert.equal(term1.clear2J, 0)
    assert.equal(term1.clear3J, 0)

    // 4. Streaming Esc cancel + next turn completes
    await run1.app.submitPrompt('E2E_STREAM_CANCEL stream')
    await waitUntil(() => run1.app!.isRunning && mock.requests.some((r) => r.marker === 'E2E_STREAM_CANCEL'), 10_000, 'stream start')
    await new Promise((r) => setTimeout(r, 120))
    term1.emitInput('\x1b')
    await waitUntil(() => !run1.app!.isRunning, 10_000, 'cancel idle')
    await run1.app.submitPrompt('E2E_AFTER_CANCEL ok')
    await waitUntil(() => !run1.app!.isRunning, 10_000, 'after cancel idle')
    assert.ok(mock.requests.some((r) => r.marker === 'E2E_AFTER_CANCEL'))

    // 5. Approval card via key press + /permission auto + /worktree create/exit
    await run1.app.submitPrompt('E2E_APPROVAL_TURN write gated file')
    await waitUntil(() => run1.app!.getActiveCardKind() === 'approval', 10_000, 'approval card')
    term1.emitInput('1') // allow once
    await waitUntil(() => !run1.app!.isRunning, 10_000, 'approval turn done')
    assert.equal(fs.readFileSync(path.join(repoDir, 'smoke-approval-e2e.txt'), 'utf8'), 'approved-content\n')

    await run1.app.submitPrompt('/permission auto')
    await waitUntil(() => run1.app!.status.permission === 'auto', 10_000, 'permission auto')

    const wtCreated = await run1.backend.engine.runWorktreeAction({
      sessionId: run1.app.sessionId,
      action: 'create',
      name: 'e2e-wt',
    })
    assert.equal(wtCreated.branch, 'e2e-wt')
    const wtExited = await run1.backend.engine.runWorktreeAction({
      sessionId: run1.app.sessionId,
      action: 'exit',
    })
    assert.equal(fs.realpathSync(wtExited.path), fs.realpathSync(repoDir))

    // 4b. /new and /clear switch to brand new sessions and subsequent turns land there
    const origSessionId = run1.app.sessionId
    await run1.app.submitPrompt('/new')
    await waitUntil(() => run1.app!.sessionId !== origSessionId, 10_000, '/new session switch')
    const newSessionId = run1.app.sessionId
    assert.notEqual(newSessionId, origSessionId)
    await run1.app.submitPrompt('E2E_NEW_SESSION_MSG check')
    await waitUntil(() => !run1.app!.isRunning, 10_000, 'new session turn')

    term1.resetRuntimeTracking()
    await run1.app.submitPrompt('/clear')
    await waitUntil(() => run1.app!.sessionId !== newSessionId, 10_000, '/clear session switch')
    const clearSessionId = run1.app.sessionId
    assert.notEqual(clearSessionId, newSessionId)
    await run1.app.submitPrompt('E2E_CLEAR_SESSION_MSG check')
    await waitUntil(() => !run1.app!.isRunning, 10_000, 'clear session turn')
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(term1.clear2J, 0, 'runtime /clear and follow-up turn never trigger 2J in AltScreen')
    assert.equal(term1.clear3J, 0)

    run1.app.tui.renderNow()
    term1.resetRuntimeTracking()
    await run1.close()
    activeRun = null
    const term1ExitOut = term1.getAllOutput()
    assert.ok(term1ExitOut.includes('\x1b[?1049l'), 'normal close exits AltScreen with 1049l')
    assert.ok(term1ExitOut.includes('\x1b[?1000l') || term1ExitOut.includes('\x1b[?1006l'), 'normal close disables mouse tracking')
    assert.equal(term1ExitOut.includes('E2E_CLEAR_SESSION_MSG'), false, 'preserveScreen exit never dumps conversation back to main screen')

    // -----------------------------------------------------------------------
    // 6. Resume with -r <origSessionId> across provider p2 + model m2 + effort low + danger-full-access
    // -----------------------------------------------------------------------
    const termResume = new E2eMemoryTerminal(100, 30)
    const runResume = await runCli(
      [
        '-r',
        origSessionId,
        '--provider',
        'p2',
        '-m',
        'm2',
        '-e',
        'low',
        '--permission',
        'danger-full-access',
        '--api-key-env',
        'E2E_P2_KEY',
        '--base-url',
        baseUrl,
        '--api',
        'openai-completions',
        '--cwd',
        repoDir,
        '--dsh-bin',
        DSH_BIN,
      ],
      {
        cwd: outsideCwd,
        homedir: tmp,
        terminal: termResume,
        attachProcessHandlers: false,
        env: cleanChildEnv({
          DSH_HOME: dshHome,
          DSH_CLI_CONFIG_DIR: configDir,
          E2E_P2_KEY: ACTUAL_P2,
          E2E_MCP_TOKEN: ACTUAL_MCP,
        }),
      },
    )
    activeRun = runResume
    assert.ok(runResume.app)
    assert.equal(runResume.app.sessionId, origSessionId)
    assert.equal(runResume.app.status.provider, 'p2')
    assert.equal(runResume.app.status.model, 'm2')
    assert.equal(runResume.app.status.effort, 'low')
    assert.equal(runResume.app.status.permission, 'danger-full-access')
    assert.ok(termResume.getAllOutput().includes('\x1b[?1049h'), 'resume run also starts in AltScreen')
    await waitUntil(
      () =>
        runResume.app!.transcript
          .render(240)
          .some((line) => stripTerminalSequences(line).includes('E2E_CUSTOM_TURN')),
      5_000,
      'resumed transcript replay',
    )
    termResume.resetClearCounters()
    await runResume.app.submitPrompt('E2E_RESUME_CROSS check')
    await waitUntil(() => !runResume.app!.isRunning, 10_000, 'resume cross turn')
    assert.equal(termResume.clear2J, 0, 'resumed AltScreen runtime turn never emits 2J')
    const crossReq = mock.requests.find((r) => r.marker === 'E2E_RESUME_CROSS')
    assert.ok(crossReq)
    assert.equal(crossReq.model, 'm2')
    assert.equal(crossReq.reasoningEffort, 'low')
    assert.equal(crossReq.authHeader, `Bearer ${ACTUAL_P2}`)
    await runResume.close()
    activeRun = null
    assert.ok(termResume.getAllOutput().includes('\x1b[?1049l'), 'resume run close exits AltScreen')

    // -----------------------------------------------------------------------
    // 1b & 1c. Normal mode (no override -> uses isolated .credentials.yaml + agentDefaultModel),
    //          Partial override (-e high), MCP-only (--env-credentials), and -c (continue latest & empty fallback)
    // -----------------------------------------------------------------------
    // Remove user settings/prefs temporarily so bare run truly uses DSH agentDefaultModel
    fs.rmSync(path.join(configDir, 'settings.json'), { force: true })
    fs.rmSync(path.join(configDir, 'prefs.json'), { force: true })

    // 1c-i: Normal no-override mode
    const termDefault = new E2eMemoryTerminal(100, 30)
    const runDefault = await runCli(['--cwd', repoDir, '--dsh-bin', DSH_BIN], {
      cwd: outsideCwd,
      homedir: tmp,
      terminal: termDefault,
      attachProcessHandlers: false,
      env: cleanChildEnv({
        DSH_HOME: dshHome,
        DSH_CLI_CONFIG_DIR: configDir,
      }),
    })
    activeRun = runDefault
    assert.ok(runDefault.app)
    assert.equal(runDefault.app.status.provider, 'loopback-default')
    assert.equal(runDefault.app.status.model, 'default-m')
    await runDefault.app.submitPrompt('E2E_DEFAULT_TURN check')
    await waitUntil(() => !runDefault.app!.isRunning, 10_000, 'default turn')
    const defaultReq = mock.requests.find((r) => r.marker === 'E2E_DEFAULT_TURN')
    assert.ok(defaultReq)
    assert.equal(defaultReq.model, 'default-m')
    assert.equal(defaultReq.authHeader, `Bearer ${DEFAULT_FILE_SECRET}`)
    await runDefault.close()
    activeRun = null

    // 1c-ii: Partial override (-e high only)
    const termPartial = new E2eMemoryTerminal(100, 30)
    const runPartial = await runCli(['-e', 'high', '--cwd', repoDir, '--dsh-bin', DSH_BIN], {
      cwd: outsideCwd,
      homedir: tmp,
      terminal: termPartial,
      attachProcessHandlers: false,
      env: cleanChildEnv({
        DSH_HOME: dshHome,
        DSH_CLI_CONFIG_DIR: configDir,
      }),
    })
    activeRun = runPartial
    assert.ok(runPartial.app)
    assert.equal(runPartial.app.status.provider, 'loopback-default')
    assert.equal(runPartial.app.status.model, 'default-m')
    assert.equal(runPartial.app.status.effort, 'high')
    await runPartial.app.submitPrompt('E2E_PARTIAL_TURN check')
    await waitUntil(() => !runPartial.app!.isRunning, 10_000, 'partial turn')
    const partialReq = mock.requests.find((r) => r.marker === 'E2E_PARTIAL_TURN')
    assert.ok(partialReq)
    assert.equal(partialReq.model, 'default-m')
    assert.equal(partialReq.reasoningEffort, 'high')
    assert.equal(partialReq.authHeader, `Bearer ${DEFAULT_FILE_SECRET}`)
    await runPartial.close()
    activeRun = null

    // 1b: MCP-only --env-credentials mode (no custom model route; MCP uses env not shadow)
    const termMcpOnly = new E2eMemoryTerminal(100, 30)
    const runMcpOnly = await runCli(['--env-credentials', '--cwd', repoDir, '--dsh-bin', DSH_BIN], {
      cwd: outsideCwd,
      homedir: tmp,
      terminal: termMcpOnly,
      attachProcessHandlers: false,
      env: cleanChildEnv({
        DSH_HOME: dshHome,
        DSH_CLI_CONFIG_DIR: configDir,
        E2E_DEFAULT_KEY: DEFAULT_FILE_SECRET,
        E2E_MCP_TOKEN: ACTUAL_MCP,
      }),
    })
    activeRun = runMcpOnly
    assert.ok(runMcpOnly.app && runMcpOnly.backend)
    const latestSessionIdBeforeCrash = runMcpOnly.app.sessionId
    const beforeMcpCount = mock.requests.filter((r) => r.marker === 'E2E_MCP_TURN').length
    await runMcpOnly.app.submitPrompt('E2E_MCP_TURN mcp-only env check')
    await waitUntil(() => !runMcpOnly.app!.isRunning, 15_000, 'mcp-only turn')
    const mcpOnlyReqs = mock.requests.filter((r) => r.marker === 'E2E_MCP_TURN').slice(beforeMcpCount)
    assert.ok(mcpOnlyReqs.at(-1)?.toolResultTexts.join('\n').includes(sha256(ACTUAL_MCP)))

    // 7. Hard backend crash (SIGKILL on dsh) -> frontend does not deadlock, logs path, double Ctrl+C reaps stubborn MCP grandchild
    const stubbornPid = Number(fs.readFileSync(mcpPidFile, 'utf8').trim())
    assert.ok(stubbornPid > 0)
    assert.equal(isPidAlive(stubbornPid), true)
    const crashRunDir = runMcpOnly.backend.runDir
    const crashLogPath = runMcpOnly.backend.logPath

    process.kill(runMcpOnly.backend.pid, 'SIGKILL')
    await waitUntil(
      () =>
        runMcpOnly.app!.transcript
          .render(240)
          .some((line) => stripTerminalSequences(line).includes(crashLogPath)),
      10_000,
      'crash log notice appended to transcript',
    )

    // Double Ctrl+C exits cleanly and triggers -pgid teardown
    termMcpOnly.resetRuntimeTracking()
    termMcpOnly.emitInput('\x03')
    await new Promise((r) => setTimeout(r, 80))
    termMcpOnly.emitInput('\x03')
    await runMcpOnly.done
    activeRun = null
    assert.ok(termMcpOnly.getAllOutput().includes('\x1b[?1049l'), 'crash exit also leaves AltScreen cleanly')

    assert.equal(isPidAlive(stubbornPid), false, 'stubborn MCP grandchild must be reaped via -pgid')
    assert.equal(fs.existsSync(crashRunDir), false, 'temp runDir must be removed after crash exit')

    // 6b: -c with existing history resumes latest; -c on fresh empty DSH_HOME falls back to new session; -r nonexistent fails before TTY start
    const termContinue = new E2eMemoryTerminal(100, 30)
    const runContinue = await runCli(['-c', '--cwd', repoDir, '--dsh-bin', DSH_BIN], {
      cwd: outsideCwd,
      homedir: tmp,
      terminal: termContinue,
      attachProcessHandlers: false,
      env: cleanChildEnv({
        DSH_HOME: dshHome,
        DSH_CLI_CONFIG_DIR: configDir,
      }),
    })
    activeRun = runContinue
    assert.ok(runContinue.app)
    assert.equal(
      runContinue.app.sessionId,
      latestSessionIdBeforeCrash,
      '-c must resume the latest existing session instead of creating a new one',
    )
    await runContinue.app.submitPrompt('E2E_CONTINUE_TURN check')
    await waitUntil(() => !runContinue.app!.isRunning, 10_000, '-c turn')
    await runContinue.close()
    activeRun = null

    // Negative -r <nonexistent> must reject before taking over TTY
    const termBadResume = new E2eMemoryTerminal(100, 30)
    await assert.rejects(() =>
      runCli(['-r', 'nonexistent-session-id-9999', '--cwd', repoDir, '--dsh-bin', DSH_BIN], {
        cwd: outsideCwd,
        homedir: tmp,
        terminal: termBadResume,
        attachProcessHandlers: false,
        env: cleanChildEnv({
          DSH_HOME: dshHome,
          DSH_CLI_CONFIG_DIR: configDir,
        }),
      }),
    )
    assert.equal(termBadResume.started, false, 'failed -r must not enter TTY raw mode')

    // Fresh empty DSH_HOME for -c empty fallback
    const emptyHome = path.join(tmp, 'empty-dsh-home')
    fs.mkdirSync(emptyHome, { recursive: true })
    fs.copyFileSync(path.join(dshHome, '.credentials.yaml'), path.join(emptyHome, '.credentials.yaml'))
    fs.copyFileSync(path.join(dshHome, 'cordis.patch.yml'), path.join(emptyHome, 'cordis.patch.yml'))

    const termEmptyContinue = new E2eMemoryTerminal(100, 30)
    const runEmptyContinue = await runCli(['-c', '--cwd', repoDir, '--dsh-bin', DSH_BIN], {
      cwd: outsideCwd,
      homedir: tmp,
      terminal: termEmptyContinue,
      attachProcessHandlers: false,
      env: cleanChildEnv({
        DSH_HOME: emptyHome,
        DSH_CLI_CONFIG_DIR: configDir,
      }),
    })
    activeRun = runEmptyContinue
    assert.ok(runEmptyContinue.app)
    assert.equal(runEmptyContinue.app.status.model, 'default-m')
    await runEmptyContinue.close()
    activeRun = null

    // 8. Real DSH check: persisted provider in settings.json + credentials.set RPC + MCP server-row preserves global cordis.patch.yml MCP
    const settingHome = path.join(tmp, 'setting-dsh-home')
    const settingRepo = path.join(tmp, 'setting-repo')
    const globalMcpPid = path.join(tmp, 'global-mcp.pid')
    const projMcpPid = path.join(tmp, 'proj-mcp.pid')
    fs.mkdirSync(settingHome, { recursive: true })
    fs.mkdirSync(path.join(settingRepo, '.git'), { recursive: true })
    fs.mkdirSync(path.join(settingRepo, '.agents'), { recursive: true })

    // Global DSH cordis.patch.yml defines a global MCP server "globalMcp"
    fs.writeFileSync(
      path.join(settingHome, 'cordis.patch.yml'),
      [
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      globalMcp:',
        '        transport: stdio',
        `        command: ${JSON.stringify(process.execPath)}`,
        `        args: [${JSON.stringify(STUBBORN_MCP)}, ${JSON.stringify(globalMcpPid)}]`,
        '        env:',
        '          MCP_TOKEN: "${credential:E2E_MCP_TOKEN}"',
        '        startupTimeoutMs: 8000',
        '',
      ].join('\n'),
      { mode: 0o600 },
    )
    fs.writeFileSync(
      path.join(settingHome, '.credentials.yaml'),
      `version: 1\nrefs:\n  E2E_MCP_TOKEN: ${JSON.stringify(ACTUAL_MCP)}\n`,
      { mode: 0o600 },
    )
    // Project .agents/mcp_config.json defines a separate server "agentsMcp"
    fs.writeFileSync(
      path.join(settingRepo, '.agents', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          agentsMcp: {
            command: process.execPath,
            args: [STUBBORN_MCP, projMcpPid],
            env: { MCP_TOKEN: '${E2E_MCP_TOKEN}' },
          },
        },
      }),
    )
    // User settings.json under $DSH_HOME/config/dsh-cli/settings.json persists a custom provider
    const settingCfgDir = path.join(settingHome, 'config', 'dsh-cli')
    fs.mkdirSync(settingCfgDir, { recursive: true })
    fs.writeFileSync(
      path.join(settingCfgDir, 'settings.json'),
      JSON.stringify({
        version: 1,
        defaults: { provider: 'persisted-gw', model: 'gw-model', effort: 'high' },
        providers: {
          'persisted-gw': {
            displayName: 'Persisted GW',
            api: 'openai-completions',
            baseURL: `http://127.0.0.1:${mock.port}/v1`,
            apiKeyEnv: 'PERSISTED_GW_KEY',
            models: [
              { id: 'gw-model', reasoningEfforts: ['low', 'high'] },
              { id: 'gw-model-2', reasoningEfforts: ['low', 'high'] },
            ],
          },
        },
      }),
      { mode: 0o600 },
    )

    // Launch `dsc setting provider`, store PERSISTED_GW_KEY via real Bridge credentials.set RPC, verify both MCPs coexist
    const termSetting = new E2eMemoryTerminal(100, 30)
    const runSetting = await runCli(['setting', 'provider', '--cwd', settingRepo, '--dsh-bin', DSH_BIN], {
      cwd: outsideCwd,
      homedir: tmp,
      terminal: termSetting,
      attachProcessHandlers: false,
      env: cleanChildEnv({
        DSH_HOME: settingHome,
        DSH_AGENTS_HOME: path.join(tmp, 'empty-agents-home'),
      }),
    })
    activeRun = runSetting
    assert.ok(runSetting.backend)
    assert.ok(runSetting.settingApp)

    // Both global cordis.patch.yml MCP and project .agents/mcp_config.json MCP must be present simultaneously!
    const mcpNames = runSetting.backend.initResult.mcpServers.map((s) => s.name).sort()
    assert.ok(mcpNames.includes('globalMcp'), `global MCP lost! got: ${mcpNames.join(',')}`)
    assert.ok(mcpNames.includes('agentsMcp'), `project .agents MCP missing! got: ${mcpNames.join(',')}`)

    // Store API key via real DSH ctx.credentials.set and verify describe returns file-backed masked info
    const setRes = await runSetting.backend.engine.setCredential({
      ref: 'PERSISTED_GW_KEY',
      value: 'sk-persisted-secret-value-123456',
    })
    assert.equal(setRes.info.configured, true)
    assert.equal(setRes.info.source, 'file')
    assert.ok(setRes.info.masked && !setRes.info.masked.includes('sk-persisted-secret-value-123456'))

    await runSetting.close()
    activeRun = null

    // Prepare user-level ~/.agents/skills inside isolated DSH_AGENTS_HOME to prove preset-scoped skill-filesystem discovery
    const settingAgentsHome = path.join(tmp, 'setting-agents-home')
    fs.mkdirSync(path.join(settingAgentsHome, 'skills', 'user-agents-skill'), { recursive: true })
    fs.writeFileSync(
      path.join(settingAgentsHome, 'skills', 'user-agents-skill', 'SKILL.md'),
      [
        '---',
        'name: user-agents-skill',
        'description: Skill loaded from user agents home',
        '---',
        'USER_AGENTS_SKILL_BODY',
        '',
      ].join('\n'),
    )

    // Start normal `dsc` with no CLI overrides: persisted provider + stored DSH credential + ~/.agents/skills work end-to-end
    const termPersisted = new E2eMemoryTerminal(100, 30)
    const runPersisted = await runCli(['--cwd', settingRepo, '--dsh-bin', DSH_BIN], {
      cwd: outsideCwd,
      homedir: tmp,
      terminal: termPersisted,
      attachProcessHandlers: false,
      env: cleanChildEnv({
        DSH_HOME: settingHome,
        DSH_AGENTS_HOME: settingAgentsHome,
      }),
    })
    activeRun = runPersisted
    assert.ok(runPersisted.app)
    assert.equal(runPersisted.app.status.provider, 'persisted-gw')
    assert.equal(runPersisted.app.status.model, 'gw-model')
    assert.equal(runPersisted.app.status.effort, 'high', 'saved defaults.effort initializes startup selection')
    assert.ok(
      runPersisted.app.skills.some((s) => s.name === 'user-agents-skill'),
      `expected ~/.agents/skills entry "user-agents-skill", got: ${runPersisted.app.skills.map((s) => s.name).join(', ')}`,
    )
    await runPersisted.app.submitPrompt('E2E_PARTIAL_TURN persisted-provider check')
    await waitUntil(() => !runPersisted.app!.isRunning, 10_000, 'persisted provider turn')
    const gwReq = mock.requests.find((r) => r.model === 'gw-model')
    assert.ok(gwReq, 'expected request routed through persisted-gw/gw-model')
    assert.equal(gwReq.authHeader, 'Bearer sk-persisted-secret-value-123456')
    assert.equal(gwReq.reasoningEffort, 'high', 'startup request uses saved defaults.effort')
    await runPersisted.app.submitPrompt('/models persisted-gw/gw-model-2')
    await waitUntil(
      () => runPersisted.app!.status.model === 'gw-model-2' && runPersisted.app!.status.effort === 'high',
      5000,
      'first model switch keeps saved defaults.effort',
    )
    await runPersisted.close()
    activeRun = null
  } finally {
    if (activeRun) {
      await activeRun.close().catch(() => {})
    }
    await mock.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('auxiliary env fallback warning, valid override routing and handwritten patch protection', { timeout: 90_000 }, async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-aux-e2e-')))
  const workDir = path.join(tmp, 'work')
  fs.mkdirSync(workDir, { recursive: true })

  interface AuxHttpRequest { model: string; text: string }
  const allRequests: AuxHttpRequest[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
        model?: string
        messages?: Array<{ content?: unknown }>
      }
      const model = body.model ?? 'unknown'
      const text = (body.messages ?? []).map((m) => extractText(m.content)).join('\n')
      allRequests.push({ model, text })
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      sendSse(res, model, { role: 'assistant', content: 'AUX OK' })
      sendSse(res, model, {}, 'stop', { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 })
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`
  const prevExitCode = process.exitCode

  const makeIsolatedHome = (name: string, extraPatchRows: unknown[] = []): string => {
    const home = path.join(tmp, name)
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(path.join(home, '.credentials.yaml'), 'version: 1\nrefs:\n  AUX_E2E_KEY: aux-e2e-secret\n', { mode: 0o600 })
    fs.writeFileSync(
      path.join(home, 'cordis.patch.yml'),
      JSON.stringify(
        [
          { id: 'agent-default-model', config: { provider: 'aux-loop', model: 'default-m' } },
          ...extraPatchRows,
          {
            insert: [
              {
                id: `aux-loop-provider-${name}`,
                name: '@deepseek-ai/dsh-llm-pi-ai/provider',
                config: {
                  provider: 'aux-loop',
                  displayName: 'Aux Loop',
                  apiKeyEnv: 'AUX_E2E_KEY',
                  api: 'openai-completions',
                  baseURL: baseUrl,
                  models: [
                    { id: 'default-m', name: 'Default M', contextWindow: 128_000, maxTokens: 4096 },
                    { id: 'alt-m', name: 'Alt M', contextWindow: 128_000, maxTokens: 4096 },
                  ],
                },
              },
            ],
          },
        ],
        null,
        2,
      ),
      'utf8',
    )
    return home
  }

  const runEnv = (home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
    cleanChildEnv({
      DSH_HOME: home,
      DSH_CLI_CONFIG_DIR: path.join(home, 'config', 'dsh-cli'),
      DSH_AGENTS_HOME: path.join(tmp, `empty-agents-${path.basename(home)}`),
      ...extra,
    })

  try {
    await t.test('Scenario A1: invalid DSH_CLI_AUXILIARY_MODEL falls back to primary with visible transcript warning', async () => {
      const home = makeIsolatedHome('aux-home-invalid')
      const term = new E2eMemoryTerminal(100, 30)
      const run = await runCli(['--cwd', workDir, '--dsh-bin', DSH_BIN], {
        cwd: workDir,
        homedir: tmp,
        terminal: term,
        attachProcessHandlers: false,
        env: runEnv(home, { DSH_CLI_AUXILIARY_MODEL: 'nonexistent/model-does-not-exist' }),
      })
      try {
        assert.equal(run.exitCode, 0)
        assert.equal(run.earlyExit, false)
        assert.ok(run.app && run.backend)
        assert.equal(run.config?.ephemeral, false, 'auxiliary env must not mark run ephemeral')
        assert.equal(run.config?.useEphemeralCredentials, false)
        assert.equal(run.app.status.provider, 'aux-loop')
        assert.equal(run.app.status.model, 'default-m')

        const transcriptText = run.app.transcript
          .render(400)
          .map((line) => stripTerminalSequences(line))
          .join('\n')
        assert.ok(
          transcriptText.includes('回退') || /fell back to the primary model/i.test(transcriptText),
          `expected fallback notice in transcript, got: ${transcriptText.slice(0, 600)}`,
        )
        assert.ok(transcriptText.includes('primary'), `expected primary keyword in fallback notice: ${transcriptText.slice(0, 600)}`)
        assert.ok(transcriptText.includes('nonexistent/model-does-not-exist'), 'fallback notice names invalid model target')

        const patchPath = path.join(run.backend.runDir, 'runtime.patch.json')
        const patchDoc = JSON.parse(fs.readFileSync(patchPath, 'utf8')) as Array<{ id?: string; config?: { model?: unknown } }>
        const titleRows = patchDoc.filter((row) => row?.id === 'auxiliary-model-session-title')
        assert.equal(titleRows.length, 1)
        assert.deepEqual(titleRows[0]?.config, { model: 'primary' })
        assert.equal(fs.statSync(patchPath).mode & 0o777, 0o600)

        await run.app.submitPrompt('AUX_INVALID_MAIN_TURN ping')
        await waitUntil(() => !run.app!.isRunning, 15_000, 'A1 main turn idle')
        assert.ok(allRequests.some((r) => r.model === 'default-m' && r.text.includes('AUX_INVALID_MAIN_TURN')))
      } finally {
        await run.close()
      }
      assert.ok(prevExitCode === undefined || prevExitCode === 0, 'process.exitCode must not be set to failure')
    })

    await t.test('Scenario A2: valid DSH_CLI_AUXILIARY_TITLE_MODEL resolves provider and routes title request', async () => {
      const home = makeIsolatedHome('aux-home-valid', [{ id: 'session-title-llm', disabled: false }])
      const term = new E2eMemoryTerminal(100, 30)
      const beforeCount = allRequests.length
      const run = await runCli(['--cwd', workDir, '--dsh-bin', DSH_BIN], {
        cwd: workDir,
        homedir: tmp,
        terminal: term,
        attachProcessHandlers: false,
        env: runEnv(home, { DSH_CLI_AUXILIARY_TITLE_MODEL: 'alt-m' }),
      })
      try {
        assert.equal(run.exitCode, 0)
        assert.ok(run.app && run.backend)
        assert.equal(run.config?.ephemeral, false)
        assert.equal(run.app.status.model, 'default-m')
        const transcriptText = run.app.transcript
          .render(400)
          .map((line) => stripTerminalSequences(line))
          .join('\n')
        assert.equal(
          /已回退为主模型|fell back to the primary model/i.test(transcriptText),
          false,
          `unexpected fallback warning: ${transcriptText}`,
        )

        const patchPath = path.join(run.backend.runDir, 'runtime.patch.json')
        const patchDoc = JSON.parse(fs.readFileSync(patchPath, 'utf8')) as Array<{ id?: string; config?: { model?: unknown } }>
        const titleRow = patchDoc.find((row) => row?.id === 'auxiliary-model-session-title')
        assert.deepEqual(titleRow?.config, { model: { provider: 'aux-loop', model: 'alt-m' } })

        await run.app.submitPrompt('AUX_VALID_MAIN_TURN hello')
        await waitUntil(() => !run.app!.isRunning, 15_000, 'A2 main turn idle')
        await waitUntil(
          () => allRequests.slice(beforeCount).some((r) => r.model === 'alt-m'),
          10_000,
          'title request routed to alt-m after applyAuxiliary',
        )
        assert.ok(allRequests.slice(beforeCount).some((r) => r.model === 'default-m' && r.text.includes('AUX_VALID_MAIN_TURN')))
      } finally {
        await run.close()
      }
    })

    await t.test('Scenario B: handwritten cordis.patch.yml auxiliary row is never overridden and file bytes stay identical', async () => {
      const home = path.join(tmp, 'aux-home-handwritten')
      fs.mkdirSync(home, { recursive: true })
      fs.writeFileSync(path.join(home, '.credentials.yaml'), 'version: 1\nrefs:\n  AUX_E2E_KEY: aux-e2e-secret\n', { mode: 0o600 })
      const handwrittenYaml = [
        '- id: agent-default-model',
        '  config:',
        '    provider: aux-loop',
        '    model: default-m',
        '- id: auxiliary-model-session-title',
        '  config:',
        '    model:',
        '      provider: smoke-like',
        '      model: custom-title',
        '- insert:',
        '    - id: aux-loop-provider-handwritten',
        `      name: '@deepseek-ai/dsh-llm-pi-ai/provider'`,
        '      config:',
        '        provider: aux-loop',
        '        displayName: Aux Loop',
        '        apiKeyEnv: AUX_E2E_KEY',
        '        api: openai-completions',
        `        baseURL: ${baseUrl}`,
        '        models:',
        '          - id: default-m',
        '            name: Default M',
        '            contextWindow: 128000',
        '            maxTokens: 4096',
        '',
      ].join('\n')
      const patchFile = path.join(home, 'cordis.patch.yml')
      fs.writeFileSync(patchFile, handwrittenYaml, 'utf8')
      const beforeBytes = fs.readFileSync(patchFile)

      const ids = collectUserConfiguredAuxiliaryRowIds(home)
      assert.ok(ids.has('auxiliary-model-session-title'))

      const term = new E2eMemoryTerminal(100, 30)
      const run = await runCli(['--cwd', workDir, '--dsh-bin', DSH_BIN], {
        cwd: workDir,
        homedir: tmp,
        terminal: term,
        attachProcessHandlers: false,
        env: runEnv(home),
      })
      try {
        assert.equal(run.exitCode, 0)
        assert.ok(run.app && run.backend)
        assert.deepEqual(run.config?.auxiliaryInitialRows, [], 'no default primary override planned over handwritten title row')

        const runtimePatch = JSON.parse(
          fs.readFileSync(path.join(run.backend.runDir, 'runtime.patch.json'), 'utf8'),
        ) as Array<{ id?: string }>
        assert.equal(
          runtimePatch.some((row) => row?.id === 'auxiliary-model-session-title'),
          false,
          'runtime.patch.json must not override handwritten auxiliary-model-session-title',
        )
        const transcriptText = run.app.transcript
          .render(400)
          .map((line) => stripTerminalSequences(line))
          .join('\n')
        assert.equal(
          /已回退为主模型|fell back to the primary model/i.test(transcriptText),
          false,
          `unexpected auxiliary warning: ${transcriptText}`,
        )
      } finally {
        await run.close()
      }
      assert.deepEqual(fs.readFileSync(patchFile), beforeBytes, 'user handwritten cordis.patch.yml bytes must be identical')
    })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
