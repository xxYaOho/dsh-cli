import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CliArgError, parseCliArgs } from '../../dist/cli/args.js'
import {
  formatProxyDisplay,
  matchesNoProxy,
  normalizeProxyUrl,
  parseMacSystemProxy,
  resolveUpdateProxy,
} from '../../dist/cli/proxy.js'
import { buildInstallScriptArgs, runUpdateCommand } from '../../dist/cli/update.js'

const RAW_SCRIPT = '#!/usr/bin/env bash\necho ok\n'

const SCUTIL_SAMPLE = `<dictionary> {
  ExceptionsList : <array> {
    0 : 192.168.0.0/16
    1 : 10.0.0.0/8
    2 : *.local
    3 : localhost
  }
  ExcludeSimpleHostnames : 0
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 7892
  SOCKSProxy : 127.0.0.1
}
`

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function fakeSpawn(captured?: { args?: readonly string[]; env?: NodeJS.ProcessEnv }) {
  return (_command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    if (captured) {
      captured.args = [...args]
      captured.env = { ...(options.env ?? {}) }
    }
    return {
      pid: 1,
      output: [] as never[],
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      status: 0,
      signal: null,
    }
  }
}

function errorWithCode(code: string): Error {
  const err = new Error('fetch failed') as Error & { cause?: { code: string } }
  err.cause = { code }
  return err
}

test('normalizeProxyUrl/formatProxyDisplay validate proxies and strip credentials from log labels', () => {
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890')
  assert.equal(normalizeProxyUrl('  https://user:pass@proxy.local:8443/path  '), 'https://user:pass@proxy.local:8443')
  assert.equal(normalizeProxyUrl('http://[::1]:8080'), 'http://[::1]:8080')
  for (const invalid of [
    '',
    '   ',
    'not-a-url',
    'ftp://proxy.local:21',
    'http://',
    'http://host:0',
    'http://host:99999',
    'http://host:abc',
    'http://user:pass@',
    'http://proxy local:8080',
  ]) {
    assert.equal(normalizeProxyUrl(invalid), null, `expected invalid proxy URL: ${JSON.stringify(invalid)}`)
  }
  assert.equal(formatProxyDisplay('http://user:secret@proxy.local:8080/anything?x=1'), 'http://proxy.local:8080')
  assert.equal(formatProxyDisplay('bad proxy'), '[invalid proxy]')
})

test('matchesNoProxy honors domains, wildcard, ports, IPv4 CIDR, and *', () => {
  const target = 'https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh'
  assert.equal(matchesNoProxy(target, 'raw.githubusercontent.com'), true)
  assert.equal(matchesNoProxy(target, '.githubusercontent.com'), true)
  assert.equal(matchesNoProxy(target, '*.githubusercontent.com'), true)
  assert.equal(matchesNoProxy(target, 'RAW.GITHUBUSERCONTENT.COM'), true)
  assert.equal(matchesNoProxy(target, 'github.com'), false)
  assert.equal(matchesNoProxy(target, 'raw.githubusercontent.com:443'), true)
  assert.equal(matchesNoProxy(target, 'raw.githubusercontent.com:80'), false)
  assert.equal(matchesNoProxy(target, 'example.com, githubusercontent.com'), true)
  assert.equal(matchesNoProxy(target, '*'), true)
  assert.equal(matchesNoProxy('https://192.168.1.25/install.sh', '192.168.0.0/16'), true)
  assert.equal(matchesNoProxy('https://192.168.1.25/install.sh', '10.0.0.0/8'), false)
  assert.equal(matchesNoProxy('https://[::1]/install.sh', '[::1]'), true)
  assert.equal(matchesNoProxy('https://[::1]/install.sh', '::1'), true, 'bare IPv6 NO_PROXY entries must match')
  assert.equal(matchesNoProxy('https://[fe80::1]/install.sh', 'localhost,::1'), false)
  assert.equal(matchesNoProxy('https://[fe80::1]/install.sh', 'fe80::1'), true)
})

test('parseMacSystemProxy extracts HTTP/HTTPS proxies and exception list', () => {
  const parsed = parseMacSystemProxy(SCUTIL_SAMPLE)
  assert.ok(parsed)
  assert.equal(parsed.https, 'http://127.0.0.1:7891')
  assert.equal(parsed.http, 'http://127.0.0.1:7890')
  assert.deepEqual(parsed.exceptions, ['192.168.0.0/16', '10.0.0.0/8', '*.local', 'localhost'])
  assert.equal(parseMacSystemProxy(''), null)
  assert.equal(parseMacSystemProxy('ProxyAutoConfigEnable : 1\n'), null)
})

test('resolveUpdateProxy follows explicit > DSC_PROXY > env > system > direct priority', () => {
  const target = 'https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh'

  let resolved = resolveUpdateProxy({
    targetUrl: target,
    explicitProxy: 'http://flag-proxy.local:3128',
    env: { HTTPS_PROXY: 'http://env-proxy.local:8080', DSC_PROXY: 'http://dsc-proxy.local:9090' },
    platform: 'darwin',
    scutilOutput: SCUTIL_SAMPLE,
  })
  assert.equal(resolved.proxy?.url, 'http://flag-proxy.local:3128')
  assert.equal(resolved.proxy?.display, 'http://flag-proxy.local:3128')
  assert.equal(resolved.proxy?.source, '--proxy')

  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: { DSC_PROXY: 'http://dsc-proxy.local:9090', HTTPS_PROXY: 'http://env-proxy.local:8080' },
    platform: 'darwin',
    scutilOutput: SCUTIL_SAMPLE,
  })
  assert.equal(resolved.proxy?.url, 'http://dsc-proxy.local:9090')
  assert.equal(resolved.proxy?.source, 'DSC_PROXY')

  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: { https_proxy: 'http://lower-proxy.local:8080', HTTPS_PROXY: 'http://upper-proxy.local:8080' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy?.url, 'http://lower-proxy.local:8080')
  assert.equal(resolved.proxy?.source, 'https_proxy')

  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: { Https_Proxy: 'http://mixed-case-proxy.local:8080' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy?.url, 'http://mixed-case-proxy.local:8080')
  assert.equal(resolved.proxy?.source, 'Https_Proxy')

  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: { ALL_PROXY: 'http://all-proxy.local:1080' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy?.url, 'http://all-proxy.local:1080')
  assert.equal(resolved.proxy?.source, 'ALL_PROXY')

  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: { HTTP_PROXY: 'http://http-proxy.local:8000' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy?.url, 'http://http-proxy.local:8000')
  assert.equal(resolved.proxy?.source, 'HTTP_PROXY')

  resolved = resolveUpdateProxy({
    targetUrl: 'http://example.test/install.sh',
    env: { HTTP_PROXY: 'http://http-proxy.local:8000', HTTPS_PROXY: 'http://https-proxy.local:8443' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy?.url, 'http://http-proxy.local:8000')

  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: {},
    platform: 'darwin',
    scutilOutput: SCUTIL_SAMPLE,
  })
  assert.equal(resolved.proxy?.url, 'http://127.0.0.1:7891')
  assert.equal(resolved.proxy?.source, 'macOS system proxy')

  resolved = resolveUpdateProxy({
    targetUrl: 'http://example.test/install.sh',
    env: {},
    platform: 'darwin',
    scutilOutput: SCUTIL_SAMPLE,
  })
  assert.equal(resolved.proxy?.url, 'http://127.0.0.1:7890')

  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: {},
    platform: 'linux',
    scutilOutput: SCUTIL_SAMPLE,
  })
  assert.equal(resolved.proxy, null, 'non-macOS must skip scutil system proxy')
})

test('resolveUpdateProxy honors NO_PROXY, sanitizes credentials, and handles invalid proxy URLs', () => {
  const target = 'https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh'

  let resolved = resolveUpdateProxy({
    targetUrl: target,
    env: { HTTPS_PROXY: 'http://proxy.local:8080', NO_PROXY: 'raw.githubusercontent.com' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy, null)
  assert.equal(resolved.bypassedByNoProxy, true)

  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: { HTTPS_PROXY: 'http://proxy.local:8080', no_proxy: '.githubusercontent.com' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy, null)
  assert.equal(resolved.bypassedByNoProxy, true)

  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: {
      HTTPS_PROXY: 'http://user:supersecret@proxy.local:8080',
      NO_PROXY: 'example.com',
    },
    platform: 'linux',
  })
  assert.equal(resolved.proxy?.url, 'http://user:supersecret@proxy.local:8080')
  assert.equal(resolved.proxy?.display, 'http://proxy.local:8080')
  assert.equal(resolved.proxy?.display.includes('supersecret'), false)
  assert.equal(resolved.proxy?.display.includes('user'), false)

  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: { HTTPS_PROXY: 'not a proxy', ALL_PROXY: 'http://all-proxy.local:1080' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy?.url, 'http://all-proxy.local:1080')
  assert.deepEqual(resolved.warnings, [{ kind: 'invalid-proxy', source: 'HTTPS_PROXY' }])

  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: { HTTPS_PROXY: 'ftp://bad-proxy.local:21' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy, null)
  assert.deepEqual(resolved.warnings, [{ kind: 'invalid-proxy', source: 'HTTPS_PROXY' }])

  resolved = resolveUpdateProxy({
    targetUrl: target,
    explicitProxy: 'bad proxy',
    env: { HTTPS_PROXY: 'http://env-proxy.local:8080' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy?.url, 'http://env-proxy.local:8080')
  assert.deepEqual(resolved.warnings, [{ kind: 'invalid-proxy', source: '--proxy' }])

  // Explicit proxy overrides NO_PROXY; env/system proxy carries NO_PROXY for redirects/children.
  resolved = resolveUpdateProxy({
    targetUrl: target,
    explicitProxy: 'http://flag-proxy.local:3128',
    env: { NO_PROXY: 'raw.githubusercontent.com' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy?.url, 'http://flag-proxy.local:3128')
  assert.equal(resolved.noProxy, '')
  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: { HTTPS_PROXY: 'http://proxy.local:8080', NO_PROXY: 'example.com' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy?.url, 'http://proxy.local:8080')
  assert.equal(resolved.noProxy, 'example.com')
  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: { NO_PROXY: 'example.com' },
    platform: 'darwin',
    scutilOutput: SCUTIL_SAMPLE,
  })
  assert.equal(resolved.proxy?.source, 'macOS system proxy')
  assert.match(resolved.noProxy, /example\.com/)
  assert.match(resolved.noProxy, /192\.168\.0\.0\/16/)
  resolved = resolveUpdateProxy({
    targetUrl: 'https://[::1]/install.sh',
    env: { HTTPS_PROXY: 'http://proxy.local:8080', NO_PROXY: '::1' },
    platform: 'linux',
  })
  assert.equal(resolved.proxy, null)
  assert.equal(resolved.bypassedByNoProxy, true)
  assert.equal(resolved.noProxy, '::1')

  resolved = resolveUpdateProxy({
    targetUrl: target,
    env: {},
    platform: 'darwin',
    scutilOutput: SCUTIL_SAMPLE.replace('HTTPSProxy : 127.0.0.1', 'HTTPSProxy : 127.0.0.1:bad'),
  })
  assert.equal(resolved.proxy, null)
  assert.ok(resolved.warnings.some((w) => w.source === 'macOS system proxy'))

  resolved = resolveUpdateProxy({
    targetUrl: 'https://printer.local/install.sh',
    env: { HTTPS_PROXY: 'http://proxy.local:8080' },
    platform: 'darwin',
    scutilOutput: SCUTIL_SAMPLE,
  })
  assert.equal(resolved.proxy?.source, 'HTTPS_PROXY', 'system exceptions only affect system proxy')

  resolved = resolveUpdateProxy({
    targetUrl: 'https://printer.local/install.sh',
    env: {},
    platform: 'darwin',
    scutilOutput: SCUTIL_SAMPLE,
  })
  assert.equal(resolved.proxy, null, 'macOS system exception list bypasses system proxy')

  resolved = resolveUpdateProxy({
    targetUrl: 'https://192.168.1.10/install.sh',
    env: {},
    platform: 'darwin',
    scutilOutput: SCUTIL_SAMPLE,
  })
  assert.equal(resolved.proxy, null, 'CIDR system exception bypasses system proxy')
})

test('parseCliArgs validates --proxy without exposing proxy credentials in install.sh argv', () => {
  const cfg = parseCliArgs(['update', '--proxy', 'http://user:pass@127.0.0.1:7890/'])
  assert.equal(cfg.updateCommand?.proxy, 'http://user:pass@127.0.0.1:7890')
  assert.deepEqual(buildInstallScriptArgs(cfg.updateCommand!), [])
  assert.equal(
    buildInstallScriptArgs({ ...cfg.updateCommand, yes: true, nightly: true }).join(' ').includes('pass'),
    false,
  )

  for (const invalid of ['not-a-url', 'ftp://proxy.local:21', 'http://proxy.local:99999']) {
    assert.throws(
      () => parseCliArgs(['update', '--proxy', invalid]),
      (err: unknown) =>
        err instanceof CliArgError &&
        err.code === 'INVALID_ARG' &&
        /Invalid proxy URL/.test(err.message) &&
        !err.message.includes(invalid),
    )
  }
})

test('runUpdateCommand uses configured proxy, sanitizes logs, and falls back to direct on failure', async () => {
  const tmp = makeTempDir('dsh-update-proxy-unit-')
  const devRoot = path.join(tmp, 'dev-repo')
  fs.mkdirSync(devRoot, { recursive: true })
  const baseOptions = {
    force: true,
    yes: true,
    scriptUrl: 'https://user:pass@installer.example.test/private/install.sh?token=topsecret',
  }
  const homedir = path.join(tmp, 'home')
  const spawnImpl = fakeSpawn()

  try {
    // 1. Proxy succeeds: credentials and full URL never appear in logs
    let calls = 0
    let out = ''
    let err = ''
    let code = await runUpdateCommand(baseOptions, {
      homedir,
      env: { HTTPS_PROXY: 'http://user:supersecret@proxy.local:8080' },
      locale: 'en',
      platform: 'linux',
      currentPackageRoot: devRoot,
      stdout: (t) => {
        out += t
      },
      stderr: (t) => {
        err += t
      },
      fetchImpl: async () => {
        calls += 1
        return new Response(RAW_SCRIPT, { status: 200 })
      },
      spawnImpl,
    })
    assert.equal(code, 0)
    assert.equal(calls, 1)
    assert.match(out, /Using proxy http:\/\/proxy\.local:8080 \(source: HTTPS_PROXY\)/)
    assert.match(out, /Fetching latest installer script from installer\.example\.test/)
    assert.equal(out.includes('supersecret'), false)
    assert.equal(out.includes('user:pass'), false)
    assert.equal(out.includes('token='), false)
    assert.equal(out.includes('/private/install.sh'), false)
    assert.equal(err, '')

    // 2. Proxy network failure falls back to direct
    calls = 0
    out = ''
    err = ''
    code = await runUpdateCommand(baseOptions, {
      homedir,
      env: { HTTPS_PROXY: 'http://proxy.local:8080' },
      locale: 'zh',
      platform: 'linux',
      currentPackageRoot: devRoot,
      stdout: (t) => {
        out += t
      },
      stderr: (t) => {
        err += t
      },
      fetchImpl: async () => {
        calls += 1
        if (calls === 1) throw errorWithCode('ECONNREFUSED')
        return new Response(RAW_SCRIPT, { status: 200 })
      },
      spawnImpl,
    })
    assert.equal(code, 0)
    assert.equal(calls, 2)
    assert.match(out, /使用代理 http:\/\/proxy\.local:8080（来源：HTTPS_PROXY）/)
    assert.match(err, /经代理 http:\/\/proxy\.local:8080 连接失败（ECONNREFUSED），回退直连/)

    // 3. Proxy HTTP 502 also falls back to direct
    calls = 0
    out = ''
    err = ''
    code = await runUpdateCommand(baseOptions, {
      homedir,
      env: { HTTPS_PROXY: 'http://proxy.local:8080' },
      locale: 'en',
      platform: 'linux',
      currentPackageRoot: devRoot,
      stdout: (t) => {
        out += t
      },
      stderr: (t) => {
        err += t
      },
      fetchImpl: async () => {
        calls += 1
        if (calls === 1) return new Response('bad gateway', { status: 502 })
        return new Response(RAW_SCRIPT, { status: 200 })
      },
      spawnImpl,
    })
    assert.equal(code, 0)
    assert.equal(calls, 2)
    assert.match(err, /Proxy connection via http:\/\/proxy\.local:8080 failed \(HTTP 502\); falling back to direct connection/)

    // 4. No proxy: direct fetch only
    calls = 0
    out = ''
    err = ''
    code = await runUpdateCommand(baseOptions, {
      homedir,
      env: {},
      locale: 'en',
      platform: 'linux',
      scutilOutput: null,
      currentPackageRoot: devRoot,
      stdout: (t) => {
        out += t
      },
      stderr: (t) => {
        err += t
      },
      fetchImpl: async () => {
        calls += 1
        return new Response(RAW_SCRIPT, { status: 200 })
      },
      spawnImpl,
    })
    assert.equal(code, 0)
    assert.equal(calls, 1)
    assert.equal(out.includes('Using proxy'), false)
    assert.equal(out.includes('fallback'), false)
    assert.equal(err, '')

    // 5. NO_PROXY excludes the configured proxy
    calls = 0
    out = ''
    err = ''
    code = await runUpdateCommand(baseOptions, {
      homedir,
      env: {
        HTTPS_PROXY: 'http://proxy.local:8080',
        NO_PROXY: 'installer.example.test',
      },
      locale: 'en',
      platform: 'linux',
      currentPackageRoot: devRoot,
      stdout: (t) => {
        out += t
      },
      stderr: (t) => {
        err += t
      },
      fetchImpl: async () => {
        calls += 1
        return new Response(RAW_SCRIPT, { status: 200 })
      },
      spawnImpl,
    })
    assert.equal(code, 0)
    assert.equal(calls, 1)
    assert.match(out, /NO_PROXY matched; connecting directly to installer\.example\.test/)
    assert.equal(out.includes('Using proxy'), false)
    assert.equal(err, '')

    // 6. Invalid environment proxy is ignored with a sanitized warning
    calls = 0
    out = ''
    err = ''
    code = await runUpdateCommand(baseOptions, {
      homedir,
      env: { HTTPS_PROXY: 'definitely not a url' },
      locale: 'en',
      platform: 'linux',
      currentPackageRoot: devRoot,
      stdout: (t) => {
        out += t
      },
      stderr: (t) => {
        err += t
      },
      fetchImpl: async () => {
        calls += 1
        return new Response(RAW_SCRIPT, { status: 200 })
      },
      spawnImpl,
    })
    assert.equal(code, 0)
    assert.equal(calls, 1)
    assert.match(err, /Ignoring invalid proxy configuration from HTTPS_PROXY/)
    assert.equal(err.includes('definitely not a url'), false)

    // 7. Final network failure stays sanitized
    calls = 0
    out = ''
    err = ''
    code = await runUpdateCommand(baseOptions, {
      homedir,
      env: { HTTPS_PROXY: 'http://user:supersecret@proxy.local:8080' },
      locale: 'en',
      platform: 'linux',
      currentPackageRoot: devRoot,
      stdout: (t) => {
        out += t
      },
      stderr: (t) => {
        err += t
      },
      fetchImpl: async () => {
        calls += 1
        throw errorWithCode('ENETUNREACH')
      },
      spawnImpl,
    })
    assert.equal(code, 1)
    assert.equal(calls, 2)
    assert.match(err, /Failed to fetch installer script from installer\.example\.test: ENETUNREACH/)
    assert.equal(`${out}\n${err}`.includes('supersecret'), false)
    assert.equal(`${out}\n${err}`.includes('/private/install.sh'), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runUpdateCommand performs real Node fetch through proxy and falls back to direct', async () => {
  const tmp = makeTempDir('dsh-update-proxy-live-')
  const devRoot = path.join(tmp, 'dev-repo')
  fs.mkdirSync(devRoot, { recursive: true })
  const homedir = path.join(tmp, 'home')
  let targetHits = 0
  let proxyHits = 0

  const target = http.createServer((req, res) => {
    targetHits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(RAW_SCRIPT)
  })
  const proxy = http.createServer((req, res) => {
    proxyHits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(RAW_SCRIPT)
  })

  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  try {
    const targetPort = (target.address() as { port: number }).port
    const proxyPort = (proxy.address() as { port: number }).port
    const scriptUrl = `http://127.0.0.1:${targetPort}/install.sh`
    const spawnImpl = fakeSpawn()

    let out = ''
    let err = ''
    let code = await runUpdateCommand(
      { force: true, yes: true, scriptUrl },
      {
        homedir,
        env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
        locale: 'en',
        platform: 'linux',
        scutilOutput: null,
        currentPackageRoot: devRoot,
        stdout: (t) => {
          out += t
        },
        stderr: (t) => {
          err += t
        },
        spawnImpl,
      },
    )
    assert.equal(code, 0, err)
    assert.equal(proxyHits, 1, 'proxy should receive the installer request')
    assert.equal(targetHits, 0, 'target should not be reached directly when proxy works')
    assert.match(out, new RegExp(`Using proxy http://127\\.0\\.0\\.1:${proxyPort}`))

    targetHits = 0
    proxyHits = 0
    out = ''
    err = ''
    code = await runUpdateCommand(
      { force: true, yes: true, scriptUrl },
      {
        homedir,
        env: { HTTP_PROXY: 'http://127.0.0.1:1' },
        locale: 'en',
        platform: 'linux',
        scutilOutput: null,
        currentPackageRoot: devRoot,
        stdout: (t) => {
          out += t
        },
        stderr: (t) => {
          err += t
        },
        spawnImpl,
      },
    )
    assert.equal(code, 0, err)
    assert.equal(targetHits, 1, 'direct retry should reach the target after proxy failure')
    assert.match(err, /Proxy connection via http:\/\/127\.0\.0\.1:1 failed .*falling back to direct connection/)
  } finally {
    await new Promise<void>((resolve) => target.close(() => resolve()))
    await new Promise<void>((resolve) => proxy.close(() => resolve()))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runUpdateCommand passes explicit proxy via DSC_PROXY env and never through install.sh argv', async () => {
  const tmp = makeTempDir('dsh-update-proxy-env-')
  const devRoot = path.join(tmp, 'dev-repo')
  fs.mkdirSync(devRoot, { recursive: true })
  const captured: { args?: readonly string[]; env?: NodeJS.ProcessEnv } = {}
  let out = ''
  let err = ''
  const proxyUrl = 'http://user:supersecret@proxy.local:8080'
  try {
    const code = await runUpdateCommand(
      {
        force: true,
        yes: true,
        proxy: proxyUrl,
        scriptUrl: 'https://installer.example.test/install.sh',
      },
      {
        homedir: path.join(tmp, 'home'),
        env: {},
        locale: 'en',
        platform: 'linux',
        scutilOutput: null,
        currentPackageRoot: devRoot,
        stdout: (t) => {
          out += t
        },
        stderr: (t) => {
          err += t
        },
        fetchImpl: async () => new Response(RAW_SCRIPT, { status: 200 }),
        spawnImpl: fakeSpawn(captured),
      },
    )
    assert.equal(code, 0, err)
    assert.deepEqual(captured.args?.slice(1), ['--yes'])
    assert.equal(captured.args?.some((arg) => arg.includes('supersecret') || arg.includes('proxy.local')), false)
    assert.equal(captured.args?.includes('--proxy'), false)
    assert.equal(captured.env?.DSC_PROXY, proxyUrl)
    assert.equal(out.includes('supersecret'), false)
    assert.equal(err, '')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runUpdateCommand bounds proxy and direct fetches with timeouts and falls back on proxy timeout', async () => {
  const tmp = makeTempDir('dsh-update-proxy-timeout-')
  const devRoot = path.join(tmp, 'dev-repo')
  fs.mkdirSync(devRoot, { recursive: true })
  const baseOptions = {
    force: true,
    yes: true,
    scriptUrl: 'https://installer.example.test/install.sh',
  }
  try {
    let calls = 0
    const signals: AbortSignal[] = []
    let out = ''
    let err = ''
    let code = await runUpdateCommand(baseOptions, {
      homedir: path.join(tmp, 'home'),
      env: { HTTPS_PROXY: 'http://proxy.local:8080' },
      locale: 'en',
      platform: 'linux',
      scutilOutput: null,
      proxyTimeoutMs: 20,
      directTimeoutMs: 1000,
      currentPackageRoot: devRoot,
      stdout: (t) => {
        out += t
      },
      stderr: (t) => {
        err += t
      },
      fetchImpl: async (_input, init) => {
        calls += 1
        const signal = init?.signal as AbortSignal
        signals.push(signal)
        if (calls === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
        }
        return new Response(RAW_SCRIPT, { status: 200 })
      },
      spawnImpl: fakeSpawn(),
    })
    assert.equal(code, 0, err)
    assert.equal(calls, 2)
    assert.equal(signals[0]?.aborted, true, 'proxy attempt timeout must abort its signal')
    assert.match(out, /Using proxy http:\/\/proxy\.local:8080/)
    assert.match(err, /Proxy connection via http:\/\/proxy\.local:8080 failed \(timeout\); falling back to direct connection/)

    // Direct attempt also carries a timeout signal, and timeout failure is reported sanitized.
    calls = 0
    out = ''
    err = ''
    const directSignals: AbortSignal[] = []
    code = await runUpdateCommand(baseOptions, {
      homedir: path.join(tmp, 'home'),
      env: {},
      locale: 'en',
      platform: 'linux',
      scutilOutput: null,
      directTimeoutMs: 20,
      currentPackageRoot: devRoot,
      stdout: (t) => {
        out += t
      },
      stderr: (t) => {
        err += t
      },
      fetchImpl: async (_input, init) => {
        calls += 1
        const signal = init?.signal as AbortSignal
        directSignals.push(signal)
        return await new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      },
      spawnImpl: fakeSpawn(),
    })
    assert.equal(code, 1)
    assert.equal(calls, 1)
    assert.equal(directSignals[0]?.aborted, true, 'direct attempt must carry a timeout signal')
    assert.match(err, /Failed to fetch installer script from installer\.example\.test: timeout/)
    assert.equal(out.includes('installer.example.test/install.sh'), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runUpdateCommand does not fall back on HTTP 404/401/403 and cancels discarded bodies', async () => {
  const tmp = makeTempDir('dsh-update-proxy-http-errors-')
  const devRoot = path.join(tmp, 'dev-repo')
  fs.mkdirSync(devRoot, { recursive: true })
  const baseOptions = {
    force: true,
    yes: true,
    scriptUrl: 'https://installer.example.test/install.sh',
  }
  try {
    for (const status of [404, 401, 403]) {
      let calls = 0
      let cancelled = false
      let out = ''
      let err = ''
      const response = {
        ok: false,
        status,
        body: {
          cancel: async () => {
            cancelled = true
          },
        },
        text: async () => '',
      } as unknown as Response
      const code = await runUpdateCommand(baseOptions, {
        homedir: path.join(tmp, 'home'),
        env: { HTTPS_PROXY: 'http://proxy.local:8080' },
        locale: 'en',
        platform: 'linux',
        scutilOutput: null,
        currentPackageRoot: devRoot,
        stdout: (t) => {
          out += t
        },
        stderr: (t) => {
          err += t
        },
        fetchImpl: async () => {
          calls += 1
          return response
        },
        spawnImpl: fakeSpawn(),
      })
      assert.equal(code, 1)
      assert.equal(calls, 1, `HTTP ${status} must not retry direct`)
      assert.equal(cancelled, true, `HTTP ${status} response body must be cancelled`)
      assert.match(err, new RegExp(`HTTP ${status}`))
      assert.equal(`${out}\n${err}`.includes('falling back'), false)
    }

    // 407/502/503/504 are proxy-layer failures: cancel body, then retry direct.
    for (const status of [407, 502, 503, 504]) {
      let calls = 0
      let cancelled = false
      let err = ''
      const proxyFailure = {
        ok: false,
        status,
        body: {
          cancel: async () => {
            cancelled = true
          },
        },
        text: async () => '',
      } as unknown as Response
      const code = await runUpdateCommand(baseOptions, {
        homedir: path.join(tmp, 'home'),
        env: { HTTPS_PROXY: 'http://proxy.local:8080' },
        locale: 'en',
        platform: 'linux',
        scutilOutput: null,
        currentPackageRoot: devRoot,
        stdout: () => {},
        stderr: (t) => {
          err += t
        },
        fetchImpl: async () => {
          calls += 1
          return calls === 1 ? proxyFailure : new Response(RAW_SCRIPT, { status: 200 })
        },
        spawnImpl: fakeSpawn(),
      })
      assert.equal(code, 0)
      assert.equal(calls, 2)
      assert.equal(cancelled, true, `HTTP ${status} response body must be cancelled`)
      assert.match(
        err,
        new RegExp(`Proxy connection via http://proxy\\.local:8080 failed \\(HTTP ${status}\\); falling back to direct connection`),
      )
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runUpdateCommand times out a hanging proxy and completes via direct fetch', async () => {
  const tmp = makeTempDir('dsh-update-proxy-slow-')
  const devRoot = path.join(tmp, 'dev-repo')
  fs.mkdirSync(devRoot, { recursive: true })
  let proxyHits = 0
  let targetHits = 0
  const target = http.createServer((_req, res) => {
    targetHits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(RAW_SCRIPT)
  })
  const slowProxy = http.createServer(() => {
    proxyHits += 1
    // Intentionally never respond: the caller must abort via AbortSignal.timeout.
  })

  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
  await new Promise<void>((resolve) => slowProxy.listen(0, '127.0.0.1', resolve))
  try {
    const targetPort = (target.address() as { port: number }).port
    const proxyPort = (slowProxy.address() as { port: number }).port
    let err = ''
    const code = await runUpdateCommand(
      { force: true, yes: true, scriptUrl: `http://127.0.0.1:${targetPort}/install.sh` },
      {
        homedir: path.join(tmp, 'home'),
        env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
        locale: 'en',
        platform: 'linux',
        scutilOutput: null,
        proxyTimeoutMs: 120,
        directTimeoutMs: 3000,
        currentPackageRoot: devRoot,
        stdout: () => {},
        stderr: (t) => {
          err += t
        },
        spawnImpl: fakeSpawn(),
      },
    )
    assert.equal(code, 0, err)
    assert.equal(proxyHits, 1)
    assert.equal(targetHits, 1)
    assert.match(err, /failed \(timeout\); falling back to direct connection/)
  } finally {
    slowProxy.closeAllConnections()
    await new Promise<void>((resolve) => slowProxy.close(() => resolve()))
    await new Promise<void>((resolve) => target.close(() => resolve()))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runUpdateCommand falls back to direct when a 200 proxy response stalls or drops during body download', async () => {
  const tmp = makeTempDir('dsh-update-proxy-body-')
  const devRoot = path.join(tmp, 'dev-repo')
  fs.mkdirSync(devRoot, { recursive: true })
  let targetHits = 0
  const target = http.createServer((_req, res) => {
    targetHits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(RAW_SCRIPT)
  })
  let mode: 'stall' | 'drop' = 'stall'
  let proxyHits = 0
  const proxy = http.createServer((_req, res) => {
    proxyHits += 1
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '200' })
    res.write('#!/usr/bin/env bash\n')
    if (mode === 'drop') {
      setTimeout(() => res.socket?.destroy(), 30)
    }
  })
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  try {
    const targetPort = (target.address() as { port: number }).port
    const proxyPort = (proxy.address() as { port: number }).port
    for (const scenario of ['stall', 'drop'] as const) {
      mode = scenario
      proxyHits = 0
      targetHits = 0
      let err = ''
      const startedAt = Date.now()
      const code = await runUpdateCommand(
        { force: true, yes: true, scriptUrl: `http://127.0.0.1:${targetPort}/install.sh` },
        {
          homedir: path.join(tmp, 'home'),
          env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
          locale: 'en',
          platform: 'linux',
          scutilOutput: null,
          proxyTimeoutMs: scenario === 'stall' ? 200 : 3000,
          directTimeoutMs: 3000,
          currentPackageRoot: devRoot,
          stdout: () => {},
          stderr: (t) => {
            err += t
          },
          spawnImpl: fakeSpawn(),
        },
      )
      assert.equal(code, 0, `${scenario}: ${err}`)
      assert.equal(proxyHits, 1, `${scenario}: proxy attempt should be made once`)
      assert.equal(targetHits, 1, `${scenario}: direct retry should fetch the script`)
      assert.match(err, /failed \(.*\); falling back to direct connection/)
      if (scenario === 'stall') {
        assert.match(err, /failed \(timeout\); falling back to direct connection/)
      }
      assert.ok(Date.now() - startedAt < 3000, `${scenario}: body failure must not hang`)
    }
  } finally {
    proxy.closeAllConnections()
    target.closeAllConnections()
    await new Promise<void>((resolve) => proxy.close(() => resolve()))
    await new Promise<void>((resolve) => target.close(() => resolve()))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runUpdateCommand downloads through an HTTPS CONNECT proxy tunnel', async () => {
  const tmp = makeTempDir('dsh-update-proxy-https-')
  const keyPath = path.join(tmp, 'key.pem')
  const certPath = path.join(tmp, 'cert.pem')
  const openssl = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { encoding: 'utf8' },
  )
  if (openssl.status !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true })
    return
  }

  let connectHits = 0
  const httpsServer = https.createServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(RAW_SCRIPT)
    },
  )
  const connectProxy = http.createServer((_req, res) => {
    res.writeHead(405)
    res.end('CONNECT only')
  })
  connectProxy.on('connect', (req, clientSocket, head) => {
    connectHits += 1
    const [host, portText] = (req.url ?? '').split(':')
    const upstream = net.connect(Number(portText), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })

  await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', resolve))
  await new Promise<void>((resolve) => connectProxy.listen(0, '127.0.0.1', resolve))
  try {
    const httpsPort = (httpsServer.address() as { port: number }).port
    const proxyPort = (connectProxy.address() as { port: number }).port
    const fakeHome = path.join(tmp, 'home')
    fs.mkdirSync(fakeHome, { recursive: true })
    const proxyUrl = `http://127.0.0.1:${proxyPort}`
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      DSH_HOME: path.join(fakeHome, '.dsh'),
      DSH_CLI_CONFIG_DIR: path.join(fakeHome, '.dsh', 'config', 'dsh-cli'),
      DSH_CLI_LANGUAGE: 'en',
      HTTPS_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      HTTP_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      ALL_PROXY: proxyUrl,
      all_proxy: proxyUrl,
      NO_PROXY: '',
      no_proxy: '',
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
    }
    const cliPath = path.resolve(import.meta.dirname, '../../bin/dsc.js')
    const child = spawn(
      process.execPath,
      [
        cliPath,
        'update',
        '--yes',
        '--force',
        '--script-url',
        `https://127.0.0.1:${httpsPort}/install.sh`,
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk)
    })
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
    assert.equal(code, 0, `${stdout}\n${stderr}`)
    assert.equal(connectHits, 1, 'HTTPS fetch must tunnel through proxy CONNECT')
    assert.match(stdout, new RegExp(`Using proxy http://127\\.0\\.0\\.1:${proxyPort}`))
    assert.equal(`${stdout}\n${stderr}`.includes('falling back'), false)
  } finally {
    connectProxy.closeAllConnections()
    httpsServer.closeAllConnections()
    await new Promise<void>((resolve) => connectProxy.close(() => resolve()))
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runUpdateCommand honors NO_PROXY for redirect targets', async () => {
  const tmp = makeTempDir('dsh-update-proxy-redirect-')
  const devRoot = path.join(tmp, 'dev-repo')
  fs.mkdirSync(devRoot, { recursive: true })
  let proxyHits = 0
  let redirectTargetHits = 0
  const redirectTarget = http.createServer((_req, res) => {
    redirectTargetHits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(RAW_SCRIPT)
  })
  const proxy = http.createServer((_req, res) => {
    proxyHits += 1
    const port = (redirectTarget.address() as { port: number }).port
    res.writeHead(302, { location: `http://localhost:${port}/install.sh` })
    res.end()
  })

  await new Promise<void>((resolve) => redirectTarget.listen(0, '::', resolve))
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  try {
    const proxyPort = (proxy.address() as { port: number }).port
    let err = ''
    const code = await runUpdateCommand(
      { force: true, yes: true, scriptUrl: 'http://127.0.0.1:65534/install.sh' },
      {
        homedir: path.join(tmp, 'home'),
        env: {
          HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
          NO_PROXY: 'localhost',
        },
        locale: 'en',
        platform: 'linux',
        scutilOutput: null,
        currentPackageRoot: devRoot,
        stdout: () => {},
        stderr: (t) => {
          err += t
        },
        spawnImpl: fakeSpawn(),
      },
    )
    assert.equal(code, 0, err)
    assert.equal(proxyHits, 1, 'initial target goes through proxy')
    assert.equal(redirectTargetHits, 1, 'redirect target matched NO_PROXY and must bypass proxy')
  } finally {
    proxy.closeAllConnections()
    redirectTarget.closeAllConnections()
    await new Promise<void>((resolve) => proxy.close(() => resolve()))
    await new Promise<void>((resolve) => redirectTarget.close(() => resolve()))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runUpdateCommand direct path bypasses env proxy even with --use-env-proxy', async () => {
  const tmp = makeTempDir('dsh-update-proxy-force-direct-')
  let targetHits = 0
  const target = http.createServer((_req, res) => {
    targetHits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(RAW_SCRIPT)
  })
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
  try {
    const targetPort = (target.address() as { port: number }).port
    const fakeHome = path.join(tmp, 'home')
    fs.mkdirSync(fakeHome, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      DSH_HOME: path.join(fakeHome, '.dsh'),
      DSH_CLI_CONFIG_DIR: path.join(fakeHome, '.dsh', 'config', 'dsh-cli'),
      DSH_CLI_LANGUAGE: 'en',
      HTTP_PROXY: 'http://127.0.0.1:1',
      http_proxy: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
    }
    const cliPath = path.resolve(import.meta.dirname, '../../bin/dsc.js')
    const child = spawn(
      process.execPath,
      [
        '--use-env-proxy',
        cliPath,
        'update',
        '--yes',
        '--force',
        '--script-url',
        `http://127.0.0.1:${targetPort}/install.sh`,
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk)
    })
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
    assert.equal(code, 0, `${stdout}\n${stderr}`)
    assert.equal(targetHits, 1)
    assert.match(stdout, /NO_PROXY matched; connecting directly/)
    assert.equal(`${stdout}\n${stderr}`.includes('falling back'), false)
  } finally {
    await new Promise<void>((resolve) => target.close(() => resolve()))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
