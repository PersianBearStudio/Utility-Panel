# Changelog

All notable changes to Utility Panel. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
does not yet use semantic versioning tags (a LICENSE decision is pending
before the first public tag).

## [1.2.0] — 2026-12-08

The first GitHub-ready release. Bilingual UI, Deployment Center, and honest
reporting of every platform limitation.

### Added

- **Complete Persian (فارسی) UI with full RTL layout** for both editions —
  language toggle (EN / فا), per-browser persistence, bundled Vazirmatn font
  (SIL OFL 1.1), type-checked dictionaries (a missing translation fails the
  build), Unicode bidi isolates so numeric values render correctly inside
  RTL text.
- **Deployment Center** with three independent paths: (1) a guided
  Cloudflare wizard — one click opens Cloudflare with every permission
  preconfigured, the user confirms the token, then the wizard provisions
  R2 + KV, uploads the worker, publishes the workers.dev URL, creates the
  first administrator and verifies the live deployment with real checks
  (idempotent — retries never duplicate resources); (2) self-hosted
  deployment with live diagnostics and non-destructive update instructions;
  (3) an AI-agent prompt generator that instructs an agent to deploy the
  existing project (never rebuild it).
- **Accounts & roles** (both editions, same PBKDF2-SHA256/600k algorithm):
  open mode on first run, one-time first-account setup, username/password
  sign-in, admin user management, per-user job isolation, login rate
  limiting, no username enumeration. Account stores are interchangeable
  between editions.
- Feature-by-feature integration test suite
  (`scripts/test/feature-e2e.mjs`, 36 checks over real network I/O),
  Spotify live checks (`scripts/test/spotify-live-test.mjs`),
  auth API tests (57 checks) and Deployment Center tests (38 checks).
- `.env.example` with every tunable documented; `docs/MUSIC.md`,
  `docs/API.md`, `docs/ATTRIBUTIONS.md`.

### Changed

- **Spotify integration updated for the February 2026 Web API change:**
  `GET /users/{id}/playlists` was removed for standard apps, so profile
  links now explain the removal (and the workaround) instead of implying
  that free credentials suffice; playlist resolution tries the Web API
  (old endpoint, then the renamed `/playlists/{id}/items` with the new field
  shapes) and falls back to the public embed page, so public playlists keep
  working without credentials; invalid credentials, expired tokens and rate
  limits are reported precisely, and credentials never appear in errors.
- **SoundCloud client_id discovery hardened:** scans up to 20 player bundles
  (sndcdn.com assets first) instead of the first five homepage scripts —
  discovery worked again against the current soundcloud.com layout.
- Cloudflare edition: version reporting aligned (1.2.0), embed-form Spotify
  URLs accepted, profile errors aligned with the Node edition.

### Security (final pre-release audit)

- **Web proxy isolation (both editions):** proxied pages are now served with
  a strict CSP `sandbox` and rendered in an iframe *without*
  `allow-same-origin`, so their JavaScript runs with an opaque origin and
  can no longer reach panel APIs, cookies or storage with the signed-in
  user's credentials (previously: a malicious page browsed through the
  proxy could silently create an administrator account — an account-takeover
  vector, now closed and covered by a real-browser regression test).
  Sub-resources authorize through short-lived, SHA-256-hashed **scoped
  proxy tokens** valid only for `/api/proxy`; third-party cookie jars are
  now strictly per account / per anonymous visitor (open-mode visitors no
  longer share one jar); the client shim gained in-memory
  `document.cookie`/`localStorage` substitutes so sites keep working
  inside the sandbox, and `</script>` can no longer break out of it.
- **SSRF guard coverage completed (Full edition):** the traffic inspector
  and the video downloader now run every submitted URL through the full
  guard (scheme + literal + DNS resolution); previously both could reach
  internal/loopback/metadata addresses.
- **SSRF bypass fixed (Workers edition):** IPv4-mapped IPv6 addresses in
  URL-canonicalized hex form (`[::ffff:7f00:1]`) and NAT64 literals slipped
  past the hostname blocklist — now parsed and folded into the IPv4 range
  checks (same range tables as the Full edition). A TEST-NET-3 range typo
  (blocking 203.113.x instead of 203.0.113.x) was fixed in both editions;
  CGNAT 100.64.0.0/10 added.
- **Workers edition: music exports were unreachable** — the UI linked every
  job to `/api/downloads/<id>/file`, which only served `download`-type
  jobs, so finished ZIPs 404'd. The artifact route now serves music-export
  jobs (regression-tested).
- **Workers edition hardening:** Spotify preview fetches capped at 16 MB
  (was an unbounded in-memory buffer), login rate-limiter buckets now
  expire (no unbounded map growth), job listing/cleanup/delete iterate all
  KV pages (previously only the first 1000 keys were ever visible/cleaned),
  wrangler.toml no longer instructs users to set secrets the worker does
  not read.
- **Login rate limiting per username** (Full edition) in addition to per
  IP — spoofed `X-Forwarded-For` can no longer bypass the limit.
- **Request body size caps** (1 MiB) on every mutating endpoint (Full
  edition) — self-hosted route handlers ship without a default body limit.
- **Database split across locations fixed (Full edition):** with the
  documented relative `DATABASE_URL=file:db/custom.db`, the Prisma CLI
  resolved the file against `prisma/` while the production standalone
  server re-anchored it into `.next/standalone/` — a directory wiped by
  every rebuild, so a fresh install silently lost all accounts on its
  next `npm run build`. Relative SQLite paths are now normalized against
  the project root in the app (`src/lib/db.ts`) and in every `db:*` script
  (via `scripts/db.mjs`), and `server-install.sh` pins `DATABASE_URL` /
  `DATA_DIR` to absolute paths on first install (documented in
  DEPLOY-SERVER.md). Verified end-to-end: install → first account →
  rebuild + non-destructive update → account still logs in.
- **Diagnostics hygiene:** `DATABASE_URL` is credential-masked before it
  is embedded in the AI-agent deploy prompt or returned by the server
  diagnostics endpoint; the public `/api/capabilities` endpoint no longer
  echoes raw tool errors (which could contain server binary paths); the
  traffic inspector masks a wider set of sensitive header names.

### Fixed

- Workers edition UI version string (reported 1.1.0).
- CI workflow YAML syntax error (`branches: ain, master]`).

### Security

- No secrets in the repository; tokens are held in server memory only
  (auto-discarded); SSRF guard on every user-supplied URL and each redirect
  hop; sensitive headers masked in inspector captures. Details:
  [docs/SECURITY.md](docs/SECURITY.md).

## [1.1.0] — earlier

Authentication moved from a fixed `PANEL_PASSWORD` to the account system
(User/Session tables; KV documents on the Workers edition). The legacy
`PANEL_PASSWORD` and `SESSION_SECRET` variables are no longer used.

## [1.0.x] — earlier

Initial feature set: downloader, proxy, archiver, video downloader, music
manager, inspector; Cloudflare Workers edition.
