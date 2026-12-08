# HTTP API reference

Derived from the route handlers (`src/app/api/**` for the Full edition,
`cloudflare/worker.js` for the Workers edition). All bodies are JSON unless
stated. Errors are always `{ "error": "message" }` with a 4xx/5xx status.

**Authentication** (both editions): HttpOnly `session` cookie obtained from
login. In **open mode** (no accounts exist yet) every request is treated as
the owner/admin. After the first account exists, unauthenticated requests get
`401` and regular users get `403` on admin-only routes.

## Common

| Method + path | Purpose | Notes |
| --- | --- | --- |
| `GET /api/health` | liveness | `{ok, service, edition}` — no auth |
| `GET /api/capabilities` | what this deployment can do | per-feature `enabled` + reasons, limits, storage usage |
| `GET /api/system` | usage + limits + sweeper state | Full edition |
| `POST /api/system` | run artifact cleanup now | returns `{deletedArtifacts}` |

## Auth & accounts

| Method + path | Purpose | Notes |
| --- | --- | --- |
| `POST /api/auth/setup` | create the FIRST account | `{username, password}`; 409 once any account exists |
| `POST /api/auth/login` | sign in | `{username, password}` → session cookie; generic error message; 429 after 5 failed attempts per IP |
| `POST /api/auth/logout` | invalidate the current session | |
| `GET /api/auth/session` | who am I | `{authenticated, openMode?, user?}` |
| `POST /api/auth/password` | change my password | `{currentPassword, newPassword}`; revokes other sessions |
| `GET /api/users` | list accounts | admin only |
| `POST /api/users` | create account | admin only; `{username, password, role}` |
| `PATCH /api/users/{id}` | change role | admin only; last-admin protection |
| `POST /api/users/{id}/password` | reset a password | admin only; revokes that user's sessions |
| `DELETE /api/users/{id}` | delete account + jobs | admin only |

## Jobs (Full edition)

All long-running operations follow the same pattern: `POST` creates a job
(`{job}` in the response), `GET` lists (`{jobs}`), and per-job routes return
`{job}` with `status` ∈ `pending|running|ready|error|canceled|expired`,
`progress` (0–100), `stage`, `error`, `sizeBytes`, `expiresAt`.
Regular users see only their own jobs; admins see all.

| Method + path | Purpose |
| --- | --- |
| `POST /api/downloads` `{url}` | fetch a public file |
| `GET /api/downloads` | list download jobs |
| `GET /api/downloads/{id}` | job detail |
| `DELETE /api/downloads/{id}` | cancel / remove |
| `POST /api/archives` `{url, maxPages?, respectRobots?}` | archive a website |
| `GET /api/archives` · `GET /api/archives/{id}` · `DELETE /api/archives/{id}` | list / detail / remove |
| `POST /api/videos` `{url}` | probe formats (job `video-probe`, result includes `metadata.formats`) |
| `POST /api/videos` `{probeId, format}` | download a chosen format (job `video-download`) |
| `GET /api/videos` · `GET /api/videos/{id}` · `DELETE /api/videos/{id}` | list / detail / remove |

### Artifacts

`GET /api/artifact/{type}/{id}` streams a finished artifact.
`type` ∈ `download|archive|video|music`; owner or admin only; `410` after the
TTL cleanup deleted the file.

### Music

| Method + path | Purpose |
| --- | --- |
| `POST /api/music/resolve` `{url}` | resolve a Spotify/SoundCloud playlist/album/track/profile URL → tracks + playlists |
| `POST /api/music/playlist` `{provider, id}` | open a discovered playlist |
| `POST /api/music/export` `{playlistName, tracks[]}` | build a ZIP (`metadata.json` + `playlist.m3u` + optional audio); `GET /api/music/export` lists export jobs |

See [MUSIC.md](MUSIC.md) for provider behavior and limitations.

### Proxy & inspector

| Method + path | Purpose | Notes |
| --- | --- | --- |
| `GET /api/proxy?u=<url>` | fetch + rewrite a page | returns proxied HTML/CSS with a client shim; SSRF-guarded |
| `POST /api/inspect` `{url, waitMs?, scroll?}` | start a Chromium capture | returns `{id}` |
| `GET /api/inspect/{id}` | capture state (memory-only, ~30 min TTL) | |
| `GET /api/inspect/{id}?export=1` | capture as JSON | |
| `DELETE /api/inspect/{id}` | discard capture | |

### Deployment Center (Full edition; owner or admin)

| Method + path | Purpose |
| --- | --- |
| `GET /api/deploy/server` | live diagnostics (runtime, storage, database, binaries) |
| `GET /api/deploy/agent-prompt?target=server\|cloudflare` | AI-agent deployment prompt generated from this machine |
| `POST /api/deploy/cloudflare/connect` `{token}` | validate a Cloudflare API token (kept in memory only) |
| `POST /api/deploy/cloudflare/account` `{wizard, accountId}` | pick account + probe permissions |
| `POST /api/deploy/cloudflare/configure` `{wizard, workerName?, bucketName?, cron?}` | optional naming |
| `POST /api/deploy/cloudflare/step` `{wizard, step}` | `step` ∈ `provision\|deploy\|publish\|verify` |
| `POST /api/deploy/cloudflare/admin` `{wizard, username, password}` | create the first admin through the live deployed API |
| `GET /api/deploy/cloudflare/session?wizard=` · `DELETE …` | wizard state / discard token |

## Workers edition differences

The single-file worker serves the same concepts with a smaller surface:

| Full edition | Workers edition | Difference |
| --- | --- | --- |
| `GET /api/downloads`, `/api/videos`, `/api/archives` (list) | `GET /api/jobs` | one consolidated list, same `Job` shape |
| `GET /api/artifact/{type}/{id}` | `GET /api/downloads/{id}/file` | download artifacts only; music exports stream via their job's own route |
| `PATCH /api/users/{id}`, `POST /api/users/{id}/password`, `DELETE /api/users/{id}` | same paths | same account system, KV-backed |
| `GET /api/deploy/*` | — | the Deployment Center lives in the Full edition |
| `GET /api/inspect` | — | no browser on Workers |
| `GET /` | `GET /` | bilingual single-page UI with an inline en/fa dictionary |

Job statuses, the open-mode rule, rate limiting and the SSRF policy are
behaviorally identical (pinned by unit tests in `tests/unit/worker.test.ts`).
