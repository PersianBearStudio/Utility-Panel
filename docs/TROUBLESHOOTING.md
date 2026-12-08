# Troubleshooting

## Panel access

**First visit opens straight into the panel** — a fresh install runs in
**open mode**: no login screen, every visitor acts as the owner. If you
want accounts, create the first one via `POST /api/auth/setup` (pick a
username 3–32 chars and a password of at least 8 chars). From then on
sign-in is required and further accounts are created from the **Users**
section by an administrator. There is no public registration.

**Upgrading from ≤ 1.0.x (PANEL_PASSWORD)?** The old fixed panel password is
**no longer read anywhere**. After the upgrade the panel runs in open mode
(the pre-account behavior); create the first account via
`POST /api/auth/setup` whenever you want sign-in. Your old
`PANEL_PASSWORD` / `SESSION_SECRET` env values can be deleted; they neither
grant access nor break anything if left in place. Job history created before
the upgrade stays and is visible to administrators.

**Locked out (Too many failed attempts)** — login rate limiting is 5 failures
per IP per 10 minutes; wait 10 minutes or restart the app (in-memory counter).

**Forgot the admin password?** Ask another administrator to reset it from the
Users section. If it is the only account: stop the server, remove the account
rows from the database (`sqlite3 $DATABASE_URL "DELETE FROM User; DELETE FROM Session;"`)
to return to open mode, or set a new hash directly. This is a
physical-access recovery path — the database is on your server.

## File downloader

**"Could not fetch …"** — the source may be down, require login, block
datacenter IPs, or use a non-http(s) scheme. Try the same URL with `curl`
from the server to compare. The panel never spoofs authentication.

**"File is larger than the … limit"** — raise `MAX_DOWNLOAD_BYTES` (Full) or
`MAX_DOWNLOAD_BYTES` var (Workers).

**Stream has no Content-Length and exceeded the 64 MB buffer cap** (Workers
edition) — the Workers runtime requires known-length streams for R2. Fetch
such files with the Full edition.

## Web proxy

**Blank frame / error page** — the target may block proxies or bots. Try
another site to confirm the proxy itself works. Check the System tab.

**Site loads but interactions do nothing** — WebSocket-based features (chat,
live updates) and service-worker apps are known limits of a rewriting proxy;
see FEATURES.md.

**"50-subrequest" style errors on the Cloudflare edition** — the free Workers
plan allows 50 subrequests per invocation; heavy pages can exceed it. The
paid plan raises it to 1 000.

**Login on a proxied site does not stick** — the per-session cookie jar is
per-browser-session; sign into the *panel* in the same browser, and note
`document.cookie` access by the site itself is not proxied.

## Archiver

**"Partial" assessment on every site** — that is normal for modern sites:
runtime JS and live APIs cannot be captured. The report's "external
references kept" list shows exactly what still needs the network.

**Archive misses pages** — the crawler only follows same-host links, up to
`maxPages` (default 5). Increase pages; check `skippedByRobots` in the report
if the site's robots.txt disallows crawling (you can disable robots
compliance in the form — you are responsible for that choice).

**ZIP contains `_external/…` files** — those are cross-origin CDN assets
(site styles/fonts); this is intended so the offline copy renders.

## Video downloader

**"yt-dlp is not installed on this server"** — install it:
`pip3 install yt-dlp` (or download the standalone binary and set
`YTDLP_PATH`). The System tab shows the detected version.

**"Sign in to confirm you're not a bot" (YouTube)** — YouTube challenges
datacenter IPs. Options: run the panel on a cleaner IP; for platforms you
legitimately use, set `YTDLP_COOKIES_FILE` to your own cookies.txt. There is
no bypass — that is intentional.

**Format downloads video or audio only** — pick a video+audio format
(they merge when `ffmpeg` is installed; the System tab reports ffmpeg).

**"This URL points to a playlist"** — paste a single video URL; playlists
are intentionally not supported to avoid accidental mass downloads.

## Music

**Spotify profile link fails without credentials** — profiles require your
own free Spotify app credentials: create an app at developer.spotify.com,
set `SPOTIFY_CLIENT_ID` + `SPOTIFY_CLIENT_SECRET` (`.env` Full edition,
secrets on Workers), restart. Playlist/album/track links need nothing.

**SoundCloud: 403 on everything** — soundcloud.com blocks many datacenter IP
ranges at the CDN level. Test from a browser on the server; if blocked, run
the panel from an unblocked IP or set `SOUNDCLOUD_CLIENT_ID` (still subject
to the IP block on API calls).

**"No progressive MP3 stream exposed"** — that track is HLS-only or
restricted; it exports metadata only.

**Spotify full songs?** — Not available and never will be: DRM-protected.
Previews (30 s public samples) are the only audio Spotify exposes publicly.

## Inspector

**"Playwright is not installed"** — run `npm i playwright` then
`npx playwright install chromium` inside the project, restart the panel.
If Chromium cannot use its sandbox, the engine retries with `--no-sandbox`
automatically; `PLAYWRIGHT_LAUNCH_ARGS` allows extra flags.

**Capture is empty / fewer requests than expected** — enable **Scroll to
trigger lazy loads** and add extra wait time; some sites load on interaction.

**Header values show "(masked …)"** — by design: cookie/authorization/API-key
values are masked before storage; the raw values are never kept.

## Cloudflare deployment

**"The token lacks required permissions"** — recreate the token with the
preconfigured form: in the Deployment Center press **Connect Cloudflare**
(it opens Cloudflare's token form with Scripts/KV/R2 Edit + Account Settings
Read and "All accounts" scope already selected), or use the link printed by
`scripts/deploy-cloudflare.mjs`. The deploy script and the wizard probe each
permission and name the missing one.

**"Worker upload failed: 10021 …"** — the module upload was rejected; make
sure `cloudflare/worker.js` is unmodified (the deploy script validates the
multipart structure; a test covers it).

**"Deployment is still starting up" / could not be verified yet** — first
deploys can take up to a minute to propagate; the wizard retries the check
automatically (keep the page open). If it stays down, check
dash.cloudflare.com → Workers → utility-panel → Logs.

**"Request failed (HTTP 502/503/504)" or "panel server could not be
reached"** — the panel server was momentarily unreachable or restarted
mid-request (this is about the browser reaching *your panel*, not
Cloudflare). Retry: every wizard step is safe to retry and nothing is ever
created twice.

**Token used but I want to revoke it** — the script only uses the token in
memory for the API calls of that run; delete it any time at
dash.cloudflare.com/profile/api-tokens.

## Tests

`npm run test:unit` or `npm run test:smoke` failing after changes — see
[TESTING.md](TESTING.md) for what each suite covers and how to re-run single
tests.
