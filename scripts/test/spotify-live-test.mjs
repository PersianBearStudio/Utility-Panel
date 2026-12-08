#!/usr/bin/env node
/**
 * Spotify + SoundCloud LIVE integration test (real network, no mocks).
 *
 * Runs against a live Utility Panel server and real third-party services.
 * Usage:  node scripts/test/spotify-live-test.mjs [baseUrl]
 *         (default http://localhost:3000)
 *
 * What it verifies (against Spotify's real, current API surface):
 *   1. playlist link  -> embed metadata + 30s preview URLs   (no credentials)
 *   2. album link     -> embed metadata                      (no credentials)
 *   3. track link     -> embed metadata                      (no credentials)
 *   4. profile link   -> honest error (Spotify removed public profile access
 *                        for standard apps in Feb 2026; credentials alone are
 *                        no longer sufficient)
 *   5. SoundCloud resolve - public API behind bot protection; may be blocked
 *      from datacenter IPs, which the script reports as PLATFORM-BLOCKED
 *      rather than a failure.
 *
 * Exits 0 when all mandatory checks pass; prints a clear PASS/FAIL table.
 */

const BASE = process.argv[2] || 'http://localhost:3000'

let passed = 0
let failed = 0
const results = []

function record(name, ok, detail = '') {
  results.push({ name, ok, detail })
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' - ' + detail : ''}`)
}

async function post(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  let data = null
  try {
    data = await res.json()
  } catch {
    /* non-json */
  }
  return { status: res.status, data }
}

const main = async () => {
  console.log(`\nLive Spotify integration test against ${BASE}\n`)

  // server up?
  const health = await fetch(`${BASE}/api/health`).then((r) => r.json()).catch(() => null)
  if (!health?.ok) {
    console.error('Server is not healthy - start it first.')
    process.exit(2)
  }

  // 1. real public playlist (Spotify's official "Today's Top Hits")
  {
    const { status, data } = await post('/api/music/resolve', {
      url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
    })
    const ok =
      status === 200 &&
      data?.provider === 'spotify' &&
      data?.kind === 'playlist' &&
      typeof data?.playlist?.name === 'string' &&
      Array.isArray(data.playlist.tracks) &&
      data.playlist.tracks.length > 0
    const previews = (data?.playlist?.tracks ?? []).filter((t) => t.previewUrl).length
    record(
      'playlist link resolves via real Spotify embed (no credentials)',
      ok,
      ok ? `"${data.playlist.name}", ${data.playlist.tracks.length} tracks, ${previews} with 30s previews` : `status=${status} ${JSON.stringify(data).slice(0, 160)}`,
    )
  }

  // 2. real album (a long-lived, stable test album)
  {
    const { status, data } = await post('/api/music/resolve', {
      url: 'https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy',
    })
    const ok = status === 200 && data?.kind === 'album' && Array.isArray(data?.playlist?.tracks) && data.playlist.tracks.length > 0
    record(
      'album link resolves via real Spotify embed',
      ok,
      ok ? `"${data.playlist.name}", ${data.playlist.tracks.length} tracks` : `status=${status}`,
    )
  }

  // 3. real track (pick the first track of the playlist resolved above,
  //    so the test never depends on a specific long-lived track id)
  {
    const { data: pl } = await post('/api/music/resolve', {
      url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
    })
    const firstUri = pl?.playlist?.tracks?.find((t) => t.id)?.id
    const { status, data } = await post('/api/music/resolve', {
      url: `https://open.spotify.com/track/${firstUri}`,
    })
    const ok = status === 200 && data?.kind === 'track' && data?.playlist?.tracks?.length >= 1
    record(
      'track link resolves via real Spotify embed',
      ok,
      ok ? `"${data.playlist.tracks[0].title}"` : `status=${status}`,
    )
  }

  // 4. profile link: must NOT claim success; must explain the real reason
  {
    const { status, data } = await post('/api/music/resolve', {
      url: 'https://open.spotify.com/user/spotify',
    })
    const msg = String(data?.error ?? '')
    const honest =
      status !== 200 &&
      // the OLD message claimed credentials alone would fix it - that must be gone
      !msg.trim().endsWith('Playlist and album links work without credentials.')
    const explains =
      /SPOTIFY_CLIENT_ID/.test(msg) &&
      (msg.includes('Extended Quota') || msg.includes('February 2026')) &&
      /playlist/i.test(msg)
    record(
      'profile link returns an honest, current explanation (Spotify removed profile access)',
      honest && explains,
      `status=${status}: ${msg.slice(0, 120)}`,
    )
  }

  // 5. no credentials leak anywhere in responses
  {
    const { data } = await post('/api/music/resolve', { url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' })
    const blob = JSON.stringify(data ?? {})
    const leaks = [/SPOTIFY_CLIENT_SECRET/i, /client_secret/i, /Bearer [A-Za-z0-9\-._~+/]+=*/].filter((re) => re.test(blob))
    record('no credential material in API response', leaks.length === 0, leaks.length ? `matched ${leaks.length}` : 'clean')
  }

  // 6. SoundCloud (platform may block datacenter IPs - reported separately)
  {
    const { status, data } = await post('/api/music/resolve', { url: 'https://soundcloud.com/forss' })
    if (status === 200 && (data?.profile || data?.playlists || data?.tracks)) {
      record('SoundCloud profile resolves via real public API', true, `kind=${data.kind}`)
    } else {
      const msg = String(data?.error ?? '')
      const blocked = /blocked|HTTP 403|IP/.test(msg)
      record(
        blocked ? 'SoundCloud reachable' : 'SoundCloud profile resolves',
        false,
        blocked ? `PLATFORM-BLOCKED (datacenter IP): ${msg.slice(0, 100)}` : `status=${status}: ${msg.slice(0, 100)}`,
      )
    }
  }

  console.log(`\n${passed} passed, ${failed} failed, of ${passed + failed}\n`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(2)
})
