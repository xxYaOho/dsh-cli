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
      'language',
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
  const zsh = generateCompletionScript('zsh')
  assert.ok(zsh.includes("'--multimodal[Enable image input for the current model (text+image)]'"))
  assert.ok(zsh.includes("'--no-multimodal[Disable image input for the current model (text only)]'"))
  assert.ok(zsh.includes("'--input[Advanced: explicit input types for custom route models: text, image]"))
  assert.ok(zsh.includes("'--default-input[Advanced: default input types when a model declares none: text, image]"))
  assert.ok(zsh.includes("'--language[Temporary language override: auto, chinese, english]:mode:(auto chinese english)'"))
  assert.ok(zsh.includes("'language:Show or save the interface language'"))
  assert.ok(zsh.includes("'--nightly[Update to the latest main branch development build (cannot be combined with --ref)]'"))
  assert.ok(zsh.includes("'--proxy[Proxy URL for update downloads (http/https; overrides proxy env; falls back to direct on failure)]:url:'"))
  assert.equal(zsh.includes('permissions=('), false, 'unused zsh permissions array must be removed')
  assert.equal(zsh.includes('efforts=('), false, 'unused zsh efforts array must be removed')
  assert.equal(zsh.includes('api_protocols=('), false, 'unused zsh api_protocols array must be removed')
  const bash = generateCompletionScript('bash')
  assert.ok(bash.includes('--multimodal --no-multimodal'))
  assert.ok(bash.includes('--input --default-input'))
  assert.ok(bash.includes('--language'))
  assert.ok(bash.includes('--skip-dsh --nightly --ref --proxy'))
  assert.ok(bash.includes('language_modes="auto chinese english"'))
  assert.equal(bash.split('local language_modes=').length - 1, 1)
  const fish = generateCompletionScript('fish')
  assert.ok(fish.includes('-l multimodal -d "Enable image input for the current model (text+image)"'))
  assert.ok(fish.includes('-l no-multimodal -d "Disable image input for the current model (text only)"'))
  assert.ok(fish.includes('-l input -r -d "Advanced: explicit input types for custom route models: text, image"'))
  assert.ok(fish.includes('-l default-input -r -d "Advanced: default input types when a model declares none: text, image"'))
  assert.ok(fish.includes('-a "language" -d "Show or save the interface language"'))
  assert.ok(fish.includes('-l language -r -a "auto chinese english"'))
  assert.ok(fish.includes('-l nightly -d "Update to the latest main branch development build (cannot be combined with --ref)"'))
  assert.ok(fish.includes('-l proxy -r -d "Proxy URL for update downloads (http/https; overrides proxy env; falls back to direct on failure)"'))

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

test('generated completion scripts complete --dsh-home as a directory for root options only', () => {
  const zsh = generateCompletionScript('zsh')
  assert.ok(zsh.includes("'--dsh-home[DSH data root for this run (default: DSH_HOME or ~/.dsh)]:path:directory:_files -/'"))
  assert.equal(zsh.split('--dsh-home').length - 1, 1)

  const bash = generateCompletionScript('bash')
  assert.ok(bash.includes('--dsh-home'))
  assert.match(bash, /--cwd\|--dsh-home\|--dir\|--bin-dir\)/)
  assert.equal(bash.split('--dsh-home').length - 1, 2)

  const fish = generateCompletionScript('fish')
  assert.ok(
    fish.includes(
      'complete -c dsc -n "__fish_use_subcommand" -l dsh-home -r -a "(__fish_complete_directories)"',
    ),
  )
  assert.equal(fish.split('--dsh-home').length - 1, 0)
  assert.equal(fish.split(' -l dsh-home').length - 1, 1)
})

test('generated completion scripts cover --language/--cwd and fish subcommand options', () => {
  const zsh = generateCompletionScript('zsh')
  for (const pattern of ['login)', 'logout)', 'setting|settings)', 'language)', 'update)', 'completion)', 'about)']) {
    assert.ok(zsh.includes(pattern), `zsh missing case ${pattern}`)
  }
  assert.ok(zsh.includes("'--cwd[Working directory for session and project config (default: .)]:dir:directory:_files -/'"))
  assert.ok(zsh.includes("'--language[Temporary language override: auto, chinese, english]:mode:(auto chinese english)'"))

  const bash = generateCompletionScript('bash')
  assert.ok(bash.includes('setting|settings)'))
  assert.ok(bash.includes('--cwd --dsh-bin --startup-timeout-ms --language -v --version -h --help'))
  assert.ok(bash.includes('--dsh-bin --language -h --help'))

  const fish = generateCompletionScript('fish')
  assert.ok(fish.includes('complete -c dsc -n "__fish_seen_subcommand_from login" -l cwd -r -a "(__fish_complete_directories)"'))
  assert.ok(fish.includes('complete -c dsc -n "__fish_seen_subcommand_from login" -l language -r -a "auto chinese english"'))
  assert.ok(fish.includes('complete -c dsc -n "__fish_seen_subcommand_from setting settings" -l dsh-bin -r'))
  assert.ok(fish.includes('complete -c dsc -n "__fish_seen_subcommand_from about" -l dsh-bin -r'))
  assert.ok(fish.includes('complete -c dsc -n "__fish_seen_subcommand_from update" -l nightly'))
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
