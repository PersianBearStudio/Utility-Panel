## What

<!-- One or two sentences: what does this PR do? -->

## Why

<!-- The issue it fixes, or the motivation. -->

## Editions touched

- [ ] Full (Node.js, `src/`)
- [ ] Cloudflare Workers (`cloudflare/worker.js`)
- [ ] shared behavior — implemented identically in both (explain)

## Checklist

- [ ] `npm run lint` passes
- [ ] `npx tsc --noEmit` is clean
- [ ] `npm run test:unit` passes (extended if behavior changed)
- [ ] `npm run test:auth` / `npm run test:deploy` pass (if auth/deploy touched)
- [ ] `npm run build` succeeds
- [ ] New UI strings are translated in **both** `src/i18n/en.ts` and `src/i18n/fa.ts` (and the Workers dictionary if the lite UI shares them)
- [ ] No credentials, tokens or full request headers in logs or responses
- [ ] User-supplied URLs go through the SSRF guard

## Evidence

<!-- Test output, screenshots (EN + FA for UI changes), links. -->
