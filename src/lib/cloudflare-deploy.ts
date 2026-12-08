/**
 * Cloudflare deployment wizard engine (server-side, Full edition only).
 *
 * Powers the in-panel Deployment Center ("Cloudflare" tab) and mirrors the
 * flow of scripts/deploy-cloudflare.mjs as a step-by-step, resumable wizard:
 *
 *   connect   - verify the API token, list accounts          (nothing created)
 *   account   - pick an account, probe token permissions    (nothing created)
 *   provision - create-or-reuse R2 bucket + KV namespace    (idempotent)
 *   deploy    - upload cloudflare/worker.js with bindings,
 *               cron trigger; preserve existing vars/secrets (idempotent)
 *   publish   - enable the workers.dev subdomain, final URL (idempotent)
 *   verify    - REAL checks against the deployed panel:
 *               /api/health, /api/capabilities and (optional creds) a full
 *               login -> session roundtrip on the live deployment
 *   admin     - create the first administrator through the public
 *               setup API of the freshly deployed panel
 *
 * Security model (token hygiene):
 *   - The API token is accepted ONLY through a POST body, lives ONLY in this
 *     module's memory (never disk, never the database, never a log line),
 *     and expires with the wizard session (30 min idle TTL).
 *   - Wizard state returned to the browser NEVER contains the token; every
 *     message that could echo input passes through redactToken().
 *   - The wizard id is an opaque random id; all wizard endpoints require an
 *     authenticated ADMIN session of this panel anyway (open mode counts as
 *     owner while no account exists).
 *
 * Recovery model (every step is safe to retry):
 *   - Steps that fail leave earlier results intact; retries re-check what
 *     exists (bucket/KV lookup before create, PUT for the upload) so nothing
 *     is created twice and no already-existing resource errors out.
 *   - A failed step records { error, hint } in the wizard state with
 *     actionable recovery guidance; the UI can retry just that step.
 *
 * Testing hooks (never used in production): CF_API_BASE overrides the
 * Cloudflare API base URL, CF_PANEL_URL_OVERRIDE overrides the verification
 * target (see scripts/test/mock-cloudflare.mjs).
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// ---- configuration -----------------------------------------------------------

/** Real API by default; CF_API_BASE is a mock-server override for tests. */
export const CF_API_BASE = process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4'

/** Wizard sessions (and their in-memory tokens) expire after 30 idle minutes. */
export const WIZARD_TTL_MS = 30 * 60_000

const HTTP_TIMEOUT_MS = 15_000
// tunable via env only so tests can speed the retry loop up (defaults = production)
const VERIFY_ATTEMPTS = Number(process.env.CF_VERIFY_ATTEMPTS ?? 3)
const VERIFY_RETRY_MS = Number(process.env.CF_VERIFY_RETRY_MS ?? 2_000)
const VERIFY_TIMEOUT_MS = Number(process.env.CF_VERIFY_TIMEOUT_MS ?? 6_000)
/** Grace the wizard gives a freshly deployed worker per request; the client
 *  auto-retries the verify step for this long before giving up. */
const VERIFY_RETRY_AFTER_MS = Number(process.env.CF_VERIFY_RETRY_AFTER_MS ?? 8_000)
/** Auto-retry budget of the whole verify flow (client-side retries): the
 *  deployment must come up within ~2-3 minutes or the step fails for real. */
export const VERIFY_MAX_REQUESTS = 8

/** The three [vars] of cloudflare/wrangler.toml - defaults when absent. */
const DEFAULT_VARS: Record<string, string> = {
  MAX_DOWNLOAD_BYTES: '1073741824',
  DL_TTL_MINUTES: '60',
  MUSIC_TTL_MINUTES: '60',
}

/** Secrets that were required by <=1.0.x and are obsolete since v1.1.0. */
const OBSOLETE_SECRETS = ['PANEL_PASSWORD', 'SESSION_SECRET']

// ---- public types ------------------------------------------------------------

export type WizardStep =
  | 'connect'
  | 'account'
  | 'provision'
  | 'deploy'
  | 'publish'
  | 'verify'
  | 'admin'

export type PermissionCheck = {
  name: string
  /** the Cloudflare permission the user must have on their token */
  permission: string
  ok: boolean
  error?: string
}

export type WizardState = {
  wizardId: string
  createdAt: number
  expiresAt: number
  /** masked preview, e.g. "abcd1234…" - never the token itself */
  tokenMasked: string | null
  connected: boolean
  tokenExpiresOn: string | null
  accounts: Array<{ id: string; name: string }>
  accountId: string | null
  accountName: string | null
  permissions: PermissionCheck[] | null
  permissionsOk: boolean
  config: {
    workerName: string
    bucketName: string
    kvTitle: string
    cron: string
  }
  provisioned: null | {
    bucket: { name: string; status: 'created' | 'reused' }
    kv: { id: string; title: string; status: 'created' | 'reused' }
  }
  deployed: null | {
    at: number
    moduleBytes: number
    compatibilityDate: string
    /** limits re-read from the existing script so updates keep custom values */
    vars: Record<string, string>
    preservedSecrets: string[]
    removedObsoleteSecrets: string[]
    cron: string
  }
  published: null | { url: string; subdomain: string }
  verified: null | {
    at: number
    health: boolean
    edition: string | null
    version: string | null
    capabilities: Record<string, unknown> | null
    loginCheck: boolean | null
    detail: string
  }
  adminCreated: null | { username: string; loginCheck: boolean }
  error: null | { step: WizardStep; message: string; hint: string; at: number }
  log: Array<{ at: number; step: string; message: string }>
}

/** Error with actionable recovery guidance; hint reaches the UI. */
export class WizardError extends Error {
  hint: string
  step: WizardStep
  /** When set, the wizard UI auto-retries this step after this many ms
   *  (used while a fresh deployment is still booting). */
  retryAfterMs?: number
  constructor(step: WizardStep, message: string, hint: string, retryAfterMs?: number) {
    super(message)
    this.name = 'WizardError'
    this.step = step
    this.hint = hint
    this.retryAfterMs = retryAfterMs
  }
}

/** Shared recovery text for every "recreate the token" situation:
 *  the one-click flow is the fix, so point back at it explicitly. */
const TOKEN_HOWTO =
  'Open the Deploy page of this panel and press "Connect Cloudflare" - it opens Cloudflare with every permission ' +
  'already preconfigured, so you only confirm the summary and create the token. Then paste the new token here. '

// ---- token hygiene helpers (exported for unit tests) --------------------------

/**
 * Replaces every occurrence of the token in any text with [redacted].
 * Applied to every message before it enters wizard state/logs/responses.
 */
export function redactToken(text: string, token: string | null | undefined): string {
  if (!token || !text) return text ?? ''
  return text.split(token).join('[redacted]')
}

/** "abcd1234…" style mask - enough to recognize, useless to steal. */
export function maskToken(token: string): string {
  if (!token) return '(none)'
  return token.slice(0, 4) + '…' + token.slice(-2)
}

/** Cloudflare error bodies: [{code, message}] -> "code: message; …" */
export function parseCfErrors(data: unknown): string {
  const errors = (data as { errors?: Array<{ code?: number | string; message?: string }> })?.errors
  if (Array.isArray(errors) && errors.length > 0) {
    return errors.map((e) => `${e.code ?? '?'}: ${e.message ?? '(no message)'}`).join('; ')
  }
  return 'no error message returned'
}

/** Candidate locations of the Workers edition source file. */
export function workerSourceCandidates(): string[] {
  const out = [
    process.env.PANEL_WORKER_SOURCE, // explicit override
    join(process.cwd(), 'cloudflare', 'worker.js'), // repo root / standalone build
    join(process.cwd(), 'worker.js'), // when cwd is the cloudflare/ dir itself
  ].filter((p): p is string => !!p)
  return [...new Set(out)]
}

/** Reads cloudflare/worker.js, with a precise hint when it cannot be found. */
export function readWorkerSource(): { source: string; path: string } {
  for (const p of workerSourceCandidates()) {
    if (existsSync(p)) return { source: readFileSync(p, 'utf8'), path: p }
  }
  throw new WizardError(
    'deploy',
    'cloudflare/worker.js was not found next to this panel installation.',
    'Deploy from a checkout of the project repository (the file ships at cloudflare/worker.js), ' +
      'or set PANEL_WORKER_SOURCE to its absolute path and restart the panel. ' +
      'Nothing was deployed yet.',
  )
}

/** https://<worker>.<subdomain>.workers.dev */
export function computeFinalUrl(workerName: string, subdomain: string): string {
  return `https://${workerName}.${subdomain}.workers.dev`
}

// ---- wizard sessions (memory only) -------------------------------------------

type WizardSession = {
  wizardId: string
  token: string
  createdAt: number
  lastUsedAt: number
  connected: boolean
  tokenExpiresOn: string | null
  accounts: Array<{ id: string; name: string }>
  accountId: string | null
  accountName: string | null
  permissions: PermissionCheck[] | null
  config: WizardState['config']
  provisioned: WizardState['provisioned']
  deployed: WizardState['deployed']
  published: WizardState['published']
  verified: WizardState['verified']
  adminCreated: WizardState['adminCreated']
  error: WizardState['error']
  log: WizardState['log']
}

const wizards = new Map<string, WizardSession>()

if (typeof globalThis.setInterval === 'function') {
  const timer = setInterval(() => sweepWizards(Date.now()), 60_000)
  // never hold the Node process open just for the sweeper
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

/** Drops expired sessions (and with them the in-memory tokens). */
export function sweepWizards(now = Date.now()): number {
  let removed = 0
  for (const [id, s] of wizards) {
    if (now - s.lastUsedAt > WIZARD_TTL_MS) {
      wizards.delete(id)
      removed++
    }
  }
  return removed
}

function getSession(wizardId: string, step: WizardStep): WizardSession {
  const s = wizards.get(wizardId)
  if (!s) {
    throw new WizardError(
      step,
      'This deployment session has expired or was disconnected.',
      'Re-enter your Cloudflare API token on the Connect step - your already-created ' +
        'resources (bucket, KV namespace, worker) are kept and will be reused automatically.',
    )
  }
  s.lastUsedAt = Date.now()
  return s
}

function note(s: WizardSession, step: string, message: string) {
  // every message is redacted defensively - the token must never leak
  s.log.push({ at: Date.now(), step, message: redactToken(message, s.token) })
  if (s.log.length > 200) s.log.splice(0, s.log.length - 200)
}

function fail(s: WizardSession, step: WizardStep, err: unknown): never {
  const raw =
    err instanceof WizardError
      ? err
      : new WizardError(step, err instanceof Error ? err.message : String(err), '')
  // redact defensively, then remember and rethrow for the route layer
  // (retryAfterMs survives the wrap: the UI needs it for its auto-retry)
  const wrapped = new WizardError(
    step,
    redactToken(raw.message, s.token),
    raw.hint || '',
    raw.retryAfterMs,
  )
  s.error = { step, message: wrapped.message, hint: wrapped.hint, at: Date.now() }
  note(s, step, `failed: ${wrapped.message}`)
  throw wrapped
}

function ok(s: WizardSession, step: WizardStep, message: string) {
  s.error = null
  note(s, step, message)
}

/** Serializes session state for API responses - the token NEVER leaves here. */
export function wizardState(wizardId: string): WizardState | null {
  const s = wizards.get(wizardId)
  if (!s) return null
  return {
    wizardId: s.wizardId,
    createdAt: s.createdAt,
    expiresAt: s.lastUsedAt + WIZARD_TTL_MS,
    tokenMasked: maskToken(s.token),
    connected: s.connected,
    tokenExpiresOn: s.tokenExpiresOn,
    accounts: s.accounts,
    accountId: s.accountId,
    accountName: s.accountName,
    permissions: s.permissions,
    permissionsOk: s.permissions !== null && s.permissions.every((p) => p.ok),
    config: { ...s.config },
    provisioned: s.provisioned,
    deployed: s.deployed,
    published: s.published,
    verified: s.verified,
    adminCreated: s.adminCreated,
    error: s.error,
    log: s.log.map((l) => ({ ...l, message: redactToken(l.message, s.token) })),
  }
}

/** Wipes the in-memory token immediately ("Disconnect" button). */
export function disconnectWizard(wizardId: string): boolean {
  return wizards.delete(wizardId)
}

/**
 * Clears results of steps downstream of a configuration change, so state can
 * never claim a deployment that used different names/accounts.
 */
function resetDownstream(s: WizardSession, from: WizardStep) {
  const order: WizardStep[] = ['account', 'provision', 'deploy', 'publish', 'verify', 'admin']
  const idx = order.indexOf(from)
  if (idx <= 0) return
  if (idx <= 1) s.provisioned = null
  if (idx <= 2) s.deployed = null
  if (idx <= 3) s.published = null
  if (idx <= 4) s.verified = null
  s.adminCreated = null
}

// ---- cloudflare api client -----------------------------------------------------

/**
 * One Cloudflare API call. Transient conditions (HTTP 429 rate limit, 5xx)
 * are retried exactly once after a short, Retry-After-honoring pause - safe,
 * because every wizard call is create-or-replace style and every step
 * re-checks existence before creating anything.
 */
async function cf<T = any>(
  s: WizardSession,
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<{ status: number; data: T }> {
  const { timeoutMs = HTTP_TIMEOUT_MS, ...rest } = init
  let res: Response
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(`${CF_API_BASE}${path}`, {
        ...rest,
        headers: {
          authorization: `Bearer ${s.token}`,
          ...(rest.body && !(rest.body instanceof FormData)
            ? { 'content-type': 'application/json' }
            : {}),
          ...(rest.headers ?? {}),
        },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      throw new WizardError(
        'connect',
        `Could not reach the Cloudflare API (${redactToken(err instanceof Error ? err.message : String(err), s.token)}).`,
        'Check outbound internet access from this panel server (proxies, firewalls, DNS). ' +
          'Nothing was created; retry when the network is available.',
      )
    }
    const transient = res.status === 429 || (res.status >= 500 && res.status <= 504)
    if (!transient || attempt >= 1) break
    // 429 / 5xx from Cloudflare itself - back off once, then surface a clear error
    const retryAfterSec = Number(res.headers?.get?.('retry-after'))
    const waitMs =
      Number.isFinite(retryAfterSec) && retryAfterSec > 0 && retryAfterSec <= 10
        ? retryAfterSec * 1000
        : 1500
    note(
      s,
      'cloudflare-api',
      `Cloudflare API answered HTTP ${res.status} (rate limit or temporary error) - retrying once in ${Math.round(waitMs / 100) / 10}s`,
    )
    await new Promise((r) => setTimeout(r, waitMs))
  }
  let data: any = null
  try {
    data = await res.json()
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, data }
}

// ---- step: connect ------------------------------------------------------------

export async function connectWizard(token: string): Promise<WizardState> {
  const trimmed = (token ?? '').trim()
  if (!trimmed || trimmed.length < 10) {
    throw new WizardError(
      'connect',
      'No API token provided (or it looks too short to be valid).',
      'Press "Connect Cloudflare" to open the preconfigured token form, create the token, and paste the full value.',
    )
  }
  const s: WizardSession = {
    wizardId: randomBytes(16).toString('hex'),
    token: trimmed,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    connected: false,
    tokenExpiresOn: null,
    accounts: [],
    accountId: null,
    accountName: null,
    permissions: null,
    config: {
      workerName: 'utility-panel',
      bucketName: 'utility-panel-storage',
      kvTitle: 'utility-panel-kv',
      cron: '*/10 * * * *',
    },
    provisioned: null,
    deployed: null,
    published: null,
    verified: null,
    adminCreated: null,
    error: null,
    log: [],
  }
  wizards.set(s.wizardId, s)
  note(s, 'connect', 'verifying API token')

  // any failure during connect discards the (unverified, unusable) token
  // immediately - an invalid token must not linger in memory
  try {
    return await connectRest(s)
  } catch (err) {
    wizards.delete(s.wizardId)
    // defense in depth: an error message could embed echoes of the token
    if (err instanceof WizardError) {
      throw new WizardError(err.step, redactToken(err.message, s.token), err.hint)
    }
    throw err
  }
}

async function connectRest(s: WizardSession): Promise<WizardState> {
  const verify = await cf(s, '/user/tokens/verify')
  if (verify.status === 401 || verify.status === 403 || verify.data?.success !== true) {
    fail(
      s,
      'connect',
      new WizardError(
        'connect',
        `Token verification failed: ${parseCfErrors(verify.data)} (HTTP ${verify.status})`,
        'The token is invalid, expired or already revoked. ' + TOKEN_HOWTO + 'Nothing was created yet.',
      ),
    )
  }
  s.tokenExpiresOn = verify.data?.result?.expires_on ?? null
  note(s, 'connect', `token is valid${s.tokenExpiresOn ? ` (expires ${s.tokenExpiresOn})` : ''}`)

  const accounts = await cf(s, '/accounts')
  if (accounts.status !== 200 || accounts.data?.success !== true) {
    fail(
      s,
      'connect',
      new WizardError(
        'connect',
        `Could not list Cloudflare accounts: ${parseCfErrors(accounts.data)} (HTTP ${accounts.status})`,
        'The token must include "Account Settings: Read". ' + TOKEN_HOWTO + 'That permission is already included in the preconfigured form.',
      ),
    )
  }
  s.accounts = (accounts.data?.result ?? []).map((a: any) => ({ id: String(a.id), name: String(a.name) }))
  if (s.accounts.length === 0) {
    fail(
      s,
      'connect',
      new WizardError(
        'connect',
        'This Cloudflare account has no accounts visible to the token.',
        'The token form must scope "Account Resources" to "All accounts". ' + TOKEN_HOWTO,
      ),
    )
  }
  s.connected = true
  ok(s, 'connect', `connected - ${s.accounts.length} account(s) available`)
  return wizardState(s.wizardId)!
}

// ---- step: account + permission probes ------------------------------------------

export async function selectAccount(wizardId: string, accountId: string): Promise<WizardState> {
  const s = getSession(wizardId, 'account')
  if (!s.connected) {
    throw new WizardError('account', 'Connect a token first.', 'Go back to the Connect step.')
  }
  const acct = s.accounts.find((a) => a.id === accountId)
  if (!acct) {
    throw new WizardError(
      'account',
      'Unknown account id.',
      'Pick one of the accounts listed by the Connect step, or reconnect.',
    )
  }
  if (s.accountId !== acct.id) {
    // account change invalidates every downstream result
    resetDownstream(s, 'account')
    s.accountId = acct.id
    s.accountName = acct.name
    s.permissions = null
    note(s, 'account', `selected account ${acct.name} (${acct.id})`)
  }

  // probe the permissions the wizard writes with (GET = least privilege).
  // NOTE: there is no separate "Workers Subdomain" permission group - the
  // workers.dev subdomain read + per-script route enable are covered by
  // Workers Scripts: Edit (+ Account Settings: Read), see src/lib/cf-token-url.ts.
  const probes: Array<{ name: string; permission: string; path: string }> = [
    { name: 'Workers Scripts', permission: 'Workers Scripts: Edit', path: `/accounts/${acct.id}/workers/scripts?per_page=1` },
    { name: 'Workers KV Storage', permission: 'Workers KV Storage: Edit', path: `/accounts/${acct.id}/storage/kv/namespaces?per_page=1` },
    { name: 'Workers R2 Storage', permission: 'Workers R2 Storage: Edit', path: `/accounts/${acct.id}/r2/buckets?per_page=1` },
    { name: 'workers.dev route', permission: 'Workers Scripts: Edit', path: `/accounts/${acct.id}/workers/subdomain` },
  ]
  const permissions: PermissionCheck[] = []
  for (const probe of probes) {
    const res = await cf(s, probe.path)
    const denied = res.status === 401 || res.status === 403
    permissions.push({
      name: probe.name,
      permission: probe.permission,
      ok: !denied,
      error: denied ? parseCfErrors(res.data) : undefined,
    })
  }
  s.permissions = permissions
  const missing = permissions.filter((p) => !p.ok)
  if (missing.length > 0) {
    ok(
      s,
      'account',
      `permissions incomplete: ${missing.map((m) => m.permission).join(', ')} missing - deployment is blocked until the token is recreated`,
    )
  } else {
    ok(s, 'account', 'all required token permissions present')
  }
  return wizardState(s.wizardId)!
}

// ---- step: configure (names + cron, validated) -----------------------------------

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/
const CRON_RE = /^[\d*,\-\/\s]+$/

export function configureWizard(
  wizardId: string,
  opts: { workerName?: string; bucketName?: string; cron?: string },
): WizardState {
  const s = getSession(wizardId, 'provision')
  if (opts.workerName !== undefined) {
    const v = opts.workerName.trim()
    if (!NAME_RE.test(v)) {
      throw new WizardError(
        'provision',
        'Worker name must be 1-63 chars: lowercase letters, digits, hyphens.',
        'Example: my-panel',
      )
    }
    if (v !== s.config.workerName) {
      s.config.workerName = v
      s.config.bucketName = `${v}-storage`
      s.config.kvTitle = `${v}-kv`
      resetDownstream(s, 'provision')
      note(s, 'provision', `worker name set to ${v} (bucket/kv names follow)`)
    }
  }
  if (opts.bucketName !== undefined) {
    const v = opts.bucketName.trim()
    if (!NAME_RE.test(v)) {
      throw new WizardError('provision', 'Bucket name must be 1-63 chars: lowercase letters, digits, hyphens.', 'Example: my-panel-storage')
    }
    if (v !== s.config.bucketName) {
      s.config.bucketName = v
      resetDownstream(s, 'provision')
      note(s, 'provision', `bucket name set to ${v}`)
    }
  }
  if (opts.cron !== undefined) {
    const v = opts.cron.trim()
    if (!CRON_RE.test(v) || v.length > 60) {
      throw new WizardError('provision', 'Cron expression looks invalid (allowed: digits, * , - / spaces).', 'Example: */10 * * * *')
    }
    if (v !== s.config.cron) {
      s.config.cron = v
      resetDownstream(s, 'provision')
      note(s, 'provision', `cleanup schedule set to ${v}`)
    }
  }
  return wizardState(s.wizardId)!
}

// ---- step: provision (idempotent create-or-reuse) -------------------------------

async function listR2Buckets(s: WizardSession, accountId: string): Promise<Set<string>> {
  const names = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < 10; page++) {
    const res = await cf(
      s,
      `/accounts/${accountId}/r2/buckets?per_page=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    )
    if (res.data?.success !== true) {
      throw new WizardError(
        'provision',
        `Could not list R2 buckets: ${parseCfErrors(res.data)} (HTTP ${res.status})`,
        'The token needs "Workers R2 Storage: Edit". If your account has no R2 enabled yet, ' +
          'open the Cloudflare dashboard once (Storage & Databases > R2) to activate it, then retry.',
      )
    }
    for (const b of res.data?.result ?? []) names.add(String(b.name))
    cursor = res.data?.result_info?.cursor
    if (!cursor) break
  }
  return names
}

async function findKvNamespace(
  s: WizardSession,
  accountId: string,
  title: string,
): Promise<{ id: string; title: string } | null> {
  let cursor: string | undefined
  for (let page = 0; page < 10; page++) {
    const res = await cf(
      s,
      `/accounts/${accountId}/storage/kv/namespaces?per_page=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    )
    if (res.data?.success !== true) {
      throw new WizardError(
        'provision',
        `Could not list KV namespaces: ${parseCfErrors(res.data)} (HTTP ${res.status})`,
        'The token needs "Workers KV Storage: Edit". ' + TOKEN_HOWTO,
      )
    }
    const hit = (res.data?.result ?? []).find((ns: any) => ns.title === title)
    if (hit) return { id: String(hit.id), title }
    cursor = res.data?.result_info?.cursor
    if (!cursor) break
  }
  return null
}

export async function provisionStep(wizardId: string): Promise<WizardState> {
  const s = getSession(wizardId, 'provision')
  try {
    return await provisionRest(s)
  } catch (err) {
    // every failure (expected or unexpected) is recorded with redaction + hint
    fail(s, 'provision', err)
  }
}

async function provisionRest(s: WizardSession): Promise<WizardState> {
  if (!s.accountId) {
    throw new WizardError('provision', 'Select a Cloudflare account first.', 'Complete the account step, then retry.')
  }
  const accountId = s.accountId

  // -- R2 bucket: check before create, so retries never duplicate or error
  let bucketStatus: 'created' | 'reused' = 'reused'
  let buckets: Set<string>
  try {
    buckets = await listR2Buckets(s, accountId)
  } catch (err) {
    throw new WizardError(
      'provision',
      `Could not prepare the R2 bucket: ${err instanceof Error ? err.message : String(err)}`,
      'The token needs "Workers R2 Storage: Edit". If your account has no R2 enabled yet, ' +
        'open the Cloudflare dashboard once (Storage & Databases > R2) to activate it, then retry.',
    )
  }
  if (!buckets.has(s.config.bucketName)) {
    const create = await cf(s, `/accounts/${accountId}/r2/buckets`, {
      method: 'POST',
      body: JSON.stringify({ name: s.config.bucketName }),
    })
    if (create.data?.success === true || create.status === 201) {
      bucketStatus = 'created'
      note(s, 'provision', `R2 bucket created: ${s.config.bucketName}`)
    } else if (create.status === 409 || /exist/i.test(parseCfErrors(create.data))) {
      bucketStatus = 'reused' // created concurrently - fine
      note(s, 'provision', `R2 bucket already exists: ${s.config.bucketName}`)
    } else {
      throw new WizardError(
        'provision',
        `Could not create the R2 bucket: ${parseCfErrors(create.data)} (HTTP ${create.status})`,
        'Check the token has "Workers R2 Storage: Edit" and that the bucket name is free. ' +
          'If R2 was never opened on this account, activate it once in the dashboard, then retry.',
      )
    }
  } else {
    note(s, 'provision', `R2 bucket already exists (reusing): ${s.config.bucketName}`)
  }

  // -- KV namespace: lookup by title before create
  let kvStatus: 'created' | 'reused' = 'reused'
  let kv = await findKvNamespace(s, accountId, s.config.kvTitle)
  if (!kv) {
    const create = await cf(s, `/accounts/${accountId}/storage/kv/namespaces`, {
      method: 'POST',
      body: JSON.stringify({ title: s.config.kvTitle }),
    })
    if (create.data?.success === true && create.data?.result?.id) {
      kv = { id: String(create.data.result.id), title: s.config.kvTitle }
      kvStatus = 'created'
      note(s, 'provision', `KV namespace created: ${s.config.kvTitle}`)
    } else if (create.status === 409 || /exist/i.test(parseCfErrors(create.data))) {
      // created concurrently (e.g. a retried POST) - look it up and reuse it
      kv = await findKvNamespace(s, accountId, s.config.kvTitle)
      if (!kv) {
        throw new WizardError(
          'provision',
          `The KV namespace exists but could not be read back: ${parseCfErrors(create.data)} (HTTP ${create.status})`,
          'Retry this step - it reuses whatever already exists.',
        )
      }
      note(s, 'provision', `KV namespace already exists (reusing): ${s.config.kvTitle}`)
    } else {
      throw new WizardError(
        'provision',
        `Could not create the KV namespace: ${parseCfErrors(create.data)} (HTTP ${create.status})`,
        'Check "Workers KV Storage: Edit" on the token, then retry. The R2 bucket from this step is kept and reused.',
      )
    }
  } else {
    note(s, 'provision', `KV namespace already exists (reusing): ${s.config.kvTitle}`)
  }

  s.provisioned = {
    bucket: { name: s.config.bucketName, status: bucketStatus },
    kv: { id: kv.id, title: kv.title, status: kvStatus },
  }
  ok(s, 'provision', `storage ready - bucket ${bucketStatus}, KV ${kvStatus}`)
  return wizardState(s.wizardId)!
}

// ---- step: deploy (upload worker, non-destructive on updates) ---------------------

async function readScriptSettings(s: WizardSession, accountId: string, workerName: string) {
  const res = await cf(s, `/accounts/${accountId}/workers/scripts/${workerName}/settings`)
  if (res.data?.success !== true) return null
  return res.data?.result ?? null
}

/** Build upload metadata; keeps existing custom [vars] on redeploy. */
export function buildUploadMetadata(opts: {
  bucketName: string
  kvId: string
  existingVars?: Record<string, string> | null
  compatibilityDate: string
}) {
  const vars = { ...DEFAULT_VARS }
  for (const [k, v] of Object.entries(opts.existingVars ?? {})) {
    if (k in vars) vars[k] = v // preserve customized limits
  }
  return {
    main_module: 'worker.js',
    compatibility_date: opts.compatibilityDate,
    bindings: [
      { type: 'r2_bucket', name: 'PANEL_R2', bucket_name: opts.bucketName },
      { type: 'kv_namespace', name: 'PANEL_KV', namespace_id: opts.kvId },
      ...Object.entries(vars).map(([name, text]) => ({ type: 'plain_text', name, text })),
    ],
    observability: { enabled: true },
  }
}

export async function deployStep(wizardId: string): Promise<WizardState> {
  const s = getSession(wizardId, 'deploy')
  try {
    return await deployRest(s)
  } catch (err) {
    fail(s, 'deploy', err)
  }
}

async function deployRest(s: WizardSession): Promise<WizardState> {
  if (!s.accountId) throw new WizardError('deploy', 'Select a Cloudflare account first.', 'Complete the account step, then retry.')
  if (!s.provisioned) {
    throw new WizardError(
      'deploy',
      'Run the storage step first (bucket + KV namespace).',
      'Retry the storage step - it reuses whatever already exists.',
    )
  }
  const accountId = s.accountId
  const { source, path: srcPath } = readWorkerSource()

  // On redeploy: preserve user-customized limit vars from the live script.
  const settings = await readScriptSettings(s, accountId, s.config.workerName)
  const existingVars: Record<string, string> = {}
  let existingSecrets: string[] = []
  for (const b of settings?.bindings ?? []) {
    if (b?.type === 'plain_text' && typeof b.name === 'string' && typeof b.text === 'string') {
      existingVars[b.name] = b.text
    }
    if (b?.type === 'secret_text' && typeof b.name === 'string') existingSecrets.push(b.name)
  }

  const metadata = buildUploadMetadata({
    bucketName: s.config.bucketName,
    kvId: s.provisioned.kv.id,
    existingVars,
    compatibilityDate: '2025-09-01',
  })

  const form = new FormData()
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json')
  form.append('worker.js', new Blob([source], { type: 'application/javascript+module' }), 'worker.js')
  const upload = await cf(s, `/accounts/${accountId}/workers/scripts/${s.config.workerName}`, {
    method: 'PUT',
    body: form,
  })
  if (upload.data?.success !== true) {
    throw new WizardError(
      'deploy',
      `Worker upload failed: ${parseCfErrors(upload.data)} (HTTP ${upload.status})`,
      'If this mentions a compile error, the worker code was rejected - the previous deployed ' +
        'version (if any) keeps running untouched; report the message. If it mentions permissions, ' +
        'recreate the token with "Workers Scripts: Edit". Nothing else was changed.',
    )
  }
  note(s, 'deploy', `worker uploaded (${(source.length / 1024).toFixed(0)} KB from ${srcPath})`)

  // cleanup cron trigger (idempotent PUT)
  const schedule = await cf(s, `/accounts/${accountId}/workers/scripts/${s.config.workerName}/schedules`, {
    method: 'PUT',
    body: JSON.stringify([{ cron: s.config.cron }]),
  })
  let cron = s.config.cron
  if (schedule.data?.success === true) {
    note(s, 'deploy', `cleanup cron trigger set (${s.config.cron})`)
  } else {
    // non-fatal: the panel also cleans up on demand
    cron = 'on-demand only'
    note(s, 'deploy', `cron schedule could not be set: ${parseCfErrors(schedule.data)} - cleanup falls back to on-demand`)
  }

  // remove secrets that no server version reads (upgrades from <=1.0.x);
  // real secrets (SPOTIFY_*, SOUNDCLOUD_*) are NEVER touched
  const removedObsoleteSecrets: string[] = []
  for (const name of OBSOLETE_SECRETS) {
    const res = await cf(s, `/accounts/${accountId}/workers/scripts/${s.config.workerName}/secrets/${name}`, {
      method: 'DELETE',
    })
    if (res.status === 200 || res.status === 204) removedObsoleteSecrets.push(name)
  }
  if (removedObsoleteSecrets.length > 0) {
    note(s, 'deploy', `removed obsolete secrets: ${removedObsoleteSecrets.join(', ')}`)
  }

  const preservedSecrets = existingSecrets.filter(
    (n) => !OBSOLETE_SECRETS.includes(n),
  )
  s.deployed = {
    at: Date.now(),
    moduleBytes: source.length,
    compatibilityDate: metadata.compatibility_date,
    vars: Object.fromEntries((metadata.bindings as Array<any>).filter((b) => b.type === 'plain_text').map((b) => [b.name, b.text])),
    preservedSecrets,
    removedObsoleteSecrets,
    cron,
  }
  const preserveNote = preservedSecrets.length > 0 ? `, kept secrets: ${preservedSecrets.join(', ')}` : ''
  ok(s, 'deploy', `deployment uploaded${preserveNote}`)
  return wizardState(s.wizardId)!
}

// ---- step: publish (workers.dev URL) ---------------------------------------------

export async function publishStep(wizardId: string): Promise<WizardState> {
  const s = getSession(wizardId, 'publish')
  try {
    return await publishRest(s)
  } catch (err) {
    fail(s, 'publish', err)
  }
}

async function publishRest(s: WizardSession): Promise<WizardState> {
  if (!s.deployed) {
    throw new WizardError('publish', 'Upload the worker first.', 'Complete the deploy step, then retry.')
  }
  const accountId = s.accountId!

  const get = await cf(s, `/accounts/${accountId}/workers/subdomain`)
  let subdomain = get.data?.result?.subdomain
  if (!subdomain && (get.status === 404 || get.status === 405)) {
    // account has no workers.dev subdomain yet - create one (deterministic name)
    const suggested = `${s.config.workerName}-${randomBytes(3).toString('hex')}`
    const create = await cf(s, `/accounts/${accountId}/workers/subdomain`, {
      method: 'PUT',
      body: JSON.stringify({ subdomain: suggested }),
    })
    subdomain = create.data?.result?.subdomain ?? suggested
    if (create.data?.success !== true) {
      throw new WizardError(
        'publish',
        `Could not create a workers.dev subdomain: ${parseCfErrors(create.data)} (HTTP ${create.status})`,
        'Open https://dash.cloudflare.com -> Workers & Pages -> change your subdomain once, then retry this step.',
      )
    }
    note(s, 'publish', `created workers.dev subdomain: ${subdomain}`)
  } else if (!subdomain) {
    throw new WizardError(
      'publish',
      `Could not read the workers.dev subdomain: ${parseCfErrors(get.data)} (HTTP ${get.status})`,
      'Reading the account workers.dev subdomain needs account read permissions (Workers Scripts / Account Settings) on the token. ' +
        TOKEN_HOWTO +
        'Already-created resources are reused automatically after reconnecting.',
    )
  }

  const enable = await cf(s, `/accounts/${accountId}/workers/scripts/${s.config.workerName}/subdomain`, {
    method: 'POST',
    body: JSON.stringify({ enabled: true, previews_enabled: true }),
  })
  if (enable.data?.success !== true) {
    throw new WizardError(
      'publish',
      `Could not enable the workers.dev route: ${parseCfErrors(enable.data)} (HTTP ${enable.status})`,
      'Retry this step - the worker itself is already deployed. If it keeps failing, enable the route manually: ' +
        'dash.cloudflare.com -> Workers & Pages -> your worker -> Settings -> Domains & Routes.',
    )
  }

  const url = process.env.CF_PANEL_URL_OVERRIDE || computeFinalUrl(s.config.workerName, subdomain)
  s.published = { url, subdomain }
  ok(s, 'publish', `panel URL: ${url}`)
  return wizardState(s.wizardId)!
}

// ---- real verification against the deployed panel ---------------------------------

type FetchJsonResult = { status: number; data: any; cookies: string[] }

async function fetchJson(url: string, init?: RequestInit & { timeoutMs?: number }): Promise<FetchJsonResult> {
  const { timeoutMs = VERIFY_TIMEOUT_MS, ...rest } = init ?? {}
  const res = await fetch(url, {
    ...rest,
    headers: {
      ...(rest.body ? { 'content-type': 'application/json' } : {}),
      // descriptive UA: workers.dev applies a Browser Integrity Check
      'user-agent': 'utility-panel-deploy-wizard/1.0',
      ...(rest.headers ?? {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  let data: any = null
  try {
    data = await res.json()
  } catch {
    /* non-JSON */
  }
  // set-cookie can appear multiple times; getSetCookie() (Node 18.14+) keeps them apart
  const cookies =
    typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie() as string[]
      : typeof res.headers.get('set-cookie') === 'string'
        ? [res.headers.get('set-cookie') as string]
        : []
  return { status: res.status, data, cookies }
}

/** Extracts the opaque panel_session cookie value from a login/setup response. */
export function sessionCookieValue(res: { cookies: string[] }): string {
  for (const header of res.cookies ?? []) {
    const m = header.match(/(?:^|;\s*)panel_session=([^;]+)/)
    if (m) return m[1]
  }
  return ''
}

export async function verifyStep(
  wizardId: string,
  creds?: { username?: string; password?: string },
): Promise<WizardState> {
  const s = getSession(wizardId, 'verify')
  try {
    return await verifyRest(s, creds)
  } catch (err) {
    fail(s, 'verify', err)
  }
}

async function verifyRest(
  s: WizardSession,
  creds?: { username?: string; password?: string },
): Promise<WizardState> {
  if (!s.published) {
    throw new WizardError('verify', 'Publish the deployment first.', 'Complete the URL step, then verify.')
  }
  const url = s.published.url

  // 1. health endpoint with a bounded retry loop (fresh deploys take a
  //    moment to boot). Each wizard REQUEST stays short (proxy-friendly);
  //    when the worker is still starting up the error carries retryAfterMs
  //    and the wizard UI auto-retries this step until VERIFY_MAX_REQUESTS.
  let health = false
  let edition: string | null = null
  let lastError = ''
  for (let attempt = 1; attempt <= VERIFY_ATTEMPTS; attempt++) {
    try {
      const res = await fetchJson(`${url}/api/health`)
      if (res.data?.ok === true) {
        health = true
        edition = res.data?.edition ?? null
        break
      }
      lastError = `HTTP ${res.status}`
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }
    if (attempt < VERIFY_ATTEMPTS) await new Promise((r) => setTimeout(r, VERIFY_RETRY_MS))
  }
  if (!health) {
    throw new WizardError(
      'verify',
      `The deployment is still starting up - /api/health did not answer in time (last error: ${lastError}).`,
      'Fresh workers can take up to a minute to go live. Keep this page open - the wizard retries this step automatically. ' +
        'If it still fails after a few minutes, check dash.cloudflare.com -> Workers & Pages -> your worker -> Logs. The deployment itself is complete.',
      VERIFY_RETRY_AFTER_MS,
    )
  }
  note(s, 'verify', `health endpoint answered (edition: ${edition ?? 'unknown'})`)

  // 2. capabilities (public endpoint) - what runs on the deployed panel
  let capabilities: Record<string, unknown> | null = null
  let version: string | null = null
  try {
    const res = await fetchJson(`${url}/api/capabilities`)
    if (res.status === 200 && res.data) {
      capabilities = res.data
      version = res.data?.version ?? null
      note(s, 'verify', 'capabilities endpoint answered')
    }
  } catch {
    /* non-fatal */
  }

  // 3. optional real login roundtrip (proves the KV-backed account system)
  let loginCheck: boolean | null = null
  if (creds?.username && creds?.password) {
    try {
      const login = await fetchJson(`${url}/api/auth/login`, {
        method: 'POST',
        body: JSON.stringify({ username: creds.username, password: creds.password }),
      })
      const cookie = sessionCookieValue(login)
      if (login.status === 200 && login.data?.ok === true && cookie) {
        const session = await fetchJson(`${url}/api/auth/session`, {
          headers: { cookie: `panel_session=${cookie}` },
        })
        loginCheck = session.data?.authenticated === true
        note(s, 'verify', loginCheck ? 'login roundtrip succeeded' : 'login returned no valid session')
      } else {
        loginCheck = false
        note(s, 'verify', `login failed (HTTP ${login.status})`)
      }
    } catch (err) {
      loginCheck = false
      note(s, 'verify', `login check errored: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const detail = [
    'health: ok',
    capabilities ? 'capabilities: ok' : 'capabilities: not reachable (non-fatal)',
    loginCheck === null ? 'login: skipped (no credentials given)' : loginCheck ? 'login: ok' : 'login: failed',
  ].join(', ')
  s.verified = { at: Date.now(), health: true, edition, version, capabilities, loginCheck, detail }
  ok(s, 'verify', `verification finished - ${detail}`)
  return wizardState(s.wizardId)!
}


// ---- step: first administrator on the deployed panel -------------------------------

export async function adminStep(
  wizardId: string,
  creds: { username: string; password: string },
): Promise<WizardState> {
  const s = getSession(wizardId, 'admin')
  try {
    return await adminRest(s, creds)
  } catch (err) {
    fail(s, 'admin', err)
  }
}

async function adminRest(
  s: WizardSession,
  creds: { username: string; password: string },
): Promise<WizardState> {
  if (!s.published) {
    throw new WizardError('admin', 'Publish the deployment first.', 'Complete the URL step before creating the admin.')
  }
  const url = s.published.url
  if (!creds?.username || !creds?.password) {
    throw new WizardError('admin', 'Username and password are required.', 'Choose a username and a password of at least 8 characters.')
  }
  if (String(creds.password).length < 8) {
    throw new WizardError('admin', 'Password must be at least 8 characters.', 'Pick a longer password.')
  }

  const setup = await fetchJson(`${url}/api/auth/setup`, {
    method: 'POST',
    body: JSON.stringify({ username: creds.username, password: creds.password }),
    timeoutMs: 15_000,
  })
  if (setup.status === 409) {
    note(s, 'admin', 'an administrator already exists on this deployment (setup was completed earlier)')
  } else if (setup.status !== 200 || setup.data?.ok !== true) {
    throw new WizardError(
      'admin',
      `Could not create the administrator: HTTP ${setup.status} ${setup.data?.error ?? ''}`.trim(),
      'The deployment is live; you can also create the first account by opening the panel URL in ' +
        'your browser (one-time setup screen) and retrying there.',
    )
  } else {
    note(s, 'admin', `administrator "${creds.username}" created through the live setup API`)
  }

  // prove it: real login roundtrip with those credentials
  const login = await fetchJson(`${url}/api/auth/login`, {
    method: 'POST',
    body: JSON.stringify({ username: creds.username, password: creds.password }),
    timeoutMs: 15_000,
  })
  const loginOk = login.status === 200 && login.data?.ok === true
  s.adminCreated = { username: creds.username, loginCheck: loginOk }
  ok(s, 'admin', loginOk ? 'login with the new administrator succeeded' : 'account exists but the login check failed')
  return wizardState(s.wizardId)!
}
