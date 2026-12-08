#!/usr/bin/env node
/**
 * Mock Cloudflare API for testing scripts/deploy-cloudflare.mjs AND the
 * in-panel Deployment Center wizard (src/lib/cloudflare-deploy.ts + routes).
 * Simulates: token verify, accounts, permission probes, R2 bucket create,
 * KV namespace create, module worker upload (validates multipart + bindings),
 * script settings (so redeploy can preserve vars), schedules, secrets,
 * subdomain, workers.dev, and the deployed panel endpoints (health,
 * capabilities, setup, login, session) for real-verification testing.
 *
 * Run: node scripts/test/mock-cloudflare.mjs
 * Then run the deploy script with:
 *   CF_API_TOKEN=mock-token-ok node scripts/deploy-cloudflare.mjs --no-spotify \
 *     --admin-user boss --admin-password boss-password-1 \
 *     PANEL_URL_OVERRIDE=http://localhost:9401
 * with API base pointed here (see scripts/test/run-deploy-test.mjs which wires it together).
 */
import { createServer } from 'node:http'

const PORT = 9401
const state = {
  buckets: [],
  bucketCreates: 0,
  kvNamespaces: [],
  kvCreates: 0,
  secrets: [],
  deletedSecrets: [],
  setupRequest: null,
  workerUpload: null,
  workerSettings: null,
  schedules: null,
  subdomainEnabled: false,
  requests: [],
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname
  state.requests.push(req.method + ' ' + path)
  const send = (code, body, extraHeaders = {}) => {
    res.writeHead(code, { 'content-type': 'application/json', ...extraHeaders })
    res.end(JSON.stringify(body))
  }
  const success = (result) => send(200, { success: true, errors: [], messages: [], result })
  const unauthorized = () => send(401, { success: false, errors: [{ code: 1000, message: 'Invalid API token' }] })

  const auth = req.headers.authorization
  if (path.startsWith('/client/v4')) {
    if (!auth || !auth.startsWith('Bearer mock-token-ok')) return unauthorized()
  }

  if (req.method === 'GET' && path === '/client/v4/user/tokens/verify') {
    // tokens starting with "mock-token-bad" simulate an invalid token
    if (auth === 'Bearer mock-token-bad') return unauthorized()
    return success({ id: 'tok123', status: 'active', expires_on: '2027-01-01' })
  }
  if (req.method === 'GET' && path === '/client/v4/accounts') {
    return success([{ id: 'acct123', name: 'Mock Account' }])
  }
  if (path === '/client/v4/accounts/acct123/workers/scripts' && req.method === 'GET') {
    return success([])
  }
  if (path === '/client/v4/accounts/acct123/storage/kv/namespaces') {
    if (req.method === 'GET') return success(state.kvNamespaces)
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const { title } = JSON.parse(body)
      state.kvCreates++
      if (state.kvNamespaces.some((ns) => ns.title === title)) {
        return send(409, { success: false, errors: [{ code: 10004, message: 'namespace exists' }] })
      }
      const ns = { id: 'kv-' + title, title }
      state.kvNamespaces.push(ns)
      success(ns)
    })
    return
  }
  if (path === '/client/v4/accounts/acct123/r2/buckets') {
    if (req.method === 'GET') return success(state.buckets.map((name) => ({ name })))
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const { name } = JSON.parse(body)
      state.bucketCreates++
      if (state.buckets.includes(name)) {
        return send(409, { success: false, errors: [{ code: 10004, message: 'bucket already exists' }] })
      }
      state.buckets.push(name)
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: true, errors: [], result: { name } }))
    })
    return
  }
  const bucketMatch = path.match(/^\/client\/v4\/accounts\/acct123\/r2\/buckets\/([^/]+)$/)
  if (bucketMatch && req.method === 'GET') {
    if (state.buckets.includes(bucketMatch[1])) return success({ name: bucketMatch[1] })
    return send(404, { success: false, errors: [{ code: 10004, message: 'not found' }] })
  }
  // script settings: what the wizard reads before redeploying (so it can
  // preserve customized vars). Fresh script -> 404-ish null result.
  const settingsMatch = path.match(/^\/client\/v4\/accounts\/acct123\/workers\/scripts\/([^/]+)\/settings$/)
  if (settingsMatch && req.method === 'GET') {
    if (!state.workerUpload) return send(404, { success: false, errors: [{ code: 404, message: 'not found' }] })
    return success(state.workerSettings)
  }
  const uploadMatch = path.match(/^\/client\/v4\/accounts\/acct123\/workers\/scripts\/([^/]+)$/)
  if (uploadMatch && req.method === 'PUT') {
    const contentType = req.headers['content-type'] ?? ''
    if (!contentType.includes('multipart/form-data')) {
      return send(400, { success: false, errors: [{ code: 10021, message: 'expected multipart' }] })
    }
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        const boundary = contentType.match(/boundary=(.+)$/)?.[1] ?? raw.split('\r\n')[0].slice(2)
        const parts = raw.split('--' + boundary)
        let metadata = null
        let moduleFound = false
        for (const part of parts) {
          if (part.includes('name="metadata"')) {
            const json = part.slice(part.indexOf('\r\n\r\n') + 4)
            metadata = JSON.parse(json.slice(0, json.lastIndexOf('}') + 1))
          }
          if (part.includes('name="worker.js"')) {
            moduleFound = part.includes('export default')
          }
        }
        state.workerUpload = { name: uploadMatch[1], metadata, moduleFound }
        // remember current bindings so a subsequent settings read returns them
        state.workerSettings = { bindings: metadata.bindings }
        if (!metadata?.main_module) {
          return send(400, { success: false, errors: [{ code: 10021, message: 'metadata.main_module missing' }] })
        }
        if (!moduleFound) {
          return send(400, { success: false, errors: [{ code: 10021, message: 'module content missing' }] })
        }
        return success({ id: 'script-1' })
      } catch (err) {
        return send(400, { success: false, errors: [{ code: 10021, message: 'bad multipart: ' + err.message }] })
      }
    })
    return
  }
  if (path.endsWith('/schedules') && req.method === 'PUT') {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      state.schedules = JSON.parse(body)
      success(state.schedules)
    })
    return
  }
  if (path.endsWith('/secrets') && req.method === 'PUT') {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const { name, text, type } = JSON.parse(body)
      state.secrets.push({ name, len: text?.length ?? 0, type })
      success({ name })
    })
    return
  }
  const secretDelete = path.match(/\/workers\/scripts\/[^/]+\/secrets\/([^/]+)$/)
  if (secretDelete && req.method === 'DELETE') {
    state.deletedSecrets.push(secretDelete[1])
    state.secrets = state.secrets.filter((s) => s.name !== secretDelete[1])
    return send(200, { success: true, errors: [], messages: [], result: null })
  }
  const subdomainEnable = path.match(/^\/client\/v4\/accounts\/acct123\/workers\/scripts\/([^/]+)\/subdomain$/)
  if (subdomainEnable && req.method === 'POST') {
    state.subdomainEnabled = true
    return success({ enabled: true })
  }
  // --- mock panel endpoints (the deploy script / wizard can be pointed here
  //     via PANEL_URL_OVERRIDE / CF_PANEL_URL_OVERRIDE to test health
  //     verification + admin creation + login roundtrip) ---
  if (path === '/api/health') {
    return send(200, { ok: true, service: 'utility-panel', edition: 'cloudflare' })
  }
  if (path === '/api/capabilities') {
    return send(200, {
      edition: 'cloudflare',
      version: '1.2.0',
      features: {
        downloader: { enabled: true, maxBytes: 1073741824, ttlMinutes: 60 },
        proxy: { enabled: true },
        music: { enabled: true, spotifyCredentials: false },
        video: { enabled: false },
        archiver: { enabled: false },
        inspector: { enabled: false },
      },
    })
  }
  if (path === '/api/auth/setup' && req.method === 'POST') {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const parsed = JSON.parse(body)
      if (state.setupRequest) {
        return send(409, { error: 'Setup is already completed.' })
      }
      state.setupRequest = {
        username: parsed.username,
        password: String(parsed.password ?? ''),
        passwordLen: String(parsed.password ?? '').length,
      }
      send(
        200,
        { ok: true, user: { id: 'u1', username: parsed.username, role: 'ADMIN' } },
        { 'set-cookie': 'panel_session=mock-panel-session; Path=/; HttpOnly; SameSite=Lax' },
      )
    })
    return
  }
  if (path === '/api/auth/login' && req.method === 'POST') {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const parsed = JSON.parse(body)
      if (
        state.setupRequest &&
        parsed.username === state.setupRequest.username &&
        String(parsed.password) === state.setupRequest.password
      ) {
        return send(
          200,
          { ok: true, user: { id: 'u1', username: parsed.username, role: 'ADMIN' } },
          { 'set-cookie': 'panel_session=mock-panel-session; Path=/; HttpOnly; SameSite=Lax' },
        )
      }
      send(401, { error: 'Invalid username or password.' })
    })
    return
  }
  if (path === '/api/auth/session') {
    const cookie = req.headers.cookie ?? ''
    if (cookie.includes('panel_session=mock-panel-session')) {
      return send(200, { authenticated: true, user: { id: 'u1', username: 'boss', role: 'ADMIN' } })
    }
    return send(200, { authenticated: false })
  }
  if (path === '/client/v4/accounts/acct123/workers/subdomain') {
    if (req.method === 'GET') return success({ subdomain: 'mocksub' })
    return success({ subdomain: 'mocksub' })
  }
  return send(404, { success: false, errors: [{ code: 7000, message: 'no route ' + path }] })
})

export { server, state }

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, () => {
    console.log(`[mock-cloudflare] listening on http://localhost:${PORT}`)
    console.log('[mock-cloudflare] valid token prefix: "mock-token-ok"')
  })
}
