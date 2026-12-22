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

test('compileProjectMcp prefers .dsh/mcp.json over .mcp.json, resolves projectRoot across --cwd subdirs, and compiles stdio/HTTP', () => {
  const tmp = makeTempDir('dsh-mcp-')
  const repo = path.join(tmp, 'my-repo')
  const nested = path.join(repo, 'apps', 'web')
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
  fs.mkdirSync(nested, { recursive: true })

  try {
    assert.equal(findProjectRoot(nested), repo)

    // .mcp.json alone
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
        },
      }),
    )

    const compiled1 = compileProjectMcp(nested)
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

    // .dsh/mcp.json takes priority over .mcp.json
    fs.mkdirSync(path.join(repo, '.dsh'), { recursive: true })
    fs.writeFileSync(
      path.join(repo, '.dsh', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          overrideOnly: {
            command: 'node',
            args: ['override.mjs'],
            cwd: './apps/web',
          },
        },
      }),
    )
    const compiled2 = compileProjectMcp(nested)
    assert.equal(compiled2.sourceFile, path.join(repo, '.dsh', 'mcp.json'))
    assert.deepEqual(Object.keys(compiled2.servers), ['overrideOnly'])
    assert.equal(compiled2.servers.overrideOnly?.transport, 'stdio')
    if (compiled2.servers.overrideOnly?.transport === 'stdio') {
      assert.equal(compiled2.servers.overrideOnly.cwd, nested)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('compileProjectMcp fails loudly on malformed JSON or missing transport', () => {
  const tmp = makeTempDir('dsh-mcp-err-')
  try {
    fs.writeFileSync(path.join(tmp, '.mcp.json'), '{not-valid-json')
    assert.throws(
      () => compileProjectMcp(tmp),
      (err: unknown) => err instanceof McpCompileError && err.code === 'INVALID_MCP_JSON',
    )

    fs.writeFileSync(
      path.join(tmp, '.mcp.json'),
      JSON.stringify({ mcpServers: { broken: { env: { A: '1' } } } }),
    )
    assert.throws(
      () => compileProjectMcp(tmp),
      (err: unknown) => err instanceof McpCompileError && err.code === 'MISSING_TRANSPORT',
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
