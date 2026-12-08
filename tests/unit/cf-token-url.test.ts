/**
 * Unit tests for the one-click Cloudflare authorization URL
 * (src/lib/cf-token-url.ts).
 *
 * The dashboard URL format is Cloudflare's officially documented "API token
 * template URL" scheme (permissionGroupKeys + accountId + zoneId + name).
 * Unknown permission keys are silently dropped by the dashboard, so the key
 * set here must stay exactly the four verified keys.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { buildTokenTemplateUrl, permissionGroupKeysJson, REQUIRED_PERMISSIONS, TOKEN_TEMPLATE_URL_BASE } =
  await import('../../src/lib/cf-token-url.ts')

test('cf-token-url: builds the official template URL with all four preconfigured scopes', () => {
  const url = buildTokenTemplateUrl()
  assert.ok(url.startsWith(`${TOKEN_TEMPLATE_URL_BASE}?`), 'points at the dashboard token creation page')
  const parsed = new URL(url)
  assert.equal(parsed.searchParams.get('accountId'), '*', 'account scope: all accounts')
  assert.equal(parsed.searchParams.get('zoneId'), 'all', 'zone scope: all zones')
  assert.equal(parsed.searchParams.get('name'), 'Utility Panel Deployment', 'token name prefilled')
})

test('cf-token-url: permissionGroupKeys contains exactly the four verified keys', () => {
  const decoded = JSON.parse(permissionGroupKeysJson())
  assert.deepEqual(decoded, [
    { key: 'workers_scripts', type: 'edit' },
    { key: 'workers_kv_storage', type: 'edit' },
    { key: 'workers_r2', type: 'edit' },
    { key: 'account_settings', type: 'read' },
  ])
  // the URL-encoded payload decodes back to the same JSON (no encoding drift)
  const fromUrl = new URL(buildTokenTemplateUrl()).searchParams.get('permissionGroupKeys')
  assert.deepEqual(JSON.parse(fromUrl!), decoded)
})

test('cf-token-url: custom token names are honored (and encoded)', () => {
  const url = buildTokenTemplateUrl('My Panel Deploy')
  assert.equal(new URL(url).searchParams.get('name'), 'My Panel Deploy')
})

test('cf-token-url: every required permission carries a human label and a reason', () => {
  assert.equal(REQUIRED_PERMISSIONS.length, 4)
  const keys = new Set(REQUIRED_PERMISSIONS.map((p) => p.key))
  assert.equal(keys.size, 4, 'no duplicate permission keys')
  for (const p of REQUIRED_PERMISSIONS) {
    assert.ok(p.label.length > 5, `label for ${p.key}`)
    assert.ok(p.why.length > 10, `why for ${p.key}`)
  }
})

test('cf-token-url: the URL contains no secrets by construction', () => {
  const url = buildTokenTemplateUrl()
  assert.ok(!/[A-Za-z0-9_-]{40,}/.test(url), 'no token-shaped secrets in the URL')
  assert.ok(!url.includes('Bearer'), 'no auth material in the URL')
})
