# Music integrations — how they work, and their real API limitations

This document explains exactly how the Spotify and SoundCloud integrations
work, which external APIs they use, and — importantly — the **current**
limitations imposed by those platforms (verified December 2026). The panel
never bypasses DRM or subscription gates.

## Spotify

### Two access paths

| Path | Needs credentials? | Provides |
| --- | --- | --- |
| Public embed pages (`open.spotify.com/embed/...`) | **No** | playlist/album/track title, artist, duration, cover art, and the **public 30-second preview MP3** (the same sample the Spotify web player plays) |
| Official Web API (`api.spotify.com/v1`) | Yes — `SPOTIFY_CLIENT_ID` + `SPOTIFY_CLIENT_SECRET` (free app) | playlist **metadata** (`GET /playlists/{id}`) and — only for apps that still have access — the old `/playlists/{id}/tracks` endpoint or profile playlist listing |

The panel prefers the Web API when credentials are configured and
**always falls back to the embed page**, which is the only public surface that
still reliably serves full track lists for arbitrary public playlists.

### What changed in February 2026 (and how the panel answers it)

Spotify's [February 2026 Web API change](https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide)
removed or renamed several endpoints for standard (Development Mode) apps:

| Capability | Before | After (standard apps) | Panel behavior |
| --- | --- | --- | --- |
| Browse any public profile (`GET /users/{id}/playlists`) | worked with client credentials | **removed, no replacement** (only Extended-Quota apps keep it) | profile links return a clear error explaining the removal **and** the workaround: open the profile on spotify.com and paste one of its playlist links |
| Playlist tracks (`GET /playlists/{id}/tracks`) | worked | **renamed to `/playlists/{id}/items`** and contents are only served for playlists the authenticated user owns/collaborates on | with credentials the panel tries the old endpoint, then the renamed one; when neither serves contents it uses the **embed page**, so public playlists keep working |
| Playlist metadata (`GET /playlists/{id}`) | worked | still works (field renames: `tracks.total` → `items.total`) | both field shapes are read |
| Search limit | 50/page | 10/page | not used by the panel |

Only **Extended-Quota** apps (a special Spotify approval, unrelated to the
free tier) keep the old endpoints. If your app has Extended Quota and you set
`SPOTIFY_CLIENT_ID`/`SPOTIFY_CLIENT_SECRET`, Spotify profile browsing works
end-to-end; the panel surfaces the precise HTTP status and the recovery path
when it does not.

### Error handling

- Missing credentials + profile link → explains what is needed and what still works.
- Invalid credentials (HTTP 400/401 from the token endpoint) → clear message;
  **the secret is never echoed** back in any error, log or response.
- Expired token (HTTP 401 from the API) → the token cache is refreshed and
  the call retried once automatically.
- Rate limit (HTTP 429) → the message includes the retry-after window.
- Removed endpoint (HTTP 403/404 on profile listing) → the February-2026
  explanation with a practical workaround.
- Private/deleted playlist (HTTP 404 on the embed page) → asks whether the
  link is public.

### What is deliberately not possible

Spotify full-track audio is DRM-protected. The panel only ever fetches
metadata and the public 30-second preview samples. No DRM circumvention is
attempted or supported.

## SoundCloud

- Uses the **public web API** (`api-v2.soundcloud.com`) with a `client_id`.
  App registrations are closed, so the panel discovers the current web
  player's `client_id` by scanning the `*.sndcdn.com/assets/*` bundles
  referenced from the soundcloud.com homepage (up to 20 scripts, app bundles
  first), and caches it for 24 h. Set `SOUNDCLOUD_CLIENT_ID` to pin a
  known id if discovery is blocked from your IP.
- Profiles, playlists and tracks resolve through the public API; exports
  capture the **public progressive MP3 stream** the web player itself serves
  (HLS-only tracks export metadata only).
- Known platform restriction: soundcloud.com's CDN blocks many datacenter IP
  ranges with HTTP 403. From a blocked host every SoundCloud request fails
  at the network layer; the error says so explicitly.

## Credentials configuration

**Full edition (Node.js):** copy `.env.example` to `.env` and set
`SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` / `SOUNDCLOUD_CLIENT_ID`.
Create a free Spotify app at <https://developer.spotify.com> to get the
client id/secret.

**Cloudflare edition (Workers):**

```bash
npx wrangler secret put SPOTIFY_CLIENT_ID
npx wrangler secret put SPOTIFY_CLIENT_SECRET
# optional:
npx wrangler secret put SOUNDCLOUD_CLIENT_ID
```

Credentials are only read from the environment on the server. They are never
written to the database, never logged, never returned by any API, and never
included in any generated artifact or the AI-agent deployment prompt.

## Verification

- Unit tests (`node --test tests/unit/spotify.test.ts`, all network mocked):
  URL parsing, profile success, missing/invalid credentials, removed-endpoint
  errors, rate limits, token refresh + retry, playlist fallbacks for both old
  and renamed endpoint shapes, preview download.
- Live integration checks (`node scripts/test/spotify-live-test.mjs`) hit the
  real Spotify embeds and SoundCloud API and verify actual content (track
  counts, preview URLs, credential-free operation). Profile browsing with
  real credentials requires an Extended-Quota app and was therefore verified
  only against mocked API responses.
