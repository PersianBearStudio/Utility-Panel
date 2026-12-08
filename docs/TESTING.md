# Testing

Nine independent suites, all green at release time (plus a real
`wrangler dev` boot check of the Workers edition and bilingual browser
verification). Run them in this order.

## 1. Unit tests — `npm run test:unit`

```bash
npm run test:unit        # node --test tests/unit/*.test.ts
```

82 tests → **90 tests** in the final release build, no network needed for most
cases (a few hit example.com):

- `tests/unit/lib.test.ts` — Full edition internals: SSRF
  scheme/userinfo/literal validation, private v4/v6 + mapped + decimal
  forms, redirect-target validation, URL rewriter (attributes, srcset, inline
  styles, non-http schemes untouched), CSS url()/@import rewriting,
  PBKDF2 hash/verify roundtrip (unique salts, no plaintext, malformed hash
  handling), password/username validation rules, login rate limiter (per IP
  **and** per username), ZIP builder magic numbers, and the scoped proxy
  token store (issue/reuse/revoke, per-visitor open-mode tokens, URL
  embedding).
- `tests/unit/worker.test.ts` — the entire Cloudflare Workers edition run
  against simulated KV/R2 bindings: health, open mode on a fresh install
  (full anonymous access until the first account exists), the full account
  system (one-time setup + duplicate prevention, generic login errors,
  logout + session invalidation, admin user management, per-user job
  isolation, last-admin protection, password resets with session revocation,
  rate limiting), SSRF refusals **including the IPv4-mapped-IPv6 hex forms,
  NAT64, CGNAT and TEST-NET ranges**, proxy HTML rewriting + shim injection
  **inside a strict CSP sandbox with a scoped token**, token-only proxy
  authorization (logout revokes it; it grants no other API), per-visitor
  open-mode tokens that die when open mode ends, music-export ZIPs served
  by the artifact route, capabilities honesty, UI serving, download flow
  into the fake R2 (owner-tagged), cron-style cleanup, ZIP header magic.
- `tests/unit/cloudflare-deploy.test.ts` — the Deployment Center wizard
  engine (`src/lib/cloudflare-deploy.ts`) against an in-process mock of the
  Cloudflare API + the deployed panel: token hygiene (`redactToken`,
  masked tokens, token-in-error-message redaction), connect (accounts,
  bad-token failure keeps nothing), permission probes, **idempotent
  provisioning on retry (no duplicate bucket/KV after a mid-step failure)**,
  multipart module upload with correct bindings + cron, **non-destructive
  redeploy** (custom limit vars preserved, obsolete secrets removed, real
  secrets kept), workers.dev publishing, **real verification**
  (health/capabilities/login roundtrip incl. set-cookie parsing),
  first-admin flow (409 handled), config validation + downstream reset,
  disconnect/expiry behavior.
- `tests/unit/spotify.test.ts` — the Spotify integration with **all network
  mocked**: URL parsing (playlist/album/track/user, spotify: URIs, embed
  URLs, invalid hosts), profile success with credentials, missing
  credentials message, invalid credentials (secret never echoed), removed
  endpoint (404/403 → the February-2026 explanation), rate limit (429 with
  retry window), expired token → refresh + single retry, token caching,
  playlist resolution via embed without credentials, Web API playlist with
  the old endpoint shape, fallback to embed when the renamed `/items`
  endpoint serves no contents, the renamed shape when it does, dead
  playlist links, preview download.

**These tests caught three real bugs before release:**
1. a Workers auth bypass — `isAuthed()` returned a Promise, which is always
   truthy, so `requireAuth` let everything through;
2. a cookie-parsing regex that truncated session tokens at the `.` separator
   (every logged-in request would have been rejected in production);
3. an IPv6 range shift error that made `fe80::/10` / `fc00::/7` unblocked.

The final pre-release security audit added a fourth: the new
"logout revokes scoped proxy tokens" test exposed that the Workers logout
handler deleted the session row *before* reading its owner, so nothing was
revoked.

## 2. End-to-end smoke test — `npm run test:smoke`

Run against a *running* Full edition (dev or production):

```bash
SMOKE_USERNAME='admin' SMOKE_PASSWORD='your-account-password' node scripts/smoke-test.mjs http://localhost:3000
# flags: --skip-video (skip yt-dlp if not installed), --skip-network (offline)
```

28 checks over real network I/O: health, wrong-password rejection,
unauthenticated-refusal, login, capabilities, SSRF refusals (loopback,
metadata IP, IPv6), file download (job → artifact bytes), proxy HTML +
rewriting, archiver (job → ZIP → report assessment), video probe → format
download → artifact, Spotify playlist resolution (50 tracks) + profile
error path, inspector capture with masked headers, system cleanup.

Credential discovery: env vars `SMOKE_USERNAME` / `SMOKE_PASSWORD`, or
`.env` / `.env.local` next to the repo. They must be an existing panel
account (since v1.1.0 authentication uses accounts, not a fixed password).

## 3. Auth API integration test — `npm run test:auth`

`node scripts/test/auth-api-test.mjs` boots a dedicated dev server on
port 3210 with a throwaway SQLite database and exercises the complete
account system over real HTTP — 58 checks: open mode on a fresh install
(anonymous access granted, ends with the first account), one-time setup
(+ duplicate prevention, validation), login (unknown username vs wrong
password give identical errors), logout + session invalidation, admin user
management (duplicate usernames, short passwords, no hashes in responses),
role-based access (403 for regular users on /api/users), user isolation
(own jobs only; admin sees all with owner labels; foreign artifacts
404), role changes + last-admin protection, admin password resets
(session revocation), self-service password change (current session
kept, others revoked), account deletion (sessions + jobs removed) and
login rate limiting (429 after 5 failures — and the same username stays
blocked even from a spoofed IP).

## 5. Deployment Center API test — `npm run test:deploy`

`node scripts/test/deploy-center-api-test.mjs` boots the mock Cloudflare API
(:9401) plus a dedicated dev server on :3220 with a throwaway database and
the wizard engine pointed at the mock, then exercises the whole Deployment
Center surface over real HTTP — 38 checks:

- **RBAC**: open mode acts as owner; after setup anonymous gets 401 and the
  USER role gets 403 on every `/api/deploy/cloudflare/*` endpoint;
- the full wizard flow (connect → account → configure → provision → deploy →
  publish → verify → first admin) against the mock API;
- **idempotent retries** (provision twice: bucket + KV reused, no duplicate
  resource created) and recovery (bad token / unknown step / expired wizard
  → 400 with a hint);
- **non-destructive redeploy**: a customized limit var is preserved, a real
  secret (SPOTIFY_CLIENT_ID) is kept while obsolete ones are removed;
- **real verification**: health + capabilities + login roundtrip asserted
  from the API responses;
- **token hygiene**: the API token appears in no response body of the whole
  run and in no URL the panel requested.

## 7. Feature-by-feature integration suite — `node scripts/test/feature-e2e.mjs`

36 checks over **real network I/O and real artifacts** against a running
Full edition: downloader (real fetch, artifact bytes verified, invalid URL,
SSRF, unreachable host, malformed JSON), proxy (real site + rewrite markers,
missing param, SSRF), archiver (real crawl → ZIP unpacked and contents
verified), video (real yt-dlp probe → download → MP4 magic bytes verified,
non-video URL error), music (real Spotify playlist 50 tracks, real
SoundCloud profile, metadata-only export → ZIP contents verified,
unsupported URL), inspector (real headless-Chromium capture with screenshot,
JSON export parity, delete, unreachable-site refusal), Deployment Center
(diagnostics, real agent-prompt generation with a secrets scan, wizard error
paths), system (usage, cleanup), generic API behavior (404/405).

## 7b. Proxy sandbox browser test — `node scripts/test/proxy-browser-e2e.mjs`

7 checks in a **real headless Chromium** against a running Full edition:
the panel UI loads, the proxy iframe is sandboxed **without
`allow-same-origin`**, the proxied page renders inside it, and — the
security property — the framed document's principal is opaque
(`window.origin === "null"`) and its JavaScript **cannot touch
`parent.document` or panel cookies** (the account-takeover vector is
closed), while `document.cookie`/`localStorage` are shimmed in-memory so
sites keep working.

## 8. Spotify/SoundCloud live checks — `node scripts/test/spotify-live-test.mjs`

6 checks against the real Spotify/SoundCloud (no mocks): playlist/album/track
resolution with track counts and preview URLs, the honest profile error, a
credential-leak scan of responses, and the SoundCloud profile (or an explicit
platform-blocked report when the host IP is on the CDN blocklist).

## 9. Deploy-script test — `node scripts/test/run-deploy-test.mjs`

Runs `scripts/deploy-cloudflare.mjs` against a local mock of the Cloudflare
API (`scripts/test/mock-cloudflare.mjs`) that implements token verify,
accounts, permission probes, R2/KV creation, the multipart module upload
(validates `metadata` + ES module content), schedules, secrets, and the
workers.dev subdomain flow. Asserts 13 outcomes including:

- the multipart upload carries `PANEL_R2`/`PANEL_KV` bindings and
  `main_module: worker.js`,
- the cleanup cron is set,
- the obsolete `PANEL_PASSWORD` + `SESSION_SECRET` secrets are deleted
  (auth is account-based since v1.1.0),
- **the API token never appears in any output**.

## Browser verification (manual, recorded at release)

Every dashboard section was exercised in a real headless browser: admin
login → Users section (account table, create user, self-action guards) →
regular-user login (Users section hidden — RBAC in the UI) → System →
Account (change password; old password then rejected, new one works) →
downloader list empty for the second user (isolation visible in the UI) →
overview cards → downloader (submit → live progress → artifact) → proxy
(iframe rendering, in-page link click staying inside the proxy) → archiver
(ZIP + report badges) → video (probe → format table → download → save) →
music (Spotify playlist → 50 tracks → select all → export → 12.5 MB ZIP) →
inspector (capture → stats → request detail dialog → masked headers) →
system (cleanup now). Mobile viewport (375×812) layout checked as well.
No console or page errors during the recorded run.

The **Deployment Center** was exercised the same way: Deployment nav entry
(open mode → visible; USER role → hidden) → Cloudflare wizard driven through
all six steps in the browser (token connect → auto account select +
permission chips → storage → worker code → URL → first administrator →
verify: *health: ok, capabilities: ok, login: ok*) → Server tab (live
diagnostics, requirement table, copy-paste install/update blocks) → AI agent
tab (server + cloudflare prompts generated from the actual deployment,
copy/download) — no console or page errors.

The installer was exercised end-to-end as well: `server-install.sh install`
(full production build; the standalone server boots and answers
/api/health; `.env` + database byte-identical afterwards) and
`server-install.sh update` (DB backup created, database + data/ + .env
untouched, row counts unchanged). The systemd branch is skipped in
containers via `PANEL_SKIP_SERVICE=1` (documented in the script).

## Bilingual + RTL browser verification (recorded at release)

Both editions were driven in a real headless browser in **English and
Persian**: language toggle (EN / فا) flips `<html dir/lang>` without a reload,
the choice persists in `localStorage` across reloads, and switching back
works. The Persian layout was visually verified right-to-left (sidebar on
the right, mirrored header), with the bundled Vazirmatn font rendering
correctly (no tofu/broken joining), numeric values intact inside RTL
sentences (Unicode bidi isolates), mixed Persian/Latin text (URLs, ids,
commands) rendering correctly, and a 390 px mobile viewport with the bottom
tab bar and no horizontal overflow. The Workers edition UI was verified
with its own inline dictionary (41 `data-i18n` elements + `فا` toggle).

## Workers edition runtime verification (`wrangler dev`)

The Cloudflare edition was booted with real local R2/KV bindings via
`bunx wrangler dev --local`: UI serving (bilingual), open-mode session,
capabilities (honest archiver/video/inspector "not possible" reasons), a
**real download** (network → R2 → job ready → artifact bytes matching),
SSRF refusal, invalid-body handling, real Spotify playlist resolution
(50 tracks + previews), the honest profile error, real proxying, 404
routing, first-admin setup + login, and admin user listing — 12/12 checks.
Note: `GET /api/downloads` is a Full-edition route; the Workers edition
lists jobs via `GET /api/jobs` (documented in COMPATIBILITY.md).

## CI suggestion

The repository ships a ready workflow at `.github/workflows/test.yml`
(GitHub Actions; see the file for the exact matrix). A minimal equivalent:

```yaml
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - run: npm install
      - run: npm run test:unit
      - run: npm run db:push && npm run build
        env: { DATABASE_URL: 'file:${{ github.workspace }}/db/test.db' }
      - run: node scripts/test/run-deploy-test.mjs
      - run: node scripts/test/deploy-center-api-test.mjs
```

(The smoke test needs a running instance and real network access; run it
nightly or on demand.)
