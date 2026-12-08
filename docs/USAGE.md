# Using each feature (and what to expect)

The panel opens **directly — no login screen**. A fresh install runs in
**open mode**: while no account exists, every visitor acts as the owner.
If the first account is ever created (one-time `POST /api/auth/setup`), the
panel switches to sign-in with **username and password**. All features live
in one dashboard; the System section shows what this specific deployment can
do right now.

- Open mode: all features, no sign-in, no account UI.
- With accounts: regular users see only their own jobs; administrators
  additionally see the **Users** section for account management and can
  access every job. Change your own password in **System → Account** (other
  sessions of your account are signed out; the current one stays signed in).

## Languages (English / فارسی)

The interface ships in **English and Persian**. Use the **EN / فا** toggle in
the header to switch; the whole layout flips to right-to-left for Persian.
The choice is remembered per browser (`localStorage`), the first visit follows
your browser language, and switching never reloads the page or disturbs a
running job. URLs, ids, sizes and commands stay in their original
(Latin) form everywhere — they are technical values.

## File downloader

1. Paste a **direct file URL** (`https://host/path/file.zip`).
2. Press **Fetch**. The server downloads the file and shows live progress.
3. Press **Save file** when it is ready (or copy a proxied link).

- Files auto-delete after `DOWNLOAD_TTL_MINUTES` (default 60). The System
  section shows storage in use and a "clean up now" button.
- Redirects are followed (up to 5, re-validated). Private/loopback/metadata
  addresses are refused (SSRF guard).
- Expect failures for: login-gated URLs, expiring signed links past their
  expiry, and hosts that block datacenter IPs. The panel does not spoof
  authentication.

## Web proxy

1. Enter a website URL and press **Browse**. The site renders inside the panel.
2. Click links, submit forms — navigation stays inside the proxy.

- Cookies from the site are kept in a per-session jar server-side and replayed.
- POST forms, media and Range requests pass through.
- **What will not work:** WebSocket-only features (chat, live updates), some
  service-worker apps, sites that hard-navigate via JS to absolute URLs, and
  `document.cookie` access by the page. Complex SPAs may degrade. On the
  Cloudflare free plan, very heavy pages can hit the 50-subrequest budget.

## Offline website archiver

1. Enter a site URL, choose **pages to save** (default 5, max 30) and whether
   to respect `robots.txt` (default on), then press **Archive site**.
2. When finished, download the **ZIP** and open **View report**.

- The ZIP contains the real folder structure: `index.html` for the seed page,
  `about/index.html`-style pages, `_external/<cdn-host>/…` for cross-origin
  assets, and `report.json`.
- The report separates **fully offline** from **partial**: everything that
  still points at live services (APIs, analytics, cross-site links, runtime
  JS URLs) is listed under "External references kept".
- Static content and layout survive; dynamic server-rendered behavior,
  logins and live data do not (the report says so).
- You are responsible for having the right to archive the target site.

## Video downloader

1. Paste a **single video page URL** and press **Look up**.
2. Pick a format from the table (height/ext, audio-only, video-only — merges
   need `ffmpeg`, which the System section reports) and press **Get**.
3. Save the file when the job completes.

- Requires `yt-dlp` on the server (`pip install yt-dlp`, or set `YTDLP_PATH`).
- **IP reputation matters:** YouTube and some platforms challenge datacenter
  IPs ("Sign in to confirm you're not a bot"). If a source fails that way,
  run the panel on a cleaner IP, or provide `YTDLP_COOKIES_FILE` for sources
  you legitimately have an account on. The panel never bypasses DRM or
  paywalls — such content is not supported, by design.
- Not available in the Cloudflare edition (Workers cannot run binaries).

## Music and playlists

1. Paste a public **Spotify** playlist/album/track link or a **SoundCloud**
   track/playlist/profile link. Press **Look up**.
2. Browse tracks (Spotify playlists need no credentials; Spotify *profiles*
   need your own free app credentials in `SPOTIFY_CLIENT_ID/SECRET`;
   SoundCloud works credential-free), tick the tracks you want, press
   **Export selected**.
3. Save the ZIP. It contains audio (where available and selected),
   `metadata.json` (title/artist/duration/artwork links/source) and `playlist.m3u`.

- **Spotify:** full songs are DRM-protected and can never be exported. The
  exported audio is the **30-second public preview sample** (`preview` badge).
  Tracks without a badge export metadata only.
- **SoundCloud:** exports capture the **public progressive MP3 stream** the
  web player itself plays (`stream` badge); HLS-only tracks export metadata.
- If soundcloud.com answers 403 from your server's IP, the platform has
  blocked that IP range — this is a CDN-level block on their side.

## Network traffic inspector

1. Enter a URL (optionally add extra wait time in ms, or enable **Scroll** to
   trigger lazy-loaded content), press **Capture traffic**.
2. Inspect the request table: method, URL, resource type, status, transferred
   size, total time. Filter by type/status/URL. Click any row for headers,
   timing phases and the remote IP.
3. Export the capture as JSON, or discard it.

- Requires Playwright + Chromium on the server
  (`npm i playwright && npx playwright install chromium`).
- Captures include dynamically generated requests (XHR/fetch from JS).
- **Privacy:** cookie, authorization and API-key header *values are masked*
  before the capture is stored; captures are **memory-only** and expire after
  30 minutes (`INSPECTOR_TTL_MINUTES`). Nothing is written to disk.
- A small screenshot of the rendered page is included for context.

## System section

- Storage in use, TTLs in effect, last sweeper run.
- **Clean up expired artifacts now** — immediate manual cleanup.
- Feature status for this host and security notes.
- **Account** — change your own password (requires the current password;
  every other session of your account is signed out, the current one stays).

## Users section (administrators only)

Everything about accounts lives here:

- **View accounts** — username, role, creation date, last sign-in.
- **Create account** — username (3–32 chars: letters, digits, `.` `_` `-`)
  and password (min 8 chars); choose the role. Public registration does not
  exist — this form is the only way to add further accounts.
- **Change role** — promote to Admin or demote to User with the dropdown.
  You cannot demote your own account, and the panel always keeps at least
  one administrator.
- **Reset password** — set a new password for any account; all of its
  sessions are signed out immediately.
- **Delete account** — permanently removes the account, its sessions, its
  job history and its artifacts.

What the roles mean:

| | User | Admin |
| --- | --- | --- |
| Use all panel features (own jobs) | ✅ | ✅ |
| See own downloads/archives/videos/music/captures | ✅ | ✅ |
| See and manage **every** job (all users) | ❌ | ✅ |
| Create / delete accounts, change roles, reset passwords | ❌ | ✅ |
