# DEPLOY_PROMPT.md — for external server deployment agents

Copy everything between the horizontal rules below and give it to any coding
agent that has access to your server (SSH or an agent shell on the box).

**Prefer the generated version:** a running panel generates this prompt
live — adapted to the actual deployment (real versions, port, which
optional binaries are installed) — in the **Deployment Center → "AI agent
prompt" tab** (`GET /api/deploy/agent-prompt?target=server`, admin-only).
This static file is the offline fallback and stays equivalent in content.
A Cloudflare variant (`?target=cloudflare`) covers deploying the Workers
edition from a checkout.

---
You are deploying an existing, fully implemented web application called
**Utility Panel** onto this server. **You are NOT building or rebuilding the
application.** Your job is to inspect, configure, deploy, verify and report.

## 0. Non-negotiable rules

- Do not rewrite application code. If something fails, diagnose and fix the
  *environment* (missing binary, wrong Node version, permissions), not the app.
  Only propose code changes as a last resort, and report them explicitly.
- Never commit or echo secrets. Secrets belong in `.env` (chmod 600) or the
  process environment — never in logs, never in the git history.
- Prefer the strategy that survives a reboot (systemd or Docker), not a
  foreground process.

## 1. Inspect the project

The project root contains:
- a **Next.js 16 App Router** application (the "Full edition") — `package.json`,
  `src/app/**` (dashboard + API routes), `src/lib/**` (feature engines),
  `prisma/schema.prisma` (SQLite job store), `.env.example`;
- `cloudflare/worker.js` — a separate single-file Cloudflare Workers edition
  (NOT to be deployed here);
- `docs/` — architecture, usage, deployment and security notes — **read
  `docs/DEPLOY-SERVER.md` and `docs/TESTING.md` before you start**;
- `scripts/smoke-test.mjs` — the end-to-end verification suite you will run.

Confirm the stack: Node.js 20+ (`node -v`), npm (or bun). If Node is missing
or older, install Node 22 or 24 via the NodeSource/nvm method for this OS.

## 2. Inspect this server

Report: OS + version, init system, existing web servers (nginx/caddy/apache),
container runtime (docker/podman) if any, free disk, RAM, outbound internet
access, and whether `yt-dlp`, `ffmpeg`, and a Chromium binary already exist.

## 3. Choose the deployment strategy

- If **systemd** is available: systemd service + local build (default; see
  the unit file in `docs/DEPLOY-SERVER.md`).
- Else if **docker** is available: build the standalone output and run a
  container (`npm run build` produces `.next/standalone` — a Dockerfile
  should copy `.next/standalone`, `.next/static`, `public/`, run
  `node server.js`, expose the `PORT` env, and mount `data/` + `db/` as
  volumes).
- Else: report the limitation and stop for instructions.

## 4. Install dependencies

```bash
npm install            # or: bun install
```

## 5. Configure

```bash
cp .env.example .env
```

Set at minimum:
- `DATABASE_URL` — keep the default `file:<project>/db/custom.db` unless the
  deploy layout moves the project;
- `DATA_DIR` — an absolute path on a volume with free space (default `data`).

No auth secret is required: the panel runs in **open mode** — it opens
directly, no login screen — while no account exists. If the user asks for
accounts later, the first one is created via `POST /api/auth/setup`. If the
deployment is upgrading from ≤ 1.0.x, remove the obsolete `PANEL_PASSWORD` /
`SESSION_SECRET` entries from `.env` — they are no longer read.

Optional (enable more features — install only what succeeds):
- video downloader: `pip3 install yt-dlp` (or the platform's package) and set
  `YTDLP_PATH` if it is not on PATH;
- traffic inspector: `npx playwright install chromium` (run inside the
  project); if the server lacks Chromium system libraries, install them via
  the OS package manager (`npx playwright install-deps chromium` or the
  documented equivalents), or set `PLAYWRIGHT_CHROMIUM_PATH` to an existing
  Chrome/Chromium binary;
- ffmpeg enables yt-dlp format merging (apt/dnf install ffmpeg).

chmod 600 `.env`.

## 6. Database + build + run

```bash
npm run db:push      # creates the SQLite schema (idempotent)
npm run build
```

Start the service with your chosen strategy. The app must listen on
`127.0.0.1:${PORT}` (default 3000) — a reverse proxy will own TLS.

If a reverse proxy exists (nginx/caddy), add a site for the panel: proxy to
the app port, forward `Host`, `X-Forwarded-For`, `X-Real-IP`; disable request
buffering for streaming; `client_max_body_size 20m` is plenty. Use an existing
cert or issue one with the server's standard method (certbot etc.). If you
cannot obtain TLS, bind to localhost only and say so in the report.

## 7. Verify (all steps required)

1. `curl -s http://127.0.0.1:<PORT>/api/health` → must return
   `{"ok":true,...,"edition":"full"}`.
2. Run the smoke suite (works in open mode, no account needed):
   `node scripts/smoke-test.mjs http://127.0.0.1:<PORT>`
   — **all checks must pass**; include the output in your report.
   (`--skip-video` is acceptable ONLY if yt-dlp could not be installed —
   say so.) If accounts exist on this panel, ask the user for test
   credentials (SMOKE_USERNAME / SMOKE_PASSWORD) instead.
3. `curl -s http://127.0.0.1:<PORT>/api/capabilities` — record which features
   this server has enabled (video, inspector) and any missing binaries.
4. Confirm the service comes back after `systemctl restart` (or container
   restart) and after a reboot if feasible.

## 8. Report back

Produce a report containing:
- deployment summary table (strategy, URL, port, service name);
- verification results (health, all smoke checks, restart test);
- feature status on this server (which of: downloader / proxy / archiver /
  video / music / inspector are enabled, and what is missing for the rest);
- every manual step left for the user (e.g. DNS record, external firewall);
- the panel URL (it opens directly in open mode; if accounts were created,
  explain how to sign in — never print a password fully);
- any deviations you had to make and why.

## Reference: what the app expects (already implemented — do not change)

- User accounts: username/password login (PBKDF2-SHA256 hashes), one-time
  initial setup for the first administrator, admin-only account management,
  ADMIN/USER roles, per-user job isolation, revocable HttpOnly session
  cookies; login rate limiting; all APIs refuse unauthenticated requests.
- Artifacts under `DATA_DIR` with TTL auto-cleanup (a sweeper runs in-app).
- SQLite database at `DATABASE_URL`; push schema with `npm run db:push`.
- External binaries are auto-detected: yt-dlp (video), Chromium via
  Playwright (inspector), ffmpeg (merging). Missing ones simply disable their
  feature and are reported by `/api/capabilities`.
- SSRF protection is built in (private/loopback/metadata addresses refused on
  every fetch and redirect).
- One-command helpers shipped in the repo (use them if convenient):
  `bash scripts/server-install.sh install|update|diagnose` — the installer is
  non-destructive (backs up the DB, never resets .env / db / data) and the
  updater refuses destructive schema changes.
---
