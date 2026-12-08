#!/usr/bin/env node
/**
 * Exhaustive feature-by-feature integration test for the Utility Panel
 * FULL (Node.js) edition. Runs against a LIVE server and uses REAL
 * third-party integrations wherever possible:
 *
 *   - real file downloads (example.com, github raw)
 *   - real website proxying + archiving (example.com)
 *   - real yt-dlp video probe + download (direct MP4 via generic extractor)
 *   - real Spotify embeds / SoundCloud public API
 *   - real headless-Chromium traffic capture
 *   - real ZIP artifact verification (contents unpacked and checked)
 *
 * Mocked-only areas (documented): Cloudflare wizard runs against
 * scripts/test/mock-cloudflare.mjs via `npm run test:deploy` (separate file).
 *
 * Usage:  node scripts/test/feature-e2e.mjs [baseUrl]
 * Exits non-zero when any mandatory check fails.
 */

const BASE = process.argv[2] || 'http://localhost:3000'
const { execSync } = await import('node:child_process')
const fs = await import('node:fs')
const os = await import('node:os')
const path = await import('node:path')

let passed = 0
let failed = 0
const failures = []
function record(name, ok, detail = '') {
  if (ok) passed++
  else {
    failed++
    failures.push(name + (detail ? `: ${detail}` : ''))
  }
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' - ' + detail : ''}`)
}
async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...init,
    headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...(init?.headers ?? {}) },
    credentials: 'same-origin',
  })
  let data = null
  try {
    data = await res.json()
  } catch {}
  return { status: res.status, data }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitForJob(id, type, timeoutMs = 300_000) {
  const started = Date.now()
  const single = type === 'music' ? null : `/api/${type === 'video' ? 'videos' : type === 'archives' ? 'archives' : 'downloads'}/${id}`
  for (;;) {
    let j = null
    if (single) {
      const { data } = await api(single)
      j = data?.job
    } else {
      // music exports are tracked via the list endpoint
      const { data } = await api('/api/music/export')
      j = (data?.jobs ?? []).find((x) => x.id === id)
    }
    if (j && (j.status === 'ready' || j.status === 'error' || j.status === 'canceled')) return j
    if (Date.now() - started > timeoutMs) return { status: 'timeout', error: 'timed out' }
    await sleep(1200)
  }
}

console.log(`\nFeature-by-feature integration test against ${BASE}\n`)

// ---------------------------------------------------------------- 0. server up
{
  const { status, data } = await api('/api/health')
  record('server health', status === 200 && data?.ok === true, `edition=${data?.edition}`)
}

// ------------------------------------------------------------- A. downloader
{
  // A1 real download
  const { data: start } = await api('/api/downloads', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/' }) })
  const job = await waitForJob(start.job.id, 'downloads')
  record('downloader: real fetch completes', job.status === 'ready' && job.sizeBytes > 0, `status=${job.status} size=${job.sizeBytes}`)
  // A2 verify actual artifact bytes (not just the status code)
  const art = await fetch(`${BASE}/api/artifact/download/${job.id}`)
  const body = Buffer.from(await art.arrayBuffer())
  record(
    'downloader: artifact bytes match and content is real',
    art.status === 200 && body.length === job.sizeBytes && body.includes('Example Domain'),
    `${art.status}, ${body.length}B`,
  )
  // A3 invalid URL
  const invalid = await api('/api/downloads', { method: 'POST', body: JSON.stringify({ url: 'not a url' }) })
  record('downloader: invalid URL rejected', invalid.status >= 400 && !!invalid.data?.error, `status=${invalid.status}`)
  // A4 SSRF blocked
  const ssrf = await api('/api/downloads', { method: 'POST', body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }) })
  record('downloader: SSRF (metadata IP) refused', ssrf.status >= 400 && /not allowed/i.test(ssrf.data?.error ?? ''), ssrf.data?.error ?? '')
  // A5 unreachable host
  const { data: un } = await api('/api/downloads', { method: 'POST', body: JSON.stringify({ url: 'https://this-domain-does-not-exist-98765.com/' }) })
  const unJob = await waitForJob(un.job.id, 'downloads', 60_000)
  record('downloader: unreachable host -> error state with message', unJob.status === 'error' && !!unJob.error, String(unJob.error ?? '').slice(0, 60))
  // A6 missing body
  const bad = await fetch(BASE + '/api/downloads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{invalid' })
  record('downloader: malformed JSON body rejected', bad.status >= 400, `status=${bad.status}`)
}

// ---------------------------------------------------------------- B. proxy
{
  // B1 real site
  const res = await fetch(`${BASE}/api/proxy?u=${encodeURIComponent('https://example.com/')}`)
  const html = await res.text()
  record(
    'proxy: real site fetched + rewritten',
    res.status === 200 && html.includes('Example Domain') && html.includes('/api/proxy?u='),
    `${res.status}, ${html.length}B, rewritten links present`,
  )
  // B2 missing u
  const miss = await fetch(BASE + '/api/proxy')
  record('proxy: missing ?u rejected', miss.status >= 400, `status=${miss.status}`)
  // B3 SSRF
  const ssrf = await fetch(`${BASE}/api/proxy?u=${encodeURIComponent('http://localhost:3000/api/health')}`)
  record('proxy: SSRF (loopback) refused', ssrf.status >= 400, `status=${ssrf.status}`)
}

// --------------------------------------------------------------- C. archiver
{
  // C1 real archive of a small site
  const { data: start } = await api('/api/archives', {
    method: 'POST',
    body: JSON.stringify({ url: 'https://example.com/', maxPages: 2, respectRobots: true }),
  })
  const job = await waitForJob(start.job.id, 'archives', 300_000)
  record(
    'archiver: real archive completes with report',
    job.status === 'ready' && job.result?.report?.pages?.length >= 1 && job.sizeBytes > 0,
    `status=${job.status}, pages=${job.result?.report?.pages?.length ?? 0}, size=${job.sizeBytes}`,
  )
  // C2 verify ZIP contents on disk
  if (job.status === 'ready') {
    const art = await fetch(`${BASE}/api/artifact/archive/${job.id}`)
    const buf = Buffer.from(await art.arrayBuffer())
    const tmp = path.join(os.tmpdir(), `up-arch-${job.id}.zip`)
    fs.writeFileSync(tmp, buf)
    try {
      const listing = execSync(`python3 -c "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); print('\\n'.join(z.namelist()))" "${tmp}"`).toString()
      const names = listing.trim().split('\n')
      const hasIndex = names.some((n) => /index\.html$/.test(n))
      const hasReport = names.some((n) => /report\.json$/.test(n))
      record('archiver: ZIP contains page + report files', hasIndex && hasReport, `${names.length} entries`)
    } catch (e) {
      record('archiver: ZIP contains page + report files', false, e.message.slice(0, 80))
    }
    fs.rmSync(tmp, { force: true })
  }
  // C3 invalid input
  const invalid = await api('/api/archives', { method: 'POST', body: JSON.stringify({ url: 'ftp://example.com/' }) })
  record('archiver: non-http(s) URL rejected', invalid.status >= 400, `status=${invalid.status}`)
}

// ----------------------------------------------------------------- D. video
{
  const caps = await api('/api/capabilities')
  const enabled = caps.data?.features?.video?.enabled
  if (!enabled) {
    record('video: yt-dlp available', false, 'capabilities report video disabled - start server with yt-dlp on PATH')
  } else {
    record('video: yt-dlp detected', true, `v${caps.data.features.video.version}, ffmpeg=${caps.data.features.video.ffmpeg}`)
    // D1 probe a directly-downloadable MP4 (yt-dlp generic extractor, reachable
    // from datacenter IPs; googleapis buckets 403-block many datacenter ranges)
    const probeUrl = 'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/360/Big_Buck_Bunny_360_10s_1MB.mp4'
    const { data: probe } = await api('/api/videos', { method: 'POST', body: JSON.stringify({ url: probeUrl }) })
    const probeJob = await waitForJob(probe.job.id, 'video', 120_000)
    const meta = probeJob.result?.metadata
    record(
      'video: real probe returns metadata + formats',
      probeJob.status === 'ready' && !!meta?.title && Array.isArray(meta?.formats) && meta.formats.length > 0,
      `status=${probeJob.status}, formats=${meta?.formats?.length ?? 0}, title=${meta?.title}`,
    )
    // D2 download the best format and verify the file
    if (probeJob.status === 'ready' && meta?.formats?.length) {
      const fmt = meta.formats[meta.formats.length - 1]
      const { data: dl } = await api('/api/videos', {
        method: 'POST',
        body: JSON.stringify({ probeId: probe.job.id, format: fmt.id }),
      })
      const dlJob = await waitForJob(dl.job.id, 'video', 240_000)
      record(
        'video: real download produces artifact',
        dlJob.status === 'ready' && dlJob.sizeBytes > 0,
        `status=${dlJob.status} size=${dlJob.sizeBytes} (${fmt.label})`,
      )
      if (dlJob.status === 'ready') {
        const art = await fetch(`${BASE}/api/artifact/video/${dlJob.id}`)
        const buf = Buffer.from(await art.arrayBuffer())
        // MP4 files start with ftyp box within the first 12 bytes
        const isMp4 = buf.length > 12 && buf.slice(4, 8).toString() === 'ftyp'
        record('video: artifact is a real media file', art.status === 200 && isMp4 && buf.length === dlJob.sizeBytes, `${buf.length}B, mp4=${isMp4}`)
      }
    }
    // D3 unsupported URL error path
    const { data: bad } = await api('/api/videos', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/' }) })
    const badJob = await waitForJob(bad.job.id, 'video', 120_000)
    record('video: non-video URL yields a clear error', badJob.status === 'error' && !!badJob.error, String(badJob.error ?? '').slice(0, 70))
  }
}

// ------------------------------------------------------- E. music (Spotify/SC)
{
  // E1 Spotify playlist (real embeds) - covered in detail by spotify-live-test
  const { status, data } = await api('/api/music/resolve', { method: 'POST', body: JSON.stringify({ url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' }) })
  record(
    'music: Spotify playlist (real, no credentials)',
    status === 200 && data.playlist?.tracks?.length > 0,
    `${data.playlist?.tracks?.length ?? 0} tracks`,
  )
  // E2 SoundCloud profile (real public API)
  const sc = await api('/api/music/resolve', { method: 'POST', body: JSON.stringify({ url: 'https://soundcloud.com/forss' }) })
  const scOk = sc.status === 200 && (sc.data?.playlists?.length > 0 || sc.data?.tracks?.length > 0)
  const scBlocked = sc.status >= 400 && /blocked|403|client_id/i.test(sc.data?.error ?? '')
  record('music: SoundCloud profile (real public API)', scOk || scBlocked, scOk ? `playlists=${sc.data.playlists?.length}` : `platform-restricted: ${String(sc.data?.error ?? '').slice(0, 60)}`)
  // E3 export metadata-only (fast, no audio) and verify ZIP
  const sp = await api('/api/music/resolve', { method: 'POST', body: JSON.stringify({ url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' }) })
  const tracks = (sp.data?.playlist?.tracks ?? []).slice(0, 3).map((t) => ({ ...t, includeAudio: false }))
  const { data: ex } = await api('/api/music/export', { method: 'POST', body: JSON.stringify({ playlistName: 'e2e-test', tracks }) })
  const exJob = await waitForJob(ex.job.id, 'music', 300_000)
  record('music: export job completes', exJob.status === 'ready', `status=${exJob.status}`)
  if (exJob.status === 'ready') {
    const art = await fetch(`${BASE}/api/artifact/music/${exJob.id}`)
    const buf = Buffer.from(await art.arrayBuffer())
    const tmp = path.join(os.tmpdir(), `up-music-${exJob.id}.zip`)
    fs.writeFileSync(tmp, buf)
    try {
      const out = execSync(
        `python3 -c "import zipfile,sys,json; z=zipfile.ZipFile(sys.argv[1]); names=z.namelist(); meta=json.loads(z.read('metadata.json')); print('|'.join(names)); print(meta.get('playlistName','')); print(len(meta.get('tracks',[])))" "${tmp}"`,
      ).toString().trim().split('\n')
      const names = out[0].split('|')
      record(
        'music: export ZIP contains metadata.json + m3u with track data',
        names.includes('metadata.json') && names.some((n) => n.endsWith('.m3u')) && out[1] === 'e2e-test' && Number(out[2]) === 3,
        names.join(', '),
      )
    } catch (e) {
      record('music: export ZIP contains metadata.json + m3u', false, e.message.slice(0, 80))
    }
    fs.rmSync(tmp, { force: true })
  }
  // E4 unsupported provider
  const bad = await api('/api/music/resolve', { method: 'POST', body: JSON.stringify({ url: 'https://youtube.com/watch?v=x' }) })
  record('music: unsupported URL rejected with guidance', bad.status >= 400 && /Unsupported URL/.test(bad.data?.error ?? ''), `status=${bad.status}`)
}

// -------------------------------------------------------------- F. inspector
{
  // F1 real capture with real Chromium - poll until fully finished (status is
  // provisionally 'ready' before entries are serialized; wait for finishedAt)
  const { data: start } = await api('/api/inspect', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/', waitMs: 1500, scroll: false }) })
  let capture = null
  for (let i = 0; i < 60; i++) {
    const { data } = await api(`/api/inspect/${start.id}`)
    capture = data.capture
    if (capture?.finishedAt) break
    await sleep(1500)
  }
  record(
    'inspector: real headless-Chromium capture',
    capture?.finishedAt && capture.status === 'ready' && capture.entries.length > 0 && !!capture.screenshotBase64,
    `status=${capture?.status}, ${capture?.entries?.length ?? 0} requests, screenshot=${!!capture?.screenshotBase64}`,
  )
  // F2 exported JSON has the same content
  if (capture?.status === 'ready') {
    const ex = await fetch(`${BASE}/api/inspect/${start.id}?export=1`)
    const j = await ex.json()
    record('inspector: JSON export matches capture', ex.status === 200 && j.entries.length === capture.entries.length, `${j.entries.length} entries`)
    // F3 delete
    const del = await fetch(`${BASE}/api/inspect/${start.id}`, { method: 'DELETE' })
    const gone = await api(`/api/inspect/${start.id}`)
    record('inspector: capture deleted on request', del.status < 400 && gone.status === 404, `del=${del.status}, after=${gone.status}`)
  }
  // F4 invalid URL: unresolvable hosts are now refused up front by the SSRF
  // guard (literal + DNS resolution checks) instead of failing inside the browser
  const bad = await api('/api/inspect', { method: 'POST', body: JSON.stringify({ url: 'https://nonexistent-domain-98765.example/' }) })
  record('inspector: unreachable site refused with a clear error (no crash)', bad.status === 400 && /resolve/i.test(bad.data?.error ?? ''), String(bad.data?.error ?? '').slice(0, 60))
}

// ------------------------------------------------------------- G. deploy APIs
{
  // G1 server diagnostics
  const diag = await api('/api/deploy/server')
  record(
    'deploy: self-hosted diagnostics endpoint',
    diag.status === 200 && diag.data?.ok === true && !!diag.data?.diagnostics?.runtime?.nodeVersion,
    `node=${diag.data?.diagnostics?.runtime?.nodeVersion}`,
  )
  // G2 agent prompt (real generation from this machine)
  const prompt = await api('/api/deploy/agent-prompt?target=server')
  const p = prompt.data?.prompt ?? ''
  record(
    'deploy: AI agent prompt generated from real diagnostics',
    prompt.status === 200 && p.length > 2000 && /utility-panel|Utility Panel/.test(p) && !/SPOTIFY_CLIENT_SECRET=\S+/.test(p),
    `${p.length} chars, no secrets`,
  )
  const promptCf = await api('/api/deploy/agent-prompt?target=cloudflare')
  record('deploy: cloudflare agent prompt variant', promptCf.status === 200 && (promptCf.data?.prompt?.length ?? 0) > 2000, `${promptCf.data?.prompt?.length} chars`)
  // G3 wizard state machine rejects junk (no token)
  const connect = await api('/api/deploy/cloudflare/connect', { method: 'POST', body: JSON.stringify({ token: 'not-a-real-token' }) })
  record(
    'deploy: wizard rejects an invalid token with recovery hint',
    connect.status >= 400 && !!connect.data?.error && (connect.data?.hint?.length ?? 0) > 0,
    String(connect.data?.error ?? '').slice(0, 50),
  )
  // G4 unknown wizard id
  const step = await api('/api/deploy/cloudflare/step', { method: 'POST', body: JSON.stringify({ wizard: 'does-not-exist', step: 'provision' }) })
  record('deploy: unknown wizard session rejected', step.status >= 400, `status=${step.status}`)
}

// ------------------------------------------------------------- H. system
{
  const sys = await api('/api/system')
  record(
    'system: usage + limits endpoint',
    sys.status === 200 && typeof sys.data?.usageBytes === 'number' && !!sys.data?.limits,
    `usage=${sys.data?.usageHuman}`,
  )
  const cleanup = await api('/api/system', { method: 'POST' })
  record('system: manual cleanup runs', cleanup.status === 200 && typeof cleanup.data?.deletedArtifacts === 'number', `deleted=${cleanup.data?.deletedArtifacts}`)
}

// ------------------------------------------------------------- I. generic API
{
  const notFound = await fetch(BASE + '/api/definitely-not-a-route')
  record('api: unknown route -> 404 JSON', notFound.status === 404, `status=${notFound.status}`)
  const method = await fetch(BASE + '/api/health', { method: 'DELETE' })
  record('api: wrong method not accepted silently', method.status >= 400, `status=${method.status}`)
}

console.log(`\n${passed} passed, ${failed} failed, of ${passed + failed}`)
if (failures.length) {
  console.log('\nFailures:')
  for (const f of failures) console.log('  - ' + f)
}
process.exit(failed === 0 ? 0 : 1)
