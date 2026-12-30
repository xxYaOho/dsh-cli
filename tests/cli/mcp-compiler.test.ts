import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  McpCompileError,
  compileProjectMcp,
  findProjectRoot,
  translateEnvTemplates,
} from '../../dist/cli/mcp-compiler.js'

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('translateEnvTemplates converts ${VAR} and $VAR into ${credential:VAR} without plaintext leakage', () => {
  assert.equal(translateEnvTemplates('${SECRET_TOKEN}'), '${credential:SECRET_TOKEN}')
  assert.equal(translateEnvTemplates('Bearer $API_KEY'), 'Bearer ${credential:API_KEY}')
  assert.equal(translateEnvTemplates('${credential:ALREADY_DONE}'), '${credential:ALREADY_DONE}')
})

test('compileProjectMcp merges .dsh/mcp.json > .agents/mcp*.json > .mcp.json > ~/.agents/mcp*.json by server name', () => {
  const tmp = makeTempDir('dsh-mcp-')
  const repo = path.join(tmp, 'my-repo')
  const nested = path.join(repo, 'apps', 'web')
  const fakeAgentsHome = path.join(tmp, 'user-agents')
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
  fs.mkdirSync(nested, { recursive: true })
  fs.mkdirSync(fakeAgentsHome, { recursive: true })

  try {
    assert.equal(findProjectRoot(nested), repo)

    // Lowest layer: ~/.agents/mcp_config.json
    fs.writeFileSync(
      path.join(fakeAgentsHome, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          sharedUser: { url: 'http://localhost:9001/mcp' },
          sketch: { url: 'http://localhost:9999/old-user' },
        },
      }),
    )

    // .mcp.json
    fs.writeFileSync(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          localStdio: {
            command: 'node',
            args: ['scripts/mcp.mjs'],
            env: { TOKEN: '${MY_SECRET}' },
            envRefs: { EXTRA: 'EXTRA_SECRET' },
          },
          remoteHttp: {
            url: 'https://mcp.example.com',
            headers: { Authorization: 'Bearer $HTTP_TOKEN' },
          },
          sketch: { url: 'http://localhost:31126/from-dot-mcp' },
        },
      }),
    )

    const compiled1 = compileProjectMcp(nested, { agentsHome: fakeAgentsHome })
    assert.equal(compiled1.projectRoot, repo)
    assert.equal(compiled1.sourceFile, path.join(repo, '.mcp.json'))
    const stdio = compiled1.servers.localStdio
    assert.ok(stdio && stdio.transport === 'stdio')
    assert.equal(stdio.cwd, repo)
    assert.equal(stdio.env?.TOKEN, '${credential:MY_SECRET}')
    assert.equal(stdio.env?.EXTRA, '${credential:EXTRA_SECRET}')

    const http = compiled1.servers.remoteHttp
    assert.ok(http && http.transport === 'streamable-http')
    assert.equal(http.headers?.Authorization, 'Bearer ${credential:HTTP_TOKEN}')

    // User ~/.agents server is merged in; project .mcp.json wins on duplicate "sketch"
    assert.equal(compiled1.servers.sharedUser?.transport, 'streamable-http')
    assert.equal(compiled1.serverSources.sharedUser?.layer, 'user-agents')
    assert.equal(compiled1.serverSources.sketch?.layer, 'project-root')
    if (compiled1.servers.sketch?.transport === 'streamable-http') {
      assert.equal(compiled1.servers.sketch.url, 'http://localhost:31126/from-dot-mcp')
    }

    // .agents/mcp_config.json wins over .mcp.json on "sketch" while preserving non-conflicting servers
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true })
    fs.writeFileSync(
      path.join(repo, '.agents', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          sketch: { url: 'http://localhost:31126/from-agents' },
          agentsOnly: { command: 'node', args: ['agents.mjs'] },
        },
      }),
    )
    const compiled2 = compileProjectMcp(nested, { agentsHome: fakeAgentsHome })
    assert.equal(compiled2.sourceFile, path.join(repo, '.agents', 'mcp_config.json'))
    assert.equal(compiled2.serverSources.sketch?.layer, 'project-agents')
    assert.equal(compiled2.serverSources.agentsOnly?.layer, 'project-agents')
    assert.equal(compiled2.serverSources.localStdio?.layer, 'project-root')
    assert.equal(compiled2.serverSources.sharedUser?.layer, 'user-agents')

    // .dsh/mcp.json takes highest priority over .agents and .mcp.json on conflicts, still keeping non-conflicting servers
    fs.mkdirSync(path.join(repo, '.dsh'), { recursive: true })
    fs.writeFileSync(
      path.join(repo, '.dsh', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          sketch: { url: 'http://localhost:31126/from-dsh' },
          overrideOnly: {
            command: 'node',
            args: ['override.mjs'],
            cwd: './apps/web',
          },
        },
      }),
    )
    const compiled3 = compileProjectMcp(nested, { agentsHome: fakeAgentsHome })
    assert.equal(compiled3.sourceFile, path.join(repo, '.dsh', 'mcp.json'))
    assert.equal(compiled3.serverSources.sketch?.layer, 'project-dsh')
    if (compiled3.servers.sketch?.transport === 'streamable-http') {
      assert.equal(compiled3.servers.sketch.url, 'http://localhost:31126/from-dsh')
    }
    assert.ok(compiled3.servers.overrideOnly)
    assert.ok(compiled3.servers.agentsOnly)
    assert.ok(compiled3.servers.localStdio)
    assert.ok(compiled3.servers.sharedUser)
    if (compiled3.servers.overrideOnly?.transport === 'stdio') {
      assert.equal(compiled3.servers.overrideOnly.cwd, nested)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('compileProjectMcp fails loudly on malformed JSON or missing transport', () => {
  const tmp = makeTempDir('dsh-mcp-err-')
  const emptyAgents = path.join(tmp, 'empty-agents')
  try {
    fs.writeFileSync(path.join(tmp, '.mcp.json'), '{not-valid-json')
    assert.throws(
      () => compileProjectMcp(tmp, { agentsHome: emptyAgents }),
      (err: unknown) => err instanceof McpCompileError && err.code === 'INVALID_MCP_JSON',
    )

    fs.writeFileSync(
      path.join(tmp, '.mcp.json'),
      JSON.stringify({ mcpServers: { broken: { env: { A: '1' } } } }),
    )
    assert.throws(
      () => compileProjectMcp(tmp, { agentsHome: emptyAgents }),
      (err: unknown) => err instanceof McpCompileError && err.code === 'MISSING_TRANSPORT',
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('compileProjectMcp omits unset timeout/reconnect/toolLoading so DSH defaults apply (T4)', () => {
  const tmp = makeTempDir('dsh-mcp-defaults-')
  fs.mkdirSync(path.join(tmp, '.git'), { recursive: true })
  try {
    fs.writeFileSync(
      path.join(tmp, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          plainStdio: { command: 'node', args: ['srv.mjs'] },
          plainHttp: { url: 'http://localhost:12345/mcp' },
          customStdio: {
            command: 'node',
            startupTimeoutMs: 45000,
            toolLoading: 'on-demand',
            reconnect: { maxAttempts: 5 },
          },
          customHttp: {
            url: 'http://localhost:23456/mcp',
            reconnect: { enabled: false, maxAttempts: 2 },
          },
        },
      }),
    )
    const res = compileProjectMcp(tmp, { includeUserAgents: false })
    for (const id of ['plainStdio', 'plainHttp']) {
      const spec = res.servers[id] as Record<string, unknown>
      assert.equal('startupTimeoutMs' in spec, false, `${id} must omit startupTimeoutMs`)
      assert.equal('reconnect' in spec, false, `${id} must omit reconnect`)
      assert.equal('toolLoading' in spec, false, `${id} must omit toolLoading`)
    }
    assert.deepEqual(JSON.parse(JSON.stringify(res.servers.customStdio!.reconnect)), { maxAttempts: 5 })
    assert.equal(res.servers.customStdio!.startupTimeoutMs, 45000)
    assert.equal(res.servers.customStdio!.toolLoading, 'on-demand')
    assert.deepEqual(JSON.parse(JSON.stringify(res.servers.customHttp!.reconnect)), {
      enabled: false,
      maxAttempts: 2,
    })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('compileProjectMcp rejects invalid timeout/reconnect/toolLoading instead of silent fallback (T4)', () => {
  const badCases: Array<Record<string, unknown>> = [
    { command: 'node', startupTimeoutMs: 0 },
    { command: 'node', startupTimeoutMs: '8000' },
    { command: 'node', reconnect: { maxAttempts: 0 } },
    { command: 'node', reconnect: { maxAttempts: 1.5 } },
    { command: 'node', reconnect: { initialDelayMs: 0 } },
    { command: 'node', reconnect: { unknownField: 1 } },
    { command: 'node', toolLoading: 'lazy' },
    { url: 'http://localhost:1234/mcp', reconnect: { maxAttempts: 0 } },
  ]
  for (const bad of badCases) {
    const tmp = makeTempDir('dsh-mcp-bad-')
    fs.mkdirSync(path.join(tmp, '.git'), { recursive: true })
    try {
      fs.writeFileSync(path.join(tmp, '.mcp.json'), JSON.stringify({ mcpServers: { bad: bad as never } }))
      assert.throws(
        () => compileProjectMcp(tmp, { includeUserAgents: false }),
        (err: unknown) => err instanceof McpCompileError && err.code === 'INVALID_MCP_FIELD',
        `expected INVALID_MCP_FIELD for ${JSON.stringify(bad)}`,
      )
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }
})

test('compileProjectMcp distinguishes MCP_READ_ERROR from INVALID_MCP_JSON', () => {
  const tmp = makeTempDir('dsh-mcp-read-err-')
  fs.mkdirSync(path.join(tmp, '.git'), { recursive: true })
  try {
    // A directory at .mcp.json deterministically fails readFileSync (EISDIR) across macOS/Linux/root.
    fs.mkdirSync(path.join(tmp, '.mcp.json'))
    assert.throws(
      () => compileProjectMcp(tmp, { includeUserAgents: false }),
      (err: unknown) => err instanceof McpCompileError && err.code === 'MCP_READ_ERROR',
    )

    fs.rmSync(path.join(tmp, '.mcp.json'), { recursive: true, force: true })
    fs.writeFileSync(path.join(tmp, '.mcp.json'), '{ invalid json', 'utf8')
    assert.throws(
      () => compileProjectMcp(tmp, { includeUserAgents: false }),
      (err: unknown) => err instanceof McpCompileError && err.code === 'INVALID_MCP_JSON',
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
