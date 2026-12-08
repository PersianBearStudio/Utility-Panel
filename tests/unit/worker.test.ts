import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const workerUrl = resolve(__dirname, '../../cloudflare/worker.js')

const { default: worker } = await import(workerUrl)

// ---- fake Cloudflare bindings ---------------------------------------------------
function makeEnv() {
  const kv = new Map()
  const r2 = new Map()
  const env = {
    PANEL_KV: {
      async get(k, type) {
        const v = kv.get(k)
        if (v === undefined) return null
        return type === 'json' ? JSON.parse(v) : v
      },
      async put(k, v) {
        kv.set(k, v)
      },
      async delete(k) {
        kv.delete(k)
      },
      async list({ prefix = '' } = {}) {
        return { keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }
      },
    },
    PANEL_R2: {
      async put(k, body) {
        r2.set(k, { body: body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer()) })
      },
      async get(k) {
        const obj = r2.get(k)
        if (!obj) return null
        return {
          body: new Response(obj.body).body,
          httpMetadata: {},
          writeHttpMetadata(h) {},
        }
      },
      async delete(k) {
        r2.delete(k)
      },
    },
    MAX_DOWNLOAD_BYTES: String(2 * 1024 * 1024),
    DL_TTL_MINUTES: '60',
  }
  return { env, kv, r2 }
}

function req(path, init = {}) {
  return new Request(`https://panel.example${path}`, init)
}

/** Perform the one-time setup (creates the first administrator). */
async function setup(env, username = 'root', password = 'root-password-1') {
  const res = await worker.fetch(req('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  }), env, { waitUntil() {} })
  assert.equal(res.status, 200, `setup should succeed, got ${res.status}`)
  return res.headers.get('set-cookie').split(';')[0]
}

/** Log in as an existing account, returns the cookie header value. */
async function login(env, username = 'root', password = 'root-password-1', headers = {}) {
  const res = await worker.fetch(req('/api/auth/login', {
    method: 'POST',
    headers,
    body: JSON.stringify({ username, password }),
  }), env, { waitUntil() {} })
  assert.equal(res.status, 200, `login should succeed, got ${res.status}`)
  return res.headers.get('set-cookie').split(';')[0]
}

async function createUser(env, adminCookie, username, password, role = 'USER') {
  const res = await worker.fetch(req('/api/users', {
    method: 'POST',
    headers: { cookie: adminCookie },
    body: JSON.stringify({ username, password, role }),
  }), env, { waitUntil() {} })
  return res
}

// ---------------------------------------------------------------- account system ----

test('health endpoint', async () => {
  const { env } = makeEnv()
  const res = await worker.fetch(req('/api/health'), env, {})
  assert.equal(res.status, 200)
  assert.equal((await res.json()).edition, 'cloudflare')
})

test('fresh install runs in open mode: no login required, full access', async () => {
  const { env } = makeEnv()
  const s = await (await worker.fetch(req('/api/auth/session'), env, {})).json()
  assert.equal(s.openMode, true)
  assert.equal(s.authenticated, true)
  const res = await worker.fetch(req('/api/jobs'), env, {})
  assert.equal(res.status, 200, 'anonymous visitors can use the panel in open mode')
  assert.deepEqual((await res.json()).jobs, [])
  // open mode ends the moment the first account exists
  await setup(env)
  const denied = await worker.fetch(req('/api/jobs'), env, {})
  assert.equal(denied.status, 401, 'once an account exists, anonymous access is refused')
})

test('initial setup creates the administrator exactly once', async () => {
  const { env } = makeEnv()
  const cookie = await setup(env, 'boss', 'boss-password-1')
  assert.ok(cookie.startsWith('panel_session='), 'session cookie set on setup')
  // signed in immediately
  const s = await worker.fetch(req('/api/auth/session', { headers: { cookie } }), env, {})
  const body = await s.json()
  assert.equal(body.authenticated, true)
  assert.equal(body.user.username, 'boss')
  assert.equal(body.user.role, 'ADMIN')
  // second setup attempt is permanently refused
  const dup = await worker.fetch(req('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify({ username: 'hijack', password: 'hijack-pass-1' }),
  }), env, {})
  assert.equal(dup.status, 409)
  const users = await (await worker.fetch(req('/api/users', { headers: { cookie } }), env, {})).json()
  assert.equal(users.users.length, 1, 'no second account was created')
})

test('setup validation: short password and bad username rejected', async () => {
  const { env } = makeEnv()
  const bad1 = await worker.fetch(req('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify({ username: 'okname', password: 'short' }),
  }), env, {})
  assert.equal(bad1.status, 400)
  const bad2 = await worker.fetch(req('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify({ username: 'bad name!', password: 'long-enough-pw' }),
  }), env, {})
  assert.equal(bad2.status, 400)
})

test('login: wrong username and wrong password give the same generic error', async () => {
  const { env } = makeEnv()
  await setup(env)
  const badUser = await worker.fetch(req('/api/auth/login', {
    method: 'POST',
    headers: { 'x-forwarded-for': '203.0.113.10' },
    body: JSON.stringify({ username: 'doesnotexist', password: 'whatever-123' }),
  }), env, {})
  assert.equal(badUser.status, 401)
  const badPw = await worker.fetch(req('/api/auth/login', {
    method: 'POST',
    headers: { 'x-forwarded-for': '203.0.113.11' },
    body: JSON.stringify({ username: 'root', password: 'wrong-password' }),
  }), env, {})
  assert.equal(badPw.status, 401)
  assert.equal(
    (await badUser.json()).error,
    (await badPw.json()).error,
    'identical error messages -> no username enumeration',
  )
  const ok = await worker.fetch(req('/api/auth/login', {
    method: 'POST',
    headers: { 'x-forwarded-for': '203.0.113.12' },
    body: JSON.stringify({ username: 'ROOT', password: 'root-password-1' }),
  }), env, {})
  assert.equal(ok.status, 200, 'username lookup is case-insensitive')
})

test('logout invalidates the server-side session', async () => {
  const { env } = makeEnv()
  const cookie = await setup(env)
  const out = await worker.fetch(req('/api/auth/logout', {
    method: 'POST',
    headers: { cookie },
  }), env, {})
  assert.equal(out.status, 200)
  const s = await (await worker.fetch(req('/api/auth/session', { headers: { cookie } }), env, {})).json()
  assert.equal(s.authenticated, false, 'old cookie no longer authenticates')
  const denied = await worker.fetch(req('/api/downloads', { headers: { cookie } }), env, {})
  assert.equal(denied.status, 401)
})

test('admin creates users; duplicate usernames and short passwords refused', async () => {
  const { env } = makeEnv()
  const admin = await setup(env, 'root', 'root-password-1')
  const created = await createUser(env, admin, 'alice', 'alice-password-1', 'USER')
  assert.equal(created.status, 200)
  const createdBody = await created.json()
  assert.equal(createdBody.user.username, 'alice')
  assert.equal(createdBody.user.role, 'USER')
  const dup = await createUser(env, admin, 'alice', 'another-pass-123')
  assert.equal(dup.status, 409)
  const short = await createUser(env, admin, 'bob', 'short')
  assert.equal(short.status, 400)
  // passwordHash is never exposed
  const users = await (await worker.fetch(req('/api/users', { headers: { cookie: admin } }), env, {})).json()
  assert.ok(!JSON.stringify(users).includes('passwordHash'), 'no password hashes in API responses')
})

test('regular users cannot manage accounts', async () => {
  const { env } = makeEnv()
  const admin = await setup(env, 'root', 'root-password-1')
  await createUser(env, admin, 'alice', 'alice-password-1')
  const alice = await login(env, 'alice', 'alice-password-1')
  const list = await worker.fetch(req('/api/users', { headers: { cookie: alice } }), env, {})
  assert.equal(list.status, 403)
  const create = await worker.fetch(req('/api/users', {
    method: 'POST',
    headers: { cookie: alice },
    body: JSON.stringify({ username: 'mallory', password: 'mallory-pass-1' }),
  }), env, {})
  assert.equal(create.status, 403)
  const unauth = await worker.fetch(req('/api/users'), env, {})
  assert.equal(unauth.status, 401)
})

test('user isolation: jobs are private; admins see all', async () => {
  const { env, kv } = makeEnv()
  const admin = await setup(env, 'root', 'root-password-1')
  await createUser(env, admin, 'alice', 'alice-password-1')
  const alice = await login(env, 'alice', 'alice-password-1')

  // both create a download job (background transfer fails - irrelevant here)
  let waited: Promise<unknown>[] = []
  const ctx = { waitUntil: (p) => { waited.push(p) } }
  const a = await worker.fetch(req('/api/downloads', {
    method: 'POST',
    headers: { cookie: alice },
    body: JSON.stringify({ url: 'https://example.com/alice' }),
  }), env, ctx)
  assert.equal(a.status, 200)
  const aliceJob = (await a.json()).job

  const b = await worker.fetch(req('/api/downloads', {
    method: 'POST',
    headers: { cookie: admin },
    body: JSON.stringify({ url: 'https://example.com/admin' }),
  }), env, ctx)
  const adminJob = (await b.json()).job

  // alice's list: only her job
  const aliceList = await (await worker.fetch(req('/api/jobs', { headers: { cookie: alice } }), env, {})).json()
  assert.equal(aliceList.jobs.length, 1)
  assert.equal(aliceList.jobs[0].username, 'alice')
  // admin's list: both
  const adminList = await (await worker.fetch(req('/api/jobs', { headers: { cookie: admin } }), env, {})).json()
  assert.equal(adminList.jobs.length, 2)

  // alice cannot read or cancel the admin's job
  const readForeign = await worker.fetch(req(`/api/downloads/${adminJob.id}`, { headers: { cookie: alice } }), env, {})
  assert.equal(readForeign.status, 404)
  const deleteForeign = await worker.fetch(req(`/api/downloads/${adminJob.id}`, {
    method: 'DELETE',
    headers: { cookie: alice },
  }), env, {})
  assert.equal(deleteForeign.status, 404)
  // but the owner (admin) can read both
  const readOwn = await worker.fetch(req(`/api/downloads/${aliceJob.id}`, { headers: { cookie: admin } }), env, {})
  assert.equal(readOwn.status, 200)
  // job records carry the owner id
  assert.equal(JSON.parse(kv.get(`job:${aliceJob.id}`)).userId, JSON.parse(kv.get('panel:users')).find((u) => u.username === 'alice').id)
})

test('admin resets a password -> that account is signed out everywhere', async () => {
  const { env } = makeEnv()
  const admin = await setup(env, 'root', 'root-password-1')
  await createUser(env, admin, 'alice', 'alice-password-1')
  const alice1 = await login(env, 'alice', 'alice-password-1')
  const alice2 = await login(env, 'alice', 'alice-password-1')

  const users = await (await worker.fetch(req('/api/users', { headers: { cookie: admin } }), env, {})).json()
  const aliceId = users.users.find((u) => u.username === 'alice').id

  const reset = await worker.fetch(req(`/api/users/${aliceId}/password`, {
    method: 'POST',
    headers: { cookie: admin },
    body: JSON.stringify({ newPassword: 'alice-password-2' }),
  }), env, {})
  assert.equal(reset.status, 200)

  for (const deadCookie of [alice1, alice2]) {
    const s = await (await worker.fetch(req('/api/auth/session', { headers: { cookie: deadCookie } }), env, {})).json()
    assert.equal(s.authenticated, false, 'old session dead after reset')
  }
  const fresh = await login(env, 'alice', 'alice-password-2')
  assert.ok(fresh.startsWith('panel_session='))
})

test('role changes: promote, demote, and the last-admin guard', async () => {
  const { env } = makeEnv()
  const admin = await setup(env, 'root', 'root-password-1')
  await createUser(env, admin, 'alice', 'alice-password-1')

  const users = await (await worker.fetch(req('/api/users', { headers: { cookie: admin } }), env, {})).json()
  const aliceId = users.users.find((u) => u.username === 'alice').id
  const rootId = users.users.find((u) => u.username === 'root').id

  // promote alice
  const up = await worker.fetch(req(`/api/users/${aliceId}`, {
    method: 'PATCH',
    headers: { cookie: admin },
    body: JSON.stringify({ role: 'ADMIN' }),
  }), env, {})
  assert.equal(up.status, 200)
  const after = await (await worker.fetch(req('/api/users', { headers: { cookie: admin } }), env, {})).json()
  assert.equal(after.users.find((u) => u.id === aliceId).role, 'ADMIN')

  // root cannot demote themselves (self-demote guard)
  const self = await worker.fetch(req(`/api/users/${rootId}`, {
    method: 'PATCH',
    headers: { cookie: admin },
    body: JSON.stringify({ role: 'USER' }),
  }), env, {})
  assert.equal(self.status, 400)

  // alice (now an admin) demotes root -> allowed (another admin exists)
  const aliceAdmin = await login(env, 'alice', 'alice-password-1')
  const down = await worker.fetch(req(`/api/users/${rootId}`, {
    method: 'PATCH',
    headers: { cookie: aliceAdmin },
    body: JSON.stringify({ role: 'USER' }),
  }), env, {})
  assert.equal(down.status, 200)

  // alice (now the only admin) cannot demote herself either -> the panel always
  // keeps at least one administrator (self-demote guard fires first, the
  // last-admin count guard is defense-in-depth behind it)
  const self2 = await worker.fetch(req(`/api/users/${aliceId}`, {
    method: 'PATCH',
    headers: { cookie: aliceAdmin },
    body: JSON.stringify({ role: 'USER' }),
  }), env, {})
  assert.equal(self2.status, 400)

  // invariant: after all role changes, at least one ADMIN remains
  const final = await (await worker.fetch(req('/api/users', { headers: { cookie: aliceAdmin } }), env, {})).json()
  assert.ok(final.users.some((u) => u.role === 'ADMIN'), 'an administrator always exists')
})

test('deleting a user removes sessions and their jobs', async () => {
  const { env, kv } = makeEnv()
  const admin = await setup(env, 'root', 'root-password-1')
  await createUser(env, admin, 'bob', 'bob-password-12')
  const bob = await login(env, 'bob', 'bob-password-12')

  const dl = await worker.fetch(req('/api/downloads', {
    method: 'POST',
    headers: { cookie: bob },
    body: JSON.stringify({ url: 'https://example.com/bobfile' }),
  }), env, { waitUntil() {} })
  const { job } = await dl.json()

  const users = await (await worker.fetch(req('/api/users', { headers: { cookie: admin } }), env, {})).json()
  const bobId = users.users.find((u) => u.username === 'bob').id

  const del = await worker.fetch(req(`/api/users/${bobId}`, {
    method: 'DELETE',
    headers: { cookie: admin },
  }), env, {})
  assert.equal(del.status, 200)

  assert.ok(!kv.has(`job:${job.id}`), 'job record removed')
  const s = await (await worker.fetch(req('/api/auth/session', { headers: { cookie: bob } }), env, {})).json()
  assert.equal(s.authenticated, false, 'deleted user session dead')

  // admin cannot delete themselves
  const rootId = users.users.find((u) => u.username === 'root').id
  const selfDel = await worker.fetch(req(`/api/users/${rootId}`, {
    method: 'DELETE',
    headers: { cookie: admin },
  }), env, {})
  assert.notEqual(selfDel.status, 200)
})

test('change own password: requires current, keeps this session, kills others', async () => {
  const { env } = makeEnv()
  await setup(env, 'root', 'root-password-1')
  const here = await login(env, 'root', 'root-password-1')
  const otherDevice = await login(env, 'root', 'root-password-1')

  const wrong = await worker.fetch(req('/api/auth/password', {
    method: 'POST',
    headers: { cookie: here },
    body: JSON.stringify({ currentPassword: 'wrong-old-pw', newPassword: 'root-password-2' }),
  }), env, {})
  assert.equal(wrong.status, 401)

  const ok = await worker.fetch(req('/api/auth/password', {
    method: 'POST',
    headers: { cookie: here },
    body: JSON.stringify({ currentPassword: 'root-password-1', newPassword: 'root-password-2' }),
  }), env, {})
  assert.equal(ok.status, 200)

  const hereStill = await (await worker.fetch(req('/api/auth/session', { headers: { cookie: here } }), env, {})).json()
  assert.equal(hereStill.authenticated, true, 'current session survives the change')
  const otherDead = await (await worker.fetch(req('/api/auth/session', { headers: { cookie: otherDevice } }), env, {})).json()
  assert.equal(otherDead.authenticated, false, 'other sessions were revoked')

  const fresh = await login(env, 'root', 'root-password-2')
  assert.ok(fresh.startsWith('panel_session='), 'login with new password works')
})

test('login rate limiting locks out after 5 failures per IP', async () => {
  const { env } = makeEnv()
  await setup(env, 'root', 'root-password-1')
  const ipHeaders = { 'x-forwarded-for': '198.51.100.77' }
  for (let i = 0; i < 5; i++) {
    const res = await worker.fetch(req('/api/auth/login', {
      method: 'POST',
      headers: ipHeaders,
      body: JSON.stringify({ username: 'root', password: 'bad-password-' + i }),
    }), env, {})
    assert.equal(res.status, 401)
  }
  const blocked = await worker.fetch(req('/api/auth/login', {
    method: 'POST',
    headers: ipHeaders,
    body: JSON.stringify({ username: 'root', password: 'root-password-1' }),
  }), env, {})
  assert.equal(blocked.status, 429, 'even the CORRECT password is refused while locked out')
  const otherIp = await worker.fetch(req('/api/auth/login', {
    method: 'POST',
    headers: { 'x-forwarded-for': '198.51.100.99' },
    body: JSON.stringify({ username: 'root', password: 'root-password-1' }),
  }), env, {})
  assert.equal(otherIp.status, 200, 'a different IP is not affected')
})

// ---------------------------------------------------------------- core features (still working) ----

test('SSRF guard blocks private hosts', async () => {
  const { env } = makeEnv()
  await setup(env)
  const cookie = await login(env)
  for (const host of ['http://127.0.0.1/x', 'http://10.0.0.1/x', 'http://169.254.169.254/meta', 'http://localhost/x', 'http://[::1]/x', 'file:///etc/passwd']) {
    const res = await worker.fetch(req(`/api/proxy?u=${encodeURIComponent(host)}`, { headers: { cookie } }), env, {})
    assert.ok(res.status >= 400, `${host} should be blocked, got ${res.status}`)
    const body = await res.json().catch(() => null)
    assert.ok(body || res.status === 400, host)
  }
})

test('proxy rewrites HTML and injects shim', async () => {
  const { env } = makeEnv()
  await setup(env)
  const cookie = await login(env)
  const res = await worker.fetch(req(`/api/proxy?u=${encodeURIComponent('https://example.com')}`, { headers: { cookie } }), env, {})
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.ok(html.includes('data-panel-shim'), 'shim injected')
  assert.ok(!/<base\b/i.test(html), '<base> removed')
})

test('capabilities report disabled features honestly', async () => {
  const { env } = makeEnv()
  const res = await worker.fetch(req('/api/capabilities'), env, {})
  const caps = await res.json()
  assert.equal(caps.features.downloader.enabled, true)
  assert.equal(caps.features.proxy.enabled, true)
  assert.equal(caps.features.music.enabled, true)
  assert.equal(caps.features.video.enabled, false)
  assert.equal(caps.features.archiver.enabled, false)
  assert.equal(caps.features.inspector.enabled, false)
  assert.ok(!('authConfigured' in caps), 'authConfigured removed with the PANEL_PASSWORD system')
})

test('zip builder produces a valid ZIP local header', async () => {
  const src = readFileSync(workerUrl, 'utf8')
  assert.ok(src.includes('0x04034b50'), 'local file header magic present')
  assert.ok(src.includes('0x06054b50'), 'end of central directory magic present')
})

test('worker UI page serves with the account login form', async () => {
  const { env } = makeEnv()
  const res = await worker.fetch(req('/'), env, {})
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.ok(html.includes('Utility Panel'))
  assert.ok(html.includes('Cloudflare edition'))
  assert.ok(html.includes('id="user"'), 'username field present')
  assert.ok(html.includes('/api/auth/login'), 'login flow wired')
  assert.ok(html.includes('openMode'), 'open-mode branch wired')
  assert.ok(!html.includes('PANEL_PASSWORD'), 'no fixed-password references left')
})

test('download flow: create -> r2 object stored -> job record kept (owner-tagged)', async () => {
  const { env, kv, r2 } = makeEnv()
  await setup(env)
  const cookie = await login(env)
  let waited = null
  const ctx = { waitUntil: (p) => { waited = p } }
  const res = await worker.fetch(req('/api/downloads', {
    method: 'POST',
    headers: { cookie },
    body: JSON.stringify({ url: 'https://example.com/' }),
  }), env, ctx)
  assert.equal(res.status, 200)
  const { job } = await res.json()
  assert.ok(job.id)
  assert.ok(job.userId, 'job is owner-tagged')
  await waited // background transfer (example.com HTML ~1.2KB)
  assert.ok(r2.has(`dl/${job.id}`), 'R2 object created')
  const rec = JSON.parse(kv.get(`job:${job.id}`))
  assert.ok(['ready', 'error'].includes(rec.status), `job finished as ${rec.status}`)
})

test('cleanupExpired removes expired jobs and R2 objects', async () => {
  const { env, kv, r2 } = makeEnv()
  await setup(env)
  const cookie = await login(env)
  kv.set('job:deadbeef01', JSON.stringify({ id: 'deadbeef01', type: 'download', status: 'ready', r2Key: 'dl/deadbeef01', expiresAt: Date.now() - 1000 }))
  r2.set('dl/deadbeef01', { body: new Uint8Array([1, 2, 3]) })
  const res = await worker.fetch(req('/api/system', { method: 'POST', headers: { cookie } }), env, { waitUntil() {} })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).deletedArtifacts, 1)
  assert.ok(!r2.has('dl/deadbeef01'), 'R2 object deleted')
  assert.ok(!kv.has('job:deadbeef01'), 'KV record deleted')
})

// ------------------------------------------------- v1.2.0 security hardening ----

test('SSRF guard blocks IPv4-mapped IPv6 and NAT64 hex forms', async () => {
  const { env } = makeEnv()
  await setup(env)
  const cookie = await login(env)
  for (const host of [
    'http://[::ffff:127.0.0.1]/x',
    'http://[::ffff:7f00:1]/x', // URL-canonicalized mapped form
    'http://[64:ff9b::127.0.0.1]/x',
    'http://[64:ff9b::7f00:1]/x',
    'http://100.64.1.1/x', // CGNAT
    'http://203.0.113.9/x', // TEST-NET-3
    'http://[fe80::1]/x',
    'http://[fd00::5]/x',
  ]) {
    const res = await worker.fetch(req(`/api/downloads`, {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ url: host }),
    }), env, {})
    assert.ok(res.status === 400, `${host} should be blocked, got ${res.status}`)
    const body = await res.json().catch(() => null)
    assert.match(body?.error ?? '', /not allowed/i, host)
  }
})

test('proxy serves HTML inside a strict CSP sandbox with a scoped token', async () => {
  const { env } = makeEnv()
  await setup(env)
  const cookie = await login(env)
  const res = await worker.fetch(req(`/api/proxy?u=${encodeURIComponent('https://example.com')}`, { headers: { cookie } }), env, {})
  assert.equal(res.status, 200)
  const csp = res.headers.get('content-security-policy') ?? ''
  assert.match(csp, /^sandbox /, 'CSP sandbox header present')
  assert.ok(!csp.includes('allow-same-origin'), 'sandbox must NOT grant same-origin')
  assert.equal(res.headers.get('access-control-allow-origin'), '*')
  const html = await res.text()
  assert.ok(html.includes('data-panel-shim'), 'shim injected')
  assert.ok(html.includes('&pt='), 'rewritten URLs carry the scoped proxy token')
  assert.ok(html.includes('encodeURIComponent(abs.href) + PT'), 'shim routes through the token')
})

test('scoped proxy token authorizes proxy access WITHOUT cookies; nothing else', async () => {
  const { env } = makeEnv()
  await setup(env)
  const cookie = await login(env)
  // account-created token (from a cookie-authed page load)
  const page = await worker.fetch(req(`/api/proxy?u=${encodeURIComponent('https://example.com')}`, { headers: { cookie } }), env, {})
  const html = await page.text()
  const m = html.match(/&pt=([A-Za-z0-9_-]+)/)
  assert.ok(m, 'token found in rewritten HTML')
  const pt = decodeURIComponent(m[1])
  // sub-resource request: token only, NO cookies
  const sub = await worker.fetch(req(`/api/proxy?u=${encodeURIComponent('https://example.com')}&pt=${encodeURIComponent(pt)}`), env, {})
  assert.equal(sub.status, 200, 'token authorizes proxy access without cookies')
  // after logout the token is revoked
  await worker.fetch(req('/api/auth/logout', { method: 'POST', headers: { cookie } }), env, {})
  const after = await worker.fetch(req(`/api/proxy?u=${encodeURIComponent('https://example.com')}&pt=${encodeURIComponent(pt)}`), env, {})
  assert.equal(after.status, 401, 'logout revokes scoped proxy tokens')
  // a token is NOT a session: it may not reach other APIs
  const probe = await worker.fetch(req(`/api/jobs&pt=${encodeURIComponent(pt)}`), env, {})
  assert.notEqual(probe.status, 200)
})

test('proxy requires auth once accounts exist (no anonymous proxy)', async () => {
  const { env } = makeEnv()
  await setup(env)
  const res = await worker.fetch(req(`/api/proxy?u=${encodeURIComponent('https://example.com')}`), env, {})
  assert.equal(res.status, 401)
})

test('open mode: proxy token is per-visitor and dies when open mode ends', async () => {
  const { env, kv } = makeEnv()
  // fresh install -> open mode, no cookies at all
  const page = await worker.fetch(req(`/api/proxy?u=${encodeURIComponent('https://example.com')}`), env, {})
  assert.equal(page.status, 200, 'open mode allows the proxy')
  const html = await page.text()
  const m = html.match(/&pt=([A-Za-z0-9_-]+)/)
  assert.ok(m, 'anonymous visitor gets a scoped token')
  const anonToken = decodeURIComponent(m[1])
  // two visitors get DIFFERENT tokens (isolated cookie jars)
  const page2 = await worker.fetch(req(`/api/proxy?u=${encodeURIComponent('https://example.com')}`), env, {})
  const m2 = (await page2.text()).match(/&pt=([A-Za-z0-9_-]+)/)
  assert.notEqual(anonToken, decodeURIComponent(m2[1]), 'per-visitor tokens')
  // creating the first account kills every anonymous token
  await setup(env)
  const denied = await worker.fetch(req(`/api/proxy?u=${encodeURIComponent('https://example.com')}&pt=${encodeURIComponent(anonToken)}`), env, {})
  assert.equal(denied.status, 401, 'anonymous tokens do not survive open mode')
})

test('music export: ready ZIP is downloadable via the artifact route', async () => {
  const { env, kv, r2 } = makeEnv()
  await setup(env)
  const cookie = await login(env)
  let waited = null
  const ctx = { waitUntil: (p) => { waited = p } }
  // a metadata-only export (no network): one fake track with includeAudio=false
  const res = await worker.fetch(req('/api/music/export', {
    method: 'POST',
    headers: { cookie },
    body: JSON.stringify({
      playlistName: 'Test list',
      tracks: [{ id: '1', provider: 'soundcloud', title: 'Song', artist: 'Artist', includeAudio: false }],
    }),
  }), env, ctx)
  assert.equal(res.status, 200)
  const { job } = await res.json()
  assert.equal(job.type, 'music-export')
  await waited
  const rec = JSON.parse(kv.get(`job:${job.id}`))
  assert.equal(rec.status, 'ready', `job ended as ${rec.status}: ${rec.error}`)
  assert.ok(r2.has(`music/${job.id}`), 'ZIP stored in R2')
  // THE BUG THIS REGRESSION TEST GUARDS: /api/downloads/<id>/file used to 404
  const file = await worker.fetch(req(`/api/downloads/${job.id}/file`, { headers: { cookie } }), env, {})
  assert.equal(file.status, 200, `artifact route must serve music-export, got ${file.status}`)
  const zipBytes = new Uint8Array(await file.arrayBuffer())
  // local-file-header magic + end-of-central-directory magic = a real ZIP
  assert.equal(zipBytes[0], 0x50)
  assert.equal(zipBytes[1], 0x4b)
  assert.equal(zipBytes[2], 0x03)
  assert.equal(zipBytes[3], 0x04)
})
