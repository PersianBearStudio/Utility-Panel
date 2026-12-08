#!/usr/bin/env node
/**
 * Full API integration test for the Utility Panel account system (Node/Full
 * edition) against a REAL running server.
 *
 * Boots a dedicated `next dev` instance on port 3210 with a throwaway database
 * and DATA_DIR, then exercises every authentication/authorization behaviour
 * through HTTP:
 *
 *   - one-time initial administrator setup (+ duplicate prevention)
 *   - successful / failed login (generic errors), logout, session invalidation
 *   - admin user management: list/create/duplicate prevention/roles/reset/delete
 *   - last-admin protection and self-action guards
 *   - password change by the account owner (+ other-session revocation)
 *   - role-based access to protected API endpoints
 *   - user isolation on job listings, job details, and artifact downloads
 *   - login rate limiting (per client IP)
 *
 * Usage: node scripts/test/auth-api-test.mjs   (also `npm run test:auth`)
 */
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '../..')
const PORT = 3210
const BASE = `http://127.0.0.1:${PORT}`

let passed = 0
let failed = 0
const failures = []

function ok(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

/** Minimal cookie jar per "client". */
function client() {
  return { cookie: '' }
}

async function call(c, path, init = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(c.cookie ? { cookie: c.cookie } : {}),
      ...(init.headers ?? {}),
    },
    redirect: 'manual',
  })
  const setCookie = res.headers.get('set-cookie')
  if (setCookie) c.cookie = setCookie.split(';')[0]
  let body = null
  try {
    body = await res.json()
  } catch {
    /* non-json */
  }
  return { status: res.status, body, headers: res.headers }
}

async function waitForServer(seconds = 180) {
  const deadline = Date.now() + seconds * 1000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(3000) })
      if (res.ok) {
        // first request compiles the route; give dev server a beat
        await new Promise((r) => setTimeout(r, 500))
        return true
      }
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}

async function main() {
  // ---- throwaway environment ---------------------------------------------------
  // throwaway workspace under the PROJECT's tmp/ dir: Next joins an absolute
  // NEXT_DIST_DIR onto the project root, so an OS-tmpdir workspace would
  // leave its .next tree behind in project tmp/ (observed leak)
  try {
    for (const name of readdirSync(join(ROOT, 'tmp'))) {
      if (/^panel-(auth|deploy|e2e)-test-/.test(name)) {
        rmSync(join(ROOT, 'tmp', name), { recursive: true, force: true })
      }
    }
  } catch {
    /* best effort */
  }
  const tmp = mkdtempSync(join(ROOT, 'tmp', 'panel-auth-test-'))
  const dbUrl = `file:${tmp}/test.db`
  process.env.DATABASE_URL = dbUrl
  console.log(`Test workspace: ${tmp}`)

  execFileSync('bunx', ['prisma', 'db', 'push', '--accept-data-loss', '--skip-generate'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: dbUrl },
    stdio: 'pipe',
  })

  // ---- start the server ----------------------------------------------------------
  // Refuse to run when something already answers on the port: a leaked server
  // from an earlier run would silently hijack every request and poison the
  // results.
  const portBusy = await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(1000) })
    .then(() => true, () => false)
  if (portBusy) {
    console.error(`Something already answers on port ${PORT} (a leaked test server?). Kill it first:`)
    console.error(`  fuser -k ${PORT}/tcp   # or: kill $(lsof -t -i :${PORT})`)
    process.exit(1)
  }
  console.log(`Booting next dev on :${PORT} …`)
  const proc = spawn('node', ['node_modules/.bin/next', 'dev', '-p', String(PORT)], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      DATA_DIR: join(tmp, 'data'),
      // separate .next dir: the main dev server owns .next/dev/lock.
      // RELATIVE on purpose: Next joins distDir onto the project root.
      NEXT_DIST_DIR: relative(ROOT, join(tmp, '.next')),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let serverErr = ''
  proc.stderr.on('data', (d) => {
    serverErr += String(d)
  })

  try {
    if (!(await waitForServer())) {
      console.error('Server did not become healthy in time.')
      console.error(serverErr.slice(-2000))
      process.exitCode = 1
      return
    }
    console.log('Server is up.\n')

    const admin = client()
    const user = client()
    const user2 = client()
    const anon = client()

    // ---- 1. fresh state: open mode (no accounts -> no login screen) ----------
    let r = await call(anon, '/api/auth/session')
    ok('fresh install runs in open mode', r.status === 200 && r.body.openMode === true && r.body.authenticated === true)
    r = await call(anon, '/api/downloads')
    ok('open mode: anonymous visitors can use the panel (200)', r.status === 200)

    // ---- 2. one-time setup ------------------------------------------------------
    r = await call(anon, '/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username: 'Boss', password: 'short' }),
    })
    ok('setup rejects a short password', r.status === 400)
    r = await call(anon, '/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username: 'Boss Man', password: 'long-enough-pw' }),
    })
    ok('setup rejects an invalid username', r.status === 400)
    r = await call(admin, '/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username: 'Boss', password: 'boss-password-123' }),
    })
    ok('setup creates the administrator and signs it in', r.status === 200 && !!admin.cookie)
    r = await call(anon, '/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username: 'hijack', password: 'hijack-pass-123' }),
    })
    ok('second setup attempt is refused (409)', r.status === 409)
    r = await call(admin, '/api/auth/session')
    ok('admin session is authenticated with role ADMIN', r.body.authenticated === true && r.body.user?.role === 'ADMIN')
    ok('username normalized to lowercase', r.body.user?.username === 'boss')
    r = await call(anon, '/api/auth/session')
    ok('open mode ended: no more openMode flag', r.body.openMode !== true && r.body.authenticated === false)
    r = await call(anon, '/api/downloads')
    ok('once an account exists, anonymous access is refused (401)', r.status === 401)
    r = await call(anon, '/api/users')
    ok('user management refuses anonymous access (401)', r.status === 401)

    // ---- 3. login ---------------------------------------------------------------
    r = await call(client(), '/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.50' },
      body: JSON.stringify({ username: 'nosuchuser', password: 'whatever-123' }),
    })
    const msgUnknown = r.body?.error
    ok('unknown username -> 401', r.status === 401)
    r = await call(client(), '/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.51' },
      body: JSON.stringify({ username: 'boss', password: 'wrong-password' }),
    })
    ok('wrong password -> 401', r.status === 401)
    ok(
      'login errors do not reveal whether the username exists',
      r.status === 401 && r.body?.error === msgUnknown,
    )
    r = await call(user, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'BOSS', password: 'boss-password-123' }),
    })
    ok('login succeeds (case-insensitive username)', r.status === 200)

    // ---- 4. admin creates a regular user ----------------------------------------
    r = await call(admin, '/api/users', {
      method: 'POST',
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1', role: 'USER' }),
    })
    ok('admin creates a regular user', r.status === 200 && r.body.user?.username === 'alice')
    const aliceId = r.body.user?.id
    r = await call(admin, '/api/users', {
      method: 'POST',
      body: JSON.stringify({ username: 'alice', password: 'another-pass-12' }),
    })
    ok('duplicate username refused (409)', r.status === 409)
    r = await call(admin, '/api/users', {
      method: 'POST',
      body: JSON.stringify({ username: 'shorty', password: 'short' }),
    })
    ok('short password refused on account creation', r.status === 400)
    r = await call(admin, '/api/users')
    ok(
      'user list never contains password hashes',
      r.status === 200 && !JSON.stringify(r.body).includes('passwordHash'),
    )

    // ---- 5. the regular user's perspective ---------------------------------------
    r = await call(user2, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1' }),
    })
    ok('regular user can log in', r.status === 200)
    r = await call(user2, '/api/users')
    ok('regular user cannot list users (403)', r.status === 403)
    r = await call(user2, '/api/users', {
      method: 'POST',
      body: JSON.stringify({ username: 'mallory', password: 'mallory-pass-1' }),
    })
    ok('regular user cannot create users (403)', r.status === 403)
    r = await call(user2, '/api/downloads')
    ok('regular user can use panel features (downloads list)', r.status === 200)
    r = await call(user2, '/api/capabilities')
    ok('capabilities available to regular users', r.status === 200)

    // ---- 6. user isolation on jobs --------------------------------------------------
    // both users create a download job; the transfer fails (404 upstream) but the
    // job RECORD exists with an owner
    r = await call(admin, '/api/downloads', {
      method: 'POST',
      body: JSON.stringify({ url: 'https://example.com/definitely-not-here-404' }),
    })
    ok('admin creates a download job', r.status === 200 && !!r.body.job?.id)
    const adminJobId = r.body.job?.id
    r = await call(user2, '/api/downloads', {
      method: 'POST',
      body: JSON.stringify({ url: 'https://example.com/also-not-here-404' }),
    })
    const aliceJobId = r.body.job?.id
    ok('alice creates a download job', r.status === 200 && !!aliceJobId)

    // wait for both background transfers to fail (they fetch example.com)
    await new Promise((r2) => setTimeout(r2, 4000))

    r = await call(user2, '/api/downloads')
    const aliceSees = (r.body.jobs ?? []).map((j) => j.id)
    ok('alice sees only her own jobs', aliceSees.includes(aliceJobId) && !aliceSees.includes(adminJobId))
    r = await call(admin, '/api/downloads')
    const adminSees = (r.body.jobs ?? []).map((j) => j.id)
    ok('admin sees all jobs, owner labelled', adminSees.includes(adminJobId) && adminSees.includes(aliceJobId))
    const adminJobsDto = (r.body.jobs ?? []).find((j) => j.id === adminJobId)
    ok('job DTO hides the server file path', !JSON.stringify(r.body).includes('filePath'))

    r = await call(user2, `/api/downloads/${adminJobId}`)
    ok('alice cannot read the admin job (404)', r.status === 404)
    r = await call(user2, `/api/artifact/download/${adminJobId}`)
    ok('alice cannot download the admin artifact (404)', r.status === 404)
    r = await call(user2, `/api/downloads/${adminJobId}`, { method: 'DELETE' })
    ok('alice cannot cancel the admin job (404)', r.status === 404)

    // ---- 7. role management ---------------------------------------------------------
    r = await call(admin, `/api/users/${aliceId}`, {
      method: 'PATCH',
      body: JSON.stringify({ role: 'USER' }),
    })
    ok('PATCH with same role is a no-op success', r.status === 200)
    const selfId = (await call(admin, '/api/auth/session')).body.user?.id
    r = await call(admin, `/api/users/${selfId}`, {
      method: 'PATCH',
      body: JSON.stringify({ role: 'USER' }),
    })
    ok('admin cannot demote their own account (guard)', r.status === 400)
    r = await call(admin, `/api/users/${selfId}`, { method: 'DELETE' })
    ok('admin cannot delete their own account (guard)', r.status === 400)

    // promote alice -> she demotes boss -> boss cannot demote (self) -> invariant holds
    r = await call(admin, `/api/users/${aliceId}`, {
      method: 'PATCH',
      body: JSON.stringify({ role: 'ADMIN' }),
    })
    ok('admin promotes alice', r.status === 200)
    const aliceAdmin = client()
    await call(aliceAdmin, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1' }),
    })
    r = await call(aliceAdmin, `/api/users/${selfId}`, {
      method: 'PATCH',
      body: JSON.stringify({ role: 'USER' }),
    })
    ok('second admin can demote the original admin', r.status === 200)
    r = await call(admin, '/api/users')
    ok('demoted boss loses user-management access (403)', r.status === 403)
    // promote boss back so later steps have the original admin
    await call(aliceAdmin, `/api/users/${selfId}`, {
      method: 'PATCH',
      body: JSON.stringify({ role: 'ADMIN' }),
    })
    // demote alice back to USER
    await call(admin, `/api/users/${aliceId}`, {
      method: 'PATCH',
      body: JSON.stringify({ role: 'USER' }),
    })
    // aliceAdmin session still exists but her role change is reflected on next request
    r = await call(aliceAdmin, '/api/users')
    ok('role change takes effect for existing sessions (403 after demotion)', r.status === 403)

    // ---- 8. password reset by admin --------------------------------------------------
    const aliceFresh = client()
    await call(aliceFresh, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1' }),
    })
    r = await call(aliceFresh, '/api/auth/session')
    ok('alice is signed in before the reset', r.body.authenticated === true)
    r = await call(admin, `/api/users/${aliceId}/password`, {
      method: 'POST',
      body: JSON.stringify({ newPassword: 'alice-password-9' }),
    })
    ok('admin resets the password', r.status === 200)
    r = await call(aliceFresh, '/api/auth/session')
    ok("alice's old sessions are revoked by the reset", r.body.authenticated === false)
    r = await call(client(), '/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.60' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password-9' }),
    })
    ok('alice can log in with the new password', r.status === 200)

    // ---- 9. change own password -----------------------------------------------------
    r = await call(admin, '/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword: 'totally-wrong', newPassword: 'boss-password-xyz' }),
    })
    ok('password change requires the correct current password', r.status === 401)
    const secondAdminSession = client()
    await call(secondAdminSession, '/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.61' },
      body: JSON.stringify({ username: 'boss', password: 'boss-password-123' }),
    })
    r = await call(admin, '/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword: 'boss-password-123', newPassword: 'boss-password-xyz' }),
    })
    ok('password change succeeds and re-issues the current session', r.status === 200 && !!admin.cookie)
    r = await call(admin, '/api/auth/session')
    ok('current session still valid after own password change', r.body.authenticated === true)
    r = await call(secondAdminSession, '/api/auth/session')
    ok('other sessions of the account were revoked', r.body.authenticated === false)
    r = await call(client(), '/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.62' },
      body: JSON.stringify({ username: 'boss', password: 'boss-password-xyz' }),
    })
    ok('login with the new password works', r.status === 200)

    // ---- 10. delete account ------------------------------------------------------------
    const doomed = client()
    r = await call(admin, '/api/users', {
      method: 'POST',
      body: JSON.stringify({ username: 'temporary.bob', password: 'bob-password-123', role: 'USER' }),
    })
    const bobId = r.body.user?.id
    await call(doomed, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'temporary.bob', password: 'bob-password-123' }),
    })
    r = await call(admin, `/api/users/${bobId}`, { method: 'DELETE' })
    ok('admin deletes a user account', r.status === 200)
    r = await call(doomed, '/api/auth/session')
    ok('deleted account sessions are dead', r.body.authenticated === false)
    r = await call(doomed, '/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.63' },
      body: JSON.stringify({ username: 'temporary.bob', password: 'bob-password-123' }),
    })
    ok('deleted account cannot log in', r.status === 401)

    // ---- 11. logout invalidates the session -----------------------------------------
    const temp = client()
    await call(temp, '/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.64' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password-9' }),
    })
    r = await call(temp, '/api/auth/logout', { method: 'POST' })
    ok('logout returns ok', r.status === 200)
    r = await call(temp, '/api/auth/session')
    ok('session invalid after logout', r.body.authenticated === false)
    r = await call(temp, '/api/downloads')
    ok('API refuses the logged-out cookie (401)', r.status === 401)

    // ---- 12. rate limiting ------------------------------------------------------------
    const rlClient = client()
    const rlHeaders = { 'x-forwarded-for': '198.51.100.5' }
    for (let i = 0; i < 5; i++) {
      r = await call(rlClient, '/api/auth/login', {
        method: 'POST',
        headers: rlHeaders,
        body: JSON.stringify({ username: 'boss', password: 'wrong-attempt-' + i }),
      })
      if (r.status !== 401) break
    }
    ok('five failed logins all answered 401', r.status === 401)
    r = await call(rlClient, '/api/auth/login', {
      method: 'POST',
      headers: rlHeaders,
      body: JSON.stringify({ username: 'boss', password: 'boss-password-xyz' }),
    })
    ok('6th attempt refused with 429 even with the correct password', r.status === 429)
    r = await call(client(), '/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '198.51.100.6' },
      body: JSON.stringify({ username: 'boss', password: 'boss-password-xyz' }),
    })
    ok('same username stays blocked from a different/spoofed IP (429)', r.status === 429)
    r = await call(client(), '/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '198.51.100.7' },
      body: JSON.stringify({ username: 'somebody-else', password: 'whatever-123' }),
    })
    ok('a different username from a different IP is not rate limited (401)', r.status === 401)

    // ---- summary ---------------------------------------------------------------------
    console.log(`\n${'─'.repeat(50)}\nAPI AUTH TESTS: ${passed} passed, ${failed} failed`)
    if (failed > 0) {
      console.log('Failures:')
      for (const f of failures) console.log('  - ' + f)
      process.exitCode = 1
    }
  } finally {
    proc.kill('SIGTERM')
    // wait for the server to actually exit before deleting its .next dir,
    // then retry once (dev servers can hold file handles briefly)
    await new Promise((r) => {
      const t = setTimeout(r, 5000)
      proc.once('exit', () => {
        clearTimeout(t)
        r()
      })
    })
    try {
      proc.kill('SIGKILL')
    } catch {
      /* already dead */
    }
    for (let i = 0; i < 3; i++) {
      try {
        rmSync(tmp, { recursive: true, force: true })
        break
      } catch {
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
    console.log('Test server stopped, workspace cleaned.')
  }
}

main().catch((err) => {
  console.error('Fatal:', err)
  process.exit(1)
})
