import fs from 'node:fs'

export const name = 'dsh-cli-smoke-blank-session'
export const inject = ['agents', 'agentLoop']

export async function apply(ctx, config) {
  const handle = await ctx.agents.create({
    sessionId: config.sessionId,
    meta: { cwd: config.cwd },
    agentOptions: config.agentOptions,
  })
  await handle.dispose()
  fs.writeFileSync(config.marker, `${config.sessionId}\n`, { mode: 0o600 })
}
