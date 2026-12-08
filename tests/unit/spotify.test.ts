import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import dnsPromises from 'node:dns/promises'

const __dirname = dirname(fileURLToPath(import.meta.url))
const lib = (name) => import(resolve(__dirname, '../../src/lib', name))

/**
 * Spotify module tests (all network access mocked - these are unit tests;
 * live integration checks live in scripts/test/spotify-live-test.mjs).
 *
 * Covers the post-February-2026 Spotify Web API reality:
 *   - GET /users/{id}/playlists removed for standard apps (403/404)
 *   - GET /playlists/{id}/tracks renamed to /playlists/{id}/items
 *   - playlist contents only served to owner/collaborator apps
 */

const TEST_ID = 'test-client-id-1234'
const TEST_SECRET = 'test-client-secret-5678'

/** Mock outbound fetch + DNS; run `fn`; restore. */
async function withNetwork(handler, fn) {
  const realFetch = globalThis.fetch
  globalThis.fetch = (input, init) => Promise.resolve(handler(String(input), init))
  const dnsMock = mock.method(dnsPromises, 'lookup', async () => [{ address: '199.36.158.100' }])
  try {
    return await fn()
  } finally {
    globalThis.fetch = realFetch
    dnsMock.mock.restore()
  }
}

/** Point config at test credentials (or '' to clear); reset token cache. */
async function withCredentials(clientId, clientSecret, fn) {
  const { config } = await lib('config.ts')
  const { _resetSpotifyForTests } = await lib('spotify.ts')
  const savedId = config.spotifyClientId
  const savedSecret = config.spotifyClientSecret
  config.spotifyClientId = clientId
  config.spotifyClientSecret = clientSecret
  _resetSpotifyForTests()
  try {
    return await fn()
  } finally {
    config.spotifyClientId = savedId
    config.spotifyClientSecret = savedSecret
    _resetSpotifyForTests()
  }
}

const jsonRes = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } })

const embedHtml = (entity) =>
  new Response(
    `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
      { props: { pageProps: { state: { data: { entity } } } } },
    )}</script></body></html>`,
    { status: 200, headers: { 'content-type': 'text/html' } },
  )

const PLAYLIST_ENTITY = {
  title: 'Test Playlist',
  subtitle: 'Test Owner',
  coverArt: { sources: [{ url: 'https://i.scdn.co/img/cover.jpg' }] },
  trackList: [
    {
      uri: 'spotify:track:t1',
      title: 'Song One',
      subtitle: 'Artist A',
      duration: 200000,
      isPlayable: true,
      audioPreview: { url: 'https://p.scdn.co/mp3-preview/one.mp3' },
    },
    {
      uri: 'spotify:track:t2',
      title: 'Song Two',
      subtitle: 'Artist B',
      duration: 180000,
      isPlayable: false,
      playabilityReason: 'NOT_AVAILABLE',
    },
  ],
}

// ------------------------------------------------------------ URL parsing -----

test('spotify: url parsing accepts all supported forms', async () => {
  const { parseSpotifyUrl } = await lib('spotify.ts')
  assert.deepEqual(parseSpotifyUrl('https://open.spotify.com/playlist/abc123XY'), { kind: 'playlist', id: 'abc123XY' })
  assert.deepEqual(parseSpotifyUrl('https://open.spotify.com/album/alb1?si=xx'), { kind: 'album', id: 'alb1' })
  assert.deepEqual(parseSpotifyUrl('https://open.spotify.com/track/tr1'), { kind: 'track', id: 'tr1' })
  assert.deepEqual(parseSpotifyUrl('https://open.spotify.com/user/spotify'), { kind: 'user', id: 'spotify' })
  assert.deepEqual(parseSpotifyUrl('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'), { kind: 'playlist', id: '37i9dQZF1DXcBWIGoYBM5M' })
  assert.deepEqual(parseSpotifyUrl('spotify:user:someuser'), { kind: 'user', id: 'someuser' })
  assert.deepEqual(parseSpotifyUrl('https://open.spotify.com/embed/playlist/pl9'), { kind: 'playlist', id: 'pl9' })
  assert.deepEqual(parseSpotifyUrl('https://embed.spotify.com/?uri=none'), null, 'legacy query form unsupported')
  assert.equal(parseSpotifyUrl('https://youtube.com/watch?v=x'), null, 'other hosts rejected')
  assert.equal(parseSpotifyUrl('not a url'), null)
  assert.equal(parseSpotifyUrl('https://open.spotify.com/'), null)
})

// -------------------------------------------------- profile: credentials ----

test('spotify: profile without credentials explains what is needed (and the Feb 2026 change)', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  let calls = 0
  await withCredentials('', '', async () => {
    await withNetwork(
      () => {
        calls++
        return jsonRes({}, 200)
      },
      async () => {
        await assert.rejects(
          spotifyResolve('https://open.spotify.com/user/spotify'),
          (err: any) => {
            assert.ok(err.message.includes('SPOTIFY_CLIENT_ID'), 'mentions the variable')
            assert.ok(err.message.includes('SPOTIFY_CLIENT_SECRET'), 'mentions the variable')
            assert.ok(err.message.includes('Extended Quota') || err.message.includes('February 2026'), 'explains the removal')
            assert.ok(err.message.includes('playlist'), 'points at what still works')
            return true
          },
        )
      },
    )
  })
  assert.equal(calls, 0, 'no network call is made when credentials are missing')
})

test('spotify: profile with valid credentials returns public playlists', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  const seen: Array<{ url: string; auth: string }> = []
  await withCredentials(TEST_ID, TEST_SECRET, async () => {
    await withNetwork(
      (url, init) => {
        seen.push({ url, auth: init?.headers?.authorization ?? '' })
        if (url.startsWith('https://accounts.spotify.com/api/token')) {
          assert.ok(init.headers.authorization.startsWith('Basic '), 'token call uses basic auth')
          assert.ok(init.headers.authorization.includes(Buffer.from(`${TEST_ID}:${TEST_SECRET}`).toString('base64')))
          return jsonRes({ access_token: 'tok-abc', token_type: 'Bearer', expires_in: 3600 })
        }
        if (url.startsWith('https://api.spotify.com/v1/users/')) {
          assert.equal(init.headers.authorization, 'Bearer tok-abc')
          return jsonRes({
            items: [
              { id: 'p1', name: 'List One', images: [{ url: 'https://i.scdn.co/1.jpg' }], owner: { display_name: 'Spotify' }, tracks: { total: 12 } },
              { id: 'p2', name: 'List Two', images: [], owner: { display_name: 'Spotify' }, items: { total: 3 } /* Feb 2026 rename */ },
              null /* deleted playlist entries are skipped */,
            ],
          })
        }
        return jsonRes({ error: 'unexpected ' + url }, 500)
      },
      async () => {
        const res = await spotifyResolve('https://open.spotify.com/user/spotify')
        assert.equal(res.kind, 'profile')
        assert.equal(res.profilePlaylists.length, 2)
        assert.equal(res.profilePlaylists[0].name, 'List One')
        assert.equal(res.profilePlaylists[0].trackCount, 12)
        assert.equal(res.profilePlaylists[1].trackCount, 3, 'reads renamed items.total field')
        assert.equal(res.profilePlaylists[0].source, 'web-api')
      },
    )
  })
  assert.equal(seen.length, 2, 'token request + one API call')
})

test('spotify: profile with invalid credentials gives a precise, safe error', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  await withCredentials(TEST_ID, TEST_SECRET, async () => {
    await withNetwork(
      (url) => {
        if (url.startsWith('https://accounts.spotify.com/api/token')) {
          return jsonRes({ error: 'invalid_client', error_description: 'Invalid client secret' }, 401)
        }
        return jsonRes({}, 500)
      },
      async () => {
        await assert.rejects(
          spotifyResolve('https://open.spotify.com/user/spotify'),
          (err: any) => {
            assert.ok(err.message.includes('rejected the configured app credentials'), 'clear diagnosis')
            assert.ok(!err.message.includes(TEST_SECRET), 'never echoes the secret')
            assert.ok(!err.message.includes(TEST_ID), 'never echoes the client id')
            return true
          },
        )
      },
    )
  })
})

test('spotify: profile endpoint removed (404) maps to the February 2026 explanation', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  await withCredentials(TEST_ID, TEST_SECRET, async () => {
    await withNetwork(
      (url) => {
        if (url.startsWith('https://accounts.spotify.com/api/token')) return jsonRes({ access_token: 'tok', expires_in: 3600 })
        if (url.startsWith('https://api.spotify.com/v1/users/')) {
          return jsonRes({ error: { status: 404, message: 'non-existing endpoint' } }, 404)
        }
        return jsonRes({}, 500)
      },
      async () => {
        await assert.rejects(
          spotifyResolve('https://open.spotify.com/user/spotify'),
          (err: any) => {
            assert.ok(err.message.includes('February 2026'), 'names the change')
            assert.ok(err.message.includes('playlist link'), 'gives the recovery path')
            return true
          },
        )
      },
    )
  })
})

test('spotify: profile endpoint forbidden (403) maps to the same explanation', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  await withCredentials(TEST_ID, TEST_SECRET, async () => {
    await withNetwork(
      (url) => {
        if (url.startsWith('https://accounts.spotify.com/api/token')) return jsonRes({ access_token: 'tok', expires_in: 3600 })
        if (url.startsWith('https://api.spotify.com/v1/users/')) return jsonRes({ error: { status: 403, message: 'Forbidden' } }, 403)
        return jsonRes({}, 500)
      },
      async () => {
        await assert.rejects(spotifyResolve('spotify:user:someone'), (err: any) => err.message.includes('February 2026'))
      },
    )
  })
})

test('spotify: unexpected API failure surfaces the HTTP status', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  await withCredentials(TEST_ID, TEST_SECRET, async () => {
    await withNetwork(
      (url) => {
        if (url.startsWith('https://accounts.spotify.com/api/token')) return jsonRes({ access_token: 'tok', expires_in: 3600 })
        return new Response('internal error', { status: 500 })
      },
      async () => {
        await assert.rejects(spotifyResolve('https://open.spotify.com/user/spotify'), (err: any) => {
          assert.ok(err.message.includes('500'))
          assert.ok(!err.message.includes(TEST_SECRET))
          return true
        })
      },
    )
  })
})

test('spotify: rate-limited API reports retry guidance', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  await withCredentials(TEST_ID, TEST_SECRET, async () => {
    await withNetwork(
      (url) => {
        if (url.startsWith('https://accounts.spotify.com/api/token')) return jsonRes({ access_token: 'tok', expires_in: 3600 })
        return jsonRes({ error: { status: 429, message: 'api rate limit exceeded' } }, 429, { 'retry-after': '7' })
      },
      async () => {
        await assert.rejects(spotifyResolve('https://open.spotify.com/user/spotify'), (err: any) => {
          assert.ok(err.message.includes('429'))
          assert.ok(err.message.includes('7s'))
          return true
        })
      },
    )
  })
})

test('spotify: expired token is refreshed once and the call retried', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  let tokenCalls = 0
  let apiCalls = 0
  await withCredentials(TEST_ID, TEST_SECRET, async () => {
    await withNetwork(
      (url) => {
        if (url.startsWith('https://accounts.spotify.com/api/token')) {
          tokenCalls++
          return jsonRes({ access_token: `tok-${tokenCalls}`, expires_in: 3600 })
        }
        apiCalls++
        if (apiCalls === 1) return jsonRes({ error: { status: 401, message: 'The access token expired' } }, 401)
        return jsonRes({ items: [] })
      },
      async () => {
        const res = await spotifyResolve('https://open.spotify.com/user/spotify')
        assert.equal(res.kind, 'profile')
        assert.equal(tokenCalls, 2, 'token refreshed exactly once')
        assert.equal(apiCalls, 2, 'API retried exactly once')
      },
    )
  })
})

test('spotify: token is cached between calls within its TTL', async () => {
  const { spotifyUserPlaylists } = await lib('spotify.ts')
  let tokenCalls = 0
  await withCredentials(TEST_ID, TEST_SECRET, async () => {
    await withNetwork(
      (url) => {
        if (url.startsWith('https://accounts.spotify.com/api/token')) {
          tokenCalls++
          return jsonRes({ access_token: 'tok', expires_in: 3600 })
        }
        return jsonRes({ items: [] })
      },
      async () => {
        await spotifyUserPlaylists('user1')
        await spotifyUserPlaylists('user2')
        assert.equal(tokenCalls, 1, 'second call reuses the cached token')
      },
    )
  })
})

// ------------------------------------------------------- playlist paths ------

test('spotify: playlist without credentials uses the public embed page', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  let tokenCalls = 0
  await withCredentials('', '', async () => {
    await withNetwork(
      (url) => {
        if (url.includes('accounts.spotify.com')) {
          tokenCalls++
          return jsonRes({}, 500)
        }
        assert.equal(url, 'https://open.spotify.com/embed/playlist/pl1')
        return embedHtml(PLAYLIST_ENTITY)
      },
      async () => {
        const res = await spotifyResolve('https://open.spotify.com/playlist/pl1')
        assert.equal(res.kind, 'playlist')
        assert.equal(res.playlist.name, 'Test Playlist')
        assert.equal(res.playlist.source, 'embed')
        assert.equal(res.playlist.tracks.length, 2)
        assert.equal(res.playlist.tracks[0].previewUrl, 'https://p.scdn.co/mp3-preview/one.mp3')
        assert.equal(res.playlist.tracks[1].isPlayable, false)
        assert.equal(res.playlist.tracks[1].playabilityReason, 'NOT_AVAILABLE')
      },
    )
  })
  assert.equal(tokenCalls, 0, 'no credentials -> no token request')
})

test('spotify: playlist with credentials uses the Web API when it serves contents (Extended Quota / old endpoint)', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  await withCredentials(TEST_ID, TEST_SECRET, async () => {
    await withNetwork(
      (url) => {
        if (url.startsWith('https://accounts.spotify.com/api/token')) return jsonRes({ access_token: 'tok', expires_in: 3600 })
        if (url.endsWith('/playlists/pl1')) {
          return jsonRes({ name: 'API Playlist', images: [{ url: 'cover' }], owner: { display_name: 'Owner' }, tracks: { total: 1 } })
        }
        if (url.startsWith('https://api.spotify.com/v1/playlists/pl1/tracks')) {
          // old shape: items[].track
          return jsonRes({
            items: [
              { track: { id: 't1', name: 'Song One', artists: [{ name: 'Artist A' }, { name: 'Artist B' }], duration_ms: 200000, is_playable: true, preview_url: 'https://p.scdn.co/x.mp3' } },
            ],
          })
        }
        return jsonRes({ error: 'unexpected ' + url }, 500)
      },
      async () => {
        const res = await spotifyResolve('https://open.spotify.com/playlist/pl1')
        assert.equal(res.playlist.source, 'web-api')
        assert.equal(res.playlist.name, 'API Playlist')
        assert.equal(res.playlist.tracks[0].artist, 'Artist A, Artist B')
        assert.equal(res.playlist.tracks[0].previewUrl, 'https://p.scdn.co/x.mp3')
      },
    )
  })
})

test('spotify: playlist with credentials falls back to embed when the API serves no contents (Feb 2026 standard apps)', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  const requests: string[] = []
  await withCredentials(TEST_ID, TEST_SECRET, async () => {
    await withNetwork(
      (url) => {
        requests.push(url)
        if (url.startsWith('https://accounts.spotify.com/api/token')) return jsonRes({ access_token: 'tok', expires_in: 3600 })
        if (url.endsWith('/playlists/pl1')) return jsonRes({ name: 'Meta Only', items: { total: 2 } })
        if (url.includes('/playlists/pl1/tracks')) {
          // old endpoint removed for this app
          return jsonRes({ error: { status: 404, message: 'endpoint removed' } }, 404)
        }
        if (url.includes('/playlists/pl1/items')) {
          // renamed endpoint exists but contents are withheld
          return jsonRes({ items: [] })
        }
        if (url === 'https://open.spotify.com/embed/playlist/pl1') return embedHtml(PLAYLIST_ENTITY)
        return jsonRes({ error: 'unexpected ' + url }, 500)
      },
      async () => {
        const res = await spotifyResolve('https://open.spotify.com/playlist/pl1')
        assert.equal(res.playlist.source, 'embed', 'falls back to the embed page')
        assert.equal(res.playlist.tracks.length, 2)
        assert.ok(requests.some((u) => u.includes('/items')), 'tried the renamed endpoint')
      },
    )
  })
})

test('spotify: playlist with credentials uses the renamed /items endpoint shape when it serves contents', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  await withCredentials(TEST_ID, TEST_SECRET, async () => {
    await withNetwork(
      (url) => {
        if (url.startsWith('https://accounts.spotify.com/api/token')) return jsonRes({ access_token: 'tok', expires_in: 3600 })
        if (url.endsWith('/playlists/pl2')) return jsonRes({ name: 'New Shape', items: { total: 1 } })
        if (url.includes('/playlists/pl2/tracks')) {
          return jsonRes({ error: { status: 404, message: 'removed' } }, 404)
        }
        if (url.includes('/playlists/pl2/items')) {
          // new shape: items[].item
          return jsonRes({
            items: [
              { item: { id: 'n1', name: 'New Song', artists: [{ name: 'NArtist' }], duration_ms: 100000, preview_url: null } },
              { item: null }, // e.g. removed episode entry - skipped safely
            ],
          })
        }
        return jsonRes({ error: 'unexpected ' + url }, 500)
      },
      async () => {
        const res = await spotifyResolve('https://open.spotify.com/playlist/pl2')
        assert.equal(res.playlist.source, 'web-api')
        assert.equal(res.playlist.name, 'New Shape')
        assert.equal(res.playlist.tracks.length, 1, 'null items skipped')
        assert.equal(res.playlist.tracks[0].title, 'New Song')
        assert.equal(res.playlist.tracks[0].previewUrl, null)
      },
    )
  })
})

test('spotify: playlist embed page missing (deleted/private playlist) fails with a clear message', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  await withCredentials('', '', async () => {
    await withNetwork(
      (url) => (url.includes('open.spotify.com') ? new Response('not found', { status: 404 }) : jsonRes({}, 500)),
      async () => {
        await assert.rejects(
          spotifyResolve('https://open.spotify.com/playlist/nope'),
          (err: any) => err.message.includes('HTTP 404') && err.message.includes('public'),
        )
      },
    )
  })
})

// ------------------------------------------------------- album / track -------

test('spotify: album link resolves through the embed page', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  await withCredentials('', '', async () => {
    await withNetwork(
      (url) => {
        assert.equal(url, 'https://open.spotify.com/embed/album/al1')
        return embedHtml(PLAYLIST_ENTITY)
      },
      async () => {
        const res = await spotifyResolve('https://open.spotify.com/album/al1')
        assert.equal(res.kind, 'album')
        assert.equal(res.playlist.name, 'Test Playlist')
        assert.equal(res.playlist.tracks.length, 2)
      },
    )
  })
})

test('spotify: unsupported and malformed inputs are rejected', async () => {
  const { spotifyResolve } = await lib('spotify.ts')
  await withNetwork(
    () => jsonRes({}, 200),
    async () => {
      await assert.rejects(spotifyResolve('https://youtube.com/x'), (e: any) => e.message.includes('Not a Spotify URL'))
      await assert.rejects(spotifyResolve('https://open.spotify.com/'), (e: any) => e.message.includes('Not a Spotify URL'))
    },
  )
})

// ------------------------------------------------------------ preview --------

test('spotify: preview download returns the audio bytes', async () => {
  const { fetchPreview } = await lib('spotify.ts')
  const bytes = new Uint8Array([1, 2, 3, 4])
  await withNetwork(
    () => new Response(bytes, { status: 200 }),
    async () => {
      const buf = await fetchPreview('https://p.scdn.co/mp3-preview/x.mp3')
      assert.equal(Buffer.isBuffer(buf), true)
      assert.equal(buf.length, 4)
    },
  )
})
