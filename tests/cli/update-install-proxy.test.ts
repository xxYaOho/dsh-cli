import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import * as http from 'node:http'
import * as net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'install.sh')
const ROOT_PACKAGE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
  dshCompat: { recommended: string; min: string; maxExclusive: string }
}
const DSH_COMPAT = ROOT_PACKAGE.dshCompat
const QUALITY_TOOLS = [
  'node',
  'git',
  'bash',
  'awk',
  'grep',
  'rm',
  'mkdir',
  'ln',
  'chmod',
  'cp',
  'cat',
  'dirname',
  'basename',
  'head',
  'cut',
  'tr',
  'env',
  'sed',
  'mktemp',
  'stat',
  'sleep',
]

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeExecutable(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, { mode: 0o755 })
}

function createSystemShims(tmp: string): string {
  const shimToolsDir = path.join(tmp, 'sys-shims')
  fs.mkdirSync(shimToolsDir, { recursive: true })
  for (const bin of QUALITY_TOOLS) {
    const found = spawnSync('which', [bin], { encoding: 'utf8' }).stdout.trim()
    if (found) fs.symlinkSync(found, path.join(shimToolsDir, bin))
  }
  return shimToolsDir
}

function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timer: NodeJS.Timeout | undefined
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs)
    }
    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk)
    })
    child.on('error', (error) => {
      if (timer) clearTimeout(timer)
      reject(error)
    })
    child.on('close', (status) => {
      if (timer) clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function startServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as { port: number }).port })
    })
  })
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

async function setupUpstreamRepo(tmp: string): Promise<{ bareDir: string; workDir: string }> {
  const bareDir = path.join(tmp, 'upstream.git')
  const workDir = path.join(tmp, 'upstream-work')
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
  fs.mkdirSync(workDir, { recursive: true })
  git(tmp, ['init', '--bare', '-b', 'main', bareDir])
  git(workDir, ['init', '-b', 'main'])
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
    '#!/usr/bin/env node\nconsole.log("0.1.0")\n',
  )
  git(workDir, ['add', '.'])
  git(workDir, ['commit', '-m', 'init v0.1.0'])
  git(workDir, ['tag', '-a', 'v0.1.0', '-m', 'Release v0.1.0'])
  git(workDir, ['remote', 'add', 'origin', bareDir])
  git(workDir, ['push', '-u', 'origin', 'main', 'v0.1.0'])
  git(bareDir, ['update-server-info'])
  return { bareDir, workDir }
}

function serveBareRepoFile(bareDir: string, rawUrl: string | undefined, res: http.ServerResponse): void {
  const requestUrl = new URL(rawUrl ?? '/', 'http://127.0.0.1')
  const rel = decodeURIComponent(requestUrl.pathname).replace(/^\/upstream\.git\//, '')
  const file = path.join(bareDir, rel)
  if (!file.startsWith(bareDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  const size = fs.statSync(file).size
  res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(size) })
  fs.createReadStream(file).pipe(res)
}

test('install.sh --help documents --proxy and proxy environment variables', () => {
  const res = spawnSync('bash', [INSTALL_SCRIPT, '--help'], { encoding: 'utf8', env: { HOME: process.env.HOME ?? '', PATH: process.env.PATH ?? '' } })
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /--proxy <url>\s+Proxy URL for update downloads/)
  assert.match(res.stdout, /HTTPS_PROXY, HTTP_PROXY, ALL_PROXY, NO_PROXY/)
})

test('install.sh uses explicit/env proxies, falls back to direct, honors NO_PROXY, and rejects invalid explicit proxy', { timeout: 45000 }, async () => {
  const tmp = makeTempDir('dsh-install-proxy-')
  const repo = await setupUpstreamRepo(tmp)
  let targetHits = 0
  const target = await startServer((req, res) => {
    targetHits += 1
    serveBareRepoFile(repo.bareDir, req.url, res)
  })
  let proxyHits = 0
  const proxy = await startServer((req, res) => {
    proxyHits += 1
    if (!req.url || !req.url.startsWith('http://')) {
      res.writeHead(400)
      res.end('expected absolute proxy request')
      return
    }
    const absolute = new URL(req.url)
    serveBareRepoFile(repo.bareDir, absolute.pathname + absolute.search, res)
  })

  const nodeDir = path.dirname(process.execPath)
  const shimToolsDir = createSystemShims(tmp)

  const runScenario = async (
    label: string,
    extraArgs: string[],
    extraEnv: Record<string, string>,
    options: { npmScript?: string; pnpmScript?: string; gitLog?: string; env?: Record<string, string> } = {},
  ): Promise<{ code: number | null; stdout: string; stderr: string; fakeHome: string }> => {
    const fakeHome = path.join(tmp, label)
    const mockBinDir = path.join(tmp, `${label}-bin`)
    fs.mkdirSync(mockBinDir, { recursive: true })
    writeExecutable(
      path.join(mockBinDir, 'npm'),
      options.npmScript ?? '#!/usr/bin/env bash\nexit 0\n',
    )
    if (options.gitLog) {
      writeExecutable(
        path.join(mockBinDir, 'git'),
        `#!/usr/bin/env bash
printf 'argv=%s\\n' "$*" >> "${options.gitLog}"
printf 'cfg=%s\\n' "\${GIT_CONFIG_VALUE_0:-}" >> "${options.gitLog}"
printf 'gitcfg=%s|%s|%s|%s|%s|%s|%s\\n' "\${GIT_CONFIG_COUNT:-}" "\${GIT_CONFIG_KEY_0:-}" "\${GIT_CONFIG_VALUE_0:-}" "\${GIT_CONFIG_KEY_1:-}" "\${GIT_CONFIG_VALUE_1:-}" "\${GIT_CONFIG_KEY_2:-}" "\${GIT_CONFIG_VALUE_2:-}" >> "${options.gitLog}"
exec "${path.join(shimToolsDir, 'git')}" "$@"
`,
      )
    }
    writeExecutable(path.join(mockBinDir, 'pnpm'), options.pnpmScript ?? '#!/usr/bin/env bash\nexit 1\n')
    // Force the non-macOS branch so system proxy settings cannot change test outcomes.
    writeExecutable(
      path.join(mockBinDir, 'uname'),
      '#!/usr/bin/env bash\nif [ "${1:-}" = "-s" ]; then echo Linux; else echo Linux; fi\n',
    )
    const basePath = `${mockBinDir}:${shimToolsDir}:${nodeDir}`
    const env: NodeJS.ProcessEnv = {
      HOME: fakeHome,
      DSH_HOME: path.join(fakeHome, '.dsh'),
      PATH: basePath,
      SHELL: '/bin/zsh',
      NO_COLOR: '1',
      DST_NON_INTERACTIVE: '1',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      ...options.env,
      ...extraEnv,
    }
    const result = await runProcess(
      'bash',
      [
        INSTALL_SCRIPT,
        '--repo',
        `http://127.0.0.1:${target.port}/upstream.git`,
        '--dir',
        path.join(fakeHome, '.local', 'share', 'dsh-cli'),
        '--bin-dir',
        path.join(fakeHome, '.local', 'bin'),
        '--skip-dsh',
        ...extraArgs,
      ],
      { cwd: tmp, env },
    )
    return { code: result.status, stdout: result.stdout, stderr: result.stderr, fakeHome }
  }

  try {
    // 1. Explicit --proxy with credentials: proxy used, logs sanitized, credentials never in argv
    proxyHits = 0
    targetHits = 0
    const gitLog = path.join(tmp, 'git-argv.log')
    let res = await runScenario(
      'flag-proxy',
      ['--proxy', `http://user:supersecret@127.0.0.1:${proxy.port}/ignored/path`],
      { NO_PROXY: '127.0.0.1' },
      { gitLog },
    )
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`)
    assert.ok(proxyHits > 0, 'explicit proxy should be used for git network operations')
    assert.equal(targetHits, 0, 'explicit proxy overrides NO_PROXY and must not go direct')
    assert.match(res.stdout, new RegExp(`Using proxy http://127\\.0\\.0\\.1:${proxy.port} \\(source: --proxy\\)`))
    assert.equal(`${res.stdout}\n${res.stderr}`.includes('supersecret'), false)
    assert.equal(`${res.stdout}\n${res.stderr}`.includes('user:'), false)
    assert.equal(`${res.stdout}\n${res.stderr}`.includes('/ignored/path'), false)
    assert.match(res.stdout, /Installed dsh-cli v0\.1\.0/)
    const gitLogs = fs.readFileSync(gitLog, 'utf8')
    const argvLines = gitLogs.split('\n').filter((line) => line.startsWith('argv='))
    assert.ok(argvLines.length > 0)
    for (const line of argvLines) {
      assert.equal(line.includes('supersecret'), false, `git argv leaked proxy credentials: ${line}`)
      assert.equal(line.includes('http.proxy'), false, `git argv must not carry proxy config: ${line}`)
    }
    assert.equal(gitLogs.includes('cfg=http://user:supersecret@127.0.0.1'), true, 'proxy config travels via env')
    assert.ok(
      gitLogs
        .split('\n')
        .some((line) =>
          line.startsWith(
            `gitcfg=3|http.proxy|http://user:supersecret@127.0.0.1:${proxy.port}|http.lowSpeedLimit|1|http.lowSpeedTime|15`,
          ),
        ),
      'proxy git attempts must set bounded low-speed timeout via GIT_CONFIG env',
    )

    // 2. Environment proxy (uppercase) succeeds
    proxyHits = 0
    targetHits = 0
    res = await runScenario('env-proxy', [], { HTTP_PROXY: `http://127.0.0.1:${proxy.port}` })
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`)
    assert.ok(proxyHits > 0, 'HTTP_PROXY should be used for git network operations')
    assert.equal(targetHits, 0, 'target must not be reached directly when HTTP_PROXY works')
    assert.match(res.stdout, new RegExp(`Using proxy http://127\\.0\\.0\\.1:${proxy.port} \\(source: HTTP_PROXY\\)`))

    // 3. Proxy connection failure falls back to direct and reports it
    targetHits = 0
    res = await runScenario('proxy-fallback', [], { http_proxy: 'http://127.0.0.1:1' })
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`)
    assert.ok(targetHits > 0, 'direct fallback must reach the target')
    assert.match(res.stdout, /Using proxy http:\/\/127\.0\.0\.1:1 \(source: http_proxy\)/)
    assert.match(res.stderr, /Proxy connection failed via http:\/\/127\.0\.0\.1:1; falling back to direct connection/)
    assert.match(res.stdout, /Installed dsh-cli v0\.1\.0/)

    // 4. NO_PROXY excludes the configured proxy
    proxyHits = 0
    targetHits = 0
    res = await runScenario('no-proxy', [], {
      http_proxy: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1,registry.npmjs.org',
    })
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`)
    assert.match(res.stdout, /NO_PROXY matched; connecting directly/)
    assert.equal(proxyHits, 0, 'NO_PROXY must skip proxy usage')
    assert.ok(targetHits > 0)
    assert.equal(res.stdout.includes('Using proxy'), false)
    assert.equal(res.stderr.includes('falling back to direct connection'), false)

    // 5. Invalid environment proxy is ignored with a sanitized warning
    targetHits = 0
    res = await runScenario('invalid-env-proxy', [], { http_proxy: 'not a valid url' })
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`)
    assert.ok(targetHits > 0)
    assert.match(res.stderr, /Ignoring invalid proxy configuration from http_proxy/)
    assert.equal(res.stdout.includes('Using proxy'), false)
    assert.equal(`${res.stdout}\n${res.stderr}`.includes('not a valid url'), false)

    // 6. Invalid explicit --proxy aborts with a clear error
    res = await runScenario('invalid-flag-proxy', ['--proxy', 'not-a-url'], {})
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /Invalid --proxy URL; expected an http:\/\/ or https:\/\/ URL/)
    assert.equal(res.stderr.includes('not-a-url'), false)

    // 7. CIDR NO_PROXY works in install.sh too (shared Node matcher)
    proxyHits = 0
    targetHits = 0
    res = await runScenario('no-proxy-cidr', [], {
      http_proxy: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.0/8,registry.npmjs.org',
    })
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`)
    assert.match(res.stdout, /NO_PROXY matched; connecting directly/)
    assert.equal(proxyHits, 0)
    assert.ok(targetHits > 0)
    assert.equal(res.stdout.includes('Using proxy'), false)
    assert.equal(res.stderr.includes('falling back to direct connection'), false)

    // 8. Non-network Git failure is not misreported as proxy failure and keeps stderr
    proxyHits = 0
    targetHits = 0
    res = await runScenario('missing-ref', ['--ref', 'does-not-exist-ref'], {
      HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
    })
    assert.notEqual(res.code, 0)
    assert.ok(proxyHits > 0, 'git clone request should reach the working proxy once')
    assert.equal(targetHits, 0, 'non-network git failure must not retry direct')
    assert.match(res.stderr, /does-not-exist-ref/)
    assert.match(res.stderr, /Failed to clone dsh-cli/)
    assert.equal(res.stderr.includes('Proxy connection failed'), false)
    assert.equal(res.stderr.includes('falling back'), false)

    // 9. Non-network npm failure is not retried and preserves real error output
    const npmResolveCalls = path.join(tmp, 'npm-resolve-calls')
    res = await runScenario(
      'npm-resolve-error',
      [],
      { HTTP_PROXY: `http://127.0.0.1:${proxy.port}` },
      {
        npmScript: `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${npmResolveCalls}"
echo 'npm ERR! code ERESOLVE' >&2
echo 'npm ERR! could not resolve dependency' >&2
exit 1
`,
      },
    )
    assert.notEqual(res.code, 0)
    assert.equal(fs.readFileSync(npmResolveCalls, 'utf8').trim().split('\n').length, 1)
    assert.match(res.stderr, /ERESOLVE/)
    assert.match(res.stderr, /could not resolve dependency/)
    assert.equal(res.stderr.includes('falling back'), false)
    assert.match(res.stdout, new RegExp(`Using proxy http://127\\.0\\.0\\.1:${proxy.port}`))

    // 10. Network npm failure retries direct with cleared proxy env, and proxy attempt keeps NO_PROXY
    const npmNetCalls = path.join(tmp, 'npm-net-calls')
    const npmFailedMarker = path.join(tmp, 'npm-net-failed')
    res = await runScenario(
      'npm-network-fallback',
      [],
      {
        HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
        NO_PROXY: 'registry.example.test',
      },
      {
        npmScript: `#!/usr/bin/env bash
printf '%s|proxy=%s|noproxy=%s|timeout=%s|retries=%s\\n' "$*" "\${http_proxy:-}" "\${NO_PROXY:-}" "\${npm_config_fetch_timeout:-}" "\${npm_config_fetch_retries:-}" >> "${npmNetCalls}"
if [ "\${1:-}" = "install" ] && [ ! -f "${npmFailedMarker}" ]; then
  : > "${npmFailedMarker}"
  echo 'npm ERR! code ECONNREFUSED' >&2
  echo 'npm ERR! connect ECONNREFUSED 127.0.0.1:1' >&2
  exit 1
fi
exit 0
`,
      },
    )
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`)
    assert.match(res.stderr, new RegExp(`Proxy connection failed via http://127\\.0\\.0\\.1:${proxy.port} during dependency install; falling back to direct connection`))
    const npmLogLines = fs.readFileSync(npmNetCalls, 'utf8').trim().split('\n')
    assert.equal(npmLogLines.length, 3, 'proxy install attempt, direct retry, and build command')
    assert.match(
      npmLogLines[0]!,
      new RegExp(
        `^install .*\\|proxy=http://127\\.0\\.0\\.1:${proxy.port}\\|noproxy=registry\\.example\\.test\\|timeout=15000\\|retries=0$`,
      ),
    )
    assert.match(npmLogLines[1]!, /^install .*\|proxy=\|noproxy=\|timeout=\|retries=$/)
    assert.match(npmLogLines[2]!, /^run build/)

    // 11. pnpm proxy attempt is bounded by fetch timeout/retries, direct retry restores defaults
    const pnpmNetCalls = path.join(tmp, 'pnpm-net-calls')
    const pnpmFailedMarker = path.join(tmp, 'pnpm-net-failed')
    res = await runScenario(
      'pnpm-network-fallback',
      [],
      {
        HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
        NO_PROXY: 'registry.example.test',
      },
      {
        pnpmScript: `#!/usr/bin/env bash
    if [ "\${1:-}" = "--version" ]; then echo 10.0.0; exit 0; fi
    printf '%s|proxy=%s|noproxy=%s|timeout=%s|retries=%s' "$*" "\${http_proxy:-}" "\${NO_PROXY:-}" "\${npm_config_fetch_timeout:-}" "\${npm_config_fetch_retries:-}" >> "${pnpmNetCalls}"; echo >> "${pnpmNetCalls}"
    echo "pnpm-env=$PNPM_CONFIG_FETCH_TIMEOUT|$PNPM_CONFIG_FETCH_RETRIES|$pnpm_config_fetch_timeout|$pnpm_config_fetch_retries" >> "${pnpmNetCalls}"
    if [ "\${1:-}" = "install" ] && [ ! -f "${pnpmFailedMarker}" ]; then
    : > "${pnpmFailedMarker}"
    echo 'Error: ERR_PNPM_RESOLVING_NPM_RESOLVER_NETWORK_ERROR Failed to fetch metadata: error sending request: operation timed out' >&2
    exit 1
    fi
    exit 0
    `,
      },
    )
    assert.equal(res.code, 0, `${res.stdout} ${res.stderr}`)
    assert.match(res.stderr, new RegExp(`Proxy connection failed via http://127\\.0\\.0\\.1:${proxy.port} during dependency install; falling back to direct connection`))
    const pnpmLogLines = fs.readFileSync(pnpmNetCalls, 'utf8').trim().split(String.fromCharCode(10))
    const pnpmInstallLines = pnpmLogLines.filter((line) => line.startsWith('install '))
    assert.equal(pnpmInstallLines.length, 2, 'proxy install attempt and direct retry')
    assert.match(
      pnpmInstallLines[0]!,
      new RegExp(
        `^install --frozen-lockfile\\|proxy=http://127\\.0\\.0\\.1:${proxy.port}\\|noproxy=registry\\.example\\.test\\|timeout=15000\\|retries=0$`,
      ),
    )
    assert.match(pnpmInstallLines[1]!, /^install --frozen-lockfile\|proxy=\|noproxy=\|timeout=\|retries=$/)
    const pnpmEnvLines = pnpmLogLines.filter((line) => line.startsWith('pnpm-env='))
    assert.deepEqual(pnpmEnvLines, ['pnpm-env=15000|0|15000|0', 'pnpm-env=|||', 'pnpm-env=|||'])
    assert.ok(pnpmLogLines.some((line) => line.startsWith('run build')))

    // 12. pnpm non-network HTTP errors must not be misreported as proxy failures or retried
    for (const status of [401, 403, 404]) {
      const pnpmHttpCalls = path.join(tmp, `pnpm-http-${status}-calls`)
      res = await runScenario(
        `pnpm-http-${status}`,
        [],
        { HTTP_PROXY: `http://127.0.0.1:${proxy.port}` },
        {
          pnpmScript: `#!/usr/bin/env bash
    if [ "\${1:-}" = "--version" ]; then echo 10.0.0; exit 0; fi
    echo "$*" >> "${pnpmHttpCalls}"
    echo 'ERR_PNPM_FETCH_${status}  GET http://127.0.0.1:1/left-pad-1.0.0.tgz: HTTP error - ${status}' >&2
    exit 1
    `,
        },
      )
      assert.notEqual(res.code, 0)
      const calls = fs.readFileSync(pnpmHttpCalls, 'utf8').trim().split(String.fromCharCode(10))
      assert.equal(calls.length, 1, `HTTP ${status} must not trigger direct retry`)
      assert.match(res.stderr, new RegExp(`ERR_PNPM_FETCH_${status}`))
      assert.equal(res.stderr.includes('Proxy connection failed'), false, `HTTP ${status} must not be reported as proxy failure`)
      assert.equal(res.stderr.includes('falling back'), false, `HTTP ${status} must not fall back to direct`)
    }
  } finally {
    await closeServer(proxy.server)
    await closeServer(target.server)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('install.sh keeps proxy temp files private and cleans them up', { timeout: 45000 }, async () => {
  const tmp = makeTempDir('dsh-install-temp-privacy-')
  const sharedTmp = path.join(tmp, 'shared-tmp')
  fs.mkdirSync(sharedTmp, { mode: 0o755 })
  const repo = await setupUpstreamRepo(tmp)
  const target = await startServer((req, res) => {
    serveBareRepoFile(repo.bareDir, req.url, res)
  })
  const proxy = await startServer((req, res) => {
    if (!req.url || !req.url.startsWith('http://')) {
      res.writeHead(400)
      res.end('expected absolute proxy request')
      return
    }
    const absolute = new URL(req.url)
    serveBareRepoFile(repo.bareDir, absolute.pathname + absolute.search, res)
  })
  const fakeHome = path.join(tmp, 'home')
  const mockBinDir = path.join(tmp, 'mock-bin')
  fs.mkdirSync(mockBinDir, { recursive: true })
  const snapshot = path.join(tmp, 'snapshot.log')
  const realNode = process.execPath
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim()
  const logTempFiles = (prefix: string): string => `for f in "$TMPDIR"/dsc-install-*; do
  [ -e "$f" ] || continue
  mode="$(stat -c '%a' "$f" 2>/dev/null || stat -f '%Lp' "$f" 2>/dev/null || echo unknown)"
  secret=no
  if grep -q 'TopSecretPass' "$f" 2>/dev/null; then secret=yes; fi
  echo "${prefix}=$(basename "$f"):$mode:secret=$secret"
done`

  writeExecutable(
    path.join(mockBinDir, 'node'),
    `#!/usr/bin/env bash
if [ -n "$DSC_INSTALL_TARGET_URL" ]; then
  "${realNode}" "$@"
  status=$?
  {
    echo node-resolver-called
${logTempFiles('node-tmp')}
  } >> "${snapshot}"
  exit $status
fi
exec "${realNode}" "$@"
`,
  )
  writeExecutable(
    path.join(mockBinDir, 'git'),
    `#!/usr/bin/env bash
{
  echo "gitcfg=$GIT_CONFIG_COUNT|$GIT_CONFIG_KEY_0|$GIT_CONFIG_KEY_1|$GIT_CONFIG_KEY_2"
${logTempFiles('git-tmp')}
} >> "${snapshot}"
exec "${realGit}" "$@"
`,
  )
  writeExecutable(
    path.join(mockBinDir, 'npm'),
    `#!/usr/bin/env bash
{
  echo "npm-env=$npm_config_fetch_timeout|$npm_config_fetch_retries"
${logTempFiles('npm-tmp')}
} >> "${snapshot}"
exit 0
`,
  )
  writeExecutable(path.join(mockBinDir, 'pnpm'), '#!/usr/bin/env bash\nexit 1\n')
  writeExecutable(
    path.join(mockBinDir, 'uname'),
    '#!/usr/bin/env bash\nif [ "${1:-}" = "-s" ]; then echo Linux; else echo Linux; fi\n',
  )

  const nodeDir = path.dirname(process.execPath)
  const shimToolsDir = createSystemShims(tmp)
  try {
    const res = await runProcess(
      'bash',
      [
        INSTALL_SCRIPT,
        '--repo',
        `http://127.0.0.1:${target.port}/upstream.git`,
        '--dir',
        path.join(fakeHome, '.local', 'share', 'dsh-cli'),
        '--bin-dir',
        path.join(fakeHome, '.local', 'bin'),
        '--skip-dsh',
        '--ref',
        'v0.1.0',
        '--proxy',
        `http://alice:TopSecretPass@127.0.0.1:${proxy.port}`,
      ],
      {
        cwd: tmp,
        env: {
          HOME: fakeHome,
          DSH_HOME: path.join(fakeHome, '.dsh'),
          PATH: `${mockBinDir}:${shimToolsDir}:${nodeDir}`,
          SHELL: '/bin/zsh',
          NO_COLOR: '1',
          DST_NON_INTERACTIVE: '1',
          TMPDIR: sharedTmp,
          GIT_CONFIG_SYSTEM: '/dev/null',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
        },
        timeoutMs: 30000,
      },
    )
    assert.equal(res.status, 0, `${res.stdout} ${res.stderr}`)
    assert.equal(`${res.stdout}${res.stderr}`.includes('TopSecretPass'), false)
    const lines = fs
      .readFileSync(snapshot, 'utf8')
      .split(String.fromCharCode(10))
      .filter((line) => line.length > 0)
    assert.ok(lines.includes('node-resolver-called'))
    assert.equal(
      lines.some((line) => line.startsWith('node-tmp=')),
      false,
      'proxy resolver must not create a temp file on disk',
    )
    assert.ok(lines.includes('npm-env=15000|0'), 'proxy npm attempt must be bounded')
    const entries = lines
      .filter((line) => line.startsWith('git-tmp=') || line.startsWith('npm-tmp='))
      .map((line) => line.slice(line.indexOf('=') + 1))
    assert.ok(entries.some((entry) => entry.startsWith('dsc-install-git-err.')), 'git error log must be observed')
    assert.ok(entries.some((entry) => entry.startsWith('dsc-install-net.')), 'network log must be observed')
    for (const entry of entries) {
      const [name, mode, secret] = entry.split(':')
      assert.ok(name && mode && secret)
      assert.equal(name.includes('dsc-install-proxy'), false)
      assert.equal(mode, '600', `temp file must be private: ${entry}`)
      assert.equal(secret, 'secret=no', `temp file must not contain credentials: ${entry}`)
      assert.equal(name.split('.').length, 2, `temp file name must be unpredictable: ${entry}`)
      const suffix = name.slice(name.lastIndexOf('.') + 1)
      assert.ok(suffix.length >= 6)
      assert.ok(Array.from(suffix).every((ch) => /^[A-Za-z0-9]$/.test(ch)))
    }
    assert.deepEqual(
      fs.readdirSync(sharedTmp).filter((name) => name.startsWith('dsc-install-')),
      [],
      'temp files must be removed after success',
    )
  } finally {
    await closeServer(proxy.server)
    await closeServer(target.server)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('install.sh removes proxy temp files when interrupted', { timeout: 20000 }, async () => {
  const tmp = makeTempDir('dsh-install-temp-interrupt-')
  const sharedTmp = path.join(tmp, 'shared-tmp')
  fs.mkdirSync(sharedTmp, { mode: 0o755 })
  const fakeHome = path.join(tmp, 'home')
  const mockBinDir = path.join(tmp, 'mock-bin')
  fs.mkdirSync(mockBinDir, { recursive: true })
  const marker = path.join(tmp, 'git-started')
  writeExecutable(
    path.join(mockBinDir, 'git'),
    `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "git version 2.55.0"; exit 0; fi
echo started > "${marker}"
sleep 30
`,
  )
  writeExecutable(path.join(mockBinDir, 'npm'), '#!/usr/bin/env bash\nexit 0\n')
  writeExecutable(path.join(mockBinDir, 'pnpm'), '#!/usr/bin/env bash\nexit 1\n')
  writeExecutable(
    path.join(mockBinDir, 'uname'),
    '#!/usr/bin/env bash\nif [ "${1:-}" = "-s" ]; then echo Linux; else echo Linux; fi\n',
  )
  const nodeDir = path.dirname(process.execPath)
  const shimToolsDir = createSystemShims(tmp)
  const child = spawn(
    'bash',
    [
      INSTALL_SCRIPT,
      '--repo',
      'http://127.0.0.1:9/upstream.git',
      '--dir',
      path.join(fakeHome, '.local', 'share', 'dsh-cli'),
      '--bin-dir',
      path.join(fakeHome, '.local', 'bin'),
      '--skip-dsh',
      '--ref',
      'main',
      '--proxy',
      'http://alice:TopSecretPass@127.0.0.1:9',
    ],
    {
      cwd: tmp,
      env: {
        HOME: fakeHome,
        DSH_HOME: path.join(fakeHome, '.dsh'),
        PATH: `${mockBinDir}:${shimToolsDir}:${nodeDir}`,
        SHELL: '/bin/zsh',
        NO_COLOR: '1',
        DST_NON_INTERACTIVE: '1',
        TMPDIR: sharedTmp,
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let childClosed = false
  const closed = new Promise<void>((resolve) => {
    child.on('close', () => {
      childClosed = true
      resolve()
    })
  })
  try {
    await waitFor(
      () =>
        fs.existsSync(marker) &&
        fs.readdirSync(sharedTmp).some((name) => name.startsWith('dsc-install-git-err.')),
      5000,
    )
    const tempFile = fs
      .readdirSync(sharedTmp)
      .find((name) => name.startsWith('dsc-install-git-err.'))
    assert.ok(tempFile)
    const mode = fs.statSync(path.join(sharedTmp, tempFile)).mode & 0o777
    assert.equal(mode, 0o600, 'active git error temp file must be private')
    process.kill(-child.pid!, 'SIGTERM')
    await closed
    assert.deepEqual(
      fs.readdirSync(sharedTmp).filter((name) => name.startsWith('dsc-install-')),
      [],
      'interrupted install must remove temp files',
    )
  } finally {
    if (!childClosed && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // Process group already exited.
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('install.sh watchdog bounds a hanging pnpm proxy attempt and kills its process group', { timeout: 30000 }, async () => {
  const tmp = makeTempDir('dsh-install-pnpm-watchdog-')
  const repo = await setupUpstreamRepo(tmp)
  const target = await startServer((req, res) => {
    serveBareRepoFile(repo.bareDir, req.url, res)
  })
  const proxy = await startServer((req, res) => {
    if (!req.url || !req.url.startsWith('http://')) {
      res.writeHead(400)
      res.end('expected absolute proxy request')
      return
    }
    const absolute = new URL(req.url)
    serveBareRepoFile(repo.bareDir, absolute.pathname + absolute.search, res)
  })
  const fakeHome = path.join(tmp, 'home')
  const mockBinDir = path.join(tmp, 'mock-bin')
  fs.mkdirSync(mockBinDir, { recursive: true })
  const pnpmLog = path.join(tmp, 'pnpm.log')
  const childPidFile = path.join(tmp, 'pnpm-child.pid')
  writeExecutable(path.join(mockBinDir, 'npm'), '#!/usr/bin/env bash\nexit 0\n')
  writeExecutable(
    path.join(mockBinDir, 'pnpm'),
    `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo 10.0.0; exit 0; fi
if [ "$1" = "run" ]; then echo "build" >> "${pnpmLog}"; exit 0; fi
if [ -n "$http_proxy" ]; then
  echo "proxy-attempt" >> "${pnpmLog}"
  node -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' &
  echo $! > "${childPidFile}"
  wait
  exit 0
fi
echo "direct-attempt" >> "${pnpmLog}"
exit 0
`,
  )
  writeExecutable(
    path.join(mockBinDir, 'uname'),
    '#!/usr/bin/env bash\nif [ "${1:-}" = "-s" ]; then echo Linux; else echo Linux; fi\n',
  )
  const nodeDir = path.dirname(process.execPath)
  const shimToolsDir = createSystemShims(tmp)
  let childPid: number | undefined
  try {
    const startedAt = Date.now()
    const res = await runProcess(
      'bash',
      [
        INSTALL_SCRIPT,
        '--repo',
        `http://127.0.0.1:${target.port}/upstream.git`,
        '--dir',
        path.join(fakeHome, '.local', 'share', 'dsh-cli'),
        '--bin-dir',
        path.join(fakeHome, '.local', 'bin'),
        '--skip-dsh',
        '--ref',
        'v0.1.0',
      ],
      {
        cwd: tmp,
        env: {
          HOME: fakeHome,
          DSH_HOME: path.join(fakeHome, '.dsh'),
          PATH: `${mockBinDir}:${shimToolsDir}:${nodeDir}`,
          SHELL: '/bin/zsh',
          NO_COLOR: '1',
          DST_NON_INTERACTIVE: '1',
          HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
          GIT_CONFIG_SYSTEM: '/dev/null',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
        },
        timeoutMs: 25000,
      },
    )
    const elapsedMs = Date.now() - startedAt
    assert.equal(res.status, 0, `${res.stdout} ${res.stderr}`)
    assert.ok(
      res.stderr.includes(
        `Proxy connection failed via http://127.0.0.1:${proxy.port} during dependency install (timeout after 15s); falling back to direct connection`,
      ),
      `missing watchdog warning: ${res.stderr}`,
    )
    const logLines = fs.readFileSync(pnpmLog, 'utf8').trim().split(String.fromCharCode(10))
    assert.deepEqual(logLines, ['proxy-attempt', 'direct-attempt', 'build'])
    assert.ok(elapsedMs >= 10000, `watchdog fired too early: ${elapsedMs}ms`)
    assert.ok(elapsedMs < 25000, `watchdog did not bound hanging pnpm: ${elapsedMs}ms`)
    childPid = Number(fs.readFileSync(childPidFile, 'utf8').trim())
    assert.ok(Number.isInteger(childPid) && childPid > 0)
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    await waitFor(() => !isAlive(childPid!), 2000)
  } finally {
    if (childPid !== undefined) {
      try {
        process.kill(childPid, 'SIGKILL')
      } catch {
        // Grandchild already exited with its process group.
      }
    }
    await closeServer(proxy.server)
    await closeServer(target.server)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('install.sh bounds proxy git operations so a blackhole proxy falls back to direct', { timeout: 45000 }, async () => {
  const tmp = makeTempDir('dsh-install-blackhole-')
  const repo = await setupUpstreamRepo(tmp)
  const target = await startServer((req, res) => {
    serveBareRepoFile(repo.bareDir, req.url, res)
  })
  const blackholeSockets = new Set<net.Socket>()
  let blackholeConns = 0
  const blackhole = net.createServer((socket) => {
    blackholeConns += 1
    blackholeSockets.add(socket)
    socket.on('data', () => {})
    socket.on('close', () => blackholeSockets.delete(socket))
  })
  await new Promise<void>((resolve) => blackhole.listen(0, '127.0.0.1', resolve))
  const fakeHome = path.join(tmp, 'home')
  const mockBinDir = path.join(tmp, 'mock-bin')
  fs.mkdirSync(mockBinDir, { recursive: true })
  writeExecutable(path.join(mockBinDir, 'npm'), '#!/usr/bin/env bash\nexit 0\n')
  writeExecutable(path.join(mockBinDir, 'pnpm'), '#!/usr/bin/env bash\nexit 1\n')
  writeExecutable(
    path.join(mockBinDir, 'uname'),
    '#!/usr/bin/env bash\nif [ "${1:-}" = "-s" ]; then echo Linux; else echo Linux; fi\n',
  )
  const nodeDir = path.dirname(process.execPath)
  const shimToolsDir = createSystemShims(tmp)
  try {
    const blackholePort = (blackhole.address() as { port: number }).port
    const startedAt = Date.now()
    const res = await runProcess(
      'bash',
      [
        INSTALL_SCRIPT,
        '--repo',
        `http://127.0.0.1:${target.port}/upstream.git`,
        '--dir',
        path.join(fakeHome, '.local', 'share', 'dsh-cli'),
        '--bin-dir',
        path.join(fakeHome, '.local', 'bin'),
        '--skip-dsh',
        '--ref',
        'v0.1.0',
        '--proxy',
        `http://127.0.0.1:${blackholePort}`,
      ],
      {
        cwd: tmp,
        env: {
          HOME: fakeHome,
          DSH_HOME: path.join(fakeHome, '.dsh'),
          PATH: `${mockBinDir}:${shimToolsDir}:${nodeDir}`,
          SHELL: '/bin/zsh',
          NO_COLOR: '1',
          DST_NON_INTERACTIVE: '1',
          GIT_CONFIG_SYSTEM: '/dev/null',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
        },
        timeoutMs: 35000,
      },
    )
    const elapsedMs = Date.now() - startedAt
    assert.equal(res.status, 0, `${res.stdout} ${res.stderr}`)
    assert.ok(blackholeConns >= 1, 'git proxy attempt should reach the blackhole proxy')
    assert.ok(
      res.stderr.includes(
        `Proxy connection failed via http://127.0.0.1:${blackholePort}; falling back to direct connection`,
      ),
      `missing fallback warning: ${res.stderr}`,
    )
    assert.ok(res.stdout.includes('Installed dsh-cli'))
    assert.ok(elapsedMs < 30000, `blackhole proxy must be bounded, took ${elapsedMs}ms`)
  } finally {
    for (const socket of blackholeSockets) socket.destroy()
    await new Promise<void>((resolve) => blackhole.close(() => resolve()))
    await closeServer(target.server)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
