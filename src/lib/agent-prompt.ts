/**
 * AI-agent deployment prompt generator (server-side, Full edition).
 *
 * Produces the complete, copy-paste-ready prompt shown in the Deployment
 * Center ("AI agent" tab). The prompt tells a coding agent that has terminal
 * and filesystem access to THIS server how to deploy the EXISTING project -
 * never to rebuild it - and is adapted to the actual deployment it runs on:
 * real versions, real port, real feature/binary status, real paths.
 *
 * Hard rules baked into every generated prompt:
 *   - deploy the existing project; do not rewrite application code
 *   - preserve user data and configuration (.env, db/, data/)
 *   - never print, log, commit or embed secrets (tokens, passwords)
 *   - run the verification suites; report completion/failures/manual steps
 */

import { buildTokenTemplateUrl } from './cf-token-url.ts'

export type PromptFeatureStatus = {
  video: boolean
  inspector: boolean
  ffmpeg: boolean
  spotifyCredentials: boolean
}

export type PromptContext = {
  version: string
  nodeVersion: string
  port: number
  dataDir: string
  databaseUrl: string
  features: PromptFeatureStatus
}

function featureLine(installed: boolean, name: string, install: string): string {
  return installed
    ? `- ${name}: already installed on this server - keep it`
    : `- ${name}: NOT installed - try ${install} (optional; the feature stays disabled if it fails)`
}

/**
 * Database URL safe for display: strips any embedded credentials
 * (postgres://user:pass@host -> postgres://***@host). The panel's default
 * is a plain SQLite file path which passes through unchanged.
 */
export function maskDatabaseUrl(raw: string): string {
  try {
    if (!raw.includes('://')) return raw // plain file path
    const u = new URL(raw)
    if (u.username || u.password) {
      u.username = '***'
      u.password = ''
      return u.toString().replace('%2A%2A%2A', '***')
    }
    return raw
  } catch {
    return 'file:db/custom.db'
  }
}

/** Prompt for deploying/updating the Full (Node.js) edition on this server. */
export function buildServerDeployPrompt(ctx: PromptContext): string {
  return `You are deploying the EXISTING web application "Utility Panel" (Full
edition, v${ctx.version}) onto this server. You have terminal and filesystem
access. You are NOT building or rebuilding the application - your job is to
inspect, configure, deploy, verify and report. If something fails, fix the
environment (missing binary, wrong Node version, permissions), not the app.

## 0. Non-negotiable rules

- Do not rewrite application code. Only propose code changes as a last resort
  and report them explicitly.
- Preserve user data and configuration at all times: NEVER delete or reset
  .env, the SQLite database (default: ${ctx.databaseUrl}) or the artifacts
  directory (default: ${ctx.dataDir}). Back them up before any update.
- Never print, echo, commit or embed secrets (passwords, API tokens). Secrets
  belong in .env (chmod 600) or the process environment - never in logs, never
  in shell history, never in the git history.
- Prefer the strategy that survives a reboot (systemd or Docker), not a
  foreground process.

## 1. Inspect the project (already on disk)

- Next.js 16 App Router application: package.json, src/app/** (dashboard +
  API routes), src/lib/** (feature engines), prisma/schema.prisma (SQLite job
  store: Job, User, Session), cloudflare/worker.js (a separate Cloudflare
  Workers edition - NOT to be deployed here).
- Read docs/DEPLOY-SERVER.md, docs/TESTING.md and docs/DEPLOY_PROMPT.md
  before you start.
- The panel runs in OPEN MODE (no login screen) until the first account is
  created (one-time POST /api/auth/setup). Authentication uses
  username/password accounts with PBKDF2 hashes; no secret needs to be set.

## 2. Inspect this server

Report: OS + version, init system, existing web servers (nginx/caddy/apache),
container runtimes, free disk, RAM, outbound internet access. The panel
process is currently running on Node v${ctx.nodeVersion}
(recommended: Node 20+; the app needs Node 20 or newer).

## 3. Choose the deployment strategy

- systemd available: systemd service + local build (default; unit file in
  docs/DEPLOY-SERVER.md).
- else Docker available: build the standalone output (npm run build ->
  .next/standalone), container runs node server.js, mounts db/ + data/ +
  .env as volumes.
- else: report the limitation and stop for instructions.

## 4. Install and configure

- npm install (or: bun install)
- cp .env.example .env  (keep an existing .env - only fill in what is missing)
- Environment: DATABASE_URL (default ${ctx.databaseUrl}), DATA_DIR (default
  ${ctx.dataDir}, absolute path on a volume with free space), PORT (default
  ${ctx.port}).
- chmod 600 .env
- Optional features on THIS machine right now:
${featureLine(ctx.features.video, 'yt-dlp (video downloader)', '`pip3 install yt-dlp` (or the OS package), set YTDLP_PATH if not on PATH')}
${featureLine(ctx.features.ffmpeg, 'ffmpeg (video format merging)', "the OS package (`apt install ffmpeg` / `dnf install ffmpeg`)")}
${featureLine(ctx.features.inspector, 'Chromium via Playwright (traffic inspector)', '`npx playwright install chromium` inside the project; if system libraries are missing run `npx playwright install-deps chromium` or point PLAYWRIGHT_CHROMIUM_PATH at an existing Chrome/Chromium')}
${featureLine(ctx.features.spotifyCredentials, 'Spotify credentials (profile browsing)', 'a free app from developer.spotify.com -> SPOTIFY_CLIENT_ID + SPOTIFY_CLIENT_SECRET in .env')}
- Missing binaries only disable their feature; the panel reports them via
  GET /api/capabilities. Never fail the whole deployment for them.

## 5. Database + build + run (fresh install)

- npm run db:push        # creates the SQLite schema (idempotent)
- npm run build
- Start via systemd/Docker; the app must listen on 127.0.0.1:${ctx.port} (a
  reverse proxy owns TLS). If nginx/caddy exist, proxy to the app port,
  forward Host / X-Forwarded-For / X-Real-IP, disable request buffering for
  streaming.

## 5b. UPDATING an existing installation (non-destructive)

- Stop: systemctl stop utility-panel (or the equivalent).
- Backup: cp the SQLite database file to db/custom.db.backup-$(date +%F) and
  keep .env and the data/ directory untouched - the update must NOT touch
  user data, accounts, sessions or stored artifacts.
- Update code: git fetch && git pull --ff-only (if it is a git checkout).
- npm install
- Apply schema changes SAFELY: npx prisma db push (WITHOUT
  --accept-data-loss). If Prisma refuses because a change would lose data,
  STOP and report - do not force it.
- npm run build, then start the service again.

## 6. Verify (all steps required)

1. curl -s http://127.0.0.1:${ctx.port}/api/health -> must answer
   {"ok":true,...,"edition":"full"}.
2. node scripts/smoke-test.mjs http://127.0.0.1:${ctx.port} -> ALL checks
   must pass; include the output in your report. (--skip-video is acceptable
   ONLY if yt-dlp could not be installed - say so.) If accounts exist on
   this panel, ask the user for test credentials
   (SMOKE_USERNAME / SMOKE_PASSWORD) instead.
3. curl -s http://127.0.0.1:${ctx.port}/api/capabilities -> record which
   features are enabled.
4. Restart test: the service must come back after systemctl restart and
   (if feasible) after a reboot. After an UPDATE, also confirm that existing
   accounts still sign in and previous artifacts are still listed.

## 7. Report back

Produce a report with:
- deployment summary (strategy, URL, port, service name);
- verification results (health, smoke checks, restart test, and after
  updates: data-intact check);
- feature status (downloader / proxy / archiver / video / music / inspector:
  enabled or what binary is missing);
- every manual step left for the user (DNS, firewall, TLS);
- the panel URL (open mode until the first account; never print a password);
- any deviations you had to make and why.`
}

/** Prompt for deploying the Cloudflare Workers edition via this checkout. */
export function buildCloudflareDeployPrompt(ctx: PromptContext): string {
  return `You are deploying the EXISTING "Utility Panel" Cloudflare Workers
edition (v${ctx.version}) using the repository in the current directory. You
have terminal and filesystem access. You are NOT building or rewriting
anything: the Worker is the ready-made single file cloudflare/worker.js.

## 0. Non-negotiable rules

- Never print, echo, log or commit the Cloudflare API token. Pass it through
  the environment only. Prefer:
      read -rs CF_API_TOKEN && export CF_API_TOKEN   # paste, Enter
  over putting the token on a command line (shell history).
- Never modify the account system, R2 bucket or KV namespace contents by
  hand. Deployments must be idempotent: resources that already exist
  (bucket, KV namespace, worker) must be reused, never duplicated.
- The Full edition next to this checkout (this machine runs the Full edition
  on Node v${ctx.nodeVersion}, port ${ctx.port}) stays untouched.

## 1. What gets deployed (do not change it)

- cloudflare/worker.js - single-file Cloudflare Worker (downloader + web
  proxy + music + accounts; video/archiver/inspector CANNOT run on Workers:
  no binaries, no headless browser, 10ms CPU on the free plan).
- R2 bucket (files + exports, TTL cleanup) + KV namespace (accounts,
  sessions, jobs, cookie jars) - both auto-created by the deploy script.
- Cron trigger for expired-artifact cleanup (default every 10 minutes).

## 2. Deploy (one command, zero other tools, Node 18+)

The user must provide a Cloudflare API token. The easiest way to create one
is Cloudflare's preconfigured token form (all required permissions and
scopes are already selected - the user just signs in, presses "Continue to
summary" then "Create Token"):

    ${buildTokenTemplateUrl()}

Required permissions (already in that form): Workers Scripts / KV Storage /
R2 Storage: Edit and Account Settings: Read. There is no separate "Workers
Subdomain" permission - the workers.dev route is covered by the above.

    export CF_API_TOKEN=...            # see the secret rule above
    node scripts/deploy-cloudflare.mjs --no-spotify

Interactive follow-ups: account choice, first administrator (min 8 chars).
Optional flags: --name <worker-name>, --bucket <bucket>, --cron '*/10 * * * *'.

## 3. Verify

- The script itself polls GET <final-url>/api/health and expects
  {"ok":true,...,"edition":"cloudflare"}.
- Independently confirm: curl -s <final-url>/api/health and
  curl -s <final-url>/api/capabilities.
- Sign in once with the created administrator to prove the KV-backed
  account system works.

## 4. Updating an existing deployment (non-destructive)

- Re-run the same script. It reuses the existing bucket + KV namespace,
  re-uploads the worker code, keeps all secrets (SPOTIFY_*,
  SOUNDCLOUD_CLIENT_ID) and preserves accounts/sessions/jobs in KV - no
  data is touched.
- Alternatively the user can use the Deployment Center wizard inside the
  running Full edition panel (Deployment tab), which performs the same
  steps with per-step verification.

## 5. Report back

- the final workers.dev URL + worker name;
- which resources were created vs reused (bucket, KV, worker);
- verification results (health, capabilities, login);
- anything left for the user (e.g. add Spotify credentials via
  npx wrangler secret put SPOTIFY_CLIENT_ID, custom domain);
- confirmation that the token was neither printed nor stored (consider
  deleting it from the Cloudflare dashboard afterwards).`
}
