import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { CliArgError, parseCliArgs } from '../../dist/cli/args.js'
import {
  detectCompletionShell,
  generateCompletionScript,
  SUPPORTED_COMPLETION_SHELLS,
} from '../../dist/cli/completion.js'
import { runCli } from '../../dist/index.js'

test('parseCliArgs parses dsc completion subcommand for zsh, bash, fish and rejects invalid shell', () => {
  for (const shell of SUPPORTED_COMPLETION_SHELLS) {
    const cfg = parseCliArgs(['completion', shell], { env: {} })
    assert.deepEqual(cfg.completionCommand, { shell })
    assert.equal(cfg.showHelp, false)
  }

  const autoCfg = parseCliArgs(['completion'], { env: {} })
  assert.deepEqual(autoCfg.completionCommand, {})
  assert.equal(autoCfg.showHelp, false)

  const helpCfg = parseCliArgs(['completion', '--help'], { env: {} })
  assert.deepEqual(helpCfg.completionCommand, {})
  assert.equal(helpCfg.showHelp, true)

  assert.throws(
    () => parseCliArgs(['completion', 'tcsh'], { env: {} }),
    (err: unknown) => err instanceof CliArgError && err.code === 'INVALID_ARG',
  )
})

test('detectCompletionShell infers zsh/bash/fish from SHELL env and returns null otherwise', () => {
  assert.equal(detectCompletionShell({ SHELL: '/bin/zsh' }), 'zsh')
  assert.equal(detectCompletionShell({ SHELL: '/opt/homebrew/bin/bash' }), 'bash')
  assert.equal(detectCompletionShell({ SHELL: '/usr/local/bin/fish' }), 'fish')
  assert.equal(detectCompletionShell({ SHELL: '/bin/sh' }), null)
  assert.equal(detectCompletionShell({}), null)
})

test('generated completion scripts cover dsc subcommands, setting sections and enum options', () => {
  for (const shell of SUPPORTED_COMPLETION_SHELLS) {
    const script = generateCompletionScript(shell)
    for (const token of [
      'dsc',
      'login',
      'logout',
      'setting',
      'update',
      'completion',
      'provider',
      'default',
      'mcp',
      'path',
      'read-only',
      'workspace-write',
      'danger-full-access',
      'openai-completions',
      'anthropic-messages',
      'google-generative-ai',
    ]) {
      assert.ok(script.includes(token), `${shell} completion missing "${token}"`)
    }
  }

  const zshCheck = spawnSync('zsh', ['-n'], {
    input: generateCompletionScript('zsh'),
    encoding: 'utf8',
  })
  if (!zshCheck.error) {
    assert.equal(zshCheck.status, 0, `zsh -n failed: ${zshCheck.stderr}`)
  }

  const bashCheck = spawnSync('bash', ['-n'], {
    input: generateCompletionScript('bash'),
    encoding: 'utf8',
  })
  if (!bashCheck.error) {
    assert.equal(bashCheck.status, 0, `bash -n failed: ${bashCheck.stderr}`)
  }
})

test('runCli handles dsc completion early-exit with explicit shell, SHELL autodetect, help and error', async () => {
  let out = ''
  let err = ''
  const res = await runCli(['completion', 'zsh'], {
    env: {},
    stdout: (s) => { out += s },
    stderr: (s) => { err += s },
  })
  assert.equal(res.earlyExit, true)
  assert.equal(res.exitCode, 0)
  assert.equal(err, '')
  assert.ok(out.startsWith('#compdef dsc\n'))

  out = ''
  const autoRes = await runCli(['completion'], {
    env: { SHELL: '/bin/bash' },
    stdout: (s) => { out += s },
    stderr: (s) => { err += s },
  })
  assert.equal(autoRes.exitCode, 0)
  assert.ok(out.includes('complete -F _dsc_completions dsc'))

  out = ''
  err = ''
  const failRes = await runCli(['completion'], {
    env: { SHELL: '/bin/sh', LC_ALL: 'en_US.UTF-8' },
    stdout: (s) => { out += s },
    stderr: (s) => { err += s },
  })
  assert.equal(failRes.exitCode, 1)
  assert.match(err, /dsc completion zsh \| bash \| fish/)

  out = ''
  const helpRes = await runCli(['completion', '--help'], {
    env: { LC_ALL: 'zh_CN.UTF-8' },
    stdout: (s) => { out += s },
    stderr: (s) => { err += s },
  })
  assert.equal(helpRes.exitCode, 0)
  assert.match(out, /dsc completion/)
})
