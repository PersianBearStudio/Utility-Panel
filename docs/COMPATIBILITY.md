# Edition compatibility — Full (Node.js) vs Cloudflare Workers

One application, two runtimes. This page is the honest, complete matrix of
what runs where, **why** something cannot run on Workers, and what the
Deployment Center (the "Deployment" tab of the panel) shows about it.
The panel itself reports its live status via `GET /api/capabilities`.

## Feature matrix

| Feature | Full edition (Node.js) | Cloudflare edition (Workers) | Why the difference |
| --- | --- | --- | --- |
| File downloader | ✅ disk under `DATA_DIR`, TTL sweeper | ✅ streamed into R2, TTL cleanup via cron | both fetch server-side; storage differs (disk vs bucket) |
| Web proxy | ✅ HTML/CSS rewriting + client shim; cookie jar in server memory | ✅ same engine; cookie jar in KV | feature parity, different backing store |
| Music & playlists | ✅ Spotify metadata + previews, SoundCloud public streams; Spotify profile links need an Extended-Quota app (Feb 2026 API removal) | ✅ same (optional SPOTIFY_* secrets per edition; same profile limitation) | same logic in both editions |
| Accounts & roles | ✅ SQLite (User/Session), PBKDF2, rate limiting, per-user job isolation | ✅ KV-backed, **same auth algorithm** (PBKDF2-SHA256 600k, account DB formats interchangeable) | designed for parity |
| Languages (EN + Persian, RTL) | ✅ complete UI, bundled Vazirmatn font | ✅ complete UI, system fonts | both editions carry their own dictionary |
| Video downloader | ✅ requires the `yt-dlp` binary (+ `ffmpeg` for merging) | ❌ **cannot exist** | Workers cannot spawn processes/binaries; no way to run yt-dlp |
| Website archiver | ✅ crawls up to `ARCHIVE_MAX_PAGES` pages, zips on disk | ❌ **cannot exist** | archiving needs minutes of CPU + tens of subrequests; free Workers allow 10 ms CPU / 50 subrequests, paid 30 s / 1000 — a whole-site crawl still exceeds it |
| Traffic inspector | ✅ headless Chromium via Playwright/CDP | ❌ **cannot exist** | Workers cannot run a browser engine; inspector needs CDP over a spawned process |
| Deployment Center | ✅ runs here | ✅ Cloudflare **wizard tab** of the Full edition deploys it | the wizard lives in the Full edition and deploys the Workers edition from `cloudflare/worker.js` |

## Runtime limits (why "just port it" is not a thing)

| Limit | Full edition | Cloudflare Workers (free) | Cloudflare Workers (paid $5/mo) |
| --- | --- | --- | --- |
| CPU per request | whatever the server has | 10 ms | 30 s default, up to 5 min |
| Subrequests per invocation | no fixed limit | 50 | 1000 |
| Requests per day | unlimited (your server) | 100 000 | unlimited |
| Binary / process execution | ✅ yt-dlp, ffmpeg, Chromium | ❌ impossible | ❌ impossible |
| File storage | your disk (`DATA_DIR`) | R2 bucket (10 GB free tier, zero egress) | same |
| Database | SQLite file (any size your disk allows) | KV namespace (values ≤ 25 MB; the panel stores small documents) | same |
| Scheduled cleanup | in-app sweeper | cron trigger (every 10 min by default) | same |

## Data portability

- **Accounts** use the same hashing and document layout in both editions;
  an account store created by one edition can be read by the other.
- **Jobs/artifacts** are per-runtime by nature (disk vs R2 objects) — moving
  them is a plain file copy (out of scope for the panel).
- The Workers edition reports what it runs through the same
  `/api/capabilities` shape as the Full edition — the About/System tabs and
  the Deployment Center both render it directly.

## What the Deployment Center verifies per edition

| Check | Server tab (Full edition) | Cloudflare wizard |
| --- | --- | --- |
| Runtime | Node version, platform, init system | token validity + account + permissions |
| Resources | disk free on `DATA_DIR`, DB reachable | R2 bucket + KV namespace created/reused |
| Deployment | production build boots, `/api/health` answers | worker uploaded, workers.dev URL enabled |
| Accounts | setup screen state (open mode) | first admin created **through the live API** |
| Proof | health endpoint + smoke suite | **real** `/api/health` + `/api/capabilities` + full login roundtrip on the deployed URL |

If a Workers deployment of a feature matters to you, deploy the Full edition
on a small VPS instead (see [DEPLOY-SERVER.md](DEPLOY-SERVER.md)) — the data
is portable and the accounts carry over.

## External credentials and software the features depend on

| Dependency | Needed for | Where to set it (Full / Workers) |
| --- | --- | --- |
| none | downloader, proxy, archiver, inspector, accounts, Spotify playlist/album/track, SoundCloud | — |
| `yt-dlp` binary (+ optional `ffmpeg`) | video downloader | install on the server / not possible on Workers |
| Playwright + Chromium (`npx playwright install chromium`) | traffic inspector | install on the server / not possible on Workers |
| `SPOTIFY_CLIENT_ID` + `SPOTIFY_CLIENT_SECRET` | Spotify **profile** browsing — and only effective with an Extended-Quota app since Spotify's February 2026 Web API change | `.env` / `wrangler secret put` (see [MUSIC.md](MUSIC.md)) |
| `SOUNDCLOUD_CLIENT_ID` | optional pin when SoundCloud client_id auto-discovery is blocked from your IP | `.env` / `wrangler secret put` |
