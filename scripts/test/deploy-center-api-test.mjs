#!/usr/bin/env node
/**
 * Full API integration test for the Deployment Center (Cloudflare wizard
 * routes) against a REAL `next dev` server + the local mock Cloudflare API.
 *
 * Boots:
 *   - scripts/test/mock-cloudflare.mjs on :9401 (mock Cloudflare API + a mock
 *     "deployed panel" for the verification steps)
 *   - a dedicated `next dev` instance on :3220 with CF_API_BASE +
 *     CF_PANEL_URL_OVERRIDE pointed at the mock, a throwaway database and
 *     DATA_DIR
 *
 * Then exercises through HTTP:
 *   - admin-only gating of every /api/deploy/cloudflare/* endpoint
 *     (401 anonymous, 403 USER role, OK for ADMIN; open mode passes as owner)
 *   - the full wizard flow: connect -> account -> configure -> provision ->
 *     deploy -> publish -> verify -> first admin, all against the mock API
 *   - idempotent retries (provision twice -> resources reused, not recreated)
 *   - recovery: bad token / unknown step / expired wizard -> 400 with hint
 *   - non-destructive redeploy: second deploy keeps the custom limit vars
 *   - TOKEN HYGIENE: the API token never appears in any response body of the
 *     whole run, nor in any URL the panel requested
 *
 * Usage: node scripts/test/deploy-center-api-test.mjs
 */
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, readdirSync, existsSync } from 'node:fs'
import { join, resolve, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '../..')
const PORT = 3220
const BASE = `http://127.0.0.1:${PORT}`
const MOCK_PORT = 9401
const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}`
const TOKEN = 'mock-token-ok'

let passed = 0
let failed = 0
const failures = []
const responseBodies = [] // for the token-hygiene scan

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
  responseBodies.push(JSON.stringify(body))
  return { status: res.status, body }
}

async function waitForServer(base, seconds = 180) {
  const deadline = Date.now() + seconds * 1000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(3000) })
      if (res.ok) return true
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}

async function main() {
  // throwaway workspace under the PROJECT's tmp/ dir: Next joins an absolute
  // NEXT_DIST_DIR onto the project root, so an OS-tmpdir workspace would
  // leave its .next tree behind in project tmp/ (observed leak). The sweep
  // also removes workspaces of interrupted earlier runs.
  try {
    for (const name of readdirSync(join(ROOT, 'tmp'))) {
      if (/^panel-(deploy|auth|e2e)-test-/.test(name)) {
        rmSync(join(ROOT, 'tmp', name), { recursive: true, force: true })
      }
    }
  } catch {
    /* best effort */
  }
  const tmp = mkdtempSync(join(ROOT, 'tmp', 'panel-deploy-test-'))
  const dbUrl = `file:${tmp}/test.db`
  console.log(`Test workspace: ${tmp}`)

  execFileSync('bunx', ['prisma', 'db', 'push', '--accept-data-loss', '--skip-generate'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: dbUrl },
    stdio: 'pipe',
  })

  // refuse to run against a leaked server on our port
  const portBusy = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(1000) }).then(
    () => true,
    () => false,
  )
  if (portBusy) {
    console.error(`Something already answers on port ${PORT}. Kill it first (fuser -k ${PORT}/tcp).`)
    process.exit(1)
  }

  // ---- mock cloudflare api -------------------------------------------------
  const { server: mockServer, state: mock } = await import('./mock-cloudflare.mjs')
  await new Promise((r) => mockServer.listen(MOCK_PORT, r))
  console.log(`Mock Cloudflare API on :${MOCK_PORT}`)

  // ---- panel server ---------------------------------------------------------
  console.log(`Booting next dev on :${PORT} …`)
  const proc = spawn('node', ['node_modules/.bin/next', 'dev', '-p', String(PORT)], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      DATA_DIR: join(tmp, 'data'),
      // RELATIVE on purpose: Next joins distDir onto the project root
      NEXT_DIST_DIR: relative(ROOT, join(tmp, '.next')),
      // point the wizard engine at the mock for this test run
      CF_API_BASE: `${MOCK_BASE}/client/v4`,
      CF_PANEL_URL_OVERRIDE: MOCK_BASE,
      CF_VERIFY_ATTEMPTS: '3',
      CF_VERIFY_RETRY_MS: '200',
      CF_VERIFY_TIMEOUT_MS: '3000',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    // own process group: lets the finally block kill the WHOLE tree
    detached: true,
  })
  let serverErr = ''
  proc.stderr.on('data', (d) => {
    serverErr += String(d)
  })

  try {
    if (!(await waitForServer(BASE))) {
      console.error('Panel server did not become healthy in time.')
      console.error(serverErr.slice(-2000))
      process.exitCode = 1
      return
    }
    console.log('Panel server is up.\n')

    // ---- 1. open mode: anonymous counts as owner ---------------------------
    let anon = client()
    let res = await call(anon, '/api/deploy/cloudflare/session?wizard=none')
    ok('open mode: anonymous reaches the endpoint (404 unknown wizard, not 401)', res.status === 404)

    // ---- 2. create the admin (ends open mode) --------------------------------
    const admin = client()
    res = await call(admin, '/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username: 'boss', password: 'boss-password-1' }),
    })
    ok('setup creates the first administrator', res.status === 200 && res.body?.user?.role === 'ADMIN')

    res = await call(admin, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'boss', password: 'boss-password-1' }),
    })
    ok('admin login', res.status === 200)

    // anonymous is now locked out
    anon = client()
    res = await call(anon, '/api/deploy/cloudflare/session?wizard=none')
    ok('after setup: anonymous gets 401', res.status === 401)
    res = await call(anon, '/api/deploy/cloudflare/connect', {
      method: 'POST',
      body: JSON.stringify({ token: TOKEN }),
    })
    ok('after setup: anonymous connect gets 401', res.status === 401)

    // ---- 3. connect (bad token first) ---------------------------------------
    res = await call(admin, '/api/deploy/cloudflare/connect', {
      method: 'POST',
      body: JSON.stringify({ token: 'mock-token-bad-value' }),
    })
    ok('connect with bad token -> 400 + recovery hint', res.status === 400 && !!res.body?.hint, JSON.stringify(res.body))

    // ---- 4. connect (good token) ---------------------------------------------
    res = await call(admin, '/api/deploy/cloudflare/connect', {
      method: 'POST',
      body: JSON.stringify({ token: TOKEN }),
    })
    ok('connect succeeds', res.status === 200 && res.body?.state?.connected === true)
    const wizardId = res.body?.state?.wizardId
    ok('connect returns the account list', res.body?.state?.accounts?.[0]?.id === 'acct123')

    // ---- 5. select account -> permission probes ------------------------------
    res = await call(admin, '/api/deploy/cloudflare/account', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, accountId: 'acct123' }),
    })
    const perms = res.body?.state?.permissions ?? []
    ok(
      'account step probes all four permissions',
      res.status === 200 && perms.length === 4 && res.body?.state?.permissionsOk === true,
      JSON.stringify(perms),
    )

    // ---- 6. configure (custom cron) -------------------------------------------
    res = await call(admin, '/api/deploy/cloudflare/configure', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, cron: '*/15 * * * *' }),
    })
    ok('configure accepts a custom cron', res.status === 200 && res.body?.state?.config?.cron === '*/15 * * * *')
    res = await call(admin, '/api/deploy/cloudflare/configure', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, workerName: 'Bad_Name' }),
    })
    ok('configure rejects an invalid worker name', res.status === 400)

    // ---- 7. provision + idempotent retry --------------------------------------
    res = await call(admin, '/api/deploy/cloudflare/step', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, step: 'provision' }),
    })
    ok(
      'provision creates bucket + KV',
      res.status === 200 &&
        res.body?.state?.provisioned?.bucket?.status === 'created' &&
        res.body?.state?.provisioned?.kv?.status === 'created',
      JSON.stringify(res.body?.state?.provisioned),
    )
    res = await call(admin, '/api/deploy/cloudflare/step', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, step: 'provision' }),
    })
    ok(
      'provision retry reuses existing resources',
      res.status === 200 &&
        res.body?.state?.provisioned?.bucket?.status === 'reused' &&
        res.body?.state?.provisioned?.kv?.status === 'reused',
    )
    ok('no duplicate resources were created', mock.bucketCreates === 1 && mock.kvCreates === 1, `bucket=${mock.bucketCreates} kv=${mock.kvCreates}`)

    // ---- 8. deploy (upload + cron) ---------------------------------------------
    res = await call(admin, '/api/deploy/cloudflare/step', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, step: 'deploy' }),
    })
    ok('deploy uploads the worker', res.status === 200 && !!res.body?.state?.deployed)
    const meta = mock.workerUpload?.metadata
    ok(
      'upload carries the R2 + KV bindings and the custom cron',
      meta?.bindings?.some((b) => b.type === 'r2_bucket' && b.bucket_name === 'utility-panel-storage') &&
        meta?.bindings?.some((b) => b.type === 'kv_namespace' && b.name === 'PANEL_KV') &&
        mock.schedules?.[0]?.cron === '*/15 * * * *',
      JSON.stringify({ bindings: meta?.bindings?.map((b) => b.type), schedules: mock.schedules }),
    )
    ok('obsolete secrets were removed on deploy', (mock.deletedSecrets ?? []).length >= 1)

    // ---- 9. publish ------------------------------------------------------------
    res = await call(admin, '/api/deploy/cloudflare/step', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, step: 'publish' }),
    })
    ok(
      'publish enables workers.dev and returns the URL',
      res.status === 200 && res.body?.state?.published?.url === MOCK_BASE,
      JSON.stringify(res.body?.state?.published),
    )

    // ---- 10. verify (real checks against the mock panel) ------------------------
    res = await call(admin, '/api/deploy/cloudflare/step', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, step: 'verify' }),
    })
    ok(
      'verify performs real health + capabilities checks',
      res.status === 200 &&
        res.body?.state?.verified?.health === true &&
        res.body?.state?.verified?.edition === 'cloudflare' &&
        res.body?.state?.verified?.capabilities?.edition === 'cloudflare',
      JSON.stringify(res.body?.state?.verified),
    )
    ok('verify without credentials skips the login check', res.body?.state?.verified?.loginCheck === null)

    // ---- 11. first admin on the deployed panel ----------------------------------
    res = await call(admin, '/api/deploy/cloudflare/admin', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, username: 'cloud-boss', password: 'cloud-password-1' }),
    })
    ok(
      'admin step creates the account + proves the login roundtrip',
      res.status === 200 &&
        res.body?.state?.adminCreated?.username === 'cloud-boss' &&
        res.body?.state?.adminCreated?.loginCheck === true,
      JSON.stringify(res.body),
    )

    // ---- 12. verify WITH credentials: full login roundtrip ------------------------
    res = await call(admin, '/api/deploy/cloudflare/step', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, step: 'verify', username: 'cloud-boss', password: 'cloud-password-1' }),
    })
    ok('verify with credentials proves the login roundtrip', res.status === 200 && res.body?.state?.verified?.loginCheck === true)

    // ---- 13. admin step again: 409 handled -----------------------------------------
    res = await call(admin, '/api/deploy/cloudflare/admin', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, username: 'cloud-boss', password: 'cloud-password-1' }),
    })
    ok('admin step on a completed setup is handled (already exists)', res.status === 200 && res.body?.state?.adminCreated?.loginCheck === true)

    // ---- 14. non-destructive redeploy ----------------------------------------------
    // change the mock's live settings: a customized limit + a real secret
    mock.workerSettings = {
      bindings: [
        { type: 'plain_text', name: 'MAX_DOWNLOAD_BYTES', text: '5242880' },
        { type: 'secret_text', name: 'SPOTIFY_CLIENT_ID' },
        { type: 'secret_text', name: 'PANEL_PASSWORD' },
      ],
    }
    res = await call(admin, '/api/deploy/cloudflare/step', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, step: 'deploy' }),
    })
    const redeployed = res.body?.state?.deployed
    ok('redeploy succeeds', res.status === 200 && !!redeployed)
    ok(
      'redeploy preserves the customized limit var',
      redeployed?.vars?.MAX_DOWNLOAD_BYTES === '5242880',
      JSON.stringify(redeployed?.vars),
    )
    ok(
      'redeploy lists real secrets as preserved and never deletes them',
      redeployed?.preservedSecrets?.includes('SPOTIFY_CLIENT_ID') &&
        !mock.deletedSecrets.includes('SPOTIFY_CLIENT_ID'),
      JSON.stringify(redeployed?.preservedSecrets),
    )

    // ---- 15. reconnect scenario: resources exist -> reused --------------------------
    res = await call(admin, '/api/deploy/cloudflare/connect', {
      method: 'POST',
      body: JSON.stringify({ token: TOKEN }),
    })
    const wizard2 = res.body?.state?.wizardId
    await call(admin, '/api/deploy/cloudflare/account', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizard2, accountId: 'acct123' }),
    })
    res = await call(admin, '/api/deploy/cloudflare/step', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizard2, step: 'provision' }),
    })
    ok(
      'a fresh wizard reuses the existing bucket + KV',
      res.status === 200 &&
        res.body?.state?.provisioned?.bucket?.status === 'reused' &&
        res.body?.state?.provisioned?.kv?.status === 'reused',
    )
    ok('still no duplicate resources', mock.bucketCreates === 1 && mock.kvCreates === 1)

    // ---- 16. USER role is rejected ---------------------------------------------------
    res = await call(admin, '/api/users', {
      method: 'POST',
      body: JSON.stringify({ username: 'helper', password: 'helper-password-1' }),
    })
    ok('admin creates a USER account', res.status === 200 || res.status === 201)
    const user = client()
    res = await call(user, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'helper', password: 'helper-password-1' }),
    })
    ok('user login', res.status === 200)
    res = await call(user, '/api/deploy/cloudflare/session?wizard=' + wizardId)
    ok('USER role cannot access the deployment center (403)', res.status === 403)
    res = await call(user, '/api/deploy/cloudflare/connect', {
      method: 'POST',
      body: JSON.stringify({ token: TOKEN }),
    })
    ok('USER role cannot start a deployment (403)', res.status === 403)

    // ---- 17. unknown step + expired wizard ------------------------------------------
    res = await call(admin, '/api/deploy/cloudflare/step', {
      method: 'POST',
      body: JSON.stringify({ wizard: wizardId, step: 'explode' }),
    })
    ok('unknown step -> 400', res.status === 400)
    res = await call(admin, '/api/deploy/cloudflare/step', {
      method: 'POST',
      body: JSON.stringify({ wizard: 'deadbeefdeadbeefdeadbeefdeadbeef', step: 'provision' }),
    })
    ok('expired wizard -> 400 with a recovery hint', res.status === 400 && !!res.body?.hint)

    // ---- 18. disconnect wipes the token ------------------------------------------------
    res = await call(admin, `/api/deploy/cloudflare/session?wizard=${wizard2}`, { method: 'DELETE' })
    ok('disconnect succeeds', res.status === 200)
    res = await call(admin, `/api/deploy/cloudflare/session?wizard=${wizard2}`)
    ok('disconnected wizard is gone', res.status === 404)

    // ---- 19. token hygiene ------------------------------------------------------------
    const leaked = responseBodies.filter((b) => b.includes(TOKEN)).length
    ok('the API token never appears in any response body', leaked === 0, `${leaked} leak(s)`)
    const urlLeaks = mock.requests.filter((r) => r.includes(TOKEN)).length
    ok('the API token never appears in any requested URL', urlLeaks === 0, `${urlLeaks} leak(s)`)

    // ---- summary -----------------------------------------------------------------------
  } finally {
    // kill the whole process GROUP (next dev spawns children that would
    // otherwise survive and keep writing into the workspace)
    try {
      process.kill(-proc.pid, 'SIGTERM')
    } catch {
      /* already gone */
    }
    mockServer.close()
    // wait until the port is actually released, then remove the workspace
    for (let i = 0; i < 30; i++) {
      const up = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(500) })
        .then(() => true, () => false)
      if (!up) break
      await new Promise((r) => setTimeout(r, 500))
    }
    try {
      process.kill(-proc.pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
    // the dying dev server keeps writing final chunks for a moment - remove
    // and re-check until the workspace STAYS gone (or we give up; the next
    // run's janitor sweep would clean it anyway)
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* busy - retry */
      }
      await new Promise((r) => setTimeout(r, 1000))
      if (!existsSync(tmp)) break
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failures.length > 0) {
    console.log('\nFailures:')
    failures.forEach((f) => console.log('  - ' + f))
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error('Test harness error:', err)
  process.exit(1)
})
