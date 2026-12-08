# Feature matrix — what works, what does not, and why

This document is deliberately blunt. Nothing is listed as working unless it was
implemented and exercised by the test suites in [TESTING.md](TESTING.md).

Legend: ✅ works · ⚠️ works with meaningful limitations · ❌ not available in that edition

## Cloud file downloader

| | Full | Cloudflare |
|---|---|---|
| Status | ✅ | ✅ |

- Direct `http(s)://` URLs with redirects (≤ 5 hops, each re-validated), content-disposition
  and URL-path based filenames, byte-accurate progress, cancel, per-file size cap
  (default 2 GiB full / 1 GiB worker), TTL cleanup (default 60 min).
- SSRF guard refuses private/loopback/metadata addresses (v4 + v6 + mapped + decimal forms).
- **Limitations (both editions):** login-gated or cookie-gated sources, and sources that
  block datacenter IPs, will fail. No authentication is attempted or spoofed.
  In the Workers edition, files without a `Content-Length` header are buffered in
  memory and capped at 64 MB (Workers' 128 MB isolate limit).

## Web proxy

| | Full | Cloudflare |
|---|---|---|
| Status | ⚠️ best-effort by design | ⚠️ best-effort by design |

- Server fetches the page, rewrites every URL-bearing attribute, `srcset`, inline
  styles and `<style>` blocks, CSS `url()`/`@import`, strips CSP/frame-busting headers,
  injects a client shim that patches `fetch`, `XMLHttpRequest`, `window.open`,
  History API, form submissions, dynamically-set `src/href/action` attributes, and
  adds a click-interceptor that catches links created via `innerHTML`.
- Cookies: per-account in-memory jar (Full) / KV jar (Cloudflare), `Set-Cookie`
  domain/path normalized, cookies replayed per host (per anonymous visitor
  while the panel runs in open mode).
- Proxied pages run inside a **strict sandbox** (opaque origin): their
  JavaScript can never read panel cookies, storage or APIs — sub-resources
  authorize through a short-lived scoped proxy token embedded in the
  rewritten URLs. See [SECURITY.md](SECURITY.md).
- POST forms (url-encoded) pass through; Range headers pass through for media.
- **What partially breaks (inherent to a rewriting proxy):**
  - **WebSocket traffic** (chat, live updates) is not proxied.
  - **Service workers** of the target site are not intercepted.
  - Sites that navigate via raw `location.href = "https://site.com/..."` assignments
    in JS (few; links, pushState, fetch and XHR are patched) leak out of the proxy.
  - `document.cookie` and `localStorage` are in-memory fakes inside the
    sandbox: they work within a page load, but do not persist across
    navigations (or into the panel's own storage — by design).
  - On the Cloudflare free plan the **50-subrequest limit** means a proxied page plus
    its rewritten assets can exhaust the per-invocation budget on heavy pages.
  - Complex SPAs with anti-bot/anti-framing heuristics may refuse to render.

## Offline website archiver

| | Full | Cloudflare |
|---|---|---|
| Status | ✅ (with honest report) | ❌ not possible |

- Same-host crawl up to `maxPages` (default 5, max 30) + up to 400 static assets
  (CSS/JS/images/fonts/media, incl. cross-origin CDN assets because real sites
  host them elsewhere), CSS `@import`/`url()` recursion, URL→local-path mapping
  with collision guards, relative-path rewriting for ZIP portability, `report.json`
  inside the ZIP plus a UI report: pages, assets, external references, robots skips,
  warnings, and a `full`/`partial` offline assessment.
- `robots.txt` respected by default (toggleable — you are responsible for use).
- **What the report is honest about:** JavaScript is kept as-is, so any runtime-built
  URL and every call to live APIs remains a **live external dependency** (listed);
  server-rendered/dynamic content depends on the original backend; logins are not
  captured. "Partial" is the normal result for most modern sites.
- **Why ❌ on Cloudflare Workers:** crawling requires many sequential subrequests
  (50/request on the free plan, 1 000 on paid), building a ZIP of a whole site
  exceeds the 128 MB isolate memory, and the 10 ms (free) / 30 s (paid) CPU budget.
  This cannot be fixed by cleverness; it is the platform.

## Video downloader

| | Full | Cloudflare |
|---|---|---|
| Status | ✅ | ❌ not possible |

- Wraps the installed `yt-dlp` binary (probed at runtime; the panel reports its
  version, ffmpeg availability and a precise error if missing). Two-step flow:
  probe (`-J` metadata + format list) → download (format selection, progress
  parsing, size cap, cancel, TTL cleanup). Playlists are refused; single videos only.
- **Platform reachability depends on the host IP reputation.** During development
  from a datacenter IP, YouTube returned its "Sign in to confirm you're not a bot"
  challenge and TED returned 403-ASN; a generic MP4 source worked. This is
  platform-side bot protection, not a panel bug. The same code on a clean IP works.
  Optional: point `YTDLP_COOKIES_FILE` at a cookies.txt you own for
  logged-in-but-legal sources.
- **No DRM circumvention** — yt-dlp only exposes publicly streamable formats.
- **Why ❌ on Cloudflare Workers:** Workers cannot execute the yt-dlp binary
  (or any subprocess).

## Music and playlist manager

| | Full | Cloudflare |
|---|---|---|
| Metadata + browsing | ✅ | ✅ |
| Export audio | ⚠️ previews/streams only | ⚠️ previews/streams only |

- **Spotify:** playlist/album/track links work with **no credentials** via the
  public embed API (title, artist, duration, cover, 30-second public preview MP3
  URL). Full details and current API limitations:
  [MUSIC.md](MUSIC.md).
- **Spotify profiles (changed February 2026):** Spotify removed
  `GET /users/{id}` and `GET /users/{id}/playlists` from the Web API for
  standard apps with no replacement. Profile browsing now requires app
  credentials (`SPOTIFY_CLIENT_ID/SECRET`) **and** an app approved for Extended
  Quota; standard free apps get a clear, honest error with a workaround
  (open the profile in Spotify, paste one of its playlist links). Playlist,
  album and track links are unaffected and need no credentials.
- **SoundCloud:** profile/playlist/track discovery through the public web API
  (client_id auto-discovered from the web player bundles — sndcdn.com asset
  scripts are scanned first, up to 20 candidates, cached 24 h — or pinned via
  `SOUNDCLOUD_CLIENT_ID`). Exports capture the **public progressive MP3
  stream** the web player itself serves; HLS-only tracks export metadata only.
- ZIP export contains selected audio (when available and selected), annotated
  `metadata.json` and `playlist.m3u`.
- **What is deliberately NOT available:** Spotify full-track audio is DRM-protected
  and is never downloaded or attempted. Nothing bypasses subscription gates.
- **Known environment restriction:** soundcloud.com blocks many datacenter IP
  ranges with HTTP 403 at the CDN level; from such hosts the SoundCloud feature
  fails at the network layer until run from an unblocked IP. (In the development
  sandbox SoundCloud resolved successfully, including a 4-playlist profile.)

## Network traffic inspector

| | Full | Cloudflare |
|---|---|---|
| Status | ✅ | ❌ not possible |

- Loads the URL in headless Chromium (Playwright) and captures **every** request
  through CDP (`Network.*` events) — including JS-generated XHR/fetch — with URL,
  method, resource type, status, content type, transferred bytes, TTFB/total
  timing, remote IP, cache state and request/response headers.
- Cookie/authorization/API-key header **values are masked before storage**;
  captures are kept **in memory only** and auto-deleted after 30 minutes
  (never written to disk). Optional lazy-load scroll trigger, page screenshot
  preview, console error log, JSON export.
- **Why ❌ on Cloudflare Workers:** no headless browser exists in the Workers runtime.

## Cross-cutting

- **Auth (v1.1.0 + open mode v1.2):** username/password accounts in both
  editions, **open mode by default** (no login screen while no account
  exists; the first `POST /api/auth/setup` ends it), admin-only user
  management (create/roles/resets/delete), PBKDF2-SHA256 password hashes,
  HttpOnly session cookies (12 h), per-user job isolation, 5-attempt/
  10-minute per-IP login rate limit, generic login errors (no username
  enumeration).
  The Workers edition survived an auth-bypass bug during development **because
  the unit tests caught it before release** (see [TESTING.md](TESTING.md)).
- **SSRF guard:** both editions validate schemes, userinfo, hostname literals
  (v4/v6/private/loopback/link-local/metadata/NAT64/decimal forms) and DNS
  resolutions; every redirect hop is re-validated.
- **Temporary storage:** explicit TTLs, 60 s sweeper (Full) / cron trigger
  (Cloudflare), manual "clean up now" button, orphan cleanup, 24 h job history.
- **No third-party analytics, no CDN fonts, no telemetry.**
- **Languages (v1.2):** the whole interface ships in **English and Persian
  (فارسی)** with a full RTL layout in Persian. A compact, type-checked i18n
  layer (`src/i18n/`) powers the Full edition (React); the Cloudflare edition
  carries an equivalent inline dictionary. The choice persists per browser
  (`localStorage`), and switching does not reload the page or disturb any
  running job. Latin technical values (URLs, ids, sizes, code) stay verbatim;
  numeric values are wrapped in Unicode bidi isolates so they render
  correctly inside RTL sentences. Persian uses the bundled Vazirmatn font
  (SIL OFL 1.1, `public/fonts/`).
- **API error language:** the API itself returns English messages (they carry
  precise recovery guidance); the UI translates the common client-side cases
  and shows server guidance verbatim.
