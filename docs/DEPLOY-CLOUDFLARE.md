# Deploying the Cloudflare edition

The Cloudflare edition runs the downloader (R2), web proxy and music features
on Cloudflare Workers. Video, archiver and inspector features **cannot exist**
on that runtime — the honest matrix with reasons lives in
[COMPATIBILITY.md](COMPATIBILITY.md).

Three ways to deploy it, pick one:

- **Option A — in-panel wizard (recommended):** open the **Deployment
  Center** ("Deployment" tab) inside a running Full edition panel. One-click
  authorization: press **Connect Cloudflare**, and Cloudflare's official
  token-creation form opens with every permission, account scope and name
  already preconfigured — you only press "Continue to summary" and
  "Create Token", then paste the token back into the wizard. From there
  everything is automated: it validates the token and your account, probes
  the required permissions (and blocks the deployment with precise
  instructions if one is missing), provisions the R2 bucket + KV namespace,
  uploads the worker, enables the workers.dev URL, optionally creates the
  first administrator and **verifies the live deployment with real
  checks** (health, capabilities, login roundtrip). Every step is safe to
  retry; resources that exist are reused, never duplicated; failures show
  actionable recovery hints; Cloudflare rate limits and transient errors
  are retried automatically.
- **Option B — one command (terminal):** `node scripts/deploy-cloudflare.mjs`
  (same flow as the wizard, interactive in the terminal).
- **Option C — manual with wrangler** (advanced).

## Option A — the Deployment Center wizard (in the panel)

Admin-only (in open mode — no accounts yet — the page acts with owner
rights). What you need:

1. **A Cloudflare account** (the free Workers plan is enough).
2. **An API token — created with one click:** in the wizard press
   **Connect Cloudflare**. It opens Cloudflare's token form with everything
   preselected (permissions below, "All accounts" scope, token name). Sign
   in if asked, press **Continue to summary**, then **Create Token**, and
   paste the shown token into the wizard. You never select permissions
   manually. The wizard probes each permission against your account before
   the deployment starts and tells you precisely if one is missing (fix =
   create a fresh token via the same button).
3. A username + password (min 8 chars) for the first administrator of the
   new deployment.

Preconfigured permissions (exactly what the wizard needs — nothing more):

| Permission | Used for |
| --- | --- |
| Workers Scripts: Edit | upload/update the worker, cleanup cron, workers.dev route |
| Workers KV Storage: Edit | create or reuse the KV namespace (accounts, sessions, jobs) |
| Workers R2 Storage: Edit | create or reuse the R2 bucket (downloaded files) |
| Account Settings: Read | list accounts, read the workers.dev subdomain |

(There is no separate "Workers Subdomain" permission — the workers.dev
route is covered by Workers Scripts: Edit + Account Settings: Read.)

Wizard steps (each one retryable, idempotent):

| Step | Action | On failure |
| --- | --- | --- |
| Connect | verifies the token, lists accounts | precise hint (invalid/expired token); nothing created |
| Account | probes the four permissions on the account | missing permissions listed by name |
| Storage | creates **or reuses** the R2 bucket + KV namespace | retries reuse whatever exists |
| Worker code | uploads `cloudflare/worker.js` with R2+KV bindings, vars, cron; preserves custom limits and existing secrets on redeploys | upload errors keep the previous version running |
| Panel URL | enables the workers.dev route | manual fallback described in the hint |
| Admin + verify | creates the first admin through the live setup API, then **really** checks `/api/health`, `/api/capabilities` and a full login roundtrip | dashboard log location in the hint |

**Token safety:** the token is sent once to your panel's server, kept only
in its memory (auto-discarded after 30 idle minutes, or immediately via the
"Discard token now" button), never written to disk, logs or the browser,
and never echoed back by any endpoint. Revoke it afterwards at
<https://dash.cloudflare.com/profile/api-tokens>.

Updating a wizard deployment later: run the wizard again (it reuses the
bucket/KV/worker, keeps secrets and accounts) or re-run `node scripts/deploy-cloudflare.mjs`.

## Option B — one command (terminal)

Node 18+, no other tools:

```bash
node scripts/deploy-cloudflare.mjs
```

### What you need

1. **A Cloudflare account** (the free Workers plan is enough).
2. **An API token** — easiest with the preconfigured form (the script
   prints the same link; permissions and scopes are already selected, you
   just confirm the summary and create the token):

   <https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_kv_storage%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=Utility+Panel+Deployment>

   That is: `Account → Workers Scripts → Edit`, `Account → Workers KV
   Storage → Edit`, `Account → Workers R2 Storage → Edit`, `Account →
   Account Settings → Read`, scoped to **All accounts**. (The URL is
   Cloudflare's documented "API token template URL" scheme, generated by
   `src/lib/cf-token-url.ts`.)
3. **An administrator password** (min 8 chars — you choose it during the run).
4. Optional: Spotify app credentials (free at
   <https://developer.spotify.com>) for Spotify profile browsing.

### What the script does (and checks)

| Step | Action | Failure behavior |
| --- | --- | --- |
| 1 | verifies the token (`/user/tokens/verify`) | exits with the API's message |
| 2 | reads your account (multi-account picker) | — |
| 3 | probes the token's actual permissions (Scripts / KV / R2 / subdomain read) | prints the preconfigured-form link to recreate the token |
| 4 | creates/reuses the R2 bucket `utility-panel-storage` | — |
| 5 | creates/reuses the KV namespace `utility-panel-kv` | — |
| 6 | uploads `cloudflare/worker.js` as an ES module with `PANEL_R2` + `PANEL_KV` bindings | shows the compile/upload error |
| 7 | sets the cleanup cron (default every 10 minutes) | non-fatal (panel cleanup also runs on demand) |
| 8 | deletes the obsolete `PANEL_PASSWORD` / `SESSION_SECRET` secrets (upgrades); optionally creates the first administrator through the live setup API (`--admin-user` / `--admin-password` or interactive) | — |
| 9 | enables the `workers.dev` subdomain, prints the final URL | — |
| 10 | polls `GET /api/health` until the panel answers | prints dashboard log location if slow |

Your token is used only for the API calls in this run. It is never printed,
logged, or written to any file (asserted by an automated test). After the
script finishes you can delete the token from the Cloudflare dashboard.

### Useful flags

```bash
node scripts/deploy-cloudflare.mjs --name my-panel          # worker name
node scripts/deploy-cloudflare.mjs --bucket my-bucket       # R2 bucket name
node scripts/deploy-cloudflare.mjs --admin-user boss --admin-password 's3cret!!'
node scripts/deploy-cloudflare.mjs --no-spotify             # skip Spotify prompts
node scripts/deploy-cloudflare.mjs --cron '*/15 * * * *'     # cleanup schedule
CF_API_TOKEN=… node scripts/deploy-cloudflare.mjs           # token via env
```

## Option C — manual deployment with wrangler

If you prefer wrangler (requires a git checkout of this repository):

```bash
npm install -g wrangler   # or: npx wrangler …
npx wrangler login        # one-time browser auth

# create the resources
npx wrangler r2 bucket create utility-panel-storage
npx wrangler kv namespace create PANEL_KV     # note the printed id

# put the id into cloudflare/wrangler.toml (kv_namespaces.id), then:
cd cloudflare
npx wrangler deploy
```

No secrets are required for authentication — a fresh deployment runs in
**open mode** (no login screen until the first account is created; accounts,
sessions and jobs live in the KV namespace). Optional Spotify/SoundCloud
secrets:

```bash
npx wrangler secret put SPOTIFY_CLIENT_ID
npx wrangler secret put SPOTIFY_CLIENT_SECRET
```

Upgrading from ≤ 1.0.x? The old `PANEL_PASSWORD` / `SESSION_SECRET` secrets
are no longer read — delete them (`npx wrangler secret delete PANEL_PASSWORD`).
The panel runs in open mode until you create the first account
(`POST /api/auth/setup`, or the deploy script's `--admin-user`).

## Environment / secrets reference (Cloudflare edition)

| Name | Kind | Default | Purpose |
| --- | --- | --- | --- |
| — (auth) | KV accounts | none until setup | open mode (no login) until the first account exists; further accounts via the Users section |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | secret | unset | Spotify profile browsing |
| `SOUNDCLOUD_CLIENT_ID` | secret | auto-discovered | pin the public API client id |
| `MAX_DOWNLOAD_BYTES` | var | `1073741824` (1 GiB) | per-file cap |
| `DL_TTL_MINUTES` | var | `60` | file retention |
| `MUSIC_TTL_MINUTES` | var | `60` | export retention |

Change secrets later with `npx wrangler secret put NAME` (from `cloudflare/`,
or with `--name utility-panel`).

## Costs and limits

- **Free plan:** 100 000 requests/day, 10 ms CPU/invocation, 50 subrequests
  per invocation, R2 10 GB storage free. The panel comfortably fits casual
  personal use.
- **Paid ($5/mo)** raises CPU (30 s default, up to 5 min), subrequests (1 000),
  and removes the daily request cap — recommended if you proxy heavy pages.
- R2 has zero egress fees; downloads stream directly from your bucket.

## Verifying the deployment

```bash
curl https://<your-worker>.<subdomain>.workers.dev/api/health
# → {"ok":true,"service":"utility-panel","edition":"cloudflare"}
```

Then open the URL, sign in, and try a small download. The About tab inside the
panel lists exactly which features exist on this runtime.

## Removing the deployment

Dashboard → Workers → `utility-panel` → Delete. Then optionally delete the R2
bucket `utility-panel-storage` (Storage → R2) and the KV namespace
`utility-panel-kv`. Nothing else was created.

## Troubleshooting

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) — the Cloudflare section covers
token permission errors, upload failures and health-check timeouts.
