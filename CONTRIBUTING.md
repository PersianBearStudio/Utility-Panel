# Contributing to Utility Panel

Thanks for your interest in improving Utility Panel — a self-hosted,
bilingual (English/Persian) panel of web utilities.

## Getting started

```bash
git clone <your fork> && cd utility-panel
cp .env.example .env
npm install
npm run db:push        # creates the SQLite schema
npm run dev            # http://localhost:3000
```

Optional feature binaries (only needed for the features they power):
`pip install yt-dlp` for the video downloader, `npx playwright install
chromium` for the traffic inspector.

## Before you open a pull request

1. `npm run lint` — must pass with zero warnings.
2. `npx tsc --noEmit` — must be clean.
3. `npm run test:unit` — all 82 tests must pass.
4. `npm run test:auth` and `npm run test:deploy` if you touched auth,
   accounts or the Deployment Center (each boots its own throwaway server).
5. `npm run build` — the production build must succeed.

## The one architectural rule

The repository ships **two editions** of the same product:

- **Full edition** — this Next.js app (`src/`), runs on Node.js servers.
- **Cloudflare Workers edition** — a single-file, zero-dependency worker
  (`cloudflare/worker.js`).

If your change affects shared behavior (auth, accounts, downloader, proxy,
music, SSRF policy, language strings), it must be implemented **in both
editions** and stay behaviorally identical. `tests/unit/worker.test.ts`
pins the Workers edition to the same behavior matrix — extend it when you
change shared behavior.

## Translations

The UI is fully bilingual. English keys live in `src/i18n/en.ts`; Persian
translations in `src/i18n/fa.ts` are typed as `Messages`, so the build
fails if a key is missing. When you add UI strings:

1. add the key to `en.ts` (flat, dotted, grouped by section);
2. translate it in `fa.ts` immediately — the compiler will force you;
3. keep Latin technical values (URLs, ids, commands, format names) verbatim;
4. the Workers edition has its own inline dictionary in `cloudflare/worker.js`
   — keep it in sync for any string the lite UI shares.

## Security

Found something security-relevant? Please follow [SECURITY.md](SECURITY.md)
instead of opening a public issue.

## Style notes

- TypeScript strict, no `any` in app code unless a comment explains why.
- Server-side messages are full English sentences with recovery guidance —
  they are the API contract; the client translates the common cases.
- Never log or return credentials, tokens, cookies or full request headers.
- Every user-supplied URL must go through the SSRF guard (`guardedFetch`)
  on the server; never plain `fetch` on user input.

## Commits and PRs

Small, focused PRs beat large ones. Describe what changed and why, link the
issue, and note which editions were touched. A maintainer will review
within a few days.
