/**
 * Unit tests for the Cloudflare deployment wizard engine
 * (src/lib/cloudflare-deploy.ts) against an in-process mock of the Cloudflare
 * API plus the deployed panel endpoints.
 *
 * Covers: token hygiene (never in state/logs), error recovery hints,
 * idempotent provisioning on retries, non-destructive redeploy (vars/secrets
 * preserved), workers.dev publishing, real verification (health/caps/login)
 * and the first-admin flow.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '../..')

// Point the engine at the in-process mock BEFORE importing it (the API base
// is read at module load), and keep verification fast.
process.env.CF_API_BASE = 'http://cfmock.test/client/v4'
process.env.CF_PANEL_URL_OVERRIDE = 'http://cfmock.test'
process.env.CF_VERIFY_ATTEMPTS = '3'
process.env.CF_VERIFY_RETRY_MS = '10'
process.env.CF_VERIFY_TIMEOUT_MS = '2000'

const TOKEN = 'unit-test-token-abcdefghijklmnop'

// ---------------------------------------------------------------- mock cf -----
type MockState = {
  buckets: string[]
  bucketCreates: number
  kvNamespaces: Array<{ id: string; title: string }>
  kvCreates: number
  scriptSettings: any | null
  uploads: any[]
  schedules: string[]
  deletedSecrets: string[]
  existingSecrets: string[]
  panelUsers: Array<{ username: string; password: string }>
  subdomainEnabled: boolean
  requests: string[]
  /** inject a one-shot failure into a path substring */
  failNext: string | null
  /** inject a persistent failure into a path substring */
  failAlways: string | null
  /** one-shot 429 rate limit into a path substring (with Retry-After: 1) */
  rateLimitNext: string | null
  /** KV list hides the namespace until a create POST returns 409
   *  (simulates a retried POST that already succeeded server-side) */
  kvRevealAfter409: boolean
}

function freshMock(): MockState {
  return {
    buckets: [],
    bucketCreates: 0,
    kvNamespaces: [],
    kvCreates: 0,
    scriptSettings: null,
    uploads: [],
    schedules: [],
    deletedSecrets: [],
    existingSecrets: [],
    panelUsers: [],
    subdomainEnabled: false,
    requests: [],
    failNext: null,
    failAlways: null,
    rateLimitNext: null,
    kvRevealAfter409: false,
  }
}

let mock = freshMock()

function jsonRes(body: any, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}
const success = (result: any) => jsonRes({ success: true, errors: [], messages: [], result })
const cfError = (code: number, message: string, status = 400) =>
  jsonRes({ success: false, errors: [{ code, message }], result: null }, status)

async function mockFetch(input: any, init?: any): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.url)
  const method = (init?.method ?? 'GET').toUpperCase()
  const path = url.pathname
  mock.requests.push(method + ' ' + path)

  // failure injection (one-shot and persistent) for recovery testing
  if (mock.failNext && path.includes(mock.failNext)) {
    const target = mock.failNext
    mock.failNext = null
    return cfError(10042, 'injected failure for recovery test')
  }
  if (mock.failAlways && path.includes(mock.failAlways)) {
    return cfError(10042, 'persistent failure for recovery test')
  }
  // one-shot 429 rate limit (with Retry-After: 1)
  if (mock.rateLimitNext && path.includes(mock.rateLimitNext)) {
    const target = mock.rateLimitNext
    mock.rateLimitNext = null
    return jsonRes({ success: false, errors: [{ code: 971, message: 'rate limited' }] }, 429, {
      'retry-after': '1',
    })
  }

  const bodyText = typeof init?.body === 'string' ? init.body : null
  const body = bodyText ? JSON.parse(bodyText) : {}

  // ---- deployed panel endpoints (verification + admin step) ----
  if (path === '/api/health') {
    return jsonRes({ ok: true, service: 'utility-panel', edition: 'cloudflare' })
  }
  if (path === '/api/capabilities') {
    return jsonRes({ edition: 'cloudflare', version: '1.2.0', features: {} })
  }
  if (path === '/api/auth/setup' && method === 'POST') {
    if (mock.panelUsers.length > 0) return jsonRes({ error: 'already set up' }, 409)
    mock.panelUsers.push({ username: body.username, password: body.password })
    return jsonRes({ ok: true, user: { id: 'u1', username: body.username, role: 'ADMIN' } }, 200, {
      'set-cookie': 'panel_session=setup-cookie-xyz; Path=/; HttpOnly; SameSite=Lax',
    })
  }
  if (path === '/api/auth/login' && method === 'POST') {
    const user = mock.panelUsers.find(
      (u) => u.username === body.username && u.password === body.password,
    )
    if (!user) return jsonRes({ error: 'Invalid username or password.' }, 401)
    return jsonRes({ ok: true, user: { id: 'u1', username: user.username, role: 'ADMIN' } }, 200, {
      'set-cookie': 'panel_session=login-cookie-xyz; Path=/; HttpOnly; SameSite=Lax',
    })
  }
  if (path === '/api/auth/session') {
    const cookie = String(init?.headers?.cookie ?? '')
    if (cookie.includes('panel_session=') && cookie.includes('cookie-xyz')) {
      return jsonRes({ authenticated: true, user: { id: 'u1', username: 'boss', role: 'ADMIN' } })
    }
    return jsonRes({ authenticated: false })
  }

  // ---- cloudflare api ----
  if (!path.startsWith('/client/v4')) return cfError(7000, 'no route ' + path, 404)
  const auth = String(init?.headers?.authorization ?? '')
  if (!auth.includes(TOKEN)) return cfError(1000, 'Invalid API token', 401)

  if (path === '/client/v4/user/tokens/verify') return success({ id: 't1', status: 'active', expires_on: '2027-01-01' })
  if (path === '/client/v4/accounts') return success([{ id: 'acct1', name: 'Test Account' }])

  if (path === '/client/v4/accounts/acct1/workers/scripts' && method === 'GET') return success([])
  if (path === '/client/v4/accounts/acct1/workers/subdomain') {
    return success({ subdomain: 'testsub' })
  }
  if (path === '/client/v4/accounts/acct1/workers/scripts/utility-panel/subdomain' && method === 'POST') {
    mock.subdomainEnabled = true
    return success({ enabled: true })
  }
  if (path === '/client/v4/accounts/acct1/r2/buckets' && method === 'GET') {
    return success(mock.buckets.map((name) => ({ name })))
  }
  if (path === '/client/v4/accounts/acct1/r2/buckets' && method === 'POST') {
    mock.bucketCreates++
    if (mock.buckets.includes(body.name)) return cfError(10004, 'bucket exists', 409)
    mock.buckets.push(body.name)
    return jsonRes({ success: true, errors: [], result: { name: body.name } }, 201)
  }
  if (path === '/client/v4/accounts/acct1/storage/kv/namespaces' && method === 'GET') {
    if (mock.kvRevealAfter409 && mock.kvCreates === 0) return success([])
    return success(mock.kvNamespaces)
  }
  if (path === '/client/v4/accounts/acct1/storage/kv/namespaces' && method === 'POST') {
    mock.kvCreates++
    if (mock.kvRevealAfter409 && mock.kvCreates === 1) {
      // simulate a retried POST that already succeeded: create "fails" with 409
      // and the (pre-existing) namespace appears in the list afterwards
      mock.kvNamespaces.push({ id: 'kv-preexisting-1', title: body.title })
      return cfError(10004, 'namespace already exists', 409)
    }
    if (mock.kvNamespaces.some((ns) => ns.title === body.title)) {
      return cfError(10004, 'namespace exists', 409)
    }
    const ns = { id: 'kv-id-' + mock.kvCreates, title: body.title }
    mock.kvNamespaces.push(ns)
    return success(ns)
  }
  if (path === '/client/v4/accounts/acct1/workers/scripts/utility-panel/settings' && method === 'GET') {
    return success(mock.scriptSettings)
  }
  if (path === '/client/v4/accounts/acct1/workers/scripts/utility-panel' && method === 'PUT') {
    // parse the multipart upload properly via the Fetch API
    const req = new Request('http://cfmock.test' + path, { method: 'PUT', ...init })
    const form = await req.formData()
    const metadata = JSON.parse(await (form.get('metadata') as any).text())
    const moduleText = await (form.get('worker.js') as any).text()
    if (!metadata.main_module || !moduleText.includes('export default')) {
      return cfError(10021, 'bad upload payload')
    }
    mock.uploads.push({ metadata, module: moduleText })
    return success({ id: 'script-' + (mock.uploads.length + 1) })
  }
  if (path.endsWith('/schedules') && method === 'PUT') {
    mock.schedules = body[0]?.cron
    return success(body)
  }
  if (path === '/client/v4/accounts/acct1/workers/scripts/utility-panel/secrets' && method === 'PUT') {
    mock.existingSecrets.push(body.name)
    return success({ name: body.name })
  }
  const secretDelete = path.match(/\/workers\/scripts\/utility-panel\/secrets\/([^/]+)$/)
  if (secretDelete && method === 'DELETE') {
    mock.deletedSecrets.push(secretDelete[1])
    return jsonRes({ success: true, errors: [], messages: [], result: null })
  }
  return cfError(7000, 'no route ' + path, 404)
}

const realFetch = globalThis.fetch
async function withMock(fn: () => Promise<any>): Promise<any> {
  ;(globalThis as any).fetch = mockFetch
  try {
    return await fn()
  } finally {
    ;(globalThis as any).fetch = realFetch
  }
}

const lib = async () => {
  const mod: any = await import(resolve(ROOT, 'src/lib/cloudflare-deploy.ts'))
  return mod
}

async function freshWizard(): Promise<{ m: any; wizardId: string; state: any }> {
  const m = await lib()
  mock = freshMock()
  const state: any = await withMock(() => m.connectWizard(TOKEN))
  const withAccount: any = await withMock(() => m.selectAccount(state.wizardId, 'acct1'))
  return { m, wizardId: state.wizardId, state: withAccount }
}

// ------------------------------------------------------------- helpers ---------
test('cloudflare-deploy: redactToken and maskToken', async () => {
  const { redactToken, maskToken } = await lib()
  const token = 'super-secret-token-value-123'
  assert.equal(redactToken(`failed with ${token} inside`, token), 'failed with [redacted] inside')
  assert.equal(redactToken('no token here', token), 'no token here')
  assert.equal(redactToken(undefined, token), '')
  const masked = maskToken(token)
  assert.ok(!masked.includes(token), 'mask must not contain the token')
  assert.ok(masked.startsWith('supe') && masked.includes('…'), 'mask shows head + ellipsis')
})

test('cloudflare-deploy: parseCfErrors and computeFinalUrl', async () => {
  const { parseCfErrors, computeFinalUrl } = await lib()
  assert.equal(
    parseCfErrors({ errors: [{ code: 1000, message: 'Invalid token' }] }),
    '1000: Invalid token',
  )
  assert.equal(parseCfErrors(null), 'no error message returned')
  assert.equal(
    computeFinalUrl('utility-panel', 'mysub'),
    'https://utility-panel.mysub.workers.dev',
  )
})

test('cloudflare-deploy: sessionCookieValue extracts panel_session', async () => {
  const { sessionCookieValue } = await lib()
  assert.equal(
    sessionCookieValue({ cookies: ['panel_session=abc123; Path=/; HttpOnly'] }),
    'abc123',
  )
  assert.equal(sessionCookieValue({ cookies: ['other=1; Path=/', 'panel_session=xyz; Secure'] }), 'xyz')
  assert.equal(sessionCookieValue({ cookies: [] }), '')
})

test('cloudflare-deploy: buildUploadMetadata defaults and var preservation', async () => {
  const { buildUploadMetadata } = await lib()
  const fresh = buildUploadMetadata({ bucketName: 'b', kvId: 'k', compatibilityDate: '2025-09-01' })
  const vars = Object.fromEntries(
    fresh.bindings.filter((b: any) => b.type === 'plain_text').map((b: any) => [b.name, b.text]),
  )
  assert.deepEqual(vars, {
    MAX_DOWNLOAD_BYTES: '1073741824',
    DL_TTL_MINUTES: '60',
    MUSIC_TTL_MINUTES: '60',
  })
  const updated = buildUploadMetadata({
    bucketName: 'b',
    kvId: 'k',
    existingVars: { MAX_DOWNLOAD_BYTES: '5242880', UNRELATED: 'kept-out' },
    compatibilityDate: '2025-09-01',
  })
  const updatedVars = Object.fromEntries(
    updated.bindings.filter((b: any) => b.type === 'plain_text').map((b: any) => [b.name, b.text]),
  )
  assert.equal(updatedVars.MAX_DOWNLOAD_BYTES, '5242880', 'custom limit preserved on redeploy')
  assert.ok(!('UNRELATED' in updatedVars), 'foreign vars are not copied')
})

// --------------------------------------------------------------- connect -------
test('cloudflare-deploy: connect returns accounts and never the token', async () => {
  const { m, state } = await freshWizard()
  assert.ok(state.connected)
  assert.equal(state.accounts.length, 1)
  assert.equal(state.accounts[0].id, 'acct1')
  const serialized = JSON.stringify(m.wizardState(state.wizardId))
  assert.ok(!serialized.includes(TOKEN), 'wizard state must never contain the token')
  assert.ok(state.tokenMasked && !state.tokenMasked.includes(TOKEN))
  assert.ok(state.permissionsOk, 'mock token has all permissions')
  assert.deepEqual(
    state.permissions.map((p: any) => p.name),
    ['Workers Scripts', 'Workers KV Storage', 'Workers R2 Storage', 'workers.dev route'],
  )
  assert.deepEqual(
    state.permissions.map((p: any) => p.permission),
    ['Workers Scripts: Edit', 'Workers KV Storage: Edit', 'Workers R2 Storage: Edit', 'Workers Scripts: Edit'],
  )
})

test('cloudflare-deploy: connect with a bad token fails with a recovery hint and keeps nothing', async () => {
  const m = await lib()
  mock = freshMock()
  await assert.rejects(
    withMock(() => m.connectWizard('definitely-broken-token-xyz')),
    (err: any) => {
      assert.equal(err.step, 'connect')
      assert.ok(err.message.includes('Token verification failed'))
      assert.ok(err.hint.includes('Connect Cloudflare'), 'hint points back at the one-click flow')
      return true
    },
  )
  // expired/disconnected wizard -> state gone
  assert.equal(m.wizardState('no-such-id'), null)
})

test('cloudflare-deploy: connect with too-short input is refused before any API call', async () => {
  const m = await lib()
  mock = freshMock()
  await assert.rejects(withMock(() => m.connectWizard('short')), /too short|No API token/)
  assert.equal(mock.requests.length, 0, 'no API call happens without a plausible token')
})

// ------------------------------------------------------------- provision -------
test('cloudflare-deploy: provision creates bucket + KV once, then reuses them on retry', async () => {
  const { m, wizardId } = await freshWizard()
  const first = await withMock(() => m.provisionStep(wizardId))
  assert.equal(first.provisioned.bucket.status, 'created')
  assert.equal(first.provisioned.kv.status, 'created')
  assert.equal(mock.bucketCreates, 1)
  assert.equal(mock.kvCreates, 1)

  // retry the same step: everything exists -> reused, nothing created again
  const second = await withMock(() => m.provisionStep(wizardId))
  assert.equal(second.provisioned.bucket.status, 'reused')
  assert.equal(second.provisioned.kv.status, 'reused')
  assert.equal(mock.bucketCreates, 1, 'no duplicate bucket on retry')
  assert.equal(mock.kvCreates, 1, 'no duplicate KV namespace on retry')
})

test('cloudflare-deploy: retry after a mid-step failure does not recreate existing resources', async () => {
  const { m, wizardId } = await freshWizard()
  // inject a failure into the KV creation while the bucket succeeds
  mock.failNext = '/storage/kv/namespaces'
  await assert.rejects(withMock(() => m.provisionStep(wizardId)))
  assert.equal(mock.bucketCreates, 1, 'bucket was created before the KV failure')

  const state = m.wizardState(wizardId)
  assert.equal(state.error.step, 'provision')
  assert.ok(state.error.hint.length > 10, 'recovery hint present for failed provision')

  // retry: bucket already exists -> reused; KV gets created exactly once
  const retried = await withMock(() => m.provisionStep(wizardId))
  assert.equal(retried.provisioned.bucket.status, 'reused')
  assert.equal(retried.provisioned.kv.status, 'created')
  assert.equal(mock.bucketCreates, 1)
  assert.equal(mock.kvCreates, 1)
  assert.equal(retried.error, null, 'error is cleared after a successful retry')
})

// ---------------------------------------------------------------- deploy -------
test('cloudflare-deploy: deploy uploads the worker with correct bindings + cron, idempotently', async () => {
  const { m, wizardId } = await freshWizard()
  await withMock(() => m.provisionStep(wizardId))
  const deployed = await withMock(() => m.deployStep(wizardId))
  assert.equal(mock.uploads.length, 1)
  const meta = mock.uploads[0].metadata
  assert.equal(meta.main_module, 'worker.js')
  assert.deepEqual(
    meta.bindings.filter((b: any) => b.type !== 'plain_text'),
    [
      { type: 'r2_bucket', name: 'PANEL_R2', bucket_name: 'utility-panel-storage' },
      { type: 'kv_namespace', name: 'PANEL_KV', namespace_id: 'kv-id-1' },
    ],
  )
  assert.ok(mock.uploads[0].module.includes('export default'), 'real worker source uploaded')
  assert.ok(deployed.deployed.moduleBytes > 70_000, 'uploaded the actual worker.js (78 KB)')
  assert.equal(mock.schedules, '*/10 * * * *', 'cron trigger set')

  // re-run deploy (update path): another PUT, still one worker name
  await withMock(() => m.deployStep(wizardId))
  assert.equal(mock.uploads.length, 2)
})

test('cloudflare-deploy: redeploy preserves customized vars and removes obsolete secrets only', async () => {
  const { m, wizardId } = await freshWizard()
  await withMock(() => m.provisionStep(wizardId))
  // simulate an older deployment with custom limits + real secrets + obsolete ones
  mock.scriptSettings = {
    bindings: [
      { type: 'plain_text', name: 'MAX_DOWNLOAD_BYTES', text: '5242880' },
      { type: 'secret_text', name: 'SPOTIFY_CLIENT_ID' },
      { type: 'secret_text', name: 'PANEL_PASSWORD' },
    ],
  }
  const deployed = await withMock(() => m.deployStep(wizardId))
  const vars = Object.fromEntries(
    mock.uploads[0].metadata.bindings
      .filter((b: any) => b.type === 'plain_text')
      .map((b: any) => [b.name, b.text]),
  )
  assert.equal(vars.MAX_DOWNLOAD_BYTES, '5242880', 'custom limit preserved on update')
  assert.equal(vars.DL_TTL_MINUTES, '60', 'unspecified limit keeps default')
  assert.deepEqual(
    mock.deletedSecrets,
    ['PANEL_PASSWORD', 'SESSION_SECRET'],
    'both obsolete secrets removed (both are unread since v1.1.0)',
  )
  assert.ok(deployed.deployed.preservedSecrets.includes('SPOTIFY_CLIENT_ID'), 'real secret listed as preserved')
  assert.ok(!mock.deletedSecrets.includes('SPOTIFY_CLIENT_ID'), 'real secret never deleted')
})

test('cloudflare-deploy: readWorkerSource finds the repo worker.js, with a precise hint when missing', async () => {
  const { readWorkerSource } = await lib()
  // from the repo root: finds the real file
  const found = readWorkerSource()
  assert.ok(found.source.includes('export default'), 'real worker source loaded')
  assert.ok(found.path.endsWith('worker.js'))

  // from a directory without cloudflare/: clear WizardError + recovery hint
  const previousCwd = process.cwd()
  const tmp = mkdtempSync(join(tmpdir(), 'cw-test-'))
  try {
    process.chdir(tmp)
    assert.throws(() => readWorkerSource(), (err: any) => {
      assert.ok(err.message.includes('cloudflare/worker.js'))
      assert.ok(err.hint.includes('PANEL_WORKER_SOURCE'), 'hint names the escape hatch')
      return true
    })
  } finally {
    process.chdir(previousCwd)
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('cloudflare-deploy: configureWizard validates names and resets downstream state', async () => {
  const { m, wizardId } = await freshWizard()
  await withMock(() => m.provisionStep(wizardId))
  const renamed = m.configureWizard(wizardId, { workerName: 'my-panel' })
  assert.equal(renamed.config.workerName, 'my-panel')
  assert.equal(renamed.config.bucketName, 'my-panel-storage')
  assert.equal(renamed.config.kvTitle, 'my-panel-kv')
  assert.equal(renamed.provisioned, null, 'renaming resets stale provisioning results')
  assert.equal(renamed.deployed, null)

  assert.throws(() => m.configureWizard(wizardId, { workerName: 'Bad_Name' }), /Worker name/)
  assert.throws(() => m.configureWizard(wizardId, { cron: 'hjkl' }), /Cron/)
})

// ---------------------------------------------------------------- publish ------
test('cloudflare-deploy: publish enables workers.dev and computes the final URL', async () => {
  const { m, wizardId } = await freshWizard()
  await withMock(() => m.provisionStep(wizardId))
  await withMock(() => m.deployStep(wizardId))
  const published = await withMock(() => m.publishStep(wizardId))
  assert.ok(mock.subdomainEnabled)
  assert.equal(published.published.url, 'http://cfmock.test', 'override honored (test env)')
  assert.equal(published.published.subdomain, 'testsub')
})

test('cloudflare-deploy: publish before deploy is refused with guidance', async () => {
  const { m, wizardId } = await freshWizard()
  await assert.rejects(withMock(() => m.publishStep(wizardId)), (err: any) => {
    assert.equal(err.step, 'publish')
    assert.ok(err.hint.length > 0)
    return true
  })
})

// ---------------------------------------------------------------- verify -------
test('cloudflare-deploy: verify performs real health/capabilities/login checks', async () => {
  const { m, wizardId } = await freshWizard()
  await withMock(() => m.provisionStep(wizardId))
  await withMock(() => m.deployStep(wizardId))
  await withMock(() => m.publishStep(wizardId))

  // no admin yet -> login check without creds skipped, health + caps verified
  const anonymous = await withMock(() => m.verifyStep(wizardId))
  assert.equal(anonymous.verified.health, true)
  assert.equal(anonymous.verified.edition, 'cloudflare')
  assert.equal(anonymous.verified.version, '1.2.0')
  assert.ok(anonymous.verified.capabilities)
  assert.equal(anonymous.verified.loginCheck, null, 'no creds -> skipped')

  // create the admin, then verify WITH creds -> full login roundtrip
  await withMock(() => m.adminStep(wizardId, { username: 'boss', password: 'boss-password-1' }))
  const verified = await withMock(() =>
    m.verifyStep(wizardId, { username: 'boss', password: 'boss-password-1' }),
  )
  assert.equal(verified.verified.loginCheck, true, 'real login roundtrip succeeded')
})

test('cloudflare-deploy: verify fails with retry guidance when the panel never boots', async () => {
  const { m, wizardId } = await freshWizard()
  await withMock(() => m.provisionStep(wizardId))
  await withMock(() => m.deployStep(wizardId))
  await withMock(() => m.publishStep(wizardId))

  // health endpoint fails persistently from here on
  mock.failAlways = '/api/health'
  await assert.rejects(
    withMock(() => m.verifyStep(wizardId)),
    (err: any) => {
      assert.equal(err.step, 'verify')
      assert.ok(err.hint.includes('retry') || err.hint.includes('Logs'))
      return true
    },
  )
})

// ---------------------------------------------------------- resilience -------
test('cloudflare-deploy: a 429 rate limit is retried once and then succeeds', async () => {
  const m = await lib()
  mock = freshMock()
  mock.rateLimitNext = '/user/tokens/verify'
  const state: any = await withMock(() => m.connectWizard(TOKEN))
  assert.ok(state.connected, 'connect succeeded despite the one-shot 429')
  assert.ok(
    state.log.some((l: any) => l.step === 'cloudflare-api' && l.message.includes('429')),
    'the back-off is visible in the activity log',
  )
})

test('cloudflare-deploy: verify reports retryAfterMs while booting, then succeeds on a later request', async () => {
  const { m, wizardId } = await freshWizard()
  await withMock(() => m.provisionStep(wizardId))
  await withMock(() => m.deployStep(wizardId))
  await withMock(() => m.publishStep(wizardId))

  // worker "not booted yet": health fails persistently for now
  mock.failAlways = '/api/health'
  await assert.rejects(
    withMock(() => m.verifyStep(wizardId)),
    (err: any) => {
      assert.equal(err.step, 'verify')
      assert.ok(err.retryAfterMs >= 1000, 'retryable error carries retryAfterMs for the UI')
      assert.ok(err.hint.includes('retries this step automatically'), 'hint explains the auto-retry')
      return true
    },
  )

  // worker "comes up": the retry of the SAME step now succeeds
  mock.failAlways = null
  const verified = await withMock(() => m.verifyStep(wizardId))
  assert.equal(verified.verified.health, true)
  assert.equal(verified.error, null, 'error cleared after the successful retry')
})

test('cloudflare-deploy: a KV create that returns 409 (already created) is reused, not failed', async () => {
  const m = await lib()
  mock = freshMock()
  mock.kvRevealAfter409 = true
  const state: any = await withMock(() => m.connectWizard(TOKEN))
  await withMock(() => m.selectAccount(state.wizardId, 'acct1'))
  const provisioned: any = await withMock(() => m.provisionStep(state.wizardId))
  assert.equal(provisioned.provisioned.kv.status, 'reused', '409 on create resolves to reuse')
  assert.ok(provisioned.provisioned.kv.id, 'namespace id resolved')
})

test('cloudflare-deploy: admin step creates the first admin, 409 is handled, login is proven', async () => {
  const { m, wizardId } = await freshWizard()
  await withMock(() => m.provisionStep(wizardId))
  await withMock(() => m.deployStep(wizardId))
  await withMock(() => m.publishStep(wizardId))

  const created = await withMock(() => m.adminStep(wizardId, { username: 'boss', password: 'boss-password-1' }))
  assert.equal(created.adminCreated.username, 'boss')
  assert.equal(created.adminCreated.loginCheck, true)

  // running it again -> setup already completed (409), still proves login works
  const again = await withMock(() => m.adminStep(wizardId, { username: 'boss', password: 'boss-password-1' }))
  assert.equal(again.adminCreated.loginCheck, true)
  assert.ok(again.log.some((l: any) => l.message.includes('already exists')))
})

test('cloudflare-deploy: admin step validates the password length', async () => {
  const { m, wizardId } = await freshWizard()
  await withMock(() => m.provisionStep(wizardId))
  await withMock(() => m.deployStep(wizardId))
  await withMock(() => m.publishStep(wizardId))
  await assert.rejects(
    withMock(() => m.adminStep(wizardId, { username: 'boss', password: 'short' })),
    /at least 8 characters/,
  )
})

// ----------------------------------------------------------- token hygiene -----
test('cloudflare-deploy: a token embedded in an error message is redacted everywhere', async () => {
  const m = await lib()
  mock = freshMock()
  // make the fetch itself throw an error whose message contains the token
  ;(globalThis as any).fetch = () => {
    throw new Error('network blew up near ' + TOKEN)
  }
  try {
    await m.connectWizard(TOKEN)
    assert.fail('should have thrown')
  } catch (err: any) {
    assert.ok(!String(err.message).includes(TOKEN), 'thrown message redacted')
  } finally {
    ;(globalThis as any).fetch = realFetch
  }
})

test('cloudflare-deploy: disconnect wipes the session; expired sessions are swept', async () => {
  const { m, wizardId } = await freshWizard()
  assert.ok(m.wizardState(wizardId))
  assert.equal(m.disconnectWizard(wizardId), true)
  assert.equal(m.wizardState(wizardId), null)
  assert.equal(m.disconnectWizard(wizardId), false)

  assert.equal(m.sweepWizards(), 0, 'no expired sessions among fresh ones')
})

test('cloudflare-deploy: expired wizard gives a helpful session error, resources stay reusable', async () => {
  const { m } = await freshWizard()
  await assert.rejects(
    withMock(() => m.selectAccount('deadbeef'.repeat(4), 'acct1')),
    (err: any) => {
      assert.ok(err.hint.includes('reused automatically'), 'explains nothing is lost')
      return true
    },
  )
})
