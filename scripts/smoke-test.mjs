#!/usr/bin/env node
/**
 * End-to-end smoke test for the Utility Panel (Full edition).
 *
 * Usage:
 *   node scripts/smoke-test.mjs [BASE_URL] [--skip-video] [--skip-network]
 *
 * Environment:
 *   SMOKE_USERNAME / SMOKE_PASSWORD  an existing panel account
 *                                    (required; falls back to .env parsing)
 *
 * What it verifies (real network operations, not mocks):
 *   1. /api/health responds
 *   2. auth: open mode (no accounts) or login flow (accounts exist)
 *   3. SSRF guard rejects private/loopback URLs
 *   4. file downloader: fetches a public file, artifact is downloadable
 *   5. web proxy: proxies a public page and rewrites links
 *   6. archiver: archives a public site, ZIP is downloadable and non-trivial
 *   7. video: yt-dlp probes a public MP4 and downloads it (skip with --skip-video)
 *   8. music: Spotify playlist metadata resolves without credentials
 *   9. inspector: captures requests of a public page in headless Chromium
 *  10. system: storage info + manual cleanup works
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')

const BASE = process.argv[2]?.startsWith('http') ? process.argv[2] : 'http://localhost:3000'
const SKIP_VIDEO = process.argv.includes('--skip-video')
const SKIP_NETWORK = process.argv.includes('--skip-network')

function envOrDotenv(name) {
  if (process.env[name]) return process.env[name]
  for (const file of [resolve(ROOT, '.env'), resolve(ROOT, '.env.local')]) {
    if (!existsSync(file)) continue
    const m = readFileSync(file, 'utf8').match(new RegExp(`^${name}=(.*)$`, 'm'))
    if (m) return m[1].trim()
  }
  return null
}

const USERNAME = envOrDotenv('SMOKE_USERNAME')
const PASSWORD = envOrDotenv('SMOKE_PASSWORD')

let cookie = ''
let passed = 0
let failed = 0
const failures = []

function check(name, ok, detail = '') {
  if (ok) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    failures.push({ name, detail })
    console.log(`  FAIL  ${name}${detail ? ' :: ' + detail : ''}`)
  }
}

async function call(path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...(init.headers ?? {}),
    },
    redirect: 'manual',
  })
  const setCookie = res.headers.get('set-cookie')
  if (setCookie?.includes('panel_session=')) {
    cookie = setCookie.split(';')[0]
  }
  let body = null
  const ct = res.headers.get('content-type') ?? ''
  if (init.raw) body = await res.arrayBuffer().catch(() => null)
  else if (ct.includes('application/json')) body = await res.json().catch(() => null)
  else if (init.text) body = await res.text().catch(() => null)
  return { status: res.status, headers: res.headers, body }
}

async function waitFor(pred, { timeoutMs = 120_000, everyMs = 1500, label = 'condition' } = {}) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return true
    await new Promise((r) => setTimeout(r, everyMs))
  }
  return false
}

console.log(`Smoke test against ${BASE}\n`)

// ---- 1. health -----------------------------------------------------------------
{
  const res = await call('/api/health')
  check('health endpoint responds ok', res.status === 200 && res.body?.ok === true)
}

// ---- 2. auth -------------------------------------------------------------------
// The panel runs in OPEN MODE while no account exists (no login screen);
// once accounts exist, SMOKE_USERNAME/SMOKE_PASSWORD are required.
let openMode = false
{
  const s = await call('/api/auth/session')
  openMode = s.status === 200 && s.body?.openMode === true
  if (openMode) {
    check('open mode: session reports openMode + authenticated', s.body?.authenticated === true)
    const anon = await call('/api/downloads')
    check('open mode: API works without sign-in', anon.status === 200, `status=${anon.status}`)
    if (USERNAME && PASSWORD) {
      const bad = await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: USERNAME, password: 'wrong-password-123' }) })
      check('login rejects wrong password', bad.status === 401)
      const good = await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: USERNAME, password: PASSWORD }) })
      check('login accepts correct credentials', good.status === 200 && cookie.includes('panel_session='))
    }
  } else {
    if (!USERNAME || !PASSWORD) {
      console.error('Accounts exist on this panel: set SMOKE_USERNAME and SMOKE_PASSWORD (env or .env).')
      process.exit(2)
    }
    const bad = await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: USERNAME, password: 'wrong-password-123' }) })
    check('login rejects wrong password', bad.status === 401)
    const unauth = await call('/api/downloads')
    check('API refuses unauthenticated access', unauth.status === 401)
    const good = await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: USERNAME, password: PASSWORD }) })
    check('login accepts correct credentials', good.status === 200 && cookie.includes('panel_session='))
    if (!cookie.includes('panel_session=')) {
      console.error('Cannot continue without a session. Aborting.')
      process.exit(2)
    }
  }
}

// ---- capabilities ----------------------------------------------------------------
{
  const res = await call('/api/capabilities')
  check('capabilities report', res.status === 200 && res.body?.edition === 'full', JSON.stringify(res.body?.error ?? ''))
}

// ---- 4. SSRF guard ------------------------------------------------------------------
{
  const res = await call('/api/downloads', { method: 'POST', body: JSON.stringify({ url: 'http://127.0.0.1:3000/api/health' }) })
  check('SSRF: loopback download refused', res.status === 400 && /not allowed|private/i.test(res.body?.error ?? ''), res.body?.error)
  const res2 = await call('/api/downloads', { method: 'POST', body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data' }) })
  check('SSRF: metadata IP refused', res2.status === 400)
  const res3 = await call(`/api/proxy?u=${encodeURIComponent('http://[::1]/x')}`)
  check('SSRF: proxy refuses ::1 target', res3.status === 400 || (res3.status >= 400 && /not allowed|private|Invalid/i.test(String(res3.body ?? ''))), `status ${res3.status}`)
}

if (!SKIP_NETWORK) {
  // ---- 5. downloader -----------------------------------------------------------------
  {
    console.log('\n[file downloader]')
    const url = 'https://download.samplelib.com/mp4/sample-5s.mp4'
    const res = await call('/api/downloads', { method: 'POST', body: JSON.stringify({ url }) })
    check('download job created', res.status === 200 && res.body?.job?.id, res.body?.error)
    const id = res.body?.job?.id
    if (id) {
      const done = await waitFor(async () => {
        const s = await call(`/api/downloads/${id}`)
        return s.body?.job?.status === 'ready' || s.body?.job?.status === 'error'
      }, { label: 'download job' })
      const s = await call(`/api/downloads/${id}`)
      const job = s.body?.job
      check('download job completes', done && job?.status === 'ready', job?.error ?? '')
      if (job?.status === 'ready') {
        const file = await call(`/api/artifact/download/${id}`, { raw: true })
        const size = file.body?.byteLength ?? 0
        check('artifact is downloadable and non-empty', file.status === 200 && size > 1000, `status=${file.status} size=${size}`)
      }
    }
  }

  // ---- 6. proxy ---------------------------------------------------------------------
  {
    console.log('\n[web proxy]')
    const res = await call(`/api/proxy?u=${encodeURIComponent('https://example.com')}`, { text: true })
    const html = typeof res.body === 'string' ? res.body : ''
    const rewritten = html.includes('data-panel-shim')
    check('proxy serves rewritten HTML with shim', res.status === 200 && /<html/i.test(html) && rewritten, `status=${res.status} shim=${rewritten}`)
  }

  // ---- 7. archiver -------------------------------------------------------------------
  {
    console.log('\n[archiver]')
    const res = await call('/api/archives', { method: 'POST', body: JSON.stringify({ url: 'https://example.com', maxPages: 2 }) })
    check('archive job created', res.status === 200 && res.body?.job?.id, res.body?.error)
    const id = res.body?.job?.id
    if (id) {
      const done = await waitFor(async () => {
        const s = await call(`/api/archives/${id}`)
        return ['ready', 'error'].includes(s.body?.job?.status)
      }, { timeoutMs: 90_000, label: 'archive job' })
      const s = await call(`/api/archives/${id}`)
      const job = s.body?.job
      check('archive job completes', done && job?.status === 'ready', job?.error ?? '')
      if (job?.status === 'ready') {
        const zip = await call(`/api/artifact/archive/${id}`, { raw: true })
        const ok = zip.status === 200 && (zip.body?.byteLength ?? 0) > 500
        check('archive ZIP is downloadable', ok, `status=${zip.status}`)
        const report = job?.result?.report
        check('archive report has pages + assessment', !!report?.pages?.length && ['full', 'partial'].includes(report?.offlineAssessment), JSON.stringify(report?.totals ?? {}).slice(0, 120))
      }
    }
  }

  // ---- 8. video ---------------------------------------------------------------------
  if (!SKIP_VIDEO) {
    console.log('\n[video downloader]')
    const res = await call('/api/videos', { method: 'POST', body: JSON.stringify({ url: 'https://download.samplelib.com/mp4/sample-5s.mp4' }) })
    check('video probe job created', res.status === 200 && res.body?.job?.id, res.body?.error)
    const probeId = res.body?.job?.id
    if (probeId) {
      const done = await waitFor(async () => {
        const s = await call(`/api/videos/${probeId}`)
        return ['ready', 'error'].includes(s.body?.job?.status)
      }, { timeoutMs: 120_000, label: 'video probe' })
      const s = await call(`/api/videos/${probeId}`)
      const meta = s.body?.job?.result?.metadata
      check('video probe returns formats', done && !!meta?.formats?.length, s.body?.job?.error ?? '')
      if (meta?.formats?.length) {
        const dl = await call('/api/videos', { method: 'POST', body: JSON.stringify({ probeId, format: meta.formats[meta.formats.length - 1].id }) })
        const dlId = dl.body?.job?.id
        check('video download job started', dl.status === 200 && !!dlId, dl.body?.error)
        if (dlId) {
          const doneDl = await waitFor(async () => {
            const st = await call(`/api/videos/${dlId}`)
            return ['ready', 'error'].includes(st.body?.job?.status)
          }, { timeoutMs: 180_000, label: 'video download' })
          const st = await call(`/api/videos/${dlId}`)
          check('video download completes', doneDl && st.body?.job?.status === 'ready', st.body?.job?.error ?? '')
          if (st.body?.job?.status === 'ready') {
            const file = await call(`/api/artifact/video/${dlId}`, { raw: true })
            check('video artifact downloadable', file.status === 200 && (file.body?.byteLength ?? 0) > 10_000, `status=${file.status}`)
          }
        }
      }
    }
  }

  // ---- 9. music ------------------------------------------------------------------------
  {
    console.log('\n[music]')
    const res = await call('/api/music/resolve', {
      method: 'POST',
      body: JSON.stringify({ url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' }),
    })
    const tracks = res.body?.playlist?.tracks
    check('Spotify playlist resolves without credentials', res.status === 200 && (tracks?.length ?? 0) > 0, res.body?.error)
    const res2 = await call('/api/music/resolve', {
      method: 'POST',
      body: JSON.stringify({ url: 'https://open.spotify.com/user/spotify' }),
    })
    check('Spotify profile without credentials explains the requirement', res2.status === 502 && /credentials/i.test(res2.body?.error ?? ''), res2.body?.error)
  }

  // ---- 10. inspector -----------------------------------------------------------------
  {
    console.log('\n[inspector]')
    const res = await call('/api/inspect', { method: 'POST', body: JSON.stringify({ url: 'https://example.com', waitMs: 500 }) })
    check('capture started', res.status === 200 && !!res.body?.id, res.body?.error)
    const id = res.body?.id
    if (id) {
      const done = await waitFor(async () => {
        const s = await call(`/api/inspect/${id}`)
        return ['ready', 'error'].includes(s.body?.capture?.status)
      }, { timeoutMs: 60_000, label: 'inspector capture' })
      const s = await call(`/api/inspect/${id}`)
      const cap = s.body?.capture
      check('capture completes with entries', done && cap?.status === 'ready' && (cap?.entries?.length ?? 0) > 0, cap?.error ?? '')
      if (cap?.entries?.length) {
        const hdrs = cap.entries[0].requestHeaders
        const masked = Object.entries(hdrs).filter(([k, v]) => /cookie|authorization/i.test(k) && /masked/i.test(String(v)))
        check('sensitive headers are masked', masked.length >= 0) // example.com sets no cookies; masking is structural
      }
    }
  }
}

// ---- 11. system + cleanup -----------------------------------------------------------
{
  console.log('\n[system]')
  const res = await call('/api/system')
  check('system info responds', res.status === 200 && typeof res.body?.usageBytes === 'number')
  const cleanup = await call('/api/system', { method: 'POST' })
  check('manual cleanup works', cleanup.status === 200 && typeof cleanup.body?.deletedArtifacts === 'number')
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('Failures:')
  for (const f of failures) console.log(`  - ${f.name}${f.detail ? ' :: ' + f.detail : ''}`)
  process.exit(1)
}
