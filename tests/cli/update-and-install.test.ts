import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CliArgError, formatHelpText, formatUpdateHelpText, parseCliArgs } from '../../dist/cli/args.js'
import {
  DSH_COMPAT_MAX_EXCLUSIVE,
  DSH_COMPAT_MIN,
  DSH_RECOMMENDED_VERSION,
  classifyDshVersion,
  readDshCompatMetadata,
} from '../../dist/cli/dsh-compat.js'
import {
  DSH_COMPAT_MAX_EXCLUSIVE as SUPERVISOR_COMPAT_MAX_EXCLUSIVE,
  DSH_COMPAT_MIN as SUPERVISOR_COMPAT_MIN,
  DSH_RECOMMENDED_VERSION as SUPERVISOR_RECOMMENDED_VERSION,
} from '../../dist/cli/supervisor.js'
import {
  buildInstallScriptArgs,
  resolveInstallScriptUrl,
  runUpdateCommand,
} from '../../dist/cli/update.js'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'install.sh')
const QUALITY_TOOLS = ['node', 'git', 'bash', 'awk', 'grep', 'rm', 'mkdir', 'ln', 'chmod', 'cp', 'cat', 'dirname', 'basename', 'head', 'cut']

const ROOT_PACKAGE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
  version: string
  dshCompat: { recommended: string; min: string; maxExclusive: string }
}
const DSH_COMPAT = ROOT_PACKAGE.dshCompat

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeExecutable(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, { mode: 0o755 })
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function createSystemShims(tmp: string): string {
  const shimToolsDir = path.join(tmp, 'sys-shims')
  fs.mkdirSync(shimToolsDir, { recursive: true })
  for (const bin of QUALITY_TOOLS) {
    const found = spawnSync('which', [bin], { encoding: 'utf8' }).stdout.trim()
    if (found) {
      fs.symlinkSync(found, path.join(shimToolsDir, bin))
    }
  }
  return shimToolsDir
}

test('parseCliArgs parses dsc update flags, help text, and rejects unknown options', () => {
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

  const nightlyCfg = parseCliArgs(['update', '--nightly', '--yes'])
  assert.deepEqual(nightlyCfg.updateCommand, { nightly: true, yes: true })
  assert.equal(nightlyCfg.showHelp, false)

  const helpCfg = parseCliArgs(['update', '--help'])
  assert.equal(helpCfg.showHelp, true)
  assert.ok(helpCfg.updateCommand)
  for (const locale of ['zh', 'en'] as const) {
    const help = formatUpdateHelpText(locale)
    assert.match(help, /--nightly/)
    assert.match(help, /dsc update --nightly --force/)
    assert.match(help, /--ref <branch\|tag>/)
    assert.doesNotMatch(help, /--ref main/)
  }
  assert.match(formatUpdateHelpText('zh'), /不能与 --ref 同时使用/)
  assert.match(formatUpdateHelpText('en'), /cannot be combined with --ref/)
  assert.match(formatHelpText('zh'), /dsc update --nightly/)
  assert.match(formatHelpText('en'), /dsc update --nightly/)
  assert.match(formatHelpText('zh'), /dsc update \[options\]/)
  assert.match(formatHelpText('en'), /dsc update \[options\]/)
  assert.match(formatUpdateHelpText('zh'), /--upgrade-dsh/)
  assert.match(formatUpdateHelpText('en'), /--upgrade-dsh/)
  assert.match(formatUpdateHelpText('zh'), /--proxy <url>\s+更新下载使用的代理地址/)
  assert.match(formatUpdateHelpText('en'), /--proxy <url>\s+Proxy URL for update downloads/)

  assert.throws(
    () => parseCliArgs(['update', '--bogus']),
    (err: unknown) => err instanceof CliArgError && err.code === 'UNKNOWN_ARG',
  )
  for (const argv of [
    ['update', '--nightly', '--ref', 'v0.2.0'],
    ['update', '--ref', 'v0.2.0', '--nightly'],
  ]) {
    assert.throws(
      () => parseCliArgs(argv),
      (err: unknown) =>
        err instanceof CliArgError &&
        err.code === 'CONFLICTING_ARGS' &&
        /--nightly/.test(err.message) &&
        /--ref/.test(err.message),
      `expected ${argv.join(' ')} to conflict`,
    )
  }
})

test('resolveInstallScriptUrl and buildInstallScriptArgs honor nightly, ref and explicit overrides', () => {
  assert.equal(
    resolveInstallScriptUrl({}, {}),
    'https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh',
  )
  assert.equal(
    resolveInstallScriptUrl({ ref: 'v0.2.0' }, {}),
    'https://raw.githubusercontent.com/xxYaOho/dsh-cli/v0.2.0/install.sh',
  )
  assert.equal(
    resolveInstallScriptUrl({ nightly: true }, { DSC_REF: 'v9.9.9' }),
    'https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh',
    '--nightly overrides DSC_REF and selects main',
  )
  assert.equal(
    resolveInstallScriptUrl({ ref: 'v0.2.0', scriptUrl: 'https://example.com/custom.sh' }, {}),
    'https://example.com/custom.sh',
  )
  assert.equal(
    resolveInstallScriptUrl({ nightly: true, scriptUrl: 'https://example.com/custom.sh' }, {}),
    'https://example.com/custom.sh',
  )
  assert.deepEqual(
    buildInstallScriptArgs({ yes: true, upgradeDsh: true, ref: 'v0.2.0', binDir: '/tmp/bin' }),
    ['--yes', '--upgrade-dsh', '--ref', 'v0.2.0', '--bin-dir', '/tmp/bin'],
  )
  assert.deepEqual(
    buildInstallScriptArgs({ yes: true, nightly: true, binDir: '/tmp/bin' }),
    ['--yes', '--ref', 'main', '--bin-dir', '/tmp/bin'],
    '--nightly forwards the main ref to install.sh',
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
    assert.match(errBuf, /dsc update --force/)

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

    // 4. --nightly fetches main/install.sh and forwards --ref main to install.sh
    let nightlyUrl = ''
    let nightlyArgs: readonly string[] = []
    const nightlyCfg = parseCliArgs(['update', '--nightly', '--yes', '--force'])
    const nightlyCode = await runUpdateCommand(nightlyCfg.updateCommand!, {
      homedir: path.join(tmp, 'home'),
      env: {},
      locale: 'en',
      currentPackageRoot: devRoot,
      stdout: () => {},
      stderr: () => {},
      fetchImpl: async (input) => {
        nightlyUrl = String(input)
        return new Response('#!/usr/bin/env bash\necho ok\n', { status: 200 })
      },
      spawnImpl: (_cmd, args) => {
        nightlyArgs = args
        return {
          pid: 1,
          output: [],
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          status: 0,
          signal: null,
        }
      },
    })
    assert.equal(nightlyCode, 0)
    assert.equal(
      nightlyUrl,
      'https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh',
    )
    assert.deepEqual(nightlyArgs.slice(1), ['--yes', '--ref', 'main'])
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
        dshCompat: DSH_COMPAT,
        scripts: { build: 'node -e "process.exit(0)"' },
      },
      null,
      2,
    ),
  )
  writeExecutable(
    path.join(workDir, 'bin', 'dsc.js'),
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

test('install.sh sandbox e2e: install, npm fallback, idempotent update, dirty guard, dsh compat, storage backup, and safe uninstall', () => {
  const tmp = makeTempDir('dsh-install-e2e-')
  const fakeHome = path.join(tmp, 'home')
  const dshHome = path.join(fakeHome, '.dsh')
  const fakeDshProfile = path.join(dshHome, 'profiles', 'dsh-cli', 'package.json')
  const installDir = path.join(fakeHome, '.local', 'share', 'dsh-cli')
  const binDir = path.join(fakeHome, '.local', 'bin')
  const mockBinDir = path.join(tmp, 'mock-bin')
  const npmLog = path.join(tmp, 'npm.log')
  const fixedTimestamp = '20261224-120000'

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
  // Keep the npm fallback branch deterministic even when the active Node
  // installation ships a pnpm shim next to the node binary.
  writeExecutable(path.join(mockBinDir, 'pnpm'), '#!/usr/bin/env bash\nexit 1\n')

  // Fixed timestamp so backup directory naming is deterministic in tests
  writeExecutable(
    path.join(mockBinDir, 'date'),
    `#!/usr/bin/env bash
echo "${fixedTimestamp}"
`,
  )

  // Mock compatible dsh (matches package.json dshCompat.recommended)
  const mockDshPath = path.join(mockBinDir, 'dsh')
  const writeMockDsh = (version: string) => {
    writeExecutable(
      mockDshPath,
      `#!/usr/bin/env bash\nif [ "\${1:-}" = "--version" ]; then echo "${version}"; fi\n`,
    )
  }
  writeMockDsh(DSH_COMPAT.recommended)

  // Build a controlled PATH that includes node, git, bash, standard utils, and mockBinDir,
  // while intentionally hiding real pnpm so we also exercise the npm fallback cleanly.
  const nodeDir = path.dirname(process.execPath)
  const shimToolsDir = createSystemShims(tmp)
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
            DSH_HOME: dshHome,
            PATH: basePath,
            SHELL: '/bin/zsh',
            NO_COLOR: '1',
            DST_NON_INTERACTIVE: '1',
            ...extraEnv,
          },
        },
      )

    const recommendedPattern = new RegExp(`install -g @deepseek-ai/dsh@${escapeRegExp(DSH_COMPAT.recommended)}`)

    // 1. Fresh install with compatible dsh and npm fallback (no pnpm on PATH)
    const fresh = runInstaller([])
    assert.equal(fresh.status, 0, `fresh install failed:\n${fresh.stdout}\n${fresh.stderr}`)
    assert.match(fresh.stdout, new RegExp(`dsh ${escapeRegExp(DSH_COMPAT.recommended)} \\(compatible`))
    assert.match(fresh.stdout, /Installing dependencies & building with npm/)
    assert.match(fresh.stdout, /Installed dsh-cli v0\.1\.0/)
    assert.equal(fs.lstatSync(path.join(binDir, 'dsc')).isSymbolicLink(), true)
    const npmCalls1 = fs.readFileSync(npmLog, 'utf8')
    assert.match(npmCalls1, /install --no-package-lock --no-audit --no-fund/)
    assert.doesNotMatch(npmCalls1, /install -g/, 'compatible dsh must not be reinstalled')

    // Verify installed dsc binary works
    const dstVer = spawnSync(path.join(binDir, 'dsc'), ['--version'], {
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
          dshCompat: DSH_COMPAT,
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
    writeMockDsh('0.2.0')
    fs.writeFileSync(npmLog, '')
    const keptOld = runInstaller([])
    assert.equal(keptOld.status, 0, `too-old dsh keep failed:\n${keptOld.stderr}`)
    assert.match(keptOld.stderr, /older than the supported range/)
    assert.doesNotMatch(fs.readFileSync(npmLog, 'utf8'), /install -g @deepseek-ai\/dsh/)

    const upgraded = runInstaller(['--upgrade-dsh'])
    assert.equal(upgraded.status, 0, `upgrade-dsh failed:\n${upgraded.stderr}`)
    assert.match(fs.readFileSync(npmLog, 'utf8'), recommendedPattern)

    // 4b. Too-new dsh (dshCompat.maxExclusive): warns as newer and keeps newer version by default
    writeMockDsh(DSH_COMPAT.maxExclusive)
    fs.writeFileSync(npmLog, '')
    const keptNew = runInstaller([])
    assert.equal(keptNew.status, 0, `too-new dsh keep failed:\n${keptNew.stderr}`)
    assert.match(keptNew.stderr, /newer than the tested range/)
    assert.match(keptNew.stderr, /Desktop or the official Web client/)
    assert.match(keptNew.stderr, /--dsh-home/)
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
    assert.match(fs.readFileSync(npmLog, 'utf8'), recommendedPattern)

    // Restore mock dsh to verify uninstall does NOT touch it
    writeMockDsh(DSH_COMPAT.recommended)

    // 5b. --upgrade-dsh backs up shared storage files before switching dsh
    const storagesDir = path.join(dshHome, 'storages')
    fs.mkdirSync(storagesDir, { recursive: true })
    const workspaceBytes = '{"version":2,"workspaces":[{"path":"/tmp/demo"}]}\n'
    const scheduleBytes = '{"version":1,"items":[]}\n'
    const workspacePath = path.join(storagesDir, 'workspace.json')
    const schedulePath = path.join(storagesDir, 'schedule.json')
    fs.writeFileSync(workspacePath, workspaceBytes)
    fs.writeFileSync(schedulePath, scheduleBytes)
    writeMockDsh('0.2.0')
    fs.writeFileSync(npmLog, '')

    const upgradedWithBackup = runInstaller(['--upgrade-dsh'])
    assert.equal(upgradedWithBackup.status, 0, `upgrade with backup failed:\n${upgradedWithBackup.stderr}`)
    assert.match(fs.readFileSync(npmLog, 'utf8'), recommendedPattern)
    const backupRoot = path.join(storagesDir, '.compat-backup')
    const firstBackupDir = path.join(backupRoot, fixedTimestamp)
    assert.equal(fs.statSync(backupRoot).mode & 0o777, 0o700)
    assert.equal(fs.statSync(firstBackupDir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(path.join(firstBackupDir, 'workspace.json')).mode & 0o777, 0o600)
    assert.equal(fs.statSync(path.join(firstBackupDir, 'schedule.json')).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(path.join(firstBackupDir, 'workspace.json'), 'utf8'), workspaceBytes)
    assert.equal(fs.readFileSync(path.join(firstBackupDir, 'schedule.json'), 'utf8'), scheduleBytes)
    assert.equal(fs.readFileSync(workspacePath, 'utf8'), workspaceBytes, 'original workspace.json must stay unchanged')
    assert.equal(fs.readFileSync(schedulePath, 'utf8'), scheduleBytes, 'original schedule.json must stay unchanged')
    assert.match(upgradedWithBackup.stdout, new RegExp(firstBackupDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(upgradedWithBackup.stdout, /Restore workspace\.json: cp /)
    assert.match(upgradedWithBackup.stdout, /Restore schedule\.json: cp /)
    assert.match(upgradedWithBackup.stderr, /Desktop or the official Web client/)

    // Second backup with the same timestamp must use a suffix and never overwrite the first
    fs.writeFileSync(npmLog, '')
    const secondBackupRun = runInstaller(['--upgrade-dsh'])
    assert.equal(secondBackupRun.status, 0, `second upgrade with backup failed:\n${secondBackupRun.stderr}`)
    assert.match(fs.readFileSync(npmLog, 'utf8'), recommendedPattern)
    const entries = fs.readdirSync(backupRoot).sort()
    assert.deepEqual(entries, [fixedTimestamp, `${fixedTimestamp}-1`])
    assert.equal(fs.readFileSync(path.join(firstBackupDir, 'workspace.json'), 'utf8'), workspaceBytes)
    assert.equal(
      fs.readFileSync(path.join(backupRoot, `${fixedTimestamp}-1`, 'workspace.json'), 'utf8'),
      workspaceBytes,
    )
    assert.equal(fs.statSync(path.join(backupRoot, `${fixedTimestamp}-1`)).mode & 0o777, 0o700)
    assert.equal(fs.statSync(path.join(backupRoot, `${fixedTimestamp}-1`, 'workspace.json')).mode & 0o777, 0o600)

    // 5c. Backup failure skips npm install -g, warns, and still exits 0 for dsc itself
    const failingDshHome = path.join(tmp, 'failing-dsh-home')
    const failingStorages = path.join(failingDshHome, 'storages')
    fs.mkdirSync(failingStorages, { recursive: true })
    const failingWorkspace = path.join(failingStorages, 'workspace.json')
    fs.writeFileSync(failingWorkspace, workspaceBytes)
    const blockingFile = path.join(failingStorages, '.compat-backup')
    fs.writeFileSync(blockingFile, 'not-a-directory\n')
    fs.writeFileSync(npmLog, '')
    const backupFail = runInstaller(['--upgrade-dsh'], { DSH_HOME: failingDshHome })
    assert.equal(backupFail.status, 0, `backup failure must not abort dsc install/update:\n${backupFail.stderr}`)
    assert.doesNotMatch(fs.readFileSync(npmLog, 'utf8'), /install -g @deepseek-ai\/dsh/)
    assert.match(backupFail.stderr, /Failed to back up DSH storage/)
    assert.match(backupFail.stderr, /Skipping automatic install\/upgrade/)
    assert.match(backupFail.stderr, /dsh-cli succeeded, but installing\/upgrading dsh failed/)
    assert.equal(fs.readFileSync(failingWorkspace, 'utf8'), workspaceBytes)
    assert.equal(fs.lstatSync(blockingFile).isFile(), true)

    // 6. --uninstall removes dsc symlink & installDir, keeps dsh and ~/.dsh untouched
    const uninstalled = runInstaller(['--uninstall'])
    assert.equal(uninstalled.status, 0, `uninstall failed:\n${uninstalled.stderr}`)
    assert.equal(fs.existsSync(path.join(binDir, 'dsc')), false)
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

test('install.sh --help exits 0 before clone and prefers env override over checkout metadata', () => {
  const tmp = makeTempDir('dsh-install-help-')
  const fakeHome = path.join(tmp, 'home')
  const dshHome = path.join(fakeHome, '.dsh')
  const freshInstallDir = path.join(tmp, 'never-cloned')
  const checkoutDir = path.join(tmp, 'existing-checkout')
  fs.mkdirSync(checkoutDir, { recursive: true })
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(checkoutDir, 'package.json'))

  const runHelp = (installDir: string, extraEnv: Record<string, string> = {}) =>
    spawnSync('bash', [INSTALL_SCRIPT, '--help'], {
      encoding: 'utf8',
      env: {
        HOME: fakeHome,
        DSH_HOME: dshHome,
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        NO_COLOR: '1',
        DSC_INSTALL_DIR: installDir,
        ...extraEnv,
      },
    })

  try {
    const fresh = runHelp(freshInstallDir)
    assert.equal(fresh.status, 0, `--help before clone failed:\n${fresh.stderr}`)
    assert.match(fresh.stdout, /--upgrade-dsh\s+Switch incompatible dsh to the recommended version$/m)
    assert.match(fresh.stdout, /--nightly\s+Install the latest main branch development build$/m)
    assert.doesNotMatch(`${fresh.stdout}\n${fresh.stderr}`, /unbound variable|parameter not set/)
    assert.doesNotMatch(fresh.stdout, /0\.3\.0-rc\.4/)
    assert.equal(fs.existsSync(freshInstallDir), false, '--help must not clone or create the install directory')
    assert.equal(fs.existsSync(dshHome), false, '--help must not touch DSH_HOME')

    const freshEnv = runHelp(freshInstallDir, { DSH_RECOMMENDED_VERSION: '9.9.9' })
    assert.equal(freshEnv.status, 0, freshEnv.stderr)
    assert.match(freshEnv.stdout, /recommended version \(9\.9\.9\)/)

    const existing = runHelp(checkoutDir)
    assert.equal(existing.status, 0, existing.stderr)
    assert.match(
      existing.stdout,
      new RegExp(`recommended version \\(${escapeRegExp(DSH_COMPAT.recommended)}\\)`),
    )

    const existingEnv = runHelp(checkoutDir, { DSH_RECOMMENDED_VERSION: '9.9.9' })
    assert.equal(existingEnv.status, 0, existingEnv.stderr)
    assert.match(existingEnv.stdout, /recommended version \(9\.9\.9\)/, 'explicit env must win over package.json')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('install.sh env overrides take precedence over package.json dshCompat during checks and installs', () => {
  const tmp = makeTempDir('dsh-install-env-')
  const fakeHome = path.join(tmp, 'home')
  const dshHome = path.join(fakeHome, '.dsh')
  const installDir = path.join(fakeHome, '.local', 'share', 'dsh-cli')
  const binDir = path.join(fakeHome, '.local', 'bin')
  const mockBinDir = path.join(tmp, 'mock-bin')
  const npmLog = path.join(tmp, 'npm.log')
  fs.mkdirSync(mockBinDir, { recursive: true })
  writeExecutable(
    path.join(mockBinDir, 'npm'),
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${npmLog}"\nexit 0\n`,
  )
  writeExecutable(path.join(mockBinDir, 'pnpm'), '#!/usr/bin/env bash\nexit 1\n')
  writeExecutable(path.join(mockBinDir, 'date'), '#!/usr/bin/env bash\necho "20261224-120000"\n')
  const mockDshPath = path.join(mockBinDir, 'dsh')
  writeExecutable(
    mockDshPath,
    `#!/usr/bin/env bash\nif [ "\${1:-}" = "--version" ]; then echo "${DSH_COMPAT.recommended}"; fi\n`,
  )
  const shimToolsDir = createSystemShims(tmp)
  const basePath = `${mockBinDir}:${shimToolsDir}:${path.dirname(process.execPath)}`

  try {
    const { bareDir } = setupMockUpstreamRepo(tmp)
    const runInstaller = (extraArgs: string[], extraEnv: Record<string, string> = {}) =>
      spawnSync(
        'bash',
        [INSTALL_SCRIPT, '--repo', bareDir, '--dir', installDir, '--bin-dir', binDir, ...extraArgs],
        {
          encoding: 'utf8',
          env: {
            HOME: fakeHome,
            DSH_HOME: dshHome,
            PATH: basePath,
            SHELL: '/bin/zsh',
            NO_COLOR: '1',
            DST_NON_INTERACTIVE: '1',
            ...extraEnv,
          },
        },
      )

    const narrowed = runInstaller([], { DSH_COMPAT_MIN: '0.5.0', DSH_COMPAT_MAX_EXCLUSIVE: '1.0.0' })
    assert.equal(narrowed.status, 0, `narrowed env override failed:\n${narrowed.stderr}`)
    assert.match(
      narrowed.stdout,
      new RegExp(`Using dsh compatibility env overrides: recommended=${escapeRegExp(DSH_COMPAT.recommended)} min=0\\.5\\.0 maxExclusive=1\\.0\\.0`),
    )
    assert.match(narrowed.stderr, /older than the supported range \(>=0\.5\.0 <1\.0\.0\)/)

    writeExecutable(
      mockDshPath,
      '#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then echo "0.2.0"; fi\n',
    )
    fs.writeFileSync(npmLog, '')
    const recommendedOverride = runInstaller(['--upgrade-dsh'], { DSH_RECOMMENDED_VERSION: '9.9.9' })
    assert.equal(recommendedOverride.status, 0, `recommended env override failed:\n${recommendedOverride.stderr}`)
    assert.match(fs.readFileSync(npmLog, 'utf8'), /install -g @deepseek-ai\/dsh@9\.9\.9/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('dshCompat single source stays in sync across package.json, CLI constants, and synced docs', () => {
  assert.equal(DSH_RECOMMENDED_VERSION, DSH_COMPAT.recommended)
  assert.equal(DSH_COMPAT_MIN, DSH_COMPAT.min)
  assert.equal(DSH_COMPAT_MAX_EXCLUSIVE, DSH_COMPAT.maxExclusive)
  assert.equal(SUPERVISOR_RECOMMENDED_VERSION, DSH_COMPAT.recommended)
  assert.equal(SUPERVISOR_COMPAT_MIN, DSH_COMPAT.min)
  assert.equal(SUPERVISOR_COMPAT_MAX_EXCLUSIVE, DSH_COMPAT.maxExclusive)
  assert.deepEqual(readDshCompatMetadata(path.join(REPO_ROOT, 'package.json')), DSH_COMPAT)
  assert.equal(classifyDshVersion(DSH_COMPAT.recommended), 'compatible')
  assert.equal(classifyDshVersion(DSH_COMPAT.maxExclusive), 'too-new')

  const check = spawnSync(process.execPath, ['scripts/sync-dsh-metadata.mjs', '--check'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
  assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`)

  for (const file of ['README.md', 'README.en.md', 'skills/dsc-manual/SKILL.md']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
    assert.ok(
      content.includes(`npm install -g @deepseek-ai/dsh@${DSH_COMPAT.recommended}`),
      `${file} must reference the recommended dsh version`,
    )
    assert.ok(!content.includes('0.3.0-rc.4'), `${file} must not keep the old too-old version`)
  }

  const tmp = makeTempDir('dsh-meta-sync-')
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true })
    fs.mkdirSync(path.join(tmp, 'skills', 'dsc-manual'), { recursive: true })
    for (const file of [
      'scripts/sync-dsh-metadata.mjs',
      'package.json',
      'README.md',
      'README.en.md',
      'skills/dsc-manual/SKILL.md',
    ]) {
      fs.copyFileSync(path.join(REPO_ROOT, file), path.join(tmp, file))
    }
    const tempReadme = path.join(tmp, 'README.md')
    const driftedSource = fs
      .readFileSync(tempReadme, 'utf8')
      .replace(`推荐基线 \`${DSH_COMPAT.recommended}\``, '推荐基线 `0.3.0-rc.4`')
    assert.notEqual(driftedSource, fs.readFileSync(tempReadme, 'utf8'))
    fs.writeFileSync(tempReadme, driftedSource, 'utf8')

    const tempScript = path.join(tmp, 'scripts', 'sync-dsh-metadata.mjs')
    const driftCheck = spawnSync(process.execPath, [tempScript, '--check'], {
      cwd: tmp,
      encoding: 'utf8',
    })
    assert.notEqual(driftCheck.status, 0, 'drift check must fail on stale markers')
    assert.match(driftCheck.stderr, /README\.md is out of date/)
    assert.equal(fs.readFileSync(tempReadme, 'utf8'), driftedSource, '--check must be read-only')

    const synced = spawnSync(process.execPath, [tempScript], { cwd: tmp, encoding: 'utf8' })
    assert.equal(synced.status, 0, `${synced.stdout}\n${synced.stderr}`)
    assert.equal(
      fs.readFileSync(tempReadme, 'utf8'),
      fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8'),
    )

    const secondSync = spawnSync(process.execPath, [tempScript], { cwd: tmp, encoding: 'utf8' })
    assert.equal(secondSync.status, 0, secondSync.stderr)
    assert.match(secondSync.stdout, /already up to date/)

    const recheck = spawnSync(process.execPath, [tempScript, '--check'], { cwd: tmp, encoding: 'utf8' })
    assert.equal(recheck.status, 0, recheck.stderr)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('install.sh defaults to latest stable release tag and supports explicit --nightly for dev', () => {
  const tmp = makeTempDir('dsh-install-tags-')
  const fakeHome = path.join(tmp, 'home')
  const dshHome = path.join(fakeHome, '.dsh')
  const installDir = path.join(fakeHome, '.local', 'share', 'dsh-cli')
  const binDir = path.join(fakeHome, '.local', 'bin')
  const mockBinDir = path.join(tmp, 'mock-bin')
  fs.mkdirSync(mockBinDir, { recursive: true })

  writeExecutable(path.join(mockBinDir, 'npm'), '#!/usr/bin/env bash\nexit 0\n')
  writeExecutable(path.join(mockBinDir, 'pnpm'), '#!/usr/bin/env bash\nexit 1\n')
  writeExecutable(
    path.join(mockBinDir, 'dsh'),
    `#!/usr/bin/env bash\nif [ "\${1:-}" = "--version" ]; then echo "${DSH_COMPAT.recommended}"; fi\n`,
  )

  const nodeDir = path.dirname(process.execPath)
  const shimToolsDir = createSystemShims(tmp)
  const basePath = `${mockBinDir}:${shimToolsDir}:${nodeDir}`

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  }

  try {
    const { bareDir, workDir } = setupMockUpstreamRepo(tmp)

    // Tag v0.1.0 as stable release
    assert.equal(spawnSync('git', ['tag', '-a', 'v0.1.0', '-m', 'Release v0.1.0'], { cwd: workDir, env: gitEnv }).status, 0)
    assert.equal(spawnSync('git', ['push', 'origin', 'v0.1.0'], { cwd: workDir, env: gitEnv }).status, 0)

    // Push an untagged dev commit + a prerelease tag onto main
    fs.writeFileSync(
      path.join(workDir, 'package.json'),
      JSON.stringify(
        { name: 'dsh-cli', version: '0.2.0-dev', type: 'module', dshCompat: DSH_COMPAT, scripts: { build: 'node -e "process.exit(0)"' } },
        null,
        2,
      ),
    )
    assert.equal(spawnSync('git', ['add', 'package.json'], { cwd: workDir, env: gitEnv }).status, 0)
    assert.equal(spawnSync('git', ['commit', '-m', 'dev work'], { cwd: workDir, env: gitEnv }).status, 0)
    assert.equal(spawnSync('git', ['tag', '-a', 'v0.2.0-alpha.1', '-m', 'Pre'], { cwd: workDir, env: gitEnv }).status, 0)
    assert.equal(spawnSync('git', ['push', 'origin', 'main', 'v0.2.0-alpha.1'], { cwd: workDir, env: gitEnv }).status, 0)

    const runInstaller = (extraArgs: string[]) =>
      spawnSync(
        'bash',
        [INSTALL_SCRIPT, '--repo', bareDir, '--dir', installDir, '--bin-dir', binDir, ...extraArgs],
        {
          encoding: 'utf8',
          env: {
            HOME: fakeHome,
            DSH_HOME: dshHome,
            PATH: basePath,
            SHELL: '/bin/zsh',
            NO_COLOR: '1',
            DST_NON_INTERACTIVE: '1',
          },
        },
      )

    // 1. Default install resolves to latest stable tag v0.1.0 (ignores untagged main & prerelease tag)
    const first = runInstaller([])
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`)
    assert.match(first.stdout, /Resolved latest stable release tag: v0\.1\.0/)
    assert.match(first.stdout, /use --nightly for dev/)
    assert.doesNotMatch(first.stdout, /--ref main/)
    assert.match(first.stdout, /Installed dsh-cli v0\.1\.0/)

    // 2. Tag v0.1.2 on upstream and verify default update upgrades to v0.1.2
    fs.writeFileSync(
      path.join(workDir, 'package.json'),
      JSON.stringify(
        { name: 'dsh-cli', version: '0.1.2', type: 'module', dshCompat: DSH_COMPAT, scripts: { build: 'node -e "process.exit(0)"' } },
        null,
        2,
      ),
    )
    assert.equal(spawnSync('git', ['add', 'package.json'], { cwd: workDir, env: gitEnv }).status, 0)
    assert.equal(spawnSync('git', ['commit', '-m', 'release 0.1.2'], { cwd: workDir, env: gitEnv }).status, 0)
    assert.equal(spawnSync('git', ['tag', '-a', 'v0.1.2', '-m', 'Release v0.1.2'], { cwd: workDir, env: gitEnv }).status, 0)
    assert.equal(spawnSync('git', ['push', 'origin', 'main', 'v0.1.2'], { cwd: workDir, env: gitEnv }).status, 0)

    const upgraded = runInstaller([])
    assert.equal(upgraded.status, 0, `${upgraded.stdout}\n${upgraded.stderr}`)
    assert.match(upgraded.stdout, /Resolved latest stable release tag: v0\.1\.2/)
    assert.match(upgraded.stdout, /Updated dsh-cli: v0\.1\.0 .* -> v0\.1\.2/)

    // 3. Explicit --nightly switches to dev branch with further untagged commit
    fs.writeFileSync(
      path.join(workDir, 'package.json'),
      JSON.stringify(
        { name: 'dsh-cli', version: '0.1.3-dev', type: 'module', dshCompat: DSH_COMPAT, scripts: { build: 'node -e "process.exit(0)"' } },
        null,
        2,
      ),
    )
    assert.equal(spawnSync('git', ['add', 'package.json'], { cwd: workDir, env: gitEnv }).status, 0)
    assert.equal(spawnSync('git', ['commit', '-m', 'next dev'], { cwd: workDir, env: gitEnv }).status, 0)
    assert.equal(spawnSync('git', ['push', 'origin', 'main'], { cwd: workDir, env: gitEnv }).status, 0)

    for (const conflictArgs of [
      ['--nightly', '--ref', 'v0.1.2'],
      ['--ref', 'v0.1.2', '--nightly'],
    ]) {
      const conflict = runInstaller(conflictArgs)
      assert.notEqual(conflict.status, 0)
      assert.match(conflict.stderr, /--nightly cannot be combined with --ref/)
    }

    const devSwitch = runInstaller(['--nightly'])
    assert.equal(devSwitch.status, 0, `${devSwitch.stdout}\n${devSwitch.stderr}`)
    assert.match(devSwitch.stdout, /Updated dsh-cli: v0\.1\.2 .* -> v0\.1\.3-dev/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
