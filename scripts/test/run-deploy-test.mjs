#!/usr/bin/env node
/**
 * End-to-end test for scripts/deploy-cloudflare.mjs against a local mock of
 * the Cloudflare API (scripts/test/mock-cloudflare.mjs).
 *
 * Verifies the deploy script's full flow without touching the real API:
 *   token verification, account lookup, permission probes, R2 bucket creation,
 *   KV namespace creation, multipart module upload with correct bindings,
 *   cron schedule, obsolete secret cleanup, first-admin creation through
 *   the live setup API, subdomain enablement, and token hygiene.
 *
 * Run: node scripts/test/run-deploy-test.mjs
 */
import { spawn } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '../..')

const { server, state } = await import('./mock-cloudflare.mjs')

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${detail ? ' :: ' + detail : ''}`)
  }
}

await new Promise((r) => server.listen(9401, r))
console.log('Deploy-script test against mock Cloudflare API\n')

// run the deploy script against the mock
const proc = await new Promise((resolveProc) => {
  const child = spawn(
    process.execPath,
    [
      resolve(ROOT, 'scripts/deploy-cloudflare.mjs'),
      '--admin-user', 'boss',
      '--admin-password', 'boss-password-1',
      '--no-spotify',
    ],
    {
      env: {
        ...process.env,
        CF_API_TOKEN: 'mock-token-ok',
        CF_API_BASE: 'http://localhost:9401/client/v4',
        // point health verification + admin creation at the mock panel
        PANEL_URL_OVERRIDE: 'http://localhost:9401',
        PATH: process.env.PATH,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  child.on('close', (code) => resolveProc({ code, out }))
})

console.log('--- deploy script output (abridged) ---')
for (const line of proc.out.split('\n')) {
  if (/✓|✗|DEPLOYMENT|attempt 10|Panel URL|Bucket|namespace|Next steps/.test(line)) console.log('   ' + line.trim())
}
console.log('---------------------------------------\n')

check('deploy script exits successfully', proc.code === 0, `exit ${proc.code}`)
check('token was verified', state.requests.some((r) => r.includes('tokens/verify')))
check('R2 bucket created', state.buckets.includes('utility-panel-storage'), JSON.stringify(state.buckets))
check('KV namespace created', state.kvNamespaces.some((n) => n.title === 'utility-panel-kv'), JSON.stringify(state.kvNamespaces))
check(
  'worker uploaded as ES module',
  state.workerUpload?.moduleFound === true && state.workerUpload?.metadata?.main_module === 'worker.js',
  JSON.stringify(state.workerUpload?.metadata),
)
const bindings = state.workerUpload?.metadata?.bindings ?? []
check(
  'R2 binding PANEL_R2 attached',
  bindings.some((b) => b.type === 'r2_bucket' && b.name === 'PANEL_R2' && b.bucket_name === 'utility-panel-storage'),
  JSON.stringify(bindings),
)
check(
  'KV binding PANEL_KV attached',
  bindings.some((b) => b.type === 'kv_namespace' && b.name === 'PANEL_KV'),
  JSON.stringify(bindings),
)
check(
  'cron schedule set',
  Array.isArray(state.schedules) && state.schedules.some((s) => s.cron === '*/10 * * * *'),
  JSON.stringify(state.schedules),
)
check(
  'obsolete auth secrets deleted (PANEL_PASSWORD + SESSION_SECRET)',
  ['PANEL_PASSWORD', 'SESSION_SECRET'].every((n) => state.deletedSecrets.includes(n)),
  JSON.stringify(state.deletedSecrets),
)
check(
  'no fixed panel password secret is set anymore',
  !state.secrets.some((s) => s.name === 'PANEL_PASSWORD' || s.name === 'SESSION_SECRET'),
  JSON.stringify(state.secrets.map((s) => s.name)),
)
check(
  'first administrator created through the live setup API',
  state.setupRequest?.username === 'boss' && state.setupRequest?.passwordLen === 'boss-password-1'.length,
  JSON.stringify(state.setupRequest),
)
check('subdomain enabled', state.subdomainEnabled === true)
check('API token never printed in output', !proc.out.includes('mock-token-ok'), 'token leaked in output!')
check('final URL printed', proc.out.includes('http://localhost:9401') || proc.out.includes('utility-panel.mocksub.workers.dev'))
check(
  'admin password never printed in output',
  !proc.out.includes('boss-password-1'),
  'admin password leaked in output!',
)

server.close()
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
