import assert from 'node:assert/strict'
import test from 'node:test'
import { openUrlInBrowser } from '../../dist/cli/browser-open.js'

test('openUrlInBrowser builds shell-free per-platform commands preserving & query params', async () => {
  const oauthUrl = 'https://account.deepseek.com/oauth/authorize?client_id=dsc&redirect_uri=http%3A%2F%2F127.0.0.1%3A8080%2Fcb&state=a%2Bb'
  const calls: Array<{ file: string; args: string[] }> = []
  const fakeExec = (file: string, args: string[], cb: (err: unknown) => void): void => {
    calls.push({ file, args })
    cb(null)
  }

  assert.equal(await openUrlInBrowser(oauthUrl, { platform: 'darwin', execFile: fakeExec }), true)
  assert.equal(await openUrlInBrowser(oauthUrl, { platform: 'linux', execFile: fakeExec }), true)
  assert.equal(await openUrlInBrowser(oauthUrl, { platform: 'win32', execFile: fakeExec }), true)

  assert.deepEqual(calls, [
    { file: 'open', args: [oauthUrl] },
    { file: 'xdg-open', args: [oauthUrl] },
    { file: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', oauthUrl] },
  ])
  assert.equal(calls.some((c) => c.file === 'cmd' || c.file === 'cmd.exe'), false)
})

test('openUrlInBrowser allows https and loopback http only and rejects dangerous schemes without exec', async () => {
  const calls: string[] = []
  const fakeExec = (file: string, _args: string[], cb: (err: unknown) => void): void => {
    calls.push(file)
    cb(null)
  }

  const allowed = [
    'https://example.com/login?a=1&b=2',
    'http://localhost:8080/callback?code=x&state=y',
    'http://127.0.0.1:9090/callback?a=1&b=2',
    'http://[::1]:3000/callback',
    'HTTP://LOCALHOST:3000/cb',
  ]
  for (const url of allowed) {
    assert.equal(await openUrlInBrowser(url, { platform: 'darwin', execFile: fakeExec }), true, url)
  }
  assert.equal(calls.length, allowed.length)

  const rejected = [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'vbscript:msgbox(1)',
    'ftp://example.com/x',
    'http://example.com/insecure',
    'http://192.168.1.10:8080/cb',
    'not a url',
    '',
  ]
  const before = calls.length
  for (const url of rejected) {
    assert.equal(await openUrlInBrowser(url, { platform: 'darwin', execFile: fakeExec }), false, url)
  }
  assert.equal(calls.length, before)
})

test('openUrlInBrowser degrades to false on exec error, sync throw, or unsupported platform', async () => {
  assert.equal(
    await openUrlInBrowser('https://example.com', {
      platform: 'darwin',
      execFile: (_f, _a, cb) => cb(new Error('exit 1')),
    }),
    false,
  )
  assert.equal(
    await openUrlInBrowser('https://example.com', {
      platform: 'win32',
      execFile: () => {
        throw new Error('ENOENT')
      },
    }),
    false,
  )
  assert.equal(
    await openUrlInBrowser('https://example.com', {
      platform: 'freebsd',
      execFile: () => {
        throw new Error('must not be called')
      },
    }),
    false,
  )
})

test('openUrlInBrowser honors DSC_DISABLE_BROWSER_OPEN=1 when no custom execFile is injected', async () => {
  assert.equal(
    await openUrlInBrowser('http://127.0.0.1:9/authorize', {
      platform: 'darwin',
      env: { DSC_DISABLE_BROWSER_OPEN: '1' },
    }),
    false,
  )
  assert.equal(process.env.DSC_DISABLE_BROWSER_OPEN, '1', 'test preload suppresses host browser launches by default')
})
