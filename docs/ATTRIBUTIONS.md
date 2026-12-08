# Dependencies and attributions

Everything Utility Panel relies on, and the terms under which it uses it.

## Self-hosted assets

| Asset | License | Where |
| --- | --- | --- |
| [Vazirmatn](https://github.com/rastikerdar/vazirmatn) font (Persian UI) | SIL Open Font License 1.1 | bundled at `public/fonts/` (see `public/fonts/OFL.txt`) |

No CDN fonts, no third-party analytics, no telemetry endpoints. All other UI
fonts are system fonts.

## External services (called server-side only)

| Service | Access path | Terms |
| --- | --- | --- |
| Spotify | public embed pages (`open.spotify.com/embed/...`) and, when credentials are configured, the official Web API | used to read public metadata and the 30-second public preview samples. Full-track audio is DRM-protected and is never accessed or circumvented. See [MUSIC.md](MUSIC.md) for the February 2026 API changes. |
| SoundCloud | public web API (`api-v2.soundcloud.com`) with the web player's public client_id | reads public metadata and the public progressive stream the platform itself serves. No DRM bypass; HLS-only tracks export metadata only. |
| Cloudflare | official REST API v4 (used by the Deployment Center wizard with a user-provided token) | the token is kept in server memory only; see docs/SECURITY.md |

## Optional external binaries

| Binary | Purpose | License |
| --- | --- | --- |
| [yt-dlp](https://github.com/yt-dlp/yt-dlp) | video downloader engine (invoked as a subprocess; not bundled) | Unlicense |
| ffmpeg | merging separate video/audio formats (optional) | LGPL/GPL depending on build |
| Chromium via [Playwright](https://playwright.dev) | traffic inspector (optional) | Apache-2.0 (Playwright); Chromium BSD-style |

## Runtime dependencies (npm)

The Full edition is a standard Next.js 16 + React 19 + Tailwind CSS 4 +
Prisma (SQLite) application; the UI component set is shadcn/ui (MIT) on top
of Radix UI (MIT). The Workers edition has **zero dependencies** — it is a
single ES module.

Notable direct dependencies and their licenses (see `package.json` for the
full list; licenses as published by each project):

- next (MIT) · react / react-dom (MIT) · prisma / @prisma/client (Apache-2.0)
- tailwindcss (MIT) · class-variance-authority (Apache-2.0) · clsx (MIT)
- tailwind-merge (MIT) · lucide-react (ISC) · sonner (MIT)
- archiver (MIT, only used indirectly by the ZIP builder's test suite)
- playwright (Apache-2.0) · zod (MIT) · date-fns (MIT)

If you redistribute this project, verify the license list yourself with
`npx license-checker --summary` before publishing, and add a `LICENSE` file
for the project itself once the maintainer chooses one.
