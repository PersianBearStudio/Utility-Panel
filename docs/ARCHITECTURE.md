# Architecture and engineering decisions

This document records *why* the panel is built the way it is, including the
trade-offs the requirements forced. The requirement set included two deployment
targets with fundamentally different runtimes (Cloudflare Workers vs. ordinary
servers), six features with different runtime needs, and an explicit instruction:
**do not assume Workers have the same capabilities as a conventional VPS —
evaluate infrastructure limitations before selecting an implementation.**

## The core decision: one repository, two editions, honest capability reporting

A single codebase that runs *identically* on Cloudflare Workers and on a Node
server is not realistic here:

| Requirement | Node.js server | Cloudflare Workers |
| --- | --- | --- |
| Spawn binaries (yt-dlp) | ✅ `child_process.spawn` | ❌ no subprocess execution |
| Headless browser (inspector) | ✅ Playwright + CDP | ❌ no browser in the isolate |
| Crawl + ZIP whole sites | ✅ seconds of CPU, GB of disk | ❌ 10 ms (free) / 30 s (paid) CPU, 128 MB memory, 50 (free) / 1 000 (paid) subrequests |
| Stream large files | ✅ disk-backed, 2 GiB default | ⚠️ R2 only accepts known-length streams; no filesystem |
| HTML rewriting proxy, music APIs, auth | ✅ | ✅ both are pure `fetch` + text processing |

Trying to force one runtime to do everything would either (a) cripple the
server edition or (b) promise things on Workers that cannot work. Instead:

- **Full edition** — this Next.js 16 app (the repository root). Runs on any
  Node.js 20+ server. All six features. Persistence in SQLite via Prisma;
  artifacts on disk under `DATA_DIR`.
- **Cloudflare edition** — `cloudflare/worker.js`, a **single-file,
  zero-dependency ES module** implementing the subset that the Workers runtime
  can genuinely support (downloader → R2, proxy, music metadata/export),
  plus honest `enabled: false` markers with reasons for everything else.
- Both editions share the same design language, the same security model
  (password + signed cookie + SSRF guard + TTL cleanup) and the same capability
  endpoint shape (`/api/capabilities`), so the UI always shows the truth about
  what the current host can do.

**Why the Worker is a separate single file instead of shared modules:** the
deployment path for Workers in this project is a **token-driven script that
uploads one module directly through the Cloudflare REST API** (no wrangler, no
git checkout, no bundler on the user's machine). A single self-contained module
with an embedded UI keeps that flow one-step and removes an entire build tool
chain from the deployment story. The shared logic (URL rewriting approach, SSRF
policy, auth scheme) is intentionally mirrored rather than imported; the unit
tests pin both implementations to the same behavior.

## Full edition layout

```
src/
├── app/
│   ├── page.tsx / layout.tsx          # single-page dashboard (client sections)
│   └── api/                           # route handlers (Node runtime)
│       ├── auth/{login,logout,session}# password → signed cookie
│       ├── capabilities, system       # capability report + storage/cleanup
│       ├── downloads, downloads/[id]  # file downloader jobs
│       ├── proxy                      # universal rewriting proxy (GET/POST/…)
│       ├── archives, archives/[id]    # website archiver jobs
│       ├── videos, videos/[id]        # yt-dlp probe + download jobs
│       ├── music/{resolve,playlist,export}
│       ├── inspect, inspect/[id]      # traffic captures (in-memory)
│       └── artifact/[type]/[id]       # generic artifact streaming
├── lib/
│   ├── config.ts        # all env parsing in one place
│   ├── auth.ts          # HMAC sessions, rate limiting, IP extraction
│   ├── ssrf.ts          # URL + DNS + redirect-hop validation
│   ├── fetcher.ts       # guardedFetch (manual redirects), size-limited reads
│   ├── rewriter.ts      # URL-rewriting core shared by proxy + archiver
│   ├── proxy.ts         # cookie jar + injected client shim + header hygiene
│   ├── archiver.ts      # crawler + plan/fetch/rewrite/zip pipeline
│   ├── ytdlp.ts         # yt-dlp spawn wrapper (probe + progress + caps)
│   ├── spotify.ts       # embed API (no creds) + Web API (creds)
│   ├── soundcloud.ts    # client_id discovery + public API + streams
│   ├── inspector.ts     # Playwright/CDP capture engine (memory-only)
│   ├── jobs.ts          # job CRUD + running-task registry (cancel)
│   ├── tmpstore.ts      # TTL sweeper, artifact dirs, Job DTOs
│   └── zip.ts           # archiver-package ZIP builder
└── components/panel/    # dashboard sections (login, downloader, proxy, …)
```

Key patterns:

- **Jobs as the universal abstraction.** Every long-running feature (downloads,
  archives, videos, music exports) is a row in the `Job` table (`type`,
  `status`, `progress`, `stage`, TTL, type-specific `payload`/`result` JSON).
  The UI polls; artifacts stream from `/api/artifact/{type}/{id}`. Jobs survive
  dev-server reloads and production restarts.
- **URL rewriting with one abstraction.** `rewriter.ts` exposes an `UrlMapper`
  (`(absUrl, hint) => string | null`). The proxy maps URLs back to
  `/api/proxy?u=…`; the archiver maps them to ZIP-local relative paths. One
  implementation, two consumers, unit-tested.
- **External binaries are detected, never assumed.** `ytdlp.ts` and
  `inspector.ts` probe availability at runtime; `/api/capabilities` reports
  the truth, and the UI shows install instructions instead of broken buttons.

## Cloudflare edition layout

```
cloudflare/
├── worker.js          # everything: router, auth, SSRF, proxy, music, UI, ZIP builder
└── wrangler.toml      # manual deployment alternative (bindings + cron)
```

- Bindings: `PANEL_R2` (artifacts), `PANEL_KV` (job records + cookie jars).
- Cron trigger every 10 minutes runs the `scheduled` handler that deletes
  expired R2 objects and KV job records (the equivalent of the Full edition's
  in-process sweeper).
- Files are streamed `fetch → counting TransformStream → FixedLengthStream → R2`
  (R2 requires known-length streams; content-length-less responses are buffered
  with a 64 MB cap — an isolate-memory constraint, documented).
- The music export ZIP is built by a minimal in-file ZIP writer (stored
  entries, CRC32) because shipping a ZIP npm dependency into an upload-by-API
  single module would end the single-file property.

## Security model (both editions)

1. **Account auth (v1.1.0) + open mode (v1.2)** — while no account exists
   the panel runs in open mode: no login screen, every visitor is the owner
   (ADMIN). The first account is created once via POST /api/auth/setup
   (atomic guarded insert: only possible while the User table is empty);
   from then on sign-in is required. Passwords stored as
   PBKDF2-SHA256 hashes (600k iterations — the only KDF available in BOTH
   runtimes without shipping WASM into the single-file Worker; the hash format
   is self-describing so an Argon2id upgrade can rehash on next login).
   Sessions are opaque random tokens in an HttpOnly/SameSite=Lax/Secure cookie;
   the store keeps only SHA-256(token), so logout, password change/reset and
   account deletion revoke instantly. Roles ADMIN/USER; regular users see only
   their own jobs. Per-IP login rate limiting (5 / 10 min) and generic login
   errors close username enumeration. Full edition: accounts/sessions live in
   SQLite (Prisma User/Session models). Workers edition: a single
   `panel:users` KV document + `session:<hash>` keys with a per-user revocation
   index (KV eventual consistency documented in the worker header).
2. **SSRF guard** — every user-supplied URL passes scheme/userinfo/hostname
   checks (private, loopback, link-local, CGNAT, multicast, reserved, NAT64,
   IPv4-mapped IPv6, decimal/hex literal forms) **plus** DNS resolution
   validation **plus** re-validation on every redirect hop. Known residual
   risk: a DNS rebinding race between validation and fetch (TOCTOU). This is
   documented in SECURITY.md with the standard mitigations (bind to localhost
   or a trusted reverse proxy; the panel is single-user).
3. **Data minimization** — traffic captures never touch disk (memory + TTL),
   proxy cookie jars are in-memory (Full) or KV-with-TTL (Workers) and wiped on
   restart, job history auto-expires, sensitive headers are masked before
   anything is stored, no analytics, no third-party requests.
4. **Artifact hygiene** — everything lives under `DATA_DIR` with explicit TTLs,
  a 60 s sweeper, orphan cleanup and a manual "clean up now" action.

## Why Next.js (and not Hono everywhere)?

The Full edition needs: a component-driven dashboard, API routes with Node
runtime, SSR-free simple deployment, and excellent DX. Next.js 16 App Router
with `serverExternalPackages` for the native-adjacent deps (playwright,
archiver, cheerio) fits. A universal Hono app could share code with the
Worker, but the savings are small (the shared logic is deliberately mirrored
and pinned by tests) while the UI stack would get weaker. The Workers edition
keeps the zero-build single-file property that makes token-driven deployment
trivial.

## Testing strategy

Three layers, all used during development (all green):

1. **Unit tests** (`node --test tests/unit/`) — SSRF guard, URL rewriter,
   session signing, rate limiter, ZIP builder, and the **entire Workers
   edition against simulated bindings** (KV/R2 maps). These caught three real
   bugs before release: a Workers auth bypass (`isAuthed` promise treated as
   truthy), a cookie-parsing regex that truncated tokens at `.`, and an IPv6
   range shift error in the SSRF guard.
2. **Smoke test** (`scripts/smoke-test.mjs`) — 28 end-to-end checks against a
   running Full edition over real network I/O: auth flows, SSRF refusals,
   downloader, proxy rewriting, archiver ZIP + report, yt-dlp probe/download,
   Spotify resolution, inspector capture, system cleanup.
3. **Browser verification** — every dashboard section exercised in a real
   headless browser (login → downloader → proxy navigation clicks → archiver →
   video → music export → inspector details), recorded in TESTING.md.

For deployment tooling, `scripts/test/run-deploy-test.mjs` runs the Cloudflare
deploy script against a faithful mock of the Cloudflare API and asserts the
exact multipart upload, bindings, cron, secrets and subdomain enablement — the
script's token handling and request shapes are verified without a real token.

## Deploy-by-token design

`scripts/deploy-cloudflare.mjs` is a zero-dependency Node 18+ script. Instead
of wrapping wrangler (which assumes a checkout + build), it speaks the REST
API directly:

1. `POST /user/tokens/verify` → token validity
2. `GET /accounts` → account id (multi-account picker)
3. permission probes (scripts/KV/R2 list endpoints) with precise failure text
4. R2 bucket create-or-reuse, KV namespace create-or-reuse
5. `PUT /workers/scripts/{name}` — multipart: `metadata` (main_module,
   compatibility_date, r2_bucket + kv_namespace bindings) + `worker.js` module
6. `PUT …/schedules` — cleanup cron
7. obsolete secrets removal (`PANEL_PASSWORD`, `SESSION_SECRET` — unread
   since v1.1.0; real secrets like `SPOTIFY_*` are never touched)
8. subdomain enablement + `/api/health` polling + final URL

The token lives only in memory for the API calls; it is never echoed, logged or
written (the mock-based test asserts this). Users can delete the token
immediately after deployment.

## Known trade-offs

- **Mirror logic instead of shared modules** between editions: some drift risk,
  mitigated by unit tests pinning both editions to the same behavior matrix.
- **Rewriting proxy, not a remote browser**: WebSocket sites partially break;
  the alternative (streaming a remote browser) is a different, much heavier
  product and still impossible on Workers.
- **Archiver keeps JS as-is**: rewriting inside JavaScript is unreliable;
  the honest report lists what still needs the network instead of pretending.
- **Workers downloader buffers length-less streams at 64 MB**: isolate memory
  is 128 MB; documented, with the Full edition recommended for such files.
- **Login rate limiting is in-process memory** (Full): a restart clears the
  counters — acceptable for a single-user panel behind HTTPS.

## Internationalization (English + Persian, added v1.2)

**Full edition** — a small, dependency-free i18n layer in `src/i18n/`:

- `en.ts` is the source of truth: a **flat object with dotted string keys**.
  `type Messages = typeof en` derives the exact key union for free.
- `fa.ts` declares `const fa: Messages` — the TypeScript compiler **fails
  the build if a single translation is missing**; drift is impossible.
- `index.tsx` provides `I18nProvider` + `useI18n()` with `t(key, params)`
  interpolating `{placeholders}`, and flips `<html dir/lang>` so the entire
  layout becomes RTL for Persian. Tailwind is used exclusively through
  **logical classes** (`ms-`/`me-`/`ps-`/`pe-`/`text-start`/`rounded-s-*`),
  so no per-language stylesheets are needed.
- The language choice persists in `localStorage` (`panel-lang`); first
  visit follows the browser locale. Switching is pure client state — no
  navigation, no reload, running jobs keep polling.
- Latin technical values stay verbatim; numbers/sizes/durations are
  wrapped in Unicode bidi isolates (U+2066/U+2069) so "0 B" renders
  correctly inside RTL sentences.
- Persian typography uses the bundled **Vazirmatn** font (SIL OFL 1.1,
  `public/fonts/`, self-hosted — no CDN, no third-party requests),
  loaded only when the UI direction is RTL.
- API responses remain English (they carry precise recovery guidance);
  `localizeApiError()` translates the common client-side failure shapes.

**Cloudflare edition** — the single-file UI carries an inline `{en, fa}`
dictionary; `data-i18n` / `data-i18n-ph` attributes map static elements,
  `T(key, vars)` drives dynamic strings, CSS uses logical properties
  (`margin-inline-start`), and the same `localStorage` key keeps both
  editions in sync on the same browser.
