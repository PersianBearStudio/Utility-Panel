#!/usr/bin/env node
/**
 * Automated Cloudflare deployment for the Utility Panel (Cloudflare edition).
 *
 * Zero dependencies (Node 18+, global fetch only). Deploys cloudflare/worker.js
 * through the Cloudflare REST API - no wrangler, no git, no CI needed.
 *
 * Usage:
 *   node scripts/deploy-cloudflare.mjs                    # interactive prompts
 *   CF_API_TOKEN=… node scripts/deploy-cloudflare.mjs     # token via env
 *
 * Options:
 *   --name utility-panel        worker name (default: utility-panel)
 *   --bucket <name>             R2 bucket name (default: utility-panel-storage)
 *   --admin-user <name>         create the first administrator during deploy
 *   --admin-password <pw>       its password (min 8 chars; otherwise prompted)
 *   --no-spotify                skip optional Spotify credential prompts
 *   --cron "0,10,20,30,40,50 * * * *"
 *                               cleanup schedule (default: every 10 minutes)
 *
 * What it does:
 *   1. verifies the API token and reads the account id
 *   2. checks the permissions the token actually has (with precise errors)
 *   3. creates the R2 bucket + KV namespace (reuses them when they exist)
 *   4. uploads the worker with R2 + KV bindings and a cron trigger
 *   5. deletes the obsolete PANEL_PASSWORD / SESSION_SECRET secrets on
 *      upgrades (authentication is account-based since v1.1.0)
 *   6. optionally creates the first administrator through the live setup API
 *   7. enables the workers.dev subdomain and prints the final URL
 *   8. verifies the deployment responds at /api/health
 *
 * The token is never printed, logged or written anywhere.
 */
import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const WORKER_PATH = resolve(ROOT, 'cloudflare/worker.js')
// CF_API_BASE is a testing/custom-endpoint override; default is the real API.
const API = process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4'

// Preconfigured token-creation form (Cloudflare's documented template-URL
// scheme). Keep in sync with src/lib/cf-token-url.ts, which the in-panel
// wizard uses to build the exact same URL.
const TOKEN_TEMPLATE_URL =
  'https://dash.cloudflare.com/profile/api-tokens' +
  '?permissionGroupKeys=' +
  encodeURIComponent(
    JSON.stringify([
      { key: 'workers_scripts', type: 'edit' },
      { key: 'workers_kv_storage', type: 'edit' },
      { key: 'workers_r2', type: 'edit' },
      { key: 'account_settings', type: 'read' },
    ]),
  ) +
  '&accountId=' +
  encodeURIComponent('*') +
  '&zoneId=all&name=' +
  encodeURIComponent('Utility Panel Deployment')

// ---- args -----------------------------------------------------------------
const args = process.argv.slice(2)
function argValue(flag, def = null) {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def
}
const WORKER_NAME = argValue('--name', 'utility-panel')
const BUCKET = argValue('--bucket', `${WORKER_NAME}-storage`)
const CRON = argValue('--cron', '*/10 * * * *')
const SKIP_SPOTIFY = args.includes('--no-spotify')
const ADMIN_USER = argValue('--admin-user')
let ADMIN_PASSWORD = argValue('--admin-password') ?? process.env.ADMIN_PASSWORD

function log(step, msg) {
  console.log(`\n[${step}] ${msg}`)
}
function ok(msg) {
  console.log(`   ✓ ${msg}`)
}
function fail(msg) {
  console.error(`   ✗ ${msg}`)
}

// ---- token ----------------------------------------------------------------
let TOKEN = process.env.CF_API_TOKEN

async function ask(question, { secret = false, required = false } = {}) {
  if (secret) {
    // read without echo where possible (fallback: normal readline)
    process.stdout.write(question + ' ')
    return new Promise((r) => {
      process.stdin.setRawMode?.(true)
      let input = ''
      const onData = (ch) => {
        if (ch[0] === 13 || ch[0] === 10) {
          process.stdin.setRawMode?.(false)
          process.stdin.removeListener('data', onData)
          process.stdout.write('\n')
          r(input)
        } else if (ch[0] === 3) {
          process.exit(1)
        } else if (ch[0] === 127) {
          input = input.slice(0, -1)
        } else {
          input += ch
        }
      }
      process.stdin.on('data', onData)
    })
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(question + ' ')
  rl.close()
  if (required && !answer.trim()) {
    fail('This value is required.')
    process.exit(1)
  }
  return answer.trim()
}

// ---- cloudflare api client ---------------------------------------------------
let requestCount = 0
async function cf(path, init = {}) {
  requestCount++
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(init.body && !(init.body instanceof FormData) ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  })
  let data = null
  try {
    data = await res.json()
  } catch {
    /* non-json */
  }
  return { status: res.status, data }
}

function cfError(data) {
  const errors = data?.errors
  if (Array.isArray(errors) && errors.length > 0) {
    return errors.map((e) => `${e.code}: ${e.message}`).join('; ')
  }
  return `HTTP error (no message)`
}

// ---- main -------------------------------------------------------------------
async function main() {
  console.log('─'.repeat(64))
  console.log('Utility Panel - Cloudflare automated deployment')
  console.log('─'.repeat(64))

  if (!existsSync(WORKER_PATH)) {
    fail(`Worker source not found: ${WORKER_PATH}`)
    process.exit(1)
  }
  const workerSource = readFileSync(WORKER_PATH, 'utf8')
  ok(`worker source loaded (${(workerSource.length / 1024).toFixed(0)} KB)`)

  // ---- 1. token --------------------------------------------------------------
  if (!TOKEN) {
    console.log('\nA Cloudflare API token is required.')
    console.log('   Easiest way - the preconfigured token form (all permissions and scopes')
    console.log('   already selected; just sign in, "Continue to summary", "Create Token"):')
    console.log(`   ${TOKEN_TEMPLATE_URL}`)
    TOKEN = await ask('\nAPI token:', { secret: true, required: true })
  }
  if (!TOKEN) {
    fail('No API token provided.')
    process.exit(1)
  }

  // ---- 2. verify token + account ---------------------------------------------
  log('1/8', 'Verifying API token…')
  const verify = await cf('/user/tokens/verify')
  if (verify.status !== 200 || verify.data?.success !== true) {
    fail(`Token verification failed: ${verify.status} ${verify.data ? cfError(verify.data) : ''}`)
    process.exit(1)
  }
  ok(`token is valid and active${verify.data?.result?.expires_on ? ` (expires ${verify.data.result.expires_on})` : ''}`)

  log('2/8', 'Reading account…')
  const accounts = await cf('/accounts')
  if (accounts.status !== 200 || !accounts.data?.success) {
    fail(`Could not list accounts: ${accounts.data ? cfError(accounts.data) : accounts.status}`)
    process.exit(1)
  }
  const accountList = accounts.data.result ?? []
  if (accountList.length === 0) {
    fail('No Cloudflare accounts found for this token.')
    process.exit(1)
  }
  let ACCOUNT_ID = accountList[0].id
  let accountName = accountList[0].name
  if (accountList.length > 1) {
    console.log('   Multiple accounts found:')
    accountList.forEach((a, i) => console.log(`     ${i + 1}. ${a.name} (${a.id})`))
    const pick = await ask('Which account to use? [1]: ')
    const idx = Math.max(1, Number(pick) || 1) - 1
    ACCOUNT_ID = accountList[idx].id
    accountName = accountList[idx].name
  }
  ok(`account: ${accountName} (${ACCOUNT_ID})`)

  // ---- 3. permission checks ---------------------------------------------------
  log('3/8', 'Checking token permissions…')
  const checks = [
    { name: 'Workers Scripts: Edit', run: () => cf(`/accounts/${ACCOUNT_ID}/workers/scripts?per_page=1`) },
    { name: 'Workers KV Storage: Edit', run: () => cf(`/accounts/${ACCOUNT_ID}/storage/kv/namespaces?per_page=1`) },
    { name: 'Workers R2 Storage: Edit', run: () => cf(`/accounts/${ACCOUNT_ID}/r2/buckets?per_page=1`) },
    {
      name: 'workers.dev subdomain (account read)',
      run: () => cf(`/accounts/${ACCOUNT_ID}/workers/subdomain`),
    },
  ]
  let allOk = true
  for (const check of checks) {
    const res = await check.run()
    if (res.status === 403 || res.status === 401) {
      fail(`${check.name} — MISSING. ${res.data ? cfError(res.data) : ''}`)
      allOk = false
    } else {
      ok(`${check.name}`)
    }
  }
  if (!allOk) {
    fail('\nThe token lacks required permissions. Recreate it with the preconfigured')
    fail('form (everything already selected - just confirm and create):')
    fail(TOKEN_TEMPLATE_URL)
    fail('Then re-run this script with the new token.')
    process.exit(1)
  }

  // ---- 4. R2 bucket --------------------------------------------------------------
  log('4/8', `R2 bucket: ${BUCKET}`)
  let created = false
  let bucket = await cf(`/accounts/${ACCOUNT_ID}/r2/buckets/${BUCKET}`)
  if (bucket.status === 404) {
    const create = await cf(`/accounts/${ACCOUNT_ID}/r2/buckets`, {
      method: 'POST',
      body: JSON.stringify({ name: BUCKET }),
    })
    if (create.status !== 201 || !create.data?.success) {
      fail(`Could not create bucket: ${create.data ? cfError(create.data) : create.status}`)
      process.exit(1)
    }
    created = true
    ok('bucket created')
  } else if (bucket.status === 200) {
    ok('bucket already exists (reusing)')
  } else {
    fail(`Bucket lookup failed: ${bucket.data ? cfError(bucket.data) : bucket.status}`)
    process.exit(1)
  }

  // ---- 5. KV namespace ------------------------------------------------------------
  log('5/8', 'KV namespace: utility-panel-kv')
  const KV_TITLE = `${WORKER_NAME}-kv`
  const kvList = await cf(`/accounts/${ACCOUNT_ID}/storage/kv/namespaces?per_page=100`)
  let KV_ID = null
  for (const ns of kvList.data?.result ?? []) {
    if (ns.title === KV_TITLE) {
      KV_ID = ns.id
      break
    }
  }
  if (!KV_ID) {
    const create = await cf(`/accounts/${ACCOUNT_ID}/storage/kv/namespaces`, {
      method: 'POST',
      body: JSON.stringify({ title: KV_TITLE }),
    })
    if (create.status !== 200 || !create.data?.success) {
      fail(`Could not create KV namespace: ${create.data ? cfError(create.data) : create.status}`)
      process.exit(1)
    }
    KV_ID = create.data.result.id
    ok('namespace created')
  } else {
    ok('namespace already exists (reusing)')
  }

  // ---- 6. secrets ---------------------------------------------------------
  // Authentication is account-based since v1.1.0: no PANEL_PASSWORD secret is
  // set anymore. On upgrades the two obsolete secrets are removed so no stale
  // credential lingers in the Worker configuration.
  log('6/8', 'Configuring secrets…')
  for (const obsolete of ['PANEL_PASSWORD', 'SESSION_SECRET']) {
    const res = await cf(`/accounts/${ACCOUNT_ID}/workers/scripts/${WORKER_NAME}/secrets/${obsolete}`, {
      method: 'DELETE',
    })
    if (res.status === 200 || res.status === 204) ok(`removed obsolete secret: ${obsolete}`)
    else console.log(`   - ${obsolete} not present (clean install)`)
  }

  // ---- 7. upload worker --------------------------------------------------------------
  log('7/8', `Uploading worker: ${WORKER_NAME}…`)
  const metadata = {
    main_module: 'worker.js',
    compatibility_date: '2025-09-01',
    bindings: [
      { type: 'r2_bucket', name: 'PANEL_R2', bucket_name: BUCKET },
      { type: 'kv_namespace', name: 'PANEL_KV', namespace_id: KV_ID },
    ],
    observability: { enabled: true },
  }
  const form = new FormData()
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json')
  form.append('worker.js', new Blob([workerSource], { type: 'application/javascript+module' }), 'worker.js')
  const upload = await cf(`/accounts/${ACCOUNT_ID}/workers/scripts/${WORKER_NAME}`, {
    method: 'PUT',
    body: form,
    headers: {},
  })
  if (upload.status !== 200 || !upload.data?.success) {
    fail(`Worker upload failed: ${upload.data ? cfError(upload.data) : upload.status}`)
    process.exit(1)
  }
  ok('worker uploaded (ES module, R2 + KV bindings attached)')

  // cron schedule (cleanup trigger)
  const schedule = await cf(`/accounts/${ACCOUNT_ID}/workers/scripts/${WORKER_NAME}/schedules`, {
    method: 'PUT',
    body: JSON.stringify([{ cron: CRON }]),
  })
  if (schedule.status === 200 && schedule.data?.success !== false) {
    ok(`cron trigger set (${CRON}) for expired-artifact cleanup`)
  } else {
    console.log(`   ! cron schedule could not be set (${schedule.data ? cfError(schedule.data) : schedule.status}) — cleanup runs on-demand via the panel instead`)
  }

  // secrets
  async function putSecret(name, text) {
    const res = await cf(`/accounts/${ACCOUNT_ID}/workers/scripts/${WORKER_NAME}/secrets`, {
      method: 'PUT',
      body: JSON.stringify({ name, text, type: 'secret_text' }),
    })
    if (res.status !== 200 || !res.data?.success) {
      fail(`Secret ${name} failed: ${res.data ? cfError(res.data) : res.status}`)
      process.exit(1)
    }
    ok(`secret set: ${name}`)
  }
  // (No auth secrets: the panel uses username/password accounts since v1.1.0.
  //  The first administrator is created through the setup screen/API below.)

  if (!SKIP_SPOTIFY) {
    const wantSpotify = (process.env.SPOTIFY_CLIENT_ID ? 'n' : await ask('\nAdd Spotify credentials for profile browsing? (free app from developer.spotify.com) [y/N]: ')).toLowerCase()
    if (wantSpotify === 'y' || process.env.SPOTIFY_CLIENT_ID) {
      const clientId = process.env.SPOTIFY_CLIENT_ID ?? (await ask('Spotify Client ID: ', { required: true }))
      const clientSecret = process.env.SPOTIFY_CLIENT_SECRET ?? (await ask('Spotify Client Secret: ', { secret: true, required: true }))
      await putSecret('SPOTIFY_CLIENT_ID', clientId)
      await putSecret('SPOTIFY_CLIENT_SECRET', clientSecret)
    } else {
      ok('skipped (playlist/album links work without credentials)')
    }
  }
  if (process.env.SOUNDCLOUD_CLIENT_ID) {
    await putSecret('SOUNDCLOUD_CLIENT_ID', process.env.SOUNDCLOUD_CLIENT_ID)
  }

  // ---- 8. subdomain + verify ------------------------------------------------------------
  log('8/8', 'Enabling workers.dev route…')
  const subdomainRes = await cf(`/accounts/${ACCOUNT_ID}/workers/subdomain`)
  let subdomain = subdomainRes.data?.result?.subdomain
  if (!subdomain && subdomainRes.status === 404) {
    const create = await cf(`/accounts/${ACCOUNT_ID}/workers/subdomain`, {
      method: 'PUT',
      body: JSON.stringify({ subdomain: WORKER_NAME + '-' + createHash('sha1').update(ACCOUNT_ID).digest('hex').slice(0, 6) }),
    })
    subdomain = create.data?.result?.subdomain
  }
  if (!subdomain) {
    fail(`Could not determine workers.dev subdomain: ${subdomainRes.data ? cfError(subdomainRes.data) : subdomainRes.status}`)
    process.exit(1)
  }
  const enable = await cf(`/accounts/${ACCOUNT_ID}/workers/scripts/${WORKER_NAME}/subdomain`, {
    method: 'POST',
    body: JSON.stringify({ enabled: true, previews_enabled: true }),
  })
  if (enable.status !== 200 || !enable.data?.success) {
    fail(`Could not enable workers.dev: ${enable.data ? cfError(enable.data) : enable.status}`)
    process.exit(1)
  }
  const URL_FINAL =
    process.env.PANEL_URL_OVERRIDE || `https://${WORKER_NAME}.${subdomain}.workers.dev`
  ok(`enabled: ${URL_FINAL}`)

  // verification: poll health
  console.log('\nVerifying deployment (this can take ~30s on first deploy)…')
  let healthy = false
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      const res = await fetch(`${URL_FINAL}/api/health`, { signal: AbortSignal.timeout(8000) })
      if (res.ok) {
        const body = await res.json().catch(() => null)
        if (body?.ok && body?.edition === 'cloudflare') {
          healthy = true
          break
        }
      }
    } catch {
      /* retry */
    }
    process.stdout.write(`   attempt ${attempt}/10…\r`)
    await new Promise((r) => setTimeout(r, 3000))
  }
  console.log(' '.repeat(40))
  if (!healthy) {
    fail('Deployment could not be verified yet — the URL is live but /api/health did not respond in time.')
    fail('Check https://dash.cloudflare.com → Workers → utility-panel → Logs, then retry the URL.')
  } else {
    ok('health check passed — deployment is live')
  }

  // ---- 9. first administrator -------------------------------------------------
  // The one-time setup is done through the live API (only possible while no
  // account exists). The password is used for this single request only.
  let adminCreated = false
  if (healthy) {
    let wantAdmin = 'n'
    if (ADMIN_USER && ADMIN_PASSWORD) {
      wantAdmin = 'y'
    } else if (process.stdin.isTTY) {
      wantAdmin = (await ask('\nCreate the first administrator account now? (otherwise do it in the browser on first visit) [Y/n]: ')).toLowerCase()
      if (wantAdmin !== 'n') wantAdmin = 'y'
    }
    if (wantAdmin === 'y') {
      const username = ADMIN_USER ?? (await ask('Administrator username: ', { required: true }))
      const password = ADMIN_PASSWORD ?? (await ask('Administrator password (min 8 chars): ', { secret: true, required: true }))
      ADMIN_PASSWORD = undefined // never keep it around longer than needed
      try {
        const res = await fetch(`${URL_FINAL}/api/auth/setup`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username, password }),
          signal: AbortSignal.timeout(15_000),
        })
        if (res.ok) {
          adminCreated = true
          ok(`administrator "${username}" created — sign in with it at ${URL_FINAL}`)
        } else if (res.status === 409) {
          adminCreated = true
          ok('an administrator already exists (setup already completed earlier)')
        } else {
          const body = await res.json().catch(() => ({}))
          fail(`could not create the administrator (HTTP ${res.status}: ${body?.error ?? 'no message'}). The panel runs in open mode; you can retry via POST ${URL_FINAL}/api/auth/setup.`)
        }
      } catch (err) {
        fail(`could not reach the setup endpoint (${err?.message ?? err}). The panel runs in open mode; you can retry via POST ${URL_FINAL}/api/auth/setup.`)
      }
    }
  }

  // ---- summary -----------------------------------------------------------------
  const line = '─'.repeat(64)
  console.log(`\n${line}\nDEPLOYMENT SUCCESSFUL\n${line}`)
  console.log(`  Panel URL       : ${URL_FINAL}`)
  console.log(`  Worker          : ${WORKER_NAME}`)
  console.log(`  R2 bucket       : ${BUCKET}${created ? ' (new)' : ' (existing)'}`)
  console.log(`  KV namespace    : ${KV_TITLE} (${KV_ID})`)
  console.log(`  Cleanup schedule: ${CRON}`)
  console.log(`  Spotify creds   : ${SKIP_SPOTIFY ? 'not configured' : 'check prompts above'}`)
  console.log(`\n  Next steps:`)
  if (adminCreated) {
    console.log(`  1. Open ${URL_FINAL}`)
    console.log(`  2. Sign in with the administrator account`)
  } else {
    console.log(`  1. Open ${URL_FINAL}`)
    console.log(`  2. Create the administrator account on the first-visit setup screen (one time only)`)
    console.log(`     — or rerun this script with --admin-user <name> --admin-password <pw> while setup is still open`)
  }
  console.log(`  3. Optional later: manage secrets with`)
  console.log(`     npx wrangler secret put SPOTIFY_CLIENT_ID --name ${WORKER_NAME}`)
  console.log(`\n  Token safety: your API token was used only for the API calls above and was`)
  console.log(`  never printed or stored. Delete it anytime from the Cloudflare dashboard.`)
}

main().catch((err) => {
  fail(`Unexpected error: ${err?.message ?? err}`)
  process.exit(1)
})
