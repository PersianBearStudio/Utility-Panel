# Utility Panel

**Self-hosted cloud utilities in one bilingual panel.** A file downloader, web
proxy, offline website archiver, video downloader, music/playlist manager and
network traffic inspector — running on your own server, with no third-party
analytics, no CDNs and no telemetry.

[فارسی](README.fa.md) · [Documentation](docs/)

```
┌────────────────────────────────────────────────────────────────────┐
│  Utility Panel                                                     │
│                                                                    │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐ │
│  │ Download │ │   Web    │ │ Archiver │ │  Video   │ │  Music   │ │
│  │  files   │ │  proxy   │ │ ZIP copy │ │ yt-dlp  │ │Spotify/SC│ │
│  └──────────┘ └──────────┘ └──────────┘ └──────────┘ └──────────┘ │
│  ┌──────────┐ ┌──────────┐ ┌────────────────────────────────────┐ │
│  │ Traffic  │ │ Accounts │ │  Deployment Center                 │ │
│  │inspector │ │ & roles  │ │  Cloudflare wizard · server · AI   │ │
│  └──────────┘ └──────────┘ └────────────────────────────────────┘ │
│         English + فارسی (full RTL) · Node.js or Cloudflare Workers │
└────────────────────────────────────────────────────────────────────┘
```

## Why

Small self-hosted tools are usually ten different Docker containers with ten
UIs. Utility Panel bundles the everyday ones behind **one** account system,
**one** temp-storage policy (everything auto-expires), **one** honest
capability report — and tells you plainly when something is impossible on the
runtime you chose (see the [compatibility matrix](#compatibility-matrix)).

## Main features

| Feature | What it does |
| --- | --- |
| **File downloader** | Server-side fetch of any public URL — live progress, cancel, size caps, auto-expiring downloads |
| **Web proxy** | Browse sites through your server; links, forms, cookies and most JS stay inside the proxy |
| **Website archiver** | Crawls a site (robots-aware) into a structured ZIP + an honest "what is really offline" report |
| **Video downloader** | yt-dlp frontend with format probing and selection (public, non-DRM sources only) |
| **Music & playlists** | Spotify/SoundCloud metadata, 30-second Spotify previews, public SoundCloud streams; ZIP export with `metadata.json` + `playlist.m3u` |
| **Traffic inspector** | Loads a page in headless Chromium and records every request (incl. JS-generated), with masked sensitive headers |
| **Accounts** | Open mode out of the box, then username/password accounts, admin/user roles, per-user job isolation |
| **Deployment Center** | Guided Cloudflare Workers deploy (one-click token), self-hosted install/update guide, AI-agent prompt generator |

**Languages:** the complete interface ships in English and Persian (فارسی)
with true RTL layout — switch with the EN / فا toggle in the header.

## Screenshots

| | |
| --- | --- |
| ![Overview (English)](docs/screenshots/overview-en.png) | ![Overview (Persian, RTL)](docs/screenshots/overview-fa.png) |
| ![Music section with a live Spotify playlist](docs/screenshots/music-en.png) | ![Deployment Center - Cloudflare wizard](docs/screenshots/deploy-en.png) |

English overview · Persian overview (RTL) · Music with a live Spotify playlist · Deployment Center wizard.

## Technology stack

| Layer | Choice | Why |
| --- | --- | --- |
| Framework | Next.js 16 (React 19, TypeScript) | one app for UI + API routes; server components kept minimal, the panel is a client app with typed API calls |
| Database | SQLite via Prisma | zero-ops persistence; accounts/sessions/job history in one file, easy to back up |
| Styling | Tailwind CSS 4 (logical properties only) + shadcn/ui | RTL falls out of `dir` for free; components stay maintainable |
| i18n | ~200-key type-checked dictionary in `src/i18n/` (en + fa) | the build fails if a translation is missing; no heavyweight i18n framework needed |
| Fonts | self-hosted Vazirmatn (SIL OFL 1.1) for Persian | no CDN, no third-party requests |
| Workers edition | single-file zero-dependency ES module (`cloudflare/worker.js`) | runs inside a Workers isolate; same feature subset, same auth algorithm |
| Video | yt-dlp (external binary) | the only mature multi-platform extractor; never used to bypass DRM |
| Inspector | Playwright + Chrome DevTools Protocol | captures JS-generated requests a proxy can't see |

## Compatibility matrix

| Feature | Full (Node.js) | Cloudflare Workers | Notes |
| --- | --- | --- | --- |
| File downloader | ✅ | ✅ | disk vs R2 storage |
| Web proxy | ✅ | ✅ | cookie jar: memory vs KV |
| Music & playlists | ✅ | ✅ | Spotify profiles need an Extended-Quota app since Spotify's Feb 2026 API change |
| Accounts & roles | ✅ | ✅ | same PBKDF2 algorithm; account stores are interchangeable |
| Languages (EN/FA, RTL) | ✅ | ✅ | both carry complete dictionaries |
| Video downloader | ✅ yt-dlp | ❌ | Workers cannot run binaries |
| Website archiver | ✅ | ❌ | exceeds CPU/subrequest limits |
| Traffic inspector | ✅ Chromium | ❌ | no browser in the isolate |

Full details, runtime limits and external-dependency table:
[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Installation (Full edition)

Requirements: Node.js 20+, ~1 GB free disk.

```bash
git clone https://github.com/PersianBearStudio/Utility-Panel.git utility-panel && cd utility-panel
cp .env.example .env            # defaults are fine to start
npm install
npm run db:push                 # create the SQLite schema
npm run build                   # production build
npm start                       # serves on :3000 (standalone)
```

Or use the bundled installer (installs **and** updates non-destructively —
`.env`, `db/`, `data/` are never reset):

```bash
bash scripts/server-install.sh install    # also: update | diagnose
```

Development: `npm run dev` → <http://localhost:3000>. Production with systemd
and reverse-proxy notes: [docs/DEPLOY-SERVER.md](docs/DEPLOY-SERVER.md).

First run opens in **open mode** (no login screen). Create the first account
via `POST /api/auth/setup` (or the in-app flow) to require sign-in.

## Installation (Cloudflare Workers edition)

Easiest: run the Full edition, open **Deployment → Cloudflare wizard** and
click **Connect Cloudflare** — it opens Cloudflare with every permission
preconfigured; you confirm the token, paste it once, and the wizard provisions
R2 + KV, uploads the worker, publishes the URL, creates the first admin and
verifies the live deployment with real checks. Manual/wrangler instructions:
[docs/DEPLOY-CLOUDFLARE.md](docs/DEPLOY-CLOUDFLARE.md).

## Configuration

Everything is environment-driven with safe defaults — see
[`.env.example`](.env.example) for the full annotated list. Highlights:

| Variable | Purpose | Default |
| --- | --- | --- |
| `DATA_DIR` | temp artifacts (auto-cleaned) | `data` |
| `DATABASE_URL` | SQLite path (absolute in production — the installer pins it) | `file:db/custom.db` |
| `MAX_DOWNLOAD_BYTES` | per-file cap | 2 GiB |
| `YTDLP_PATH` / `YTDLP_COOKIES_FILE` | video downloader | `yt-dlp` / – |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | optional; Spotify profiles (needs Extended Quota since Feb 2026) | – |
| `SOUNDCLOUD_CLIENT_ID` | optional pin when discovery is IP-blocked | auto-discovered |

Secrets live in `.env` (never committed) or Workers secrets — never in the
database, logs or API responses.

## Testing

```bash
npm run lint                     # eslint (clean)
npx tsc --noEmit                 # type check (clean)
npm run test:unit                # 82 unit tests (incl. worker + wizard engines)
npm run test:auth                # 57 auth checks over real HTTP (throwaway server)
npm run test:deploy              # 38 Deployment Center checks (mock Cloudflare)
node scripts/spotify-live-test.mjs   # 6 live Spotify/SoundCloud checks
node scripts/feature-e2e.mjs         # 36 feature-by-feature checks with real I/O
npm run test:smoke               # 28-check smoke run against a live panel
```

What is tested how (and what is deliberately mocked) is documented in
[docs/TESTING.md](docs/TESTING.md).

## Known limitations

- **Spotify profile browsing** is no longer possible for standard Spotify apps
  (Spotify removed the endpoints in February 2026 — see
  [docs/MUSIC.md](docs/MUSIC.md)). Playlist/album/track links work fine
  without any credentials.
- **Spotify full songs / DRM** are never downloaded, by design.
- **Some platforms block datacenter IPs** (YouTube bot checks, SoundCloud CDN
  403s). This is platform-side; the panel reports the exact error.
- **Video downloader, archiver, inspector** cannot exist on Cloudflare
  Workers (no binaries, no browser, CPU limits) — the panel says so instead
  of failing silently.
- The web proxy is a **rewriting proxy**: WebSocket sites and service-worker
  apps partially break.

## Contributing

Issues and pull requests are welcome. Please read
[CONTRIBUTING.md](CONTRIBUTING.md), run `npm run lint` and the test suites
before submitting, and keep the two editions behaviorally in sync (the unit
tests pin both). Security reports: [SECURITY.md](SECURITY.md).

## License

Released under the [GNU General Public License v3.0](LICENSE). All third-party
attributions (Vazirmatn font, yt-dlp usage, Spotify/SoundCloud public APIs)
are listed in [docs/ATTRIBUTIONS.md](docs/ATTRIBUTIONS.md).

## Documentation

- [Features & limitations](docs/FEATURES.md)
- [Architecture (how and why it is built)](docs/ARCHITECTURE.md)
- [Edition compatibility matrix](docs/COMPATIBILITY.md)
- [Usage guide](docs/USAGE.md)
- [Music integrations (Spotify/SoundCloud)](docs/MUSIC.md)
- [API reference](docs/API.md)
- [Deployment: server](docs/DEPLOY-SERVER.md) · [Cloudflare](docs/DEPLOY-CLOUDFLARE.md)
- [Testing](docs/TESTING.md) · [Security](docs/SECURITY.md) · [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Persian README](README.fa.md)
