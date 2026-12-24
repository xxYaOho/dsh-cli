import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CliArgError, formatHelpText, formatUpdateHelpText, parseCliArgs } from '../../dist/cli/args.js'
import {
  buildInstallScriptArgs,
  resolveInstallScriptUrl,
  runUpdateCommand,
} from '../../dist/cli/update.js'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'install.sh')

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeExecutable(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, { mode: 0o755 })
}

test('parseCliArgs parses dst update flags, help text, and rejects unknown options', () => {
  const cfg = parseCliArgs([
    'update',
    '--yes',
    '--upgrade-dsh',
    '--ref',
    'v0.2.0',
    '--dir',
    '/tmp/custom-dir',
    '--bin-dir',
    '/tmp/custom-bin',
    '--force',
  ])
  assert.deepEqual(cfg.updateCommand, {
    yes: true,
    upgradeDsh: true,
    ref: 'v0.2.0',
    dir: '/tmp/custom-dir',
    binDir: '/tmp/custom-bin',
    force: true,
  })
  assert.equal(cfg.showHelp, false)

  const helpCfg = parseCliArgs(['update', '--help'])
  assert.equal(helpCfg.showHelp, true)
  assert.ok(helpCfg.updateCommand)
  assert.match(formatHelpText('zh'), /dst update \[options\]/)
  assert.match(formatHelpText('en'), /dst update \[options\]/)
  assert.match(formatUpdateHelpText('zh'), /--upgrade-dsh/)
  assert.match(formatUpdateHelpText('en'), /--upgrade-dsh/)

  assert.throws(
    () => parseCliArgs(['update', '--bogus']),
    (err: unknown) => err instanceof CliArgError && err.code === 'UNKNOWN_ARG',
  )
})

test('resolveInstallScriptUrl and buildInstallScriptArgs honor ref and explicit overrides', () => {
  assert.equal(
    resolveInstallScriptUrl({}, {}),
    'https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh',
  )
  assert.equal(
    resolveInstallScriptUrl({ ref: 'v0.2.0' }, {}),
    'https://raw.githubusercontent.com/xxYaOho/dsh-cli/v0.2.0/install.sh',
  )
  assert.equal(
    resolveInstallScriptUrl({ ref: 'v0.2.0', scriptUrl: 'https://example.com/custom.sh' }, {}),
    'https://example.com/custom.sh',
  )
  assert.deepEqual(
    buildInstallScriptArgs({ yes: true, upgradeDsh: true, ref: 'main', binDir: '/tmp/bin' }),
    ['--yes', '--upgrade-dsh', '--ref', 'main', '--bin-dir', '/tmp/bin'],
  )
})

test('runUpdateCommand guards custom dev checkouts and executes downloaded script cleanly when allowed', async () => {
  const tmp = makeTempDir('dsh-update-unit-')
  const devRoot = path.join(tmp, 'dev-repo')
  const managedRoot = path.join(tmp, 'home', '.local', 'share', 'dsh-cli')
  fs.mkdirSync(devRoot, { recursive: true })
  fs.mkdirSync(managedRoot, { recursive: true })

  try {
    // 1. Guard triggers when running from devRoot without --force
    let errBuf = ''
    const guardedCode = await runUpdateCommand(
      {},
      {
        homedir: path.join(tmp, 'home'),
        env: {},
        locale: 'zh',
        currentPackageRoot: devRoot,
        stderr: (t) => {
          errBuf += t
        },
      },
    )
    assert.equal(guardedCode, 1)
    assert.match(errBuf, /自定义\/开发目录/)
    assert.match(errBuf, /dst update --force/)

    // 2. Rejects non-shell HTTP responses (e.g. HTML error page)
    let htmlErr = ''
    const badScriptCode = await runUpdateCommand(
      { force: true },
      {
        homedir: path.join(tmp, 'home'),
        env: {},
        locale: 'en',
        currentPackageRoot: devRoot,
        stdout: () => {},
        stderr: (t) => {
          htmlErr += t
        },
        fetchImpl: async () => new Response('<html>not found</html>', { status: 200 }),
      },
    )
    assert.equal(badScriptCode, 1)
    assert.match(htmlErr, /not a valid shell script/)

    // 3. Downloads valid script to temp file, invokes bash with forwarded args, and cleans up
    let capturedCmd = ''
    let capturedArgs: readonly string[] = []
    let tempScriptPath = ''
    let scriptExistedDuringSpawn = false

    const okCode = await runUpdateCommand(
      { yes: true, ref: 'v0.3.0', force: true },
      {
        homedir: path.join(tmp, 'home'),
        env: {},
        locale: 'en',
        currentPackageRoot: devRoot,
        stdout: () => {},
        stderr: () => {},
        fetchImpl: async (input) => {
          assert.equal(
            String(input),
            'https://raw.githubusercontent.com/xxYaOho/dsh-cli/v0.3.0/install.sh',
          )
          return new Response('#!/usr/bin/env bash\necho ok\n', { status: 200 })
        },
        spawnImpl: (cmd, args) => {
          capturedCmd = cmd
          capturedArgs = args
          tempScriptPath = args[0] ?? ''
          scriptExistedDuringSpawn = fs.existsSync(tempScriptPath)
          return {
            pid: 1,
            output: [],
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
            status: 0,
            signal: null,
          }
        },
      },
    )
    assert.equal(okCode, 0)
    assert.equal(capturedCmd, 'bash')
    assert.equal(scriptExistedDuringSpawn, true)
    assert.deepEqual(capturedArgs.slice(1), ['--yes', '--ref', 'v0.3.0'])
    assert.equal(fs.existsSync(tempScriptPath), false, 'temporary install.sh must be cleaned up')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

/**
 * Sets up a local bare git repo + work clone so install.sh can run end-to-end
 * without network access or touching global tools / ~/.dsh.
 */
function setupMockUpstreamRepo(baseDir: string): { bareDir: string; workDir: string } {
  const bareDir = path.join(baseDir, 'upstream.git')
  const workDir = path.join(baseDir, 'upstream-work')
  fs.mkdirSync(workDir, { recursive: true })

  const git = (cwd: string, args: string[]) => {
    const res = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    })
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
  }

  git(baseDir, ['init', '--bare', '-b', 'main', bareDir])
  git(workDir, ['init', '-b', 'main'])
  git(workDir, ['remote', 'add', 'origin', bareDir])

  fs.writeFileSync(
    path.join(workDir, 'package.json'),
    JSON.stringify(
      {
        name: 'dsh-cli',
        version: '0.1.0',
        type: 'module',
        scripts: { build: 'node -e "process.exit(0)"' },
      },
      null,
      2,
    ),
  )
  writeExecutable(
    path.join(workDir, 'bin', 'dst.js'),
    '#!/usr/bin/env node\n' +
      'import fs from "node:fs";\n' +
      'import path from "node:path";\n' +
      'import { fileURLToPath } from "node:url";\n' +
      'const pkg = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8"));\n' +
      'if (process.argv.includes("--version")) console.log(pkg.version);\n',
  )

  git(workDir, ['add', '.'])
  git(workDir, ['commit', '-m', 'init v0.1.0'])
  git(workDir, ['push', '-u', 'origin', 'main'])

  return { bareDir, workDir }
}

test('install.sh sandbox e2e: install, npm fallback, idempotent update, dirty guard, dsh compat, and safe uninstall', () => {
  const tmp = makeTempDir('dsh-install-e2e-')
  const fakeHome = path.join(tmp, 'home')
  const fakeDshProfile = path.join(fakeHome, '.dsh', 'profiles', 'dsh-cli', 'package.json')
  const installDir = path.join(fakeHome, '.local', 'share', 'dsh-cli')
  const binDir = path.join(fakeHome, '.local', 'bin')
  const mockBinDir = path.join(tmp, 'mock-bin')
  const npmLog = path.join(tmp, 'npm.log')

  fs.mkdirSync(path.dirname(fakeDshProfile), { recursive: true })
  fs.writeFileSync(fakeDshProfile, '{"name":"user-profile-sentinel"}\n')
  fs.mkdirSync(mockBinDir, { recursive: true })

  // Mock npm: records calls and succeeds for both `npm install` and `npm run build`
  writeExecutable(
    path.join(mockBinDir, 'npm'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${npmLog}"
exit 0
`,
  )

  // Mock compatible dsh (0.3.0-rc.4)
  const mockDshPath = path.join(mockBinDir, 'dsh')
  writeExecutable(
    mockDshPath,
    '#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then echo "0.3.0-rc.4"; fi\n',
  )

  // Build a controlled PATH that includes node, git, bash, standard utils, and mockBinDir,
  // while intentionally hiding real pnpm so we also exercise the npm fallback cleanly.
  const nodeDir = path.dirname(process.execPath)
  const shimToolsDir = path.join(tmp, 'sys-shims')
  fs.mkdirSync(shimToolsDir, { recursive: true })
  for (const bin of ['node', 'git', 'bash', 'awk', 'grep', 'rm', 'mkdir', 'ln', 'chmod', 'dirname', 'basename', 'head', 'cut']) {
    const found = spawnSync('which', [bin], { encoding: 'utf8' }).stdout.trim()
    if (found) {
      fs.symlinkSync(found, path.join(shimToolsDir, bin))
    }
  }
  const basePath = `${mockBinDir}:${shimToolsDir}:${nodeDir}`

  try {
    const { bareDir, workDir } = setupMockUpstreamRepo(tmp)

    const runInstaller = (extraArgs: string[], extraEnv: Record<string, string> = {}) =>
      spawnSync(
        'bash',
        [
          INSTALL_SCRIPT,
          '--repo',
          bareDir,
          '--dir',
          installDir,
          '--bin-dir',
          binDir,
          ...extraArgs,
        ],
        {
          encoding: 'utf8',
          env: {
            HOME: fakeHome,
            PATH: basePath,
            SHELL: '/bin/zsh',
            NO_COLOR: '1',
            DST_NON_INTERACTIVE: '1',
            ...extraEnv,
          },
        },
      )

    // 1. Fresh install with compatible dsh and npm fallback (no pnpm on PATH)
    const fresh = runInstaller([])
    assert.equal(fresh.status, 0, `fresh install failed:\n${fresh.stdout}\n${fresh.stderr}`)
    assert.match(fresh.stdout, /dsh 0\.3\.0-rc\.4 \(compatible/)
    assert.match(fresh.stdout, /Installing dependencies & building with npm/)
    assert.match(fresh.stdout, /Installed dsh-cli v0\.1\.0/)
    assert.equal(fs.lstatSync(path.join(binDir, 'dst')).isSymbolicLink(), true)
    const npmCalls1 = fs.readFileSync(npmLog, 'utf8')
    assert.match(npmCalls1, /install --no-package-lock --no-audit --no-fund/)
    assert.doesNotMatch(npmCalls1, /install -g/, 'compatible dsh must not be reinstalled')

    // Verify installed dst binary works
    const dstVer = spawnSync(path.join(binDir, 'dst'), ['--version'], {
      encoding: 'utf8',
      env: { PATH: basePath },
    })
    assert.equal(dstVer.status, 0)
    assert.equal(dstVer.stdout.trim(), '0.1.0')

    // 2. Push a new commit upstream (0.1.0 -> 0.1.1) and verify idempotent update
    fs.writeFileSync(
      path.join(workDir, 'package.json'),
      JSON.stringify(
        {
          name: 'dsh-cli',
          version: '0.1.1',
          type: 'module',
          scripts: { build: 'node -e "process.exit(0)"' },
        },
        null,
        2,
      ),
    )
    spawnSync('git', ['add', 'package.json'], { cwd: workDir })
    spawnSync('git', ['commit', '-m', 'bump to 0.1.1'], {
      cwd: workDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    })
    spawnSync('git', ['push', 'origin', 'main'], { cwd: workDir })

    const updated = runInstaller([])
    assert.equal(updated.status, 0, `update failed:\n${updated.stdout}\n${updated.stderr}`)
    assert.match(updated.stdout, /Updated dsh-cli: v0\.1\.0 .* -> v0\.1\.1/)

    // 3. Dirty checkout guard refuses to overwrite uncommitted changes
    fs.writeFileSync(path.join(installDir, 'local-note.txt'), 'do not wipe\n')
    const dirtyRes = runInstaller([])
    assert.notEqual(dirtyRes.status, 0)
    assert.match(dirtyRes.stderr, /uncommitted local changes/)
    assert.equal(fs.existsSync(path.join(installDir, 'local-note.txt')), true)
    fs.unlinkSync(path.join(installDir, 'local-note.txt'))

    // 4. Too-old dsh (0.2.0): warns as older, kept by default, upgraded only with --upgrade-dsh
    writeExecutable(
      mockDshPath,
      '#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then echo "0.2.0"; fi\n',
    )
    fs.writeFileSync(npmLog, '')
    const keptOld = runInstaller([])
    assert.equal(keptOld.status, 0, `too-old dsh keep failed:\n${keptOld.stderr}`)
    assert.match(keptOld.stderr, /older than the supported range/)
    assert.doesNotMatch(fs.readFileSync(npmLog, 'utf8'), /install -g @deepseek-ai\/dsh/)

    const upgraded = runInstaller(['--upgrade-dsh'])
    assert.equal(upgraded.status, 0, `upgrade-dsh failed:\n${upgraded.stderr}`)
    assert.match(fs.readFileSync(npmLog, 'utf8'), /install -g @deepseek-ai\/dsh@0\.3\.0-rc\.4/)

    // 4b. Too-new dsh (0.4.0-alpha.1): warns as newer and keeps newer version by default
    writeExecutable(
      mockDshPath,
      '#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then echo "0.4.0-alpha.1"; fi\n',
    )
    fs.writeFileSync(npmLog, '')
    const keptNew = runInstaller([])
    assert.equal(keptNew.status, 0, `too-new dsh keep failed:\n${keptNew.stderr}`)
    assert.match(keptNew.stderr, /newer than the tested range/)
    assert.doesNotMatch(fs.readFileSync(npmLog, 'utf8'), /install -g @deepseek-ai\/dsh/)

    // 4c. Non-fatal dsh upgrade failure: dsh-cli update still succeeds and warns clearly
    writeExecutable(
      path.join(mockBinDir, 'npm'),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${npmLog}"
if [ "\${1:-}" = "install" ] && [ "\${2:-}" = "-g" ]; then
  exit 1
fi
exit 0
`,
    )
    const dshFailButCliOk = runInstaller(['--upgrade-dsh'])
    assert.equal(dshFailButCliOk.status, 0, `dsh upgrade failure must not abort dsh-cli update:\n${dshFailButCliOk.stderr}`)
    assert.match(dshFailButCliOk.stderr, /dsh-cli succeeded, but installing\/upgrading dsh failed/)

    // Restore succeeding mock npm for remaining checks
    writeExecutable(
      path.join(mockBinDir, 'npm'),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${npmLog}"
exit 0
`,
    )

    // 5. Missing dsh + --yes auto-installs recommended dsh version
    fs.unlinkSync(mockDshPath)
    fs.writeFileSync(npmLog, '')
    const missingYes = runInstaller(['--yes'])
    assert.equal(missingYes.status, 0, `missing dsh --yes failed:\n${missingYes.stderr}`)
    assert.match(fs.readFileSync(npmLog, 'utf8'), /install -g @deepseek-ai\/dsh@0\.3\.0-rc\.4/)

    // Restore mock dsh to verify uninstall does NOT touch it
    writeExecutable(
      mockDshPath,
      '#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then echo "0.3.0-rc.4"; fi\n',
    )

    // 6. --uninstall removes dst symlink & installDir, keeps dsh and ~/.dsh untouched
    const uninstalled = runInstaller(['--uninstall'])
    assert.equal(uninstalled.status, 0, `uninstall failed:\n${uninstalled.stderr}`)
    assert.equal(fs.existsSync(path.join(binDir, 'dst')), false)
    assert.equal(fs.existsSync(installDir), false)
    assert.equal(fs.existsSync(mockDshPath), true, 'uninstall must never remove dsh binary')
    assert.equal(
      fs.readFileSync(fakeDshProfile, 'utf8'),
      '{"name":"user-profile-sentinel"}\n',
      'uninstall must never touch ~/.dsh/profiles/dsh-cli',
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
