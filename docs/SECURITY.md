# Security notes

The panel runs on infrastructure you control and can reach into your
network's egress path, so its security posture matters. Here is the honest
model, what is protected, and what is deliberately out of scope.

## Threat model

- **Primary asset:** the server's network identity (its IP can be used to
  fetch things on your behalf) and temporary artifact storage.
- **Primary adversary:** anyone who can reach the panel URL and try to log
  in; any malicious target site the panel fetches *for* an authenticated user.
- **Out of scope:** untrusted multi-tenant operation. Accounts exist and
  regular users are isolated from each other (see Authorization below), but
  the panel is designed for a small trusted group — administrators can see
  and manage all jobs, and there is no per-user quota system.

## Protection inventory

### Authentication
- **Open mode by default:** while **no account exists at all**, the panel
  runs wide open — no login screen, every visitor acts as the owner (ADMIN).
  This is the intended single-owner behavior; restrict network access to the
  panel URL accordingly (bind to localhost / LAN, or front it with your own
  reverse-proxy auth). Creating the first account ends open mode permanently.
- Username + password accounts (**no fixed panel password anymore**; the
  `PANEL_PASSWORD` mechanism was removed in v1.1.0).
- The first account is created once via `POST /api/auth/setup` (the endpoint
  is permanently disabled afterwards, HTTP 409). Public registration does
  not exist — administrators create further accounts from the Users section.
- Passwords are stored as **PBKDF2-SHA256 hashes** (600,000 iterations,
  128-bit random salt, 256-bit key) — never plaintext, the hash format is
  self-describing so parameters can be upgraded later. The same format is
  used by both editions, so account data is portable between them.
- Sessions: opaque 256-bit random tokens in an **HttpOnly, SameSite=Lax,
  Secure-on-HTTPS** cookie; the database/KV stores only the SHA-256 of the
  token, so a database leak exposes no usable sessions. Deleting the
  session row (logout, password change/reset, account deletion, expiry after
  12 h) immediately invalidates the cookie.
- Login failures return the same generic error for unknown usernames and
  wrong passwords, and unknown usernames still burn a full hash
  verification — timing-based username enumeration is not practical.
- Login rate limiting: 5 failures per 10 minutes **per client IP and per
  username** — the username bucket keeps the limit effective even when an
  attacker spoofs `X-Forwarded-For` on every request.
- Every mutating endpoint parses request bodies with a hard 1 MiB size cap.
- Every API route except `/api/health`, `/api/capabilities`, `/api/auth/*`
  refuses unauthenticated requests — this is covered by automated tests.

### Authorization
- Two roles: **ADMIN** and **USER**.
- Administrators manage accounts (list/create/delete, role changes, password
  resets) and can access every job. Regular users see and manage only their
  **own** jobs, downloads, archives, videos, music exports and inspector
  captures (enforced on every API route, not just the UI).
- Locked-in safety: an administrator cannot demote or delete their own
  account, and the panel always keeps at least one administrator.
- Deleting an account revokes its sessions and removes its job records and
  artifacts.

### SSRF protection (the most important attack surface)
- Every user-supplied URL is validated: scheme allow-list (http/https),
  no embedded userinfo, hostname literal checks (localhost, `.internal`,
  `.local`, `.home.arpa`, metadata hosts).
- IP literal validation blocks v4 private/loopback/link-local/CGNAT/
  multicast/reserved ranges and v6 loopback/link-local/unique-local/multicast,
  including **IPv4-mapped IPv6** (`::ffff:10.0.0.1` *and* the URL-canonicalized
  hex form `::ffff:a00:1`) and **NAT64** ranges, plus decimal/hex IPv4 literal
  forms. Both editions share the same range tables (v1.2.0 fixed a Workers
  hex-form bypass and a TEST-NET-3 range typo present in both editions).
- **DNS resolution is validated** — a hostname that resolves to a private
  address is refused. This applies to every fetch feature: downloader, proxy,
  archiver, music resolvers, **traffic inspector** (headless Chromium) and the
  **video downloader** (submitted URL).
- **Redirects are followed manually** (never `redirect: 'follow'`), and every
  hop is re-validated — a public URL that 302s to `10.x` is refused.
- **Known residual (video downloader):** the actual transfer is performed by
  the external `yt-dlp` binary, which resolves DNS and follows redirects
  itself. The submitted URL is fully validated (literal + DNS), but redirect
  hops *inside* yt-dlp cannot be re-validated by the panel. Keep the panel
  restricted to trusted users (as intended); this is the one feature where
  the SSRF guarantee is best-effort rather than absolute.
- **Known residual (Workers edition):** the platform exposes no DNS API, so
  hostnames are validated by literal/ASN rules only (Cloudflare's own network
  boundaries provide the remaining protection).
- Remaining known risk: a DNS rebinding race (TOCTOU) between the validation
  and the actual fetch, inherent to Node's fetch stack. Mitigations: keep the
  panel single-user; bind to localhost/reverse proxy; the panel never holds
  other credentials.

### Data exposure & retention
- **Traffic inspector captures are memory-only** (never written to disk) and
  auto-deleted after `INSPECTOR_TTL_MINUTES` (default 30 min).
- **Sensitive header values (cookies, authorization, API keys) are masked
  before storage** — the raw values are never retained anywhere.
- **Proxy cookie jars** are in-memory (Full edition; wiped on restart) or
  KV with TTL (Workers edition; auto-expiring), scoped **per account** and
  target host (per anonymous visitor in open mode).
- **Temporary artifacts** live under `DATA_DIR` with explicit TTLs
  (60–120 min default), a 60 s sweeper, orphan-directory cleanup, 24 h job
  history retention, and a manual "clean up now" action.
- **No analytics, no third-party scripts/fonts, no telemetry, no CDN calls**
  from the panel itself.

### Web proxy isolation (v1.2.0)
The proxy is the feature with the most inherent risk: it renders third-party
pages inside the panel's browser tab. It is isolated as follows:

- Proxied pages are served with a strict **CSP `sandbox`** header and rendered
  in an `<iframe sandbox>` **without `allow-same-origin`** — their JavaScript
  runs with an **opaque origin** (`window.origin === "null"`) and can never
  read panel cookies, panel storage, the panel DOM, or call panel APIs as the
  signed-in user. A malicious page browsed through the proxy cannot create
  accounts, reset passwords or exfiltrate panel data (verified by a real
  browser test: `scripts/test/proxy-browser-e2e.mjs`).
- Sub-resources of a sandboxed page cannot send the panel cookie, so every
  rewritten URL carries a **scoped proxy token** (`&pt=…`): a 256-bit random
  value, stored server-side as a SHA-256 hash, valid **only** for
  `/api/proxy` requests, 12 h TTL, revoked on logout / password change /
  account deletion. A token grants no other API access and is worthless
  without the proxy feature itself.
- **Cookie jars are per-account** (or per anonymous visitor while the panel
  runs in open mode — visitors never share third-party cookies with each
  other).
- The injected client shim fakes `document.cookie` / `localStorage` with
  in-memory substitutes so common sites keep working inside the sandbox,
  without ever exposing panel-origin storage.
- `</script>` inside proxied base URLs cannot break out of the shim.

### Transport & headers
- Terminate TLS at a reverse proxy in production (see DEPLOY-SERVER.md).
- The panel UI itself sets no framing protections on `/` (the proxy iframe
  is same-origin *by element*, but the frame *content* is served with its
  own strict CSP sandbox as described above); proxied pages get target
  CSP/frame headers stripped **by design** so they can render — that is the
  feature, and the sandbox keeps it from ever becoming an account-takeover
  path.

### Secrets handling in deployment tooling
- `scripts/deploy-cloudflare.mjs` reads the Cloudflare API token from the
  environment or a hidden prompt; it is never printed, logged, or written
  (an automated test asserts the token does not appear in any output).
- **Deployment Center wizard** (`/api/deploy/cloudflare/*`, admin-only): the
  token arrives only in a POST body, lives only in the panel server's
  process memory (30-minute idle TTL, immediate discard via the
  "Discard token now" button or `DELETE /api/deploy/cloudflare/session`),
  is never written to disk/database/log lines, is redacted from every
  wizard message (`redactToken`), and never appears in any API response —
  asserted by unit and API integration tests. Wizard endpoints are refused
  for unauthenticated requests (401) and non-admin accounts (403).
- Generated secrets (`SESSION_SECRET`) are created with the CSPRNG.
- `.env` is gitignored; `.env.example` documents variables without values.

## What the panel deliberately does NOT do
- No DRM circumvention anywhere (Spotify full tracks are never touched).
- No bypassing of platform access controls, geo-blocks or bot checks.
- No storage of third-party login credentials; `YTDLP_COOKIES_FILE` is an
  admin-provided file, and the admin is responsible for its contents.
- No promise of anonymity: fetched sites see the hosting server's IP.

## Responsible use
You are responsible for compliance with the terms of service of sites you
fetch, proxy, archive or download from, and with applicable copyright law.
The proxy and archiver are for your own lawful use on resources you are
entitled to access.
