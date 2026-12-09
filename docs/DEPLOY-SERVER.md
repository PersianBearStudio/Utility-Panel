# Deploying the Full edition on an external server

The Full edition is a standard Next.js 16 application: build it once, run it
with Node, put a reverse proxy with TLS in front. It has **no Cloudflare
dependency**.

Three ways to do it, pick one:

1. **One command (recommended):** run the installer
   `bash scripts/server-install.sh install` from a checkout of this repo.
   It prepares `.env`, installs dependencies, creates the database, builds,
   installs the systemd service and health-checks the result. It is safe to
   re-run on an existing install and **never** resets `.env`, the database
   or the data directory.
2. **In-panel:** the **Deployment Center** (the "Deployment" tab inside the
   running panel) shows live diagnostics of this machine, the requirement
   checklist, copy-paste install/update commands and a generated prompt for
   an AI coding agent (admin-only; open mode counts as the owner).
3. **Manually** (this page), or hand the ready-made
   [DEPLOY_PROMPT.md](../DEPLOY_PROMPT.md) to any coding agent with SSH
   access to your server.

## Requirements

| Component | Needed for | Notes |
| --- | --- | --- |
| Node.js 20+ | everything | Node 24 recommended; check with `node -v` |
| SQLite | job database | file `db/custom.db`, created by `npm run db:push` — no server needed |
  | ⚠ production | `DATABASE_URL` must be an **absolute** path (`file:/srv/utility-panel/db/custom.db`) in production: the standalone server re-anchors relative paths, and a relative value would silently store the database inside `.next/` (wiped by every rebuild). `scripts/server-install.sh` pins it automatically. |
| yt-dlp binary | video downloader | `pip install yt-dlp` / `yt-dlp` in PATH / `YTDLP_PATH` |
| ffmpeg binary | merging video+audio formats | `apt install ffmpeg` etc. |
| Playwright + Chromium | traffic inspector | `npx playwright install chromium` |
| ~2 GB free disk | temp artifacts | under `DATA_DIR`; auto-cleaned by TTL |

Everything is optional except Node — the panel detects and reports what is
missing instead of failing.

## Manual deployment, step by step

### 1. Get the code onto the server

```bash
git clone https://github.com/PersianBearStudio/Utility-Panel.git utility-panel
cd utility-panel
```

### 2. Install dependencies and create the database

```bash
npm install            # or: bun install
npm run db:push        # creates db/custom.db (Job, User, Session tables)
# production: use an ABSOLUTE DATABASE_URL in .env (the installer sets
# file:$PWD/db/custom.db) so the standalone server opens the same file
```

### 3. Configure

```bash
cp .env.example .env
nano .env
```

No auth secret is required — the panel runs in open mode (no login screen)
until the first account is created via `POST /api/auth/setup`.
See [.env.example](../.env.example)
for every variable (limits, TTLs, Spotify credentials, binary paths).
Upgrading from ≤ 1.0.x: the `PANEL_PASSWORD` variable is obsolete and can be
removed (see [TROUBLESHOOTING.md](TROUBLESHOOTING.md) for the migration note).

### 4. Build

```bash
npm run build
```

### 5. Run

Quick check:

```bash
PORT=3000 npm start
```

### 6. Keep it running (systemd)

`/etc/systemd/system/utility-panel.service`:

```ini
[Unit]
Description=Utility Panel
After=network.target

[Service]
Type=simple
User=utility
WorkingDirectory=/opt/utility-panel
EnvironmentFile=/opt/utility-panel/.env
Environment=NODE_ENV=production
Environment=PORT=3000
ExecStart=/usr/bin/node .next/standalone/server.js
Restart=always
RestartSec=3

# harden
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/opt/utility-panel/data /opt/utility-panel/db

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now utility-panel
systemctl status utility-panel
```

Docker is equally viable — the repo's `next build` produces a standalone
server; a minimal Dockerfile is included in
[DEPLOY_PROMPT.md](../DEPLOY_PROMPT.md) guidance for agents.

### 7. Reverse proxy with TLS (nginx example)

```nginx
server {
    listen 443 ssl http2;
    server_name panel.example.com;

    ssl_certificate     /etc/letsencrypt/live/panel.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/panel.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Real-IP $remote_addr;
        # large downloads & proxy streaming
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 600s;
        client_max_body_size 20m;
    }
}
```

`X-Forwarded-For` matters: the login rate limiter uses it to identify clients.

### 8. Verify

From the server or your machine:

```bash
curl -s http://localhost:3000/api/health
# {"ok":true,"service":"utility-panel","edition":"full"}

SMOKE_USERNAME='admin' SMOKE_PASSWORD='your-account-password' node scripts/smoke-test.mjs http://localhost:3000
# expect: 28 passed, 0 failed
```

Then open `https://panel.example.com`, sign in (on a fresh install the first
visit shows the one-time administrator setup), and check the System tab: it
lists which optional features (yt-dlp, Chromium, Spotify creds) this server
has.

## Updating

Preferred — the non-destructive updater (backs up the database first, never
touches `.env` or `data/`, refuses destructive schema changes, health-checks
afterwards and prints rollback instructions):

```bash
bash scripts/server-install.sh update
# useful flags (env):
#   PANEL_SKIP_GIT=1     update without git pull (offline / non-git deploys)
#   PANEL_SKIP_SERVICE=1 don't touch systemd (containers)
```

Manual equivalent:

```bash
cd /opt/utility-panel
sudo systemctl stop utility-panel
cp db/custom.db db/custom.db.backup-$(date +%F)     # cheap insurance
git pull
npm install
npx prisma db push      # SAFE: without --accept-data-loss it refuses
                        # destructive changes instead of applying them
npm run build
sudo systemctl start utility-panel
curl -s http://127.0.0.1:3000/api/health
```

After an update, confirm that existing accounts still sign in and previous
artifacts are still listed (the smoke suite does this with credentials,
see [TESTING.md](TESTING.md)).

Temporary artifacts in `DATA_DIR` survive updates and keep their TTLs; the
sweeper cleans them automatically.

## Diagnosing problems on the server

The installer doubles as a diagnostics tool — the same report the panel's
Deployment Center shows, for the command line:

```bash
bash scripts/server-install.sh diagnose
# runtime (Node version), .env + database + data dir health, disk space,
# optional binaries (yt-dlp / ffmpeg / Chromium), systemd state, /api/health
```

Exit code is the number of critical problems found (0 = healthy).

## Backups / data location

Everything stateful lives in three places: `.env` (config), `db/custom.db`
(job history — disposable), `data/` (temporary artifacts — disposable).
Nothing needs scheduled backups unless you want to keep `.env` safe.
