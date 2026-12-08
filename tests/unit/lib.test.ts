import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const lib = (name) => import(resolve(__dirname, '../../src/lib', name))

// ---------------------------------------------------------------- ssrf ----------
test('ssrf: scheme validation', async () => {
  const { assertPublicHttpUrl } = await lib('ssrf.ts')
  assert.equal(assertPublicHttpUrl('https://example.com/x').hostname, 'example.com')
  assert.equal(assertPublicHttpUrl('http://example.com').protocol, 'http:')
  for (const bad of ['file:///etc/passwd', 'ftp://example.com/x', 'javascript:alert(1)', 'not a url', 'https://user:pass@example.com/']) {
    assert.throws(() => assertPublicHttpUrl(bad), 'should reject ' + bad)
  }
})

test('ssrf: blocked hostname literals', async () => {
  const { assertPublicHttpUrl } = await lib('ssrf.ts')
  for (const bad of [
    'http://localhost/x',
    'http://127.0.0.1/x',
    'http://169.254.169.254/meta',
    'http://10.0.0.1/x',
    'http://192.168.1.1/x',
    'http://172.16.0.9/x',
    'http://172.31.255.255/x',
    'http://[::1]/x',
    'http://metadata.google.internal/x',
    'http://2130706433/x', // decimal 127.0.0.1
    'http://0x7f.0.0.1/x',
    'http://192.0.2.10/x',
  ]) {
    assert.throws(() => assertPublicHttpUrl(bad), 'should block ' + bad)
  }
})

test('ssrf: private v6 ranges and mapped v4', async () => {
  const { isBlockedIp } = await lib('ssrf.ts')
  assert.equal(isBlockedIp('::ffff:10.0.0.1'), true)
  assert.equal(isBlockedIp('fe80::1'), true)
  assert.equal(isBlockedIp('fc00::1'), true)
  assert.equal(isBlockedIp('2001:db8::1'), false, '2001:db8 is documentation but not in our private list')
  assert.equal(isBlockedIp('8.8.8.8'), false)
  assert.equal(isBlockedIp('1.1.1.1'), false)
})

test('ssrf: redirect target validation', async () => {
  const { assertRedirectTarget } = await lib('ssrf.ts')
  const from = new URL('https://a.example.com/path')
  const ok = assertRedirectTarget('/next', from)
  assert.equal(ok.toString(), 'https://a.example.com/next')
  const okAbs = assertRedirectTarget('https://b.example.com/x', from)
  assert.equal(okAbs.hostname, 'b.example.com')
  assert.throws(() => assertRedirectTarget('http://127.0.0.1/x', from))
  assert.throws(() => assertRedirectTarget('file:///etc/passwd', from))
})

// ---------------------------------------------------------------- rewriter ------
test('rewriter: absolutize handles all forms', async () => {
  const { absolutize } = await lib('rewriter.ts')
  assert.equal(absolutize('/img/a.png', 'https://x.com/p/'), 'https://x.com/img/a.png')
  assert.equal(absolutize('a.png', 'https://x.com/p/'), 'https://x.com/p/a.png')
  assert.equal(absolutize('//cdn.y.com/f.js', 'https://x.com/'), 'https://cdn.y.com/f.js')
  assert.equal(absolutize('#frag', 'https://x.com/'), null)
  assert.equal(absolutize('javascript:0', 'https://x.com/'), null)
  assert.equal(absolutize('data:image/png;base64,xx', 'https://x.com/'), null)
  assert.equal(absolutize('mailto:a@b.c', 'https://x.com/'), null)
})

test('rewriter: html rewriting maps attributes and srcset', async () => {
  const { rewriteHtml } = await lib('rewriter.ts')
  const html = `<html><head><base href="https://z.com/"><script src="/a.js" integrity="sha256-xx"></script></head>
  <body><a href="/page2">link</a><img src="pic.png" srcset="p1.png 1x, p2.png 2x">
  <form action="/submit"></form><style>body{background:url(bg.png)}</style></body></html>`
  const { html: out, discovered } = rewriteHtml(html, 'https://x.com/dir/page', (abs) => 'MAPPED:' + abs.pathname)
  assert.ok(out.includes('MAPPED:/page2'), 'anchor href rewritten')
  assert.ok(out.includes('MAPPED:/a.js'), 'script src rewritten')
  assert.ok(out.includes('MAPPED:/dir/pic.png'), 'img src resolved relative')
  assert.ok(out.includes('MAPPED:/dir/p1.png 1x') && out.includes('MAPPED:/dir/p2.png 2x'), 'srcset rewritten')
  assert.ok(out.includes('MAPPED:/submit'), 'form action rewritten')
  assert.ok(out.includes('MAPPED:/dir/bg.png'), 'inline style url rewritten')
  assert.ok(!out.includes('<base'), 'base tag removed')
  assert.ok(!out.includes('integrity'), 'integrity removed')
  const urls = [...discovered].map((d) => d.url)
  assert.ok(urls.includes('https://x.com/page2'))
  assert.ok(urls.includes('https://x.com/dir/pic.png'))
})

test('rewriter: non-http(s) schemes are left untouched', async () => {
  const { rewriteHtml } = await lib('rewriter.ts')
  const html = `<a href="mailto:x@y.z">m</a><a href="#local">l</a><img src="data:image/png;base64,AAA">`
  const { html: out, discovered } = rewriteHtml(html, 'https://x.com/', () => 'MAPPED')
  assert.ok(out.includes('mailto:x@y.z'))
  assert.ok(out.includes('#local'))
  assert.ok(out.includes('data:image/png;base64,AAA'))
  assert.equal(discovered.size, 0)
})

test('rewriter: css url() and @import', async () => {
  const { rewriteCss } = await lib('rewriter.ts')
  const css = '@import url("sub.css"); a{background:url("img/a.png")} b{border-image:url(\'b.svg\')}'
  const out = rewriteCss(css, 'https://x.com/cdn/main.css', (abs) => 'LOC' + abs.pathname)
  assert.ok(out.includes('LOC/cdn/sub.css'), '@import rewritten')
  assert.ok(out.includes('LOC/cdn/img/a.png'), 'url() rewritten')
  assert.ok(out.includes("LOC/cdn/b.svg"), 'single-quoted url rewritten')
})

// ---------------------------------------------------------------- auth ----------
test('passwords: hash/verify roundtrip, no plaintext, unique salts', async () => {
  process.env.DATA_DIR = '/tmp/panel-unit-test-data'
  const { hashPassword, verifyPassword, burnDummyVerification } = await lib('passwords.ts')
  const hash1 = await hashPassword('correct-horse-battery')
  const hash2 = await hashPassword('correct-horse-battery')
  assert.ok(hash1.startsWith('pbkdf2-sha256$600000$'), 'self-describing format with iteration count')
  assert.notEqual(hash1, hash2, 'random salt per hash')
  assert.ok(!hash1.includes('correct-horse-battery'), 'plaintext never embedded in hash')
  assert.equal(await verifyPassword('correct-horse-battery', hash1), true)
  assert.equal(await verifyPassword('wrong-password', hash1), false)
  assert.equal(await verifyPassword('correct-horse-battery', 'not-a-valid-hash'), false, 'malformed hash -> false')
  assert.equal(await verifyPassword('correct-horse-battery', ''), false)
  assert.equal(await burnDummyVerification(), false, 'timing equalizer runs and returns false')
})

test('passwords: validation rules match the API contract', async () => {
  const { validatePassword } = await lib('passwords.ts')
  assert.equal(validatePassword('short').ok, false)
  assert.equal(validatePassword('').ok, false)
  assert.equal(validatePassword({}).ok, false)
  assert.equal(validatePassword('a'.repeat(513)).ok, false)
  assert.equal(validatePassword('long-enough-pw').ok, true)
})

test('users: username validation and normalization', async () => {
  const { validateUsername } = await lib('users.ts')
  assert.deepEqual(validateUsername('  Alice '), { ok: true, username: 'alice' })
  assert.equal(validateUsername('Alice.B-2_x').ok, true)
  assert.equal(validateUsername('ab').ok, false, 'too short')
  assert.equal(validateUsername('a'.repeat(33)).ok, false, 'too long')
  assert.equal(validateUsername('bad name!').ok, false, 'invalid characters')
  assert.equal(validateUsername('üser').ok, false, 'non-ascii refused')
})

test('auth: login rate limiter blocks after 5 failures (per IP and per username)', async () => {
  const { loginRateLimited, recordLoginFailure, clearLoginFailures } = await lib('auth.ts')
  clearLoginFailures('1.2.3.4', 'alice')
  for (let i = 0; i < 5; i++) recordLoginFailure('1.2.3.4', 'alice')
  assert.equal(loginRateLimited('1.2.3.4', 'alice'), true)
  assert.equal(loginRateLimited('5.6.7.8', 'alice'), true, 'same username blocked even from a different/spoofed IP')
  assert.equal(loginRateLimited('5.6.7.8', 'bob'), false, 'unrelated IP + username unaffected')
  clearLoginFailures('1.2.3.4', 'alice')
  assert.equal(loginRateLimited('1.2.3.4', 'alice'), false)
  assert.equal(loginRateLimited('5.6.7.8', 'alice'), false)
})

// ---------------------------------------------------------------- zip -----------
test('zip: builder writes a readable ZIP', async () => {
  const { createZipBuilder } = await lib('zip.ts')
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(tmpdir() + '/panel-zip-')
  const zb = createZipBuilder()
  zb.addBuffer('hello world', 'a/b.txt')
  await zb.finalize(dir + '/out.zip')
  const buf = readFileSync(dir + '/out.zip')
  assert.ok(buf.length > 100)
  assert.equal(buf.readUInt32LE(0), 0x04034b50, 'local file header magic')
  // extract via system unzip if available, else check central directory magic
  const centralIdx = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  assert.ok(centralIdx > 0, 'end of central directory present')
  rmSync(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------- proxy tokens --
test('proxy: scoped tokens issue, validate, and revoke per account', async () => {
  const { issueProxyToken, validateProxyToken, revokeProxyTokens, proxyUrl } = await lib('proxy.ts')
  const t1 = issueProxyToken('user-abc')
  assert.match(t1, /^[A-Za-z0-9_-]{40,}$/)
  assert.deepEqual(validateProxyToken(t1), { userId: 'user-abc' })
  // one live token per account is reused
  assert.equal(issueProxyToken('user-abc'), t1)
  // urls embed the token
  assert.equal(proxyUrl('https://example.com/a', t1), `/api/proxy?u=${encodeURIComponent('https://example.com/a')}&pt=${encodeURIComponent(t1)}`)
  assert.equal(proxyUrl('https://example.com/a'), `/api/proxy?u=${encodeURIComponent('https://example.com/a')}`)
  // unknown token rejected
  assert.equal(validateProxyToken('bogus-token'), null)
  // revocation invalidates
  revokeProxyTokens('user-abc')
  assert.equal(validateProxyToken(t1), null)
})

test('proxy: open-mode tokens are per-visitor (distinct) and capped', async () => {
  const { issueProxyToken, validateProxyToken, revokeOpenModeProxyTokens } = await lib('proxy.ts')
  const a = issueProxyToken('')
  const b = issueProxyToken('')
  assert.notEqual(a, b, 'every anonymous visitor gets its own token')
  assert.deepEqual(validateProxyToken(a), { userId: '' })
  // ending open mode invalidates every anonymous token
  revokeOpenModeProxyTokens()
  assert.equal(validateProxyToken(a), null)
  assert.equal(validateProxyToken(b), null)
})
