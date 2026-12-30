import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { NdjsonSocketClient } from '../../dist/protocol/ndjson.js'
import { createSocketClientEngine } from '../../dist/protocol/socket-engine.js'
import {
  findLockFileOpeners,
  inspectSessionLock,
  reclaimOrphanedSessionLock,
  resolveSessionLockPath,
} from '../../dist/cli/session-lock.js'
import type {
  BridgeEvent,
  ClientEngine,
  HistoryTurn,
  RuntimeInitResult,
  StatusSnapshot,
} from '../../dist/protocol/types.js'

const DSH_BIN = process.env.DSH_CLI_DSH_BIN?.trim() || '/opt/homebrew/bin/dsh'
const DSH_VERSION = execFileSync(DSH_BIN, ['--version'], { encoding: 'utf8' }).trim()
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_DIR = path.join(TEST_DIR, 'fixtures')
const MCP_SERVER = path.join(FIXTURE_DIR, 'mcp-server.mjs')
const APPROVAL_GATE = path.join(FIXTURE_DIR, 'approval-gate.mjs')
const BLANK_SESSION = path.join(FIXTURE_DIR, 'blank-session.mjs')

const MARKERS = [
  'DEFAULT_HIT',
  'PARTIAL_HIT',
  'BLANK_HIT',
  'CROSS_HIT',
  'HISTORY_ONE',
  'HISTORY_TWO',
  'CRED_EMPTY',
  'CRED_FILE',
  'MCP_CALL',
  'SKILLS',
  'AFTER_CANCEL',
  'APPROVAL_OK',
  'APPROVAL_CANCEL',
  'QUESTION_OK',
  'QUESTION_CANCEL',
  'AFTER_QUESTION_CANCEL',
  'DIFF_TEST',
  'WAIT_COMPLETE',
  'CANCEL_STREAM',
  'IMAGE_ATTACH',
] as const

interface RequestRecord {
  readonly marker?: string
  readonly model: string
  readonly reasoningEffort: string | null
  readonly authorizationMatchesActual: boolean
  readonly authorizationMatchesShadow: boolean
  readonly skillMarkers: readonly string[]
  readonly toolNames: readonly string[]
  readonly currentToolTexts: readonly string[]
  readonly userImageParts: number
  readonly isTitleRequest: boolean
  readonly allText: string
}

interface MockFixture {
  readonly port: number
  readonly requests: RequestRecord[]
  close(): Promise<void>
}

interface LaunchOptions {
  readonly credentialsMode?: 'empty-override' | 'home-file'
  readonly failOnceNormalMcp?: boolean
  readonly slowMcpDelayMs?: number
  readonly normalMcp?: boolean
  readonly slowMcp?: boolean
}

interface BridgeFixture {
  readonly root: string
  readonly home: string
  readonly workDir: string
  readonly socketPath: string
  readonly patchPath: string
  readonly logPath: string
  readonly child: ChildProcess
  readonly spawnedAt: number
  readonly engine: ClientEngine
  readonly events: BridgeEvent[]
  readonly requests: RequestRecord[]
  readonly refs: { readonly a: string; readonly b: string; readonly mcp: string }
  readonly actualSecrets: { readonly a: string; readonly b: string; readonly mcp: string }
  readonly shadowSecrets: { readonly a: string; readonly b: string; readonly mcp: string }
  shutdownCompleted: boolean
  cleanup(): Promise<void>
}

interface MockMessage {
  readonly role?: string
  readonly content?: unknown
  readonly tool_calls?: Array<{ readonly function?: { readonly name?: string } }>
}

function findDshRoot(): string {
  let cursor = fs.realpathSync(DSH_BIN)
  if (fs.statSync(cursor).isFile()) cursor = path.dirname(cursor)
  for (;;) {
    const packagePath = path.join(cursor, 'package.json')
    try {
      const parsed = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as { name?: string }
      if (parsed.name === '@deepseek-ai/dsh') return cursor
    } catch {
      // Continue walking from a bin symlink toward its package root.
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) throw new Error('Unable to locate @deepseek-ai/dsh package root')
    cursor = parent
  }
}

function messageText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.map((block) => {
    if (typeof block !== 'object' || block === null) return ''
    const recordBlock = block as { type?: unknown; text?: unknown }
    return recordBlock.type === 'text' && typeof recordBlock.text === 'string' ? recordBlock.text : ''
  }).join('\n')
}

function messageImageParts(value: unknown): number {
  if (!Array.isArray(value)) return 0
  let count = 0
  for (const block of value) {
    if (typeof block !== 'object' || block === null) continue
    const recordBlock = block as { type?: unknown; image_url?: unknown }
    if (
      recordBlock.type === 'image_url' ||
      recordBlock.type === 'image' ||
      recordBlock.type === 'input_image' ||
      recordBlock.image_url !== undefined
    ) {
      count += 1
    }
  }
  return count
}

function sseChunk(
  response: http.ServerResponse,
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number },
): void {
  const payload = {
    id: 'chatcmpl-dsh-cli-smoke',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage === undefined ? {} : { usage }),
  }
  response.write(`data: ${JSON.stringify(payload)}\n\n`)
}

function finishSse(response: http.ServerResponse, model: string): void {
  sseChunk(response, model, {}, 'stop', { prompt_tokens: 80, completion_tokens: 3, total_tokens: 83 })
  response.end('data: [DONE]\n\n')
}

function writeToolCall(response: http.ServerResponse, model: string, callId: string, filePath: string, content: string): void {
  sseChunk(response, model, {
    role: 'assistant',
    tool_calls: [{
      index: 0,
      id: callId,
      type: 'function',
      function: { name: 'write', arguments: JSON.stringify({ file_path: filePath, content }) },
    }],
  }, 'tool_calls')
  response.end('data: [DONE]\n\n')
}

function editToolCall(response: http.ServerResponse, model: string, callId: string, filePath: string, oldText: string, newText: string): void {
  sseChunk(response, model, {
    role: 'assistant',
    tool_calls: [{
      index: 0,
      id: callId,
      type: 'function',
      function: { name: 'edit', arguments: JSON.stringify({ file_path: filePath, old_string: oldText, new_string: newText }) },
    }],
  }, 'tool_calls')
  response.end('data: [DONE]\n\n')
}

function questionToolCall(
  response: http.ServerResponse,
  model: string,
  callId: string,
  questions: unknown[],
): void {
  sseChunk(response, model, {
    role: 'assistant',
    tool_calls: [{
      index: 0,
      id: callId,
      type: 'function',
      function: { name: 'ask_user_question', arguments: JSON.stringify({ questions }) },
    }],
  }, 'tool_calls')
  response.end('data: [DONE]\n\n')
}

async function startMockServer(workDir: string, context: {
  readonly actualSecrets: { readonly a: string; readonly b: string; readonly mcp: string }
  readonly shadowSecrets: { readonly a: string; readonly b: string; readonly mcp: string }
}): Promise<MockFixture> {
  const requests: RequestRecord[] = []
  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ object: 'list', data: ['model-main', 'model-low', 'model-plain', 'model-b'].map((id) => ({ id, object: 'model' })) }))
      return
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404)
      response.end()
      return
    }
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model: string
        messages?: MockMessage[]
        reasoning_effort?: string
        reasoning?: string
      }
      const messages = body.messages ?? []
      let markerIndex = -1
      let marker: string | undefined
      for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index]
        if (message?.role !== 'user') continue
        const text = messageText(message.content)
        for (const candidate of MARKERS) {
          if (text.includes(candidate) && index >= markerIndex) {
            markerIndex = index
            marker = candidate
          }
        }
      }
      const afterMarker = markerIndex < 0 ? [] : messages.slice(markerIndex + 1)
      const currentToolTexts = afterMarker.filter((message) => message.role === 'tool').map((message) => messageText(message.content))
      const hasToolAfter = currentToolTexts.length > 0
      const allText = messages.map((message) => messageText(message.content)).join('\n')
      const authorization = request.headers.authorization ?? ''
      const isB = body.model === 'model-b'
      const actualSecret = isB ? context.actualSecrets.b : context.actualSecrets.a
      const shadowSecret = isB ? context.shadowSecrets.b : context.shadowSecrets.a
      const userImageParts = messages
        .filter((message) => message.role === 'user')
        .reduce((count, message) => count + messageImageParts(message.content), 0)
      const record: RequestRecord = {
        ...(marker === undefined ? {} : { marker }),
        model: body.model,
        reasoningEffort: body.reasoning_effort ?? body.reasoning ?? null,
        authorizationMatchesActual: authorization === `Bearer ${actualSecret}`,
        authorizationMatchesShadow: authorization === `Bearer ${shadowSecret}`,
        skillMarkers: [
          ...(allText.includes('SMOKE_SKILL_ONE_BODY') ? ['smoke-one'] : []),
          ...(allText.includes('SMOKE_SKILL_TWO_BODY') ? ['smoke-two'] : []),
        ],
        toolNames: (body as { tools?: Array<{ function?: { name?: string }; name?: string }> }).tools?.map((tool) => tool.function?.name ?? tool.name ?? '') ?? [],
        currentToolTexts,
        userImageParts,
        isTitleRequest: allText.includes('Generate the session title from this JSON array of human messages:'),
        allText,
      }
      requests.push(record)
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })

      if (marker === 'CANCEL_STREAM') {
        sseChunk(response, body.model, { role: 'assistant', content: 'cancel-before' })
        const timer = setTimeout(() => finishSse(response, body.model), 20_000)
        response.on('close', () => clearTimeout(timer))
        return
      }
      if (marker === 'WAIT_COMPLETE') {
        sseChunk(response, body.model, { role: 'assistant', content: 'wait-before' })
        setTimeout(() => {
          sseChunk(response, body.model, { content: ' wait-after' })
          finishSse(response, body.model)
        }, 700)
        return
      }
      if (marker === 'MCP_CALL') {
        if (!hasToolAfter) {
          sseChunk(response, body.model, {
            role: 'assistant',
            tool_calls: [{
              index: 0,
              id: `call_mcp_${Date.now()}`,
              type: 'function',
              function: { name: 'mcp__normal__probe', arguments: JSON.stringify({ text: 'via-model' }) },
            }],
          }, 'tool_calls')
          response.end('data: [DONE]\n\n')
        } else {
          sseChunk(response, body.model, { role: 'assistant', content: 'mcp-complete' })
          finishSse(response, body.model)
        }
        return
      }
      if (marker === 'APPROVAL_OK') {
        if (!hasToolAfter) writeToolCall(response, body.model, 'call_approval_ok', path.join(workDir, 'smoke-approval-ok.txt'), 'approved\n')
        else {
          sseChunk(response, body.model, { role: 'assistant', content: 'approval-complete' })
          finishSse(response, body.model)
        }
        return
      }
      if (marker === 'APPROVAL_CANCEL') {
        if (!hasToolAfter) writeToolCall(response, body.model, 'call_approval_cancel', path.join(workDir, 'smoke-approval-cancel.txt'), 'must-not-exist\n')
        else {
          sseChunk(response, body.model, { role: 'assistant', content: 'unexpected-approval-complete' })
          finishSse(response, body.model)
        }
        return
      }
      if (marker === 'QUESTION_OK' || marker === 'QUESTION_CANCEL') {
        if (!hasToolAfter) {
          const questions = marker === 'QUESTION_OK'
            ? [
                {
                  id: 'q-colors',
                  question: 'Pick colors',
                  header: 'Colors',
                  multi_select: true,
                  options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }],
                },
                { id: 'q-note', question: 'Add a note', header: 'Note', options: [] },
              ]
            : [{ id: 'q-cancel', question: 'Cancel me', options: [{ label: 'One' }, { label: 'Two' }] }]
          questionToolCall(response, body.model, `call_${marker}`, questions)
        } else {
          sseChunk(response, body.model, { role: 'assistant', content: 'question-complete' })
          finishSse(response, body.model)
        }
        return
      }
      if (marker === 'DIFF_TEST') {
        if (!hasToolAfter) editToolCall(response, body.model, 'call_diff', path.join(workDir, 'diff-target.txt'), 'beta', 'changed')
        else {
          sseChunk(response, body.model, { role: 'assistant', content: 'diff-complete' })
          finishSse(response, body.model)
        }
        return
      }

      sseChunk(response, body.model, { role: 'assistant', content: 'ok ' })
      sseChunk(response, body.model, { content: 'done' })
      finishSse(response, body.model)
    })().catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'text/plain' })
      response.end(error instanceof Error ? error.stack ?? error.message : String(error))
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Mock server has no TCP address')
  return {
    port: address.port,
    requests,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}

function snapshotConfigFiles(home: string, profileName: string): Map<string, Buffer | null> {
  const files = [
    path.join(home, 'cordis.yml'),
    path.join(home, 'cordis.patch.yml'),
    path.join(home, 'profiles', profileName, 'cordis.yml'),
    path.join(home, 'profiles', profileName, 'cordis.patch.yml'),
  ]
  return new Map(files.map((file) => [file, fs.existsSync(file) ? fs.readFileSync(file) : null]))
}

function assertConfigFilesUnchanged(before: ReadonlyMap<string, Buffer | null>): void {
  for (const [file, expected] of before) {
    if (expected === null) {
      assert.equal(fs.existsSync(file), false, `configuration file must not be created: ${file}`)
    } else {
      assert.ok(fs.existsSync(file), `configuration file must still exist: ${file}`)
      assert.ok(fs.readFileSync(file).equals(expected), `configuration file bytes changed: ${file}`)
    }
  }
}

function writePrivateFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, { mode: 0o600 })
  fs.chmodSync(filePath, 0o600)
}

function credentialsYaml(refs: { readonly a: string; readonly b: string; readonly mcp: string }, secrets: {
  readonly a: string
  readonly b: string
  readonly mcp: string
}): string {
  return [
    'version: 1',
    'refs:',
    `  ${refs.a}: ${JSON.stringify(secrets.a)}`,
    `  ${refs.b}: ${JSON.stringify(secrets.b)}`,
    `  ${refs.mcp}: ${JSON.stringify(secrets.mcp)}`,
    'records: {}',
    '',
  ].join('\n')
}

function buildPatch(options: {
  readonly socketPath: string
  readonly mockPort: number
  readonly refs: { readonly a: string; readonly b: string; readonly mcp: string }
  readonly workDir: string
  readonly dshRoot: string
  readonly root: string
  readonly blankSessionId: string
  readonly credentialsPath?: string
  readonly failOnceNormalMcp: boolean
  readonly slowMcpDelayMs: number
  readonly normalMcp: boolean
  readonly slowMcp: boolean
}): string {
  const q = JSON.stringify
  const lines = [
    '- id: agent-default-model',
    '  config:',
    "    provider: smoke-a",
    '    model: model-main',
    '    reasoningEffort: low',
  ]
  if (options.credentialsPath !== undefined) {
    lines.push('- id: credentials', '  config:', `    path: ${q(options.credentialsPath)}`)
  }
  lines.push(
    '- insert:',
    '    - id: auto-review',
    "      name: '@deepseek-ai/dsh-experimental-auto-review'",
    '    - id: worktree',
    "      name: '@deepseek-ai/dsh-experimental-worktree'",
    '    - id: tool-worktree',
    "      name: '@deepseek-ai/dsh-experimental-tool-worktree'",
    '    - id: smoke-provider-a',
    "      name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
    '      config:',
    '        provider: smoke-a',
    '        displayName: Smoke A',
    `        apiKeyEnv: ${options.refs.a}`,
    '        api: openai-completions',
    `        baseURL: ${q(`http://127.0.0.1:${options.mockPort}/v1`)}`,
    '        reasoning: low',
    '        models:',
    '          - id: model-main',
    '            name: Model Main',
    '            contextWindow: 131072',
    '            maxTokens: 1024',
    '            input:',
    '              - text',
    '              - image',
    '            reasoningEfforts:',
    '              low: low',
    '              high: high',
    '          - id: model-low',
    '            name: Model Low',
    '            contextWindow: 131072',
    '            maxTokens: 1024',
    '            reasoningEfforts:',
    '              low: low',
    '          - id: model-plain',
    '            name: Model Plain',
    '            contextWindow: 131072',
    '            maxTokens: 1024',
    '            reasoningEfforts: false',
    '    - id: smoke-provider-b',
    "      name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
    '      config:',
    '        provider: smoke-b',
    '        displayName: Smoke B',
    `        apiKeyEnv: ${options.refs.b}`,
    '        api: openai-completions',
    `        baseURL: ${q(`http://127.0.0.1:${options.mockPort}/v1`)}`,
    '        reasoning: high',
    '        models:',
    '          - id: model-b',
    '            name: Model B',
    '            contextWindow: 131072',
    '            maxTokens: 1024',
    '            reasoningEfforts:',
    '              low: low',
    '              high: high',
    '    - id: smoke-ask-user',
    "      name: '@deepseek-ai/dsh-tool-ask-user'",
    '    - id: smoke-approval-gate',
    `      name: ${q(APPROVAL_GATE)}`,
    '    - id: smoke-blank-session',
    `      name: ${q(BLANK_SESSION)}`,
    '      config:',
    `        sessionId: ${q(options.blankSessionId)}`,
    `        cwd: ${q(options.workDir)}`,
    `        marker: ${q(path.join(options.root, 'blank-session.ready'))}`,
    '        agentOptions:',
    '          provider: smoke-a',
    '          model: model-main',
    '          reasoningEffort: low',
  )

  if (options.normalMcp || options.slowMcp) {
    lines.push(
      '    - id: mcp-manager',
      "      name: '@deepseek-ai/dsh-mcp-manager'",
      '      config:',
      '        servers:',
    )
  }
  if (options.normalMcp) {
    lines.push(
      '          normal:',
      '            transport: stdio',
      `            command: ${q(process.execPath)}`,
      '            args:',
      `              - ${q(MCP_SERVER)}`,
      `              - ${q(options.dshRoot)}`,
      `              - ${q(path.join(options.root, 'normal-mcp.pid'))}`,
      '              - "0"',
      ...(options.failOnceNormalMcp ? [`              - ${q(path.join(options.root, 'normal-first-failure'))}`] : []),
      '            env:',
      `              SMOKE_MCP_TOKEN: '\${credential:${options.refs.mcp}}'`,
      `            cwd: ${q(options.workDir)}`,
      '            enabled: true',
      '            startupTimeoutMs: 4000',
      '            toolLoading: eager',
      '            reconnect:',
      '              enabled: false',
    )
  }
  if (options.slowMcp) {
    lines.push(
      '          slow:',
      '            transport: stdio',
      `            command: ${q(process.execPath)}`,
      '            args:',
      `              - ${q(MCP_SERVER)}`,
      `              - ${q(options.dshRoot)}`,
      `              - ${q(path.join(options.root, 'slow-mcp.pid'))}`,
      `              - ${q(String(options.slowMcpDelayMs))}`,
      '            env:',
      `              SMOKE_MCP_TOKEN: '\${credential:${options.refs.mcp}}'`,
      `            cwd: ${q(options.workDir)}`,
      '            enabled: true',
      '            startupTimeoutMs: 9000',
      '            toolLoading: eager',
      '            reconnect:',
      '              enabled: false',
    )
  }
  lines.push(
    '    - id: smoke-bridge',
    `      name: ${q(path.join(process.cwd(), 'dist', 'bridge', 'index.js'))}`,
    '      config:',
    `        socketPath: ${q(options.socketPath)}`,
    "        routeSource: 'smoke-loopback'",
    '',
  )
  return lines.join('\n')
}

function createProfile(home: string): void {
  const profile = path.join(home, 'profiles', 'smoke-base')
  fs.mkdirSync(profile, { recursive: true })
  writePrivateFile(path.join(profile, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-smoke-base',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }, null, 2)}\n`)
  writePrivateFile(path.join(profile, 'cordis.yml'), '[]\n')
  writePrivateFile(path.join(profile, 'cordis.patch.yml'), '[]\n')
  writePrivateFile(path.join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
}

function prepareGitProject(workDir: string): void {
  fs.mkdirSync(path.join(workDir, '.agents', 'skills', 'smoke-one'), { recursive: true })
  fs.mkdirSync(path.join(workDir, '.agents', 'skills', 'smoke-two'), { recursive: true })
  writePrivateFile(path.join(workDir, '.agents', 'skills', 'smoke-one', 'SKILL.md'), [
    '---',
    'name: smoke-one',
    'description: First smoke skill',
    '---',
    'SMOKE_SKILL_ONE_BODY',
    '',
  ].join('\n'))
  writePrivateFile(path.join(workDir, '.agents', 'skills', 'smoke-two', 'SKILL.md'), [
    '---',
    'name: smoke-two',
    'description: Second smoke skill',
    '---',
    'SMOKE_SKILL_TWO_BODY',
    '',
  ].join('\n'))
  writePrivateFile(path.join(workDir, 'README.md'), '# smoke repository\n')
  writePrivateFile(path.join(workDir, 'diff-target.txt'), 'alpha\nbeta\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: workDir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'dsh-cli-smoke'], { cwd: workDir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'smoke@example.invalid'], { cwd: workDir, stdio: 'pipe' })
  execFileSync('git', ['add', '-A'], { cwd: workDir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'smoke fixture'], { cwd: workDir, stdio: 'pipe' })
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function isGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function waitChildExit(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode
  return await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit)
      reject(new Error('Timed out waiting for DSH process exit'))
    }, timeoutMs)
    const onExit = (code: number | null): void => {
      clearTimeout(timer)
      resolve(code)
    }
    child.once('exit', onExit)
  })
}

async function launchFixture(options: LaunchOptions = {}): Promise<BridgeFixture> {
  const root = fs.mkdtempSync('/tmp/dsh-m3-')
  const home = path.join(root, 'dsh-home')
  const workDir = path.join(root, 'repo')
  const socketPath = path.join(root, 'bridge.sock')
  const patchPath = path.join(root, 'patch.yml')
  const logPath = path.join(root, 'dsh.log')
  const credentialsPath = path.join(home, '.credentials.yaml')
  const emptyCredentialsPath = path.join(root, 'empty-credentials.yaml')
  const dshRoot = findDshRoot()
  const nonce = crypto.randomBytes(4).toString('hex')
  const refs = {
    a: `SMOKE_API_A_${nonce}`,
    b: `SMOKE_API_B_${nonce}`,
    mcp: `SMOKE_MCP_${nonce}`,
  }
  const actualSecrets = { a: `actual-a-${nonce}`, b: `actual-b-${nonce}`, mcp: `actual-mcp-${nonce}` }
  const shadowSecrets = { a: `shadow-a-${nonce}`, b: `shadow-b-${nonce}`, mcp: `shadow-mcp-${nonce}` }
  const credentialsMode = options.credentialsMode ?? 'empty-override'
  const blankSessionId = crypto.randomUUID()
  let mock: MockFixture | undefined
  let child: ChildProcess | undefined
  let client: NdjsonSocketClient | undefined
  try {
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(workDir, { recursive: true })
    createProfile(home)
    prepareGitProject(workDir)

    if (credentialsMode === 'empty-override') {
      writePrivateFile(credentialsPath, credentialsYaml(refs, shadowSecrets))
      writePrivateFile(emptyCredentialsPath, 'version: 1\nrefs: {}\nrecords: {}\n')
    } else {
      writePrivateFile(credentialsPath, credentialsYaml(refs, actualSecrets))
    }

    mock = await startMockServer(workDir, { actualSecrets, shadowSecrets })
    const patch = buildPatch({
      socketPath,
      mockPort: mock.port,
      refs,
      workDir,
      dshRoot,
      root,
      blankSessionId,
      ...(credentialsMode === 'empty-override' ? { credentialsPath: emptyCredentialsPath } : {}),
      failOnceNormalMcp: options.failOnceNormalMcp ?? false,
      slowMcpDelayMs: options.slowMcpDelayMs ?? 0,
      normalMcp: options.normalMcp ?? true,
      slowMcp: options.slowMcp ?? true,
    })
    writePrivateFile(patchPath, patch)

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DSH_HOME: home,
      DSH_TELEMETRY_DISABLED: '1',
      DSH_PERMISSION_MODE: 'workspace-write',
      [refs.a]: credentialsMode === 'empty-override' ? actualSecrets.a : shadowSecrets.a,
      [refs.b]: credentialsMode === 'empty-override' ? actualSecrets.b : shadowSecrets.b,
      [refs.mcp]: credentialsMode === 'empty-override' ? actualSecrets.mcp : shadowSecrets.mcp,
    }
    delete env.DEEPSEEK_API_KEY
    const logFd = fs.openSync(logPath, 'w', 0o600)
    const spawnedAt = Date.now()
    child = spawn(DSH_BIN, ['--profile', 'smoke-base', '--patch', patchPath], {
      cwd: workDir,
      env,
      detached: true,
      stdio: ['ignore', logFd, logFd],
    })
    fs.closeSync(logFd)

    client = new NdjsonSocketClient(socketPath)
    const engine = createSocketClientEngine(client)
    const events: BridgeEvent[] = []
    engine.onEvent((event) => events.push(event))
    const deadline = Date.now() + 15_000
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`DSH exited before socket connect: ${fs.readFileSync(logPath, 'utf8')}`)
      }
      try {
        await client.connect(AbortSignal.timeout(400))
        break
      } catch (error) {
        if (Date.now() >= deadline) throw error
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }

    const fixture: BridgeFixture = {
      root,
      home,
      workDir,
      socketPath,
      patchPath,
      logPath,
      child,
      spawnedAt,
      engine,
      events,
      requests: mock.requests,
      refs,
      actualSecrets,
      shadowSecrets,
      shutdownCompleted: false,
      async cleanup() {
        client?.close()
        const childPid = child?.pid
        if (childPid !== undefined) {
          try { process.kill(-childPid, 'SIGTERM') } catch {}
          await waitUntil(() => !isGroupAlive(childPid), 1_200, 'process-group termination').catch(() => undefined)
          if (isGroupAlive(childPid)) {
            try { process.kill(-childPid, 'SIGKILL') } catch {}
            await waitUntil(() => !isGroupAlive(childPid), 2_000, 'process-group kill').catch(() => undefined)
          }
        }
        await mock?.close()
        if (process.env.DSH_CLI_SMOKE_KEEP !== '1') fs.rmSync(root, { recursive: true, force: true })
      },
    }
    return fixture
  } catch (error) {
    client?.close()
    if (child?.pid !== undefined) {
      try { process.kill(-child.pid, 'SIGKILL') } catch {}
    }
    await mock?.close()
    fs.rmSync(root, { recursive: true, force: true })
    throw error
  }
}

async function waitForEvent(
  events: readonly BridgeEvent[],
  predicate: (event: BridgeEvent) => boolean,
  from: number,
  timeoutMs = 12_000,
): Promise<BridgeEvent> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = events.slice(from).find(predicate)
    if (found !== undefined) return found
    if (Date.now() >= deadline) throw new Error('Timed out waiting for Bridge event')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function sendAndComplete(
  fixture: BridgeFixture,
  sessionId: string,
  marker: string,
): Promise<{ readonly from: number; readonly turnId: string }> {
  const from = fixture.events.length
  await fixture.engine.sendTurn({ sessionId, text: marker, mode: 'followup' })
  const finished = await waitForEvent(
    fixture.events,
    (event) => event.kind === 'turn.finished',
    from,
  )
  assert.equal(finished.kind, 'turn.finished')
  assert.equal(finished.reason, 'completed', `${marker} did not complete: ${JSON.stringify(finished)}`)
  return { from, turnId: finished.turnId }
}

function requestFor(fixture: BridgeFixture, marker: string): RequestRecord {
  const request = fixture.requests.findLast((entry) => entry.marker === marker && entry.toolNames.length > 0)
  assert.ok(request, `No loopback model request recorded for ${marker}`)
  return request
}

async function initRuntime(fixture: BridgeFixture, timeoutMs = 4000): Promise<{ readonly result: RuntimeInitResult; readonly elapsedMs: number }> {
  const started = Date.now()
  const result = await fixture.engine.init({ timeoutMs })
  return { result, elapsedMs: Date.now() - started }
}

test(`DSH ${DSH_VERSION} Bridge smoke covers all verification groups`, async (t) => {
  const fixture = await launchFixture({ failOnceNormalMcp: true, slowMcpDelayMs: 650 })
  const initialConfigFiles = snapshotConfigFiles(fixture.home, 'smoke-base')
  let currentSessionId = ''
  let defaultSessionId = ''
  let partialSessionId = ''
  let blankSessionId = ''

  try {
    await t.test('1 runtime.init catalog, MCP recovery, and shared budget', async (st) => {
      const { result, elapsedMs } = await initRuntime(fixture, 4000)
      assert.equal((fs.statSync(fixture.socketPath).mode & 0o777), 0o600)
      assert.equal(result.dshVersion, execFileSync(DSH_BIN, ['--version'], { encoding: 'utf8' }).trim())
      assert.equal(result.routeSource, 'smoke-loopback')
      const provider = result.providers.find((entry) => entry.id === 'smoke-a')
      assert.ok(provider)
      const main = provider.models.find((model) => model.id === 'model-main')
      assert.ok(main)
      assert.equal(main.contextWindow, 131072)
      assert.deepEqual(main.reasoning?.efforts.map((effort) => effort.id), ['low', 'high'])
      assert.equal(main.reasoning?.defaultEffort, 'low')
      assert.ok(result.permissions.some((entry) => entry.name === 'auto'))
      assert.ok(result.skills.some((entry) => entry.name === 'smoke-one'))
      assert.ok(result.skills.some((entry) => entry.name === 'smoke-two'))
      assert.ok(result.skills.some((entry) => entry.name === 'dsc-manual'))
      assert.deepEqual(result.capabilities, {
        autoReview: true,
        worktree: true,
        mcp: true,
        planMode: true,
        compaction: true,
      })
      assert.equal(result.mcpServers.find((server) => server.name === 'normal')?.status, 'connected')
      assert.equal(result.mcpServers.find((server) => server.name === 'slow')?.status, 'connected')
      assert.ok(fs.existsSync(path.join(fixture.root, 'normal-first-failure')), 'normal MCP did not exercise first-start restart recovery')
      assert.ok(elapsedMs < 3800, `runtime.init exceeded shared budget: ${elapsedMs}ms`)
      const coldStartMs = Date.now() - fixture.spawnedAt
      st.diagnostic(`cold start ${coldStartMs}ms; runtime.init ${elapsedMs}ms`)
    })

    await t.test('1b runtime.init returns on slow MCP when the shared budget expires', async () => {
      const budgetFixture = await launchFixture({ slowMcpDelayMs: 5000, failOnceNormalMcp: false })
      try {
        const { result, elapsedMs } = await initRuntime(budgetFixture, 200)
        assert.equal(result.routeSource, 'smoke-loopback')
        assert.ok(elapsedMs < 800, `budgeted init took ${elapsedMs}ms`)
      } finally {
        await budgetFixture.cleanup()
      }
    })

    await t.test('2 credentials prevent shadowing and home-file fallback', async (st) => {
      const empty = await launchFixture({ credentialsMode: 'empty-override', failOnceNormalMcp: false })
      try {
        await initRuntime(empty, 4000)
        const created = await empty.engine.createSession({ cwd: empty.workDir })
        await sendAndComplete(empty, created.sessionId, 'CRED_EMPTY')
        const auth = requestFor(empty, 'CRED_EMPTY')
        assert.equal(auth.authorizationMatchesActual, true)
        assert.equal(auth.authorizationMatchesShadow, false)
        await sendAndComplete(empty, created.sessionId, 'MCP_CALL')
        const expectedMcpHash = crypto.createHash('sha256').update(empty.actualSecrets.mcp).digest('hex')
        const mcpRequest = requestFor(empty, 'MCP_CALL')
        assert.ok(
          mcpRequest.currentToolTexts.some((text) => text.includes(expectedMcpHash)),
          `MCP credential hash mismatch: ${JSON.stringify(mcpRequest)}`,
        )
        st.diagnostic('2a env routing wins over isolated credential-file shadow; 2b empty credentials expose MCP env token')
      } finally {
        await empty.cleanup()
      }

      const file = await launchFixture({ credentialsMode: 'home-file', failOnceNormalMcp: false })
      try {
        await initRuntime(file, 4000)
        const created = await file.engine.createSession({ cwd: file.workDir })
        await sendAndComplete(file, created.sessionId, 'CRED_FILE')
        const auth = requestFor(file, 'CRED_FILE')
        assert.equal(auth.authorizationMatchesActual, true)
        assert.equal(auth.authorizationMatchesShadow, false)
        st.diagnostic('2c credential path left untouched; isolated DSH_HOME credential file resolved')
      } finally {
        await file.cleanup()
      }
    })

    await t.test('3 create defaults/partial override stay on loopback and initialPermission applies', async () => {
      const defaultSession = await fixture.engine.createSession({ cwd: fixture.workDir })
      defaultSessionId = defaultSession.sessionId
      assert.equal(defaultSession.status.provider, 'smoke-a')
      assert.equal(defaultSession.status.model, 'model-main')
      assert.equal(defaultSession.status.effort, 'low')
      const defaultTurn = await sendAndComplete(fixture, defaultSessionId, 'DEFAULT_HIT')
      assert.equal(requestFor(fixture, 'DEFAULT_HIT').model, 'model-main')
      const defaultTurnEvents = (() => {
        const events = fixture.events.slice(defaultTurn.from)
        const finishIndex = events.findIndex(
          (event) => event.kind === 'turn.finished' && event.turnId === defaultTurn.turnId,
        )
        assert.ok(finishIndex !== -1, 'DEFAULT_HIT turn.finished event is recorded')
        return events.slice(0, finishIndex + 1)
      })()
      const defaultDeltas = defaultTurnEvents.filter(
        (event): event is Extract<BridgeEvent, { kind: 'text.delta' }> =>
          event.kind === 'text.delta' && event.channel === 'assistant',
      )
      assert.ok(defaultDeltas.length >= 2, `expected multi-chunk loopback stream, got ${JSON.stringify(defaultDeltas)}`)
      assert.equal(defaultDeltas.map((event) => event.text).join(''), 'ok done')
      assert.equal(
        defaultTurnEvents.some((event) => event.kind === 'turn.stream-reset'),
        false,
        'single-step ok done turn must not emit turn.stream-reset',
      )

      const partial = await fixture.engine.createSession({
        cwd: fixture.workDir,
        initialSelection: { effort: 'high' },
        initialPermission: 'read-only',
      })
      partialSessionId = partial.sessionId
      currentSessionId = partial.sessionId
      assert.equal(partial.status.provider, 'smoke-a')
      assert.equal(partial.status.model, 'model-main')
      assert.equal(partial.status.effort, 'high')
      assert.equal(partial.status.permission, 'read-only')
      await sendAndComplete(fixture, partialSessionId, 'PARTIAL_HIT')
      const partialRequest = requestFor(fixture, 'PARTIAL_HIT')
      assert.equal(partialRequest.model, 'model-main')
      assert.equal(partialRequest.reasoningEffort, 'high')
      const listed = await fixture.engine.listSessions()
      assert.ok(listed.sessions.some((entry) => entry.id === defaultSessionId))
      assert.ok(listed.sessions.some((entry) => entry.id === partialSessionId))
    })

    await t.test('4 resume reuses live ownership, switches sessions, falls back blank model, and overrides route', async () => {
      const live = await fixture.engine.resumeSession({ sessionId: partialSessionId })
      assert.equal(live.sessionId, partialSessionId)
      assert.equal(live.status.model, 'model-main')
      assert.equal(live.status.effort, 'high')

      await sendAndComplete(fixture, partialSessionId, 'HISTORY_ONE')
      await sendAndComplete(fixture, partialSessionId, 'HISTORY_TWO')
      const history = await fixture.engine.resumeSession({ sessionId: partialSessionId, maxRecentTurns: 1 })
      assert.equal(history.history.turns.length, 1)
      assert.ok(history.history.totalTurns >= 3)
      assert.ok(history.history.omittedTurns >= 2)
      assert.equal(history.history.turns[0]?.userText, 'HISTORY_TWO')

      const switched = await fixture.engine.resumeSession({ sessionId: defaultSessionId })
      assert.equal(switched.sessionId, defaultSessionId)
      assert.equal(switched.status.model, 'model-main')

      await waitUntil(() => fs.existsSync(path.join(fixture.root, 'blank-session.ready')), 5000, 'blank session fixture')
      blankSessionId = fs.readFileSync(path.join(fixture.root, 'blank-session.ready'), 'utf8').trim()
      const blank = await fixture.engine.resumeSession({ sessionId: blankSessionId })
      assert.equal(blank.status.provider, 'smoke-a')
      assert.equal(blank.status.model, 'model-main')
      assert.equal(blank.status.effort, 'low')
      await sendAndComplete(fixture, blankSessionId, 'BLANK_HIT')
      assert.equal(requestFor(fixture, 'BLANK_HIT').model, 'model-main')

      const overridden = await fixture.engine.resumeSession({
        sessionId: defaultSessionId,
        overrideSelection: { provider: 'smoke-b', model: 'model-b', effort: 'high' },
        overridePermission: 'danger-full-access',
      })
      currentSessionId = overridden.sessionId
      assert.equal(overridden.status.provider, 'smoke-b')
      assert.equal(overridden.status.model, 'model-b')
      assert.equal(overridden.status.effort, 'high')
      assert.equal(overridden.status.permission, 'danger-full-access')
      await sendAndComplete(fixture, currentSessionId, 'CROSS_HIT')
      const cross = requestFor(fixture, 'CROSS_HIT')
      assert.equal(cross.model, 'model-b')
      assert.equal(cross.reasoningEffort, 'high')
      assert.equal(cross.authorizationMatchesActual, true)
    })

    await t.test('5 setModel preserves, downgrades, or omits effort and setEffort preserves model', async () => {
      const preserved = await fixture.engine.setModel({ sessionId: currentSessionId, provider: 'smoke-a', model: 'model-main' })
      assert.equal(preserved.status.effort, 'high')
      assert.deepEqual(preserved.efforts.map((effort) => effort.id), ['low', 'high'])

      const downgraded = await fixture.engine.setModel({ sessionId: currentSessionId, provider: 'smoke-a', model: 'model-low' })
      assert.equal(downgraded.status.effort, 'low')
      assert.equal(downgraded.defaultEffort, 'low')

      const plain = await fixture.engine.setModel({ sessionId: currentSessionId, provider: 'smoke-a', model: 'model-plain' })
      assert.equal(plain.status.effort, undefined)
      assert.deepEqual(plain.efforts, [])

      const restored = await fixture.engine.setModel({ sessionId: currentSessionId, provider: 'smoke-a', model: 'model-main' })
      assert.equal(restored.status.effort, 'high', 'desired effort restores after a non-reasoning model')
      const effort = await fixture.engine.setEffort({ sessionId: currentSessionId, effort: 'high' })
      assert.equal(effort.status.model, 'model-main')
      assert.equal(effort.status.effort, 'high')
    })

    await t.test('6 multiple explicit skills inject into one native turn', async () => {
      const from = fixture.events.length
      await fixture.engine.sendTurn({ sessionId: currentSessionId, text: 'SKILLS /smoke-one /smoke-two', mode: 'followup' })
      const finished = await waitForEvent(fixture.events, (event) => event.kind === 'turn.finished', from)
      assert.equal(finished.kind, 'turn.finished')
      assert.equal(finished.reason, 'completed')
      const request = requestFor(fixture, 'SKILLS')
      assert.deepEqual([...request.skillMarkers].sort(), ['smoke-one', 'smoke-two'])
      assert.ok(request.toolNames.includes('skill'))
    })

    await t.test('7 streaming delta cancellation preserves the next turn', async () => {
      const from = fixture.events.length
      await fixture.engine.sendTurn({ sessionId: currentSessionId, text: 'CANCEL_STREAM', mode: 'followup' })
      const delta = await waitForEvent(
        fixture.events,
        (event) => event.kind === 'text.delta' && event.channel === 'assistant' && event.text.includes('cancel-before'),
        from,
      )
      assert.equal(delta.kind, 'text.delta')
      await fixture.engine.cancelTurn({ sessionId: currentSessionId })
      const cancelled = await waitForEvent(fixture.events, (event) => event.kind === 'turn.finished', from)
      assert.equal(cancelled.kind, 'turn.finished')
      assert.equal(cancelled.reason, 'cancelled')
      await sendAndComplete(fixture, currentSessionId, 'AFTER_CANCEL')
    })

    await t.test('7b steer reports lifecycle at the next step and discards on cancel on real DSH', async () => {
      const from = fixture.events.length
      await fixture.engine.sendTurn({ sessionId: currentSessionId, text: 'WAIT_COMPLETE', mode: 'followup' })
      await waitForEvent(
        fixture.events,
        (event) => event.kind === 'text.delta' && event.channel === 'assistant' && event.text.includes('wait-before'),
        from,
      )
      const steer = await fixture.engine.sendTurn({
        sessionId: currentSessionId,
        text: 'STEER_STEP_HINT',
        mode: 'steer',
      })
      assert.ok(steer.messageId.length > 0)
      const claimed = await waitForEvent(
        fixture.events,
        (event) => event.kind === 'steer.claimed' && event.messageId === steer.messageId,
        from,
      )
      assert.equal(claimed.kind, 'steer.claimed')
      const finished = await waitForEvent(fixture.events, (event) => event.kind === 'turn.finished', from)
      assert.equal(finished.kind, 'turn.finished')
      assert.equal(finished.reason, 'completed')
      const turnEvents = fixture.events.slice(from)
      const receivedIndex = turnEvents.findIndex(
        (event) => event.kind === 'steer.received' && event.messageId === steer.messageId,
      )
      const stepTwoIndex = turnEvents.findIndex(
        (event) => event.kind === 'turn.step-started' && event.step >= 2,
      )
      const claimedIndex = turnEvents.findIndex(
        (event) => event.kind === 'steer.claimed' && event.messageId === steer.messageId,
      )
      assert.ok(stepTwoIndex !== -1, 'steer continuation emits a second step boundary')
      assert.ok(receivedIndex !== -1 && receivedIndex < stepTwoIndex, 'pre-step claim is only a received hint')
      assert.ok(claimedIndex > stepTwoIndex, 'steer.claimed settles only after user/message in the new step')
      assert.equal(
        turnEvents.some((event) => event.kind === 'turn.stream-reset'),
        false,
        'a new step must not be reported as a retry reset',
      )
      const steeredRequest = fixture.requests.findLast(
        (entry) => entry.marker === 'WAIT_COMPLETE' && entry.allText.includes('STEER_STEP_HINT'),
      )
      assert.ok(steeredRequest, 'steer text reached the next model request')

      const cancelFrom = fixture.events.length
      await fixture.engine.sendTurn({ sessionId: currentSessionId, text: 'CANCEL_STREAM', mode: 'followup' })
      await waitForEvent(
        fixture.events,
        (event) => event.kind === 'text.delta' && event.channel === 'assistant' && event.text.includes('cancel-before'),
        cancelFrom,
      )
      const pendingSteer = await fixture.engine.sendTurn({
        sessionId: currentSessionId,
        text: 'STEER_DROP_HINT',
        mode: 'steer',
      })
      await fixture.engine.cancelTurn({ sessionId: currentSessionId })
      const discarded = await waitForEvent(
        fixture.events,
        (event) => event.kind === 'steer.discarded' && event.messageId === pendingSteer.messageId,
        cancelFrom,
      )
      assert.equal(discarded.kind, 'steer.discarded')
      const cancelled = await waitForEvent(fixture.events, (event) => event.kind === 'turn.finished', cancelFrom)
      assert.equal(cancelled.kind, 'turn.finished')
      assert.equal(cancelled.reason, 'cancelled')
    })

    await t.test('8 approval waterfall resolves allowed-once and cancels without executing the tool', async () => {
      await fixture.engine.setPermission({ sessionId: currentSessionId, preset: 'workspace-write' })
      let from = fixture.events.length
      await fixture.engine.sendTurn({ sessionId: currentSessionId, text: 'APPROVAL_OK', mode: 'followup' })
      const approval = await waitForEvent(fixture.events, (event) => event.kind === 'approval.requested', from)
      assert.equal(approval.kind, 'approval.requested')
      assert.equal(approval.toolName, 'write')
      await fixture.engine.respondApproval({ requestId: approval.requestId, outcome: 'allowed-once' })
      const finished = await waitForEvent(fixture.events, (event) => event.kind === 'turn.finished', from)
      assert.equal(finished.kind, 'turn.finished')
      assert.equal(finished.reason, 'completed')
      const okPath = path.join(fixture.workDir, 'smoke-approval-ok.txt')
      await waitUntil(() => fs.existsSync(okPath), 2000, 'approved write result')
      assert.equal(fs.readFileSync(okPath, 'utf8'), 'approved\n')

      from = fixture.events.length
      await fixture.engine.sendTurn({ sessionId: currentSessionId, text: 'APPROVAL_CANCEL', mode: 'followup' })
      const pending = await waitForEvent(fixture.events, (event) => event.kind === 'approval.requested', from)
      assert.equal(pending.kind, 'approval.requested')
      await fixture.engine.cancelTurn({ sessionId: currentSessionId })
      const cancelled = await waitForEvent(fixture.events, (event) => event.kind === 'turn.finished', from)
      assert.equal(cancelled.kind, 'turn.finished')
      assert.equal(cancelled.reason, 'cancelled')
      assert.equal(fs.existsSync(path.join(fixture.workDir, 'smoke-approval-cancel.txt')), false)
    })

    await t.test('9 question waterfall returns multi-select/custom answers and clears pending on cancel', async () => {
      let from = fixture.events.length
      await fixture.engine.sendTurn({ sessionId: currentSessionId, text: 'QUESTION_OK', mode: 'followup' })
      const asked = await waitForEvent(fixture.events, (event) => event.kind === 'question.requested', from)
      assert.equal(asked.kind, 'question.requested')
      assert.equal(asked.questions.length, 2)
      assert.equal(asked.questions[0]?.multiSelect, true)
      await fixture.engine.respondQuestion({
        requestId: asked.requestId,
        answer: {
          answers: [
            { id: 'q-colors', selected: ['Red', 'Blue'] },
            { id: 'q-note', selected: [], custom: 'custom-note' },
          ],
        },
      })
      const finished = await waitForEvent(fixture.events, (event) => event.kind === 'turn.finished', from)
      assert.equal(finished.kind, 'turn.finished')
      assert.equal(finished.reason, 'completed')
      const questionRequest = requestFor(fixture, 'QUESTION_OK')
      assert.ok(questionRequest.currentToolTexts.some((text) => text.includes('Red') && text.includes('custom-note')))

      from = fixture.events.length
      await fixture.engine.sendTurn({ sessionId: currentSessionId, text: 'QUESTION_CANCEL', mode: 'followup' })
      const pending = await waitForEvent(fixture.events, (event) => event.kind === 'question.requested', from)
      assert.equal(pending.kind, 'question.requested')
      await fixture.engine.cancelTurn({ sessionId: currentSessionId })
      const cancelled = await waitForEvent(fixture.events, (event) => event.kind === 'turn.finished', from)
      assert.equal(cancelled.kind, 'turn.finished')
      assert.equal(cancelled.reason, 'cancelled')
      await sendAndComplete(fixture, currentSessionId, 'AFTER_QUESTION_CANCEL')
    })

    await t.test('10 edit tool emits defensively narrowed structured diffs', async () => {
      const from = fixture.events.length
      await fixture.engine.sendTurn({ sessionId: currentSessionId, text: 'DIFF_TEST', mode: 'followup' })
      const finished = await waitForEvent(
        fixture.events,
        (event) => event.kind === 'tool.finished' && event.name === 'edit',
        from,
      )
      assert.equal(finished.kind, 'tool.finished')
      assert.equal(finished.ok, true)
      assert.ok(finished.diffs !== undefined && finished.diffs.length > 0)
      const diff = finished.diffs[0]
      assert.ok(diff !== undefined)
      assert.equal(path.resolve(diff.path), fs.realpathSync(path.join(fixture.workDir, 'diff-target.txt')))
      assert.equal(typeof diff.oldText, 'string')
      assert.ok(diff.newText.includes('changed'))
      assert.equal(fs.readFileSync(path.join(fixture.workDir, 'diff-target.txt'), 'utf8'), 'alpha\nchanged\n')

      const resumed = await fixture.engine.resumeSession({ sessionId: currentSessionId, maxRecentTurns: 20 })
      const diffTurn = resumed.history.turns.find((turn) => turn.userText === 'DIFF_TEST')
      assert.ok(diffTurn, 'resume history includes the DIFF_TEST turn')
      assert.ok(diffTurn.steps !== undefined && diffTurn.steps.length > 0, 'resume history includes ordered steps')
      const editStep = diffTurn.steps.find((step) => step.kind === 'tool' && step.tool.name === 'edit')
      assert.ok(editStep !== undefined && editStep.kind === 'tool')
      assert.equal(editStep.tool.finished, true)
      assert.equal(editStep.tool.ok, true)
      assert.equal(typeof editStep.tool.argumentsJson, 'string')
      const parsedArguments = JSON.parse(editStep.tool.argumentsJson ?? '{}') as { file_path?: string }
      assert.ok(parsedArguments.file_path?.endsWith('diff-target.txt'), 'tool argumentsJson preserves invocation details')
      const turnFinished = await waitForEvent(fixture.events, (event) => event.kind === 'turn.finished', from)
      assert.equal(turnFinished.kind, 'turn.finished')
      assert.equal(turnFinished.reason, 'completed', 'DIFF_TEST turn completes before resuming its history')
    })

    await t.test('10b image attachments reach the model with placeholder mapping and resume history', async () => {
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
        'base64',
      )
      const imagePath = path.join(fixture.workDir, 'smoke-shot.png')
      fs.writeFileSync(imagePath, png)
      const marker = 'IMAGE_ATTACH'
      const text = [
        `截图在 [image-1] ${marker}`,
        '',
        '[image-map]',
        `[image-1] attached: ${imagePath}`,
        '[/image-map]',
      ].join('\n')
      const from = fixture.events.length
      await fixture.engine.sendTurn({
        sessionId: currentSessionId,
        text,
        images: [{ index: 1, path: imagePath }],
        mode: 'followup',
      })
      const finished = await waitForEvent(fixture.events, (event) => event.kind === 'turn.finished', from)
      assert.equal(finished.kind, 'turn.finished')
      assert.equal(finished.reason, 'completed')
      const request = requestFor(fixture, marker)
      assert.ok(request.userImageParts >= 1, `expected native image part in model request: ${JSON.stringify(request)}`)
      assert.ok(request.allText.includes(`截图在 [image-1] ${marker}`))
      assert.ok(request.allText.includes(`[image-1] attached: ${imagePath}`))

      const resumed = await fixture.engine.resumeSession({ sessionId: currentSessionId, maxRecentTurns: 20 })
      const turn = resumed.history.turns.find((entry) => entry.userText.includes(marker))
      assert.ok(turn, 'resumed history contains the image turn')
      assert.equal(turn.userText, `截图在 [image-1] ${marker}`)
      assert.deepEqual(turn.images, [{ index: 1, path: imagePath }])
      assert.ok(
        resumed.history.images?.some((image) => image.index === 1 && image.path === imagePath),
        'resumed history returns the session-wide image catalog',
      )
    })

    await t.test('10c text-only model rejects new images at bridge before any model request', async () => {
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
        'base64',
      )
      const imagePath = path.join(fixture.workDir, 'smoke-text-only.png')
      fs.writeFileSync(imagePath, png)
      const created = await fixture.engine.createSession({
        cwd: fixture.workDir,
        initialSelection: { provider: 'smoke-a', model: 'model-low', effort: 'low' },
      })
      try {
        const requestsBefore = fixture.requests.length
        await assert.rejects(
          fixture.engine.sendTurn({
            sessionId: created.sessionId,
            text: 'text-only model image turn',
            images: [{ index: 1, path: imagePath }],
            mode: 'followup',
          }),
          (error: unknown) => {
            assert.equal((error as { code?: string }).code, 'MODEL_DOES_NOT_SUPPORT_IMAGES')
            return true
          },
        )
        await new Promise((resolve) => setTimeout(resolve, 100))
        assert.equal(fixture.requests.length, requestsBefore, 'rejected image turn must not reach the model')
      } finally {
        await fixture.engine.resumeSession({ sessionId: currentSessionId })
      }
    })

    await t.test('11 permission, plan, compaction, worktree, and context are live', async () => {
      const auto = await fixture.engine.setPermission({ sessionId: currentSessionId, preset: 'auto' })
      assert.equal(auto.status.permission, 'auto')
      const full = await fixture.engine.setPermission({ sessionId: currentSessionId, preset: 'danger-full-access' })
      assert.equal(full.status.permission, 'danger-full-access')
      const workspace = await fixture.engine.setPermission({ sessionId: currentSessionId, preset: 'workspace-write' })
      assert.equal(workspace.status.permission, 'workspace-write')

      const planOff = await fixture.engine.setPlanMode({ sessionId: currentSessionId, active: false })
      assert.equal(planOff.status.planMode, false)
      const from = fixture.events.length
      await fixture.engine.sendTurn({ sessionId: currentSessionId, text: 'WAIT_COMPLETE', mode: 'followup' })
      await waitForEvent(fixture.events, (event) => event.kind === 'text.delta' && event.text.includes('wait-before'), from)
      const queued = await fixture.engine.setPlanMode({ sessionId: currentSessionId, active: true })
      assert.equal(queued.result, 'queued')
      assert.equal(queued.status.planPending, true)
      await waitForEvent(fixture.events, (event) => event.kind === 'turn.finished', from)
      await sendAndComplete(fixture, currentSessionId, 'PLAN_COMMIT_NEXT')
      await waitForEvent(
        fixture.events,
        (event) => event.kind === 'status.updated' && event.status.planMode === true && event.status.planPending !== true,
        from,
      )
      await fixture.engine.setPlanMode({ sessionId: currentSessionId, active: false })

      const worktreeName = `smoke-wt-${crypto.randomBytes(3).toString('hex')}`
      const created = await fixture.engine.runWorktreeAction({ sessionId: currentSessionId, action: 'create', name: worktreeName })
      assert.notEqual(path.resolve(created.path), path.resolve(fixture.workDir))
      assert.ok(created.status.worktreePath)
      const listed = await fixture.engine.listWorktrees({ sessionId: currentSessionId })
      assert.equal(listed.isGitRepo, true)
      assert.ok(listed.items.some((item) => item.active && item.managed && item.path === created.path))
      const exited = await fixture.engine.runWorktreeAction({ sessionId: currentSessionId, action: 'exit' })
      assert.equal(fs.realpathSync(exited.path), fs.realpathSync(fixture.workDir))

      const afterTurns = await fixture.engine.setPermission({ sessionId: currentSessionId, preset: 'workspace-write' })
      assert.ok((afterTurns.status.contextTokens ?? 0) > 0)
      assert.ok((afterTurns.status.contextWindow ?? 0) > 0)
      assert.ok((afterTurns.status.contextPercent ?? 0) > 0)
      const compacted = await fixture.engine.compactSession({ sessionId: currentSessionId })
      assert.equal(typeof compacted.compacted, 'boolean')
    })

    await t.test('11b runtime.applyAuxiliary routes real title request in memory with zero disk writes', async () => {
      const titleRowId = 'auxiliary-model-session-title'
      const targetModel = { provider: 'smoke-a', model: 'model-low' }
      assert.equal(fixture.requests.some((entry) => entry.model === 'model-low'), false)
      try {
        const applied = await fixture.engine.applyAuxiliary({
          rows: [{ id: titleRowId, config: { model: targetModel } }],
        })
        assert.deepEqual(applied.applied, [titleRowId])
        assert.deepEqual(applied.missing, [])
        assert.deepEqual(applied.appliedConfigs, { [titleRowId]: { model: targetModel } })
        assert.deepEqual(applied.effectiveModels?.[titleRowId], targetModel)

        const rejected = await fixture.engine.applyAuxiliary({
          rows: [
            { id: 'auxiliary-model-timeline-report', config: { model: 'automatic' } },
            { id: 'auxiliary-model', config: { model: 'primary' } },
          ],
        })
        assert.deepEqual(rejected.applied, [])
        assert.deepEqual(rejected.missing, ['auxiliary-model-timeline-report', 'auxiliary-model'])

        const uniqueToken = `AUX_TITLE_PROBE_${crypto.randomBytes(5).toString('hex')}`
        const clean = await fixture.engine.createSession({
          cwd: fixture.workDir,
          initialSelection: { provider: 'smoke-a', model: 'model-main', effort: 'low' },
        })
        assert.equal(clean.status.model, 'model-main')
        await sendAndComplete(fixture, clean.sessionId, uniqueToken)

        await waitUntil(
          () => fixture.requests.some(
            (entry) => entry.isTitleRequest && entry.model === 'model-low' && entry.allText.includes(uniqueToken),
          ),
          10_000,
          'title generation request routed to model-low',
        )
        const sessionTitleRequests = fixture.requests.filter(
          (entry) => entry.isTitleRequest && entry.allText.includes(uniqueToken),
        )
        assert.ok(sessionTitleRequests.length > 0, 'expected a title generation request for the clean session')
        assert.ok(
          sessionTitleRequests.every((entry) => entry.model === 'model-low'),
          `all title requests must hit target model, got ${JSON.stringify(sessionTitleRequests.map((entry) => entry.model))}`,
        )
        const mainRequests = fixture.requests.filter(
          (entry) => !entry.isTitleRequest && entry.allText.includes(uniqueToken),
        )
        assert.ok(mainRequests.length > 0, 'expected a main conversation request')
        assert.ok(mainRequests.every((entry) => entry.model === 'model-main'))
      } finally {
        const restored = await fixture.engine.applyAuxiliary({
          rows: [{ id: titleRowId, config: { model: 'primary' } }],
        })
        assert.deepEqual(restored.applied, [titleRowId])
        assert.deepEqual(restored.missing, [])
        assert.equal(restored.effectiveModels?.[titleRowId], 'primary')
        assertConfigFilesUnchanged(initialConfigFiles)
      }
    })

    await t.test('11c real DSH session lock is attributed to the live backend and never reclaimed', async () => {
      await fixture.engine.resumeSession({ sessionId: currentSessionId })
      const lockPath = resolveSessionLockPath(fixture.home, currentSessionId, fixture.workDir)
      assert.ok(lockPath, 'expected a real session.lock for the active DSH session')
      const openers = findLockFileOpeners(lockPath)
      assert.ok(openers?.includes(fixture.child.pid as number), 'live DSH process must hold the lock file')
      const stateDir = path.join(fixture.root, 'lock-state')
      fs.mkdirSync(stateDir, { mode: 0o700 })
      fs.chmodSync(stateDir, 0o700)
      const inspection = inspectSessionLock({
        dshHome: fixture.home,
        sessionId: currentSessionId,
        cwd: fixture.workDir,
        stateDir,
      })
      assert.equal(inspection.status, 'active')
      assert.equal(inspection.holderPid, fixture.child.pid)
      const reclaimed = await reclaimOrphanedSessionLock({
        dshHome: fixture.home,
        sessionId: currentSessionId,
        cwd: fixture.workDir,
        stateDir,
        sigtermGraceMs: 200,
      })
      assert.equal(reclaimed.status, 'active')
      assert.equal(reclaimed.holderPid, fixture.child.pid)
      assert.equal(isProcessAlive(fixture.child.pid as number), true)
    })

    await t.test('12 runtime.shutdown exits zero and removes socket/MCP processes', async () => {
      const pidFiles = ['normal-mcp.pid', 'slow-mcp.pid']
        .map((name) => path.join(fixture.root, name))
        .filter((file) => fs.existsSync(file))
      const mcpPids = pidFiles.map((file) => Number(fs.readFileSync(file, 'utf8').trim())).filter((pid) => Number.isSafeInteger(pid))
      const exit = waitChildExit(fixture.child, 10_000)
      await fixture.engine.shutdown()
      const code = await exit
      fixture.shutdownCompleted = true
      assert.equal(code, 0)
      await waitUntil(() => !fs.existsSync(fixture.socketPath), 3000, 'socket cleanup')
      await waitUntil(() => !isGroupAlive(fixture.child.pid as number), 3000, 'DSH process group cleanup')
      for (const pid of mcpPids) assert.equal(isProcessAlive(pid), false, `MCP process ${pid} survived shutdown`)
    })
  } finally {
    await fixture.cleanup()
  }
})
