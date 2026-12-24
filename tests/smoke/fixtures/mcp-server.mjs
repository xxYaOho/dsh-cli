import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const [dshRoot, pidPath, delayText, failOncePath] = process.argv.slice(2)
if (dshRoot === undefined || pidPath === undefined) throw new Error('fixture arguments are required')

fs.writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600 })
if (failOncePath !== undefined && !fs.existsSync(failOncePath)) {
  fs.writeFileSync(failOncePath, `${process.pid}\n`, { mode: 0o600 })
  process.stderr.write('MCP_CREDENTIALS_UNAVAILABLE fixture first-start failure\n')
  process.exit(1)
}

const delay = Number(delayText ?? '0')
if (Number.isFinite(delay) && delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))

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
    `mcp-server fixture cannot resolve ${packageName}/${relativeFile} from dshRoot "${dshRoot}". Searched:\n` +
      searched.map((entry) => `  - ${entry}`).join('\n'),
  )
}

const sdkModule = resolveDependency(dshRoot, '@modelcontextprotocol/server', 'dist/index.mjs')
const stdioModule = resolveDependency(dshRoot, '@modelcontextprotocol/server', 'dist/stdio.mjs')
const zodModule = resolveDependency(dshRoot, 'zod', 'index.js')
const { McpServer } = await import(pathToFileURL(sdkModule).href)
const { StdioServerTransport } = await import(pathToFileURL(stdioModule).href)
const { z } = await import(pathToFileURL(zodModule).href)

const server = new McpServer({ name: 'dsh-cli-smoke-mcp', version: '1.0.0' })
server.registerTool('probe', {
  description: 'Return a marker and a hash of the injected MCP credential.',
  inputSchema: z.object({ text: z.string() }),
}, async ({ text }) => {
  const tokenHash = crypto.createHash('sha256').update(process.env.SMOKE_MCP_TOKEN ?? '').digest('hex')
  return { content: [{ type: 'text', text: JSON.stringify({ text, tokenHash }) }] }
})

await server.connect(new StdioServerTransport())
