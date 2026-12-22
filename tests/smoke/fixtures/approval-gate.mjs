import path from 'node:path'

export const name = 'dsh-cli-smoke-approval-gate'

export function apply(ctx) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'write') {
      const args = exec.arguments
      const filePath = typeof args?.file_path === 'string' ? args.file_path : ''
      if (path.basename(filePath).startsWith('smoke-approval-')) {
        return { kind: 'ask', reason: 'smoke approval gate' }
      }
    }
    return next()
  })
}
