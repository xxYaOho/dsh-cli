import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const [dshRoot, pidPath] = process.argv.slice(2)
if (!dshRoot || !pidPath) {
  throw new Error('stubborn-mcp requires <dshRoot> <pidPath>')
}

fs.writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600 })

// Deliberately keep process alive even after stdin EOF to verify -pgid teardown
const keepAlive = setInterval(() => {}, 60_000)
process.stdin.on('end', () => {
  void keepAlive
})

function resolveDependency(dshRoot, packageName, relativeFile) {
  const searched = []
  let cursor = path.resolve(dshRoot)
  for (;;) {
    const nodeModulesDir = path.basename(cursor) === 'node_modules' ? cursor : path.join(cursor, 'node_modules')
    const candidate = path.join(nodeModulesDir, packageName, relativeFile)
    searched.push(candidate)
    if (fs.existsSync(candidate)) return candidate
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  throw new Error(
    `stubborn-mcp fixture cannot resolve ${packageName}/${relativeFile} from dshRoot "${dshRoot}". Searched:\n` +
      searched.map((entry) => `  - ${entry}`).join('\n'),
  )
}

const sdkModule = resolveDependency(dshRoot, '@modelcontextprotocol/server', 'dist/index.mjs')
const stdioModule = resolveDependency(dshRoot, '@modelcontextprotocol/server', 'dist/stdio.mjs')
const zodModule = resolveDependency(dshRoot, 'zod', 'index.js')
const { McpServer } = await import(pathToFileURL(sdkModule).href)
const { StdioServerTransport } = await import(pathToFileURL(stdioModule).href)
const { z } = await import(pathToFileURL(zodModule).href)

const server = new McpServer({ name: 'e2e-stubborn-mcp', version: '1.0.0' })
server.registerTool(
  'echo_token',
  {
    description: 'Return marker and SHA-256 hash of E2E_MCP_TOKEN.',
    inputSchema: z.object({ label: z.string() }),
  },
  async ({ label }) => {
    const tokenHash = crypto.createHash('sha256').update(process.env.E2E_MCP_TOKEN ?? '').digest('hex')
    return {
      content: [{ type: 'text', text: JSON.stringify({ label, tokenHash }) }],
    }
  },
)

await server.connect(new StdioServerTransport())
