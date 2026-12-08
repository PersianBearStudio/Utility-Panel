/**
 * Utility Panel - Cloudflare Workers edition ("lite" edition).
 * Single-file Worker, zero dependencies, uploaded directly via the Cloudflare
 * API (scripts/deploy-cloudflare.mjs) or wrangler (cloudflare/wrangler.toml).
 *
 * WHAT RUNS HERE (and what does not - see docs/FEATURES.md):
 *   - file downloader  : URL -> streamed into R2 -> download link (TTL cleanup)
 *   - web proxy        : HTML/CSS rewriting + client shim, KV cookie jar
 *   - music discovery  : Spotify embed metadata (+ 30s previews), SoundCloud
 *                        public API metadata/export (stream capture into ZIP)
 *   - accounts         : username/password login, one-time initial setup,
 *                        admin user management, per-user job isolation
 *   - NOT available on this runtime (Workers cannot run binaries or headless
 *     browsers, and 10ms-30s CPU limits forbid crawling/zipping whole sites):
 *     video downloader, offline website archiver, network traffic inspector.
 *
 * Bindings:
 *   env.PANEL_R2  (R2 bucket)     downloaded files + exported zips
 *   env.PANEL_KV  (KV namespace)  accounts, sessions, job records, cookie jars
 * Secrets:
 *   none required for authentication. Optional:
 *   env.SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET (profile browsing)
 *   env.SOUNDCLOUD_CLIENT_ID (optional)
 *   (The legacy PANEL_PASSWORD / SESSION_SECRET secrets are no longer used -
 *   since v1.1.0 authentication uses the account system stored in KV.)
 * Vars:
 *   env.MAX_DOWNLOAD_BYTES (default 1 GiB), env.DL_TTL_MINUTES (default 60),
 *   env.MUSIC_TTL_MINUTES (default 60)
 */

const worker = {
  async fetch(request, env, ctx) {
    return router(request, env, ctx)
  },
  // Cron trigger: deletes expired R2 artifacts + KV job records.
  async scheduled(event, env, ctx) {
    await cleanupExpired(env)
  },
}

export default worker

// ---------------------------------------------------------------- utilities ---
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' }

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } })
}

function errJson(message, status = 400) {
  return json({ error: message }, status)
}

function b64urlEncode(s) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function b64urlDecode(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

function randomId(bytes = 10) {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// ------------------------------------------------------------------- auth ------
// Username/password accounts (replaces the old fixed PANEL_PASSWORD).
//   KV layout:
//     panel:users          -> JSON array of {id, username, passwordHash, role, createdAt, lastLoginAt}
//     session:<tokenHash>  -> JSON {userId, exp}         (expirationTtl = 12h)
//     user-sess:<userId>   -> JSON array of token hashes (revocation index)
//   Password hashes: PBKDF2-SHA256, 600k iterations - the SAME format as the
//   Full edition (src/lib/passwords.ts), so account data is portable between
//   editions. Only the SHA-256 of a session token is stored, never the token.
//
//   KV is eventually consistent across edge locations; for a personal panel
//   this is fine (login immediately after setup works because the setup
//   response sets the session cookie directly), but role/password changes can
//   take up to ~60s to propagate to other locations.
const SESSION_COOKIE = 'panel_session'
const SESSION_TTL_S = 12 * 3600
const PBKDF2_ITERATIONS = 600_000
const GENERIC_LOGIN_ERROR = 'Invalid username or password.'

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function bytesToB64url(bytes) {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

async function pbkdf2Derive(password, saltBytes, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations }, key, 256)
  return new Uint8Array(bits)
}

async function hashPassword(password) {
  const salt = new Uint8Array(16)
  crypto.getRandomValues(salt)
  const hash = await pbkdf2Derive(password, salt, PBKDF2_ITERATIONS)
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${bytesToB64url(salt)}$${bytesToB64url(hash)}`
}

async function verifyPassword(password, stored) {
  try {
    const parts = String(stored ?? '').split('$')
    if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return false
    const iterations = Number.parseInt(parts[1], 10)
    if (!Number.isFinite(iterations) || iterations < 1 || iterations > 10_000_000) return false
    const salt = b64urlToBytes(parts[2])
    const expected = b64urlToBytes(parts[3])
    const actual = await pbkdf2Derive(password, salt, iterations)
    return timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

let dummyHashPromise = null
async function burnDummyVerification() {
  dummyHashPromise ??= hashPassword('timing-equalizer-dummy-password')
  const stored = await dummyHashPromise
  await verifyPassword('wrong-password-attempt', stored)
}

// ---- account validation (same rules as the Full edition) ----------------------
const USERNAME_RE = /^[a-z0-9._-]+$/
function normalizeUsername(raw) {
  return String(raw ?? '').trim().toLowerCase()
}
function validateUsername(raw) {
  const username = normalizeUsername(raw)
  if (username.length < 3 || username.length > 32) return { ok: false, error: 'Username must be 3-32 characters.' }
  if (!USERNAME_RE.test(username)) return { ok: false, error: 'Username may only contain letters, digits, dots, dashes and underscores.' }
  return { ok: true, username }
}
function validatePassword(raw) {
  const password = typeof raw === 'string' ? raw : ''
  if (password.length < 8) return { ok: false, error: 'Password must be at least 8 characters.' }
  if (password.length > 512) return { ok: false, error: 'Password must be at most 512 characters.' }
  return { ok: true, password }
}

// ---- user store (single KV document) ------------------------------------------
async function getUsersDoc(env) {
  return (await env.PANEL_KV.get('panel:users', 'json')) || []
}
async function putUsersDoc(env, users) {
  await env.PANEL_KV.put('panel:users', JSON.stringify(users))
}
function findUserByUsername(users, username) {
  const wanted = normalizeUsername(username)
  return users.find((u) => u.username === wanted) || null
}
function publicUser(u) {
  return { id: u.id, username: u.username, role: u.role, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt ?? null }
}

// ---- sessions ------------------------------------------------------------------
function sessionCookie(token, maxAge) {
  // Workers always terminate TLS (workers.dev and custom domains), so the
  // cookie is always marked Secure on this edition.
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${maxAge}`
}

async function createSession(env, userId) {
  const buf = new Uint8Array(32)
  crypto.getRandomValues(buf)
  const token = bytesToB64url(buf)
  const hash = await sha256Hex(token)
  await env.PANEL_KV.put(`session:${hash}`, JSON.stringify({ userId, exp: Date.now() + SESSION_TTL_S * 1000 }), { expirationTtl: SESSION_TTL_S })
  const idx = (await env.PANEL_KV.get(`user-sess:${userId}`, 'json').catch(() => null)) || []
  idx.push(hash)
  await env.PANEL_KV.put(`user-sess:${userId}`, JSON.stringify(idx), { expirationTtl: SESSION_TTL_S + 60 })
  return token
}

function cookieToken(request) {
  const cookie = request.headers.get('cookie') ?? ''
  const m = cookie.match(new RegExp(`${SESSION_COOKIE}=([\\w-]+)`))
  return m ? m[1] : null
}

/** Resolves the signed-in account for a request, or null. */
async function readSessionUser(request, env) {
  const token = cookieToken(request)
  if (!token) return null
  const hash = await sha256Hex(token)
  const sess = await env.PANEL_KV.get(`session:${hash}`, 'json').catch(() => null)
  if (!sess || !sess.userId || typeof sess.exp !== 'number' || sess.exp < Date.now()) return null
  const users = await getUsersDoc(env)
  const user = users.find((u) => u.id === sess.userId)
  if (!user) return null
  return { id: user.id, username: user.username, role: user.role, tokenHash: hash }
}

async function destroySession(request, env) {
  const token = cookieToken(request)
  if (!token) return
  const hash = await sha256Hex(token)
  await env.PANEL_KV.delete(`session:${hash}`).catch(() => {})
}

/** Deletes every session of a user, optionally keeping the current one. */
async function revokeUserSessions(env, userId, exceptHash) {
  const idx = (await env.PANEL_KV.get(`user-sess:${userId}`, 'json').catch(() => null)) || []
  for (const h of idx) {
    if (h !== exceptHash) await env.PANEL_KV.delete(`session:${h}`).catch(() => {})
  }
  if (exceptHash) {
    await env.PANEL_KV.put(`user-sess:${userId}`, JSON.stringify([exceptHash]), { expirationTtl: SESSION_TTL_S + 60 })
  } else {
    await env.PANEL_KV.delete(`user-sess:${userId}`).catch(() => {})
  }
}

// ---- guards ---------------------------------------------------------------
// OPEN MODE: while no account exists at all, every visitor acts as the owner
// (ADMIN) - no sign-in required. Creating the first account ends open mode.
const OPEN_USER = { id: '', username: 'admin', role: 'ADMIN', tokenHash: null }
async function requireAuth(request, env) {
  const user = await readSessionUser(request, env)
  if (user) return { ok: true, user }
  const users = await getUsersDoc(env)
  if (users.length === 0) return { ok: true, user: OPEN_USER }
  return { ok: false, response: errJson('Not signed in.', 401) }
}
async function requireAdmin(request, env) {
  const auth = await requireAuth(request, env)
  if (!auth.ok) return auth
  if (auth.user.role !== 'ADMIN') return { ok: false, response: errJson('Administrator access required.', 403) }
  return auth
}

// ---- login rate limiting (per isolate, best effort on the distributed edge) ----
const loginBuckets = new Map()
function clientIp(request) {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  )
}
function loginRateLimited(ip) {
  const now = Date.now()
  const b = loginBuckets.get(ip)
  if (!b) return false
  if (b.resetAt < now) {
    loginBuckets.delete(ip) // drop expired buckets so the map cannot grow
    return false
  }
  return b.count >= 5
}
function recordLoginFailure(ip) {
  const now = Date.now()
  const b = loginBuckets.get(ip)
  if (!b || b.resetAt < now) loginBuckets.set(ip, { count: 1, resetAt: now + 10 * 60_000 })
  else b.count += 1
}
function clearLoginFailures(ip) {
  loginBuckets.delete(ip)
}

// ------------------------------------------------------------------ ssrf -------
const BLOCKED_HOSTS = new Set(['localhost', 'metadata.google.internal', 'instance-data'])

// IPv4 ranges as [start, end] BigInt pairs (mirrors the Node edition's ssrf.ts)
const V4_RANGES = [
  [0n, 0xffffffn], // 0.0.0.0/8 "this network"
  [10n << 24n, (10n << 24n) + 0xffffffn], // 10.0.0.0/8 private
  [100n << 24n | (64n << 16n), 100n << 24n | (127n << 16n) | 0xffffn], // 100.64.0.0/10 CGNAT
  [127n << 24n, 127n << 24n | 0xffffffn], // 127.0.0.0/8 loopback
  [169n << 24n | (254n << 16n), 169n << 24n | (254n << 16n) | 0xffffn], // 169.254.0.0/16 link-local
  [172n << 24n | (16n << 16n), 172n << 24n | (31n << 16n) | 0xffffn], // 172.16.0.0/12 private
  [192n << 24n, 192n << 24n | 0xffn], // 192.0.0.0/24
  [192n << 24n | (2n << 8n), 192n << 24n | (2n << 8n) | 0xffn], // 192.0.2.0/24 TEST-NET-1
  [192n << 24n | (168n << 16n), 192n << 24n | (168n << 16n) | 0xffffn], // 192.168.0.0/16 private
  [198n << 24n | (18n << 16n), 198n << 24n | (19n << 16n) | 0xffffn], // 198.18.0.0/15 benchmark
  [198n << 24n | (51n << 16n) | (100n << 8n), 198n << 24n | (51n << 16n) | (100n << 8n) | 0xffn], // TEST-NET-2
  [203n << 24n | (113n << 8n), 203n << 24n | (113n << 8n) | 0xffn], // TEST-NET-3 203.0.113.0/24
  [224n << 24n, 239n << 24n | 0xffffffn], // 224.0.0.0/4 multicast
  [240n << 24n, 255n << 24n | 0xffffffn], // 240.0.0.0/4 reserved
]
// IPv6 ranges as [start, end] BigInt pairs (top 16 bits occupy << 112)
const V6_RANGES = [
  [0n, 1n], // :: and ::1
  [0x64ff9bn << 96n, (0x64ff9bn << 96n) + (1n << 96n) - 1n], // 64:ff9b::/96 NAT64
  [0xfc00n << 112n, (0xfdffn << 112n) + (1n << 112n) - 1n], // fc00::/7 unique local
  [0xfe80n << 112n, (0xfebfn << 112n) + (1n << 112n) - 1n], // fe80::/10 link local
  [0xff00n << 112n, (0xffffn << 112n) + (1n << 112n) - 1n], // ff00::/8 multicast
]

function v4ToBigInt(ip) {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let n = 0n
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null
    const v = Number(p)
    if (v > 255) return null
    n = (n << 8n) | BigInt(v)
  }
  return n
}

function v6ToBigInt(ip) {
  let s = String(ip).toLowerCase()
  // IPv4-mapped / NAT64 tails: ::ffff:a.b.c.d, 64:ff9b::a.b.c.d
  const mapped = s.match(/^(.*:)((\d{1,3}\.){3}\d{1,3})$/)
  if (mapped) {
    const v4 = v4ToBigInt(mapped[2])
    if (v4 === null) return null
    if (mapped[1] === '::ffff:' || mapped[1] === '::') return v4 // treat as IPv4
    return null
  }
  if (s.includes('.')) return null
  const dbl = s.split('::')
  if (dbl.length > 2) return null
  let head, tail
  if (dbl.length === 2) {
    head = dbl[0] === '' ? [] : dbl[0].split(':')
    tail = dbl[1] === '' ? [] : dbl[1].split(':')
  } else {
    head = s.split(':')
    tail = []
  }
  const missing = 8 - head.length - tail.length
  if (missing < 0) return null
  const groups = [...head, ...Array(missing).fill('0'), ...tail]
  if (groups.length !== 8) return null
  for (const g of groups) if (!/^[0-9a-f]{1,4}$/.test(g)) return null
  const vals = groups.map((g) => parseInt(g, 16))
  // The WHATWG URL parser canonicalizes [::ffff:127.0.0.1] to the HEX form
  // "::ffff:7f00:1" - fold IPv4-mapped and NAT64 prefixes down to plain v4
  // so the v4 ranges apply to them too.
  if (vals[0] === 0 && vals[1] === 0 && vals[2] === 0 && vals[3] === 0 && vals[4] === 0 && vals[5] === 0xffff) {
    return BigInt((vals[6] << 16) | vals[7]) // ::ffff:0:0/96 mapped v4
  }
  if (vals[0] === 0x64 && vals[1] === 0xff9b && vals[2] === 0 && vals[3] === 0 && vals[4] === 0 && vals[5] === 0) {
    return BigInt((vals[6] << 16) | vals[7]) // 64:ff9b::/96 NAT64
  }
  let n = 0n
  for (const v of vals) n = (n << 16n) | BigInt(v)
  return n
}

function isBlockedIp(ip) {
  // IPv4 (incl. mapped v6 forms folded by v6ToBigInt)
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    const n = v4ToBigInt(ip)
    return n === null ? true : V4_RANGES.some(([a, b]) => n >= a && n <= b)
  }
  const n = v6ToBigInt(ip)
  if (n === null) return true
  if (n < 1n << 32n && V4_RANGES.some(([a, b]) => n >= a && n <= b)) return true
  return V6_RANGES.some(([a, b]) => n >= a && n <= b)
}

function isBlockedHostname(hostname) {
  const h = hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (BLOCKED_HOSTS.has(h)) return true
  if (h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local') || h.endsWith('.home.arpa')) return true
  if (h.includes(':')) return isBlockedIp(h) // IPv6 literal (URL parser canonicalizes hex forms)
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) return isBlockedIp(h)
  // bare decimal IPv4 (0x forms are normalized by the URL parser)
  if (/^\d{1,10}$/.test(h)) {
    const n = BigInt(h)
    if (n <= 0xffffffffn) return isBlockedIp(`${(n >> 24n) & 0xffn}.${(n >> 16n) & 0xffn}.${(n >> 8n) & 0xffn}.${n & 0xffn}`)
  }
  if (/^0x[0-9a-f]+(\.[0-9a-f]+)*$/.test(h)) return true
  return false
}

function assertPublicUrl(rawUrl) {
  let u
  try {
    u = new URL(rawUrl)
  } catch {
    throw new Error(`"${rawUrl}" is not a valid URL.`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http:// and https:// URLs are supported.')
  if (u.username || u.password) throw new Error('URLs with embedded credentials are not supported.')
  if (isBlockedHostname(u.hostname)) throw new Error('This host is not allowed (private, loopback or metadata address).')
  return u
}

// ------------------------------------------------------------------ fetch ------
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 UtilityPanel-Lite/1.0'

async function guardedFetch(rawUrl, opts = {}) {
  let current = assertPublicUrl(rawUrl)
  const redirects = []
  for (let hop = 0; hop <= 5; hop++) {
    const res = await fetch(current.toString(), {
      method: opts.method ?? 'GET',
      headers: { 'user-agent': UA, accept: opts.accept ?? '*/*', ...(opts.headers ?? {}) },
      body: opts.body,
      redirect: 'manual',
      signal: opts.signal,
    })
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location')
      if (!loc) throw new Error('Redirect without Location header.')
      const next = assertPublicUrl(new URL(loc, current).toString())
      redirects.push(next.toString())
      current = next
      continue
    }
    return { response: res, finalUrl: current.toString(), redirects }
  }
  throw new Error('Too many redirects (more than 5).')
}

// ----------------------------------------------------------------- proxy core ---
const PROXY_PATH = '/api/proxy'
const HOP_HEADERS = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host', 'content-encoding', 'strict-transport-security', 'content-length']
const STRIP_HEADERS = ['content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'set-cookie', 'report-to']

/**
 * Scoped proxy tokens: proxied pages run in a strict CSP sandbox (opaque
 * origin) so their JavaScript can never reach panel APIs or cookies; they may
 * only re-enter /api/proxy, authorized by a short-lived token embedded in
 * every rewritten URL. Records live in KV as SHA-256 hashes only.
 *   ptoken:<hash>   { userId, expiresAt }   named accounts and
 *   ptokena:<hash>  { userId: '' }          open-mode (anonymous) tokens
 * Tokens are revoked on logout / password change / account deletion, and all
 * anonymous tokens are revoked the moment open mode ends (first account).
 */
const PROXY_TOKEN_TTL_S = 12 * 3600

async function randomToken() {
  const buf = new Uint8Array(32)
  crypto.getRandomValues(buf)
  return bytesToB64url(buf)
}

async function issueProxyToken(env, user) {
  const now = Date.now()
  const token = await randomToken()
  const hash = await sha256Hex(token)
  const expiresAt = now + PROXY_TOKEN_TTL_S * 1000
  if (user.id) {
    // reuse one live token per account (cookie and token entries share jars)
    const rec = await env.PANEL_KV.get('ptoken-user:' + user.id, 'json')
    if (rec && rec.expiresAt - now > 5 * 60_000 && rec.token) {
      // still live? refresh nothing, just hand it back
      const stillValid = await env.PANEL_KV.get('ptoken:' + (await sha256Hex(rec.token)), 'json')
      if (stillValid) return rec.token
    }
    await env.PANEL_KV.put('ptoken:' + hash, JSON.stringify({ userId: user.id, expiresAt }), { expirationTtl: PROXY_TOKEN_TTL_S })
    await env.PANEL_KV.put('ptoken-user:' + user.id, JSON.stringify({ token, expiresAt }), { expirationTtl: PROXY_TOKEN_TTL_S })
    return token
  }
  // open mode: fresh random token per visitor/page load (per-visitor cookie jar)
  await env.PANEL_KV.put('ptokena:' + hash, JSON.stringify({ userId: '', expiresAt }), { expirationTtl: PROXY_TOKEN_TTL_S })
  return token
}

async function readProxyToken(env, rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null
  const hash = await sha256Hex(rawToken)
  const key = 'ptoken:' + hash
  let rec = await env.PANEL_KV.get(key, 'json')
  if (!rec) {
    rec = await env.PANEL_KV.get('ptokena:' + hash, 'json')
    if (rec) return { userId: rec.userId ?? '', expiresAt: rec.expiresAt }
    return null
  }
  if (!rec.expiresAt || rec.expiresAt < Date.now()) {
    await env.PANEL_KV.delete(key).catch(() => {})
    return null
  }
  return rec
}

async function revokeProxyTokens(env, userId) {
  const rec = await env.PANEL_KV.get('ptoken-user:' + userId, 'json')
  if (!rec || !rec.token) return
  await env.PANEL_KV.delete('ptoken:' + (await sha256Hex(rec.token))).catch(() => {})
  await env.PANEL_KV.delete('ptoken-user:' + userId).catch(() => {})
}

/** Open mode ended: delete every anonymous proxy token. */
async function revokeOpenModeProxyTokens(env) {
  let cursor
  do {
    const list = await env.PANEL_KV.list({ prefix: 'ptokena:', ...(cursor ? { cursor } : {}) })
    for (const k of list.keys) await env.PANEL_KV.delete(k.name).catch(() => {})
    cursor = list.list_complete ? undefined : list.cursor
  } while (cursor)
}

function proxyUrl(target, token) {
  const pt = token ? `&pt=${encodeURIComponent(token)}` : ''
  return `${PROXY_PATH}?u=${encodeURIComponent(target)}${pt}`
}

function absolutize(ref, base) {
  if (!ref) return null
  const t = String(ref).trim()
  if (!t || /^(data:|blob:|about:|javascript:|mailto:|tel:|sms:|#|ws:|wss:)/i.test(t)) return null
  try {
    return new URL(t, base).toString()
  } catch {
    return null
  }
}

const URL_ATTRS = [
  ['a', 'href', 'link'], ['img', 'src', 'asset'], ['img', 'srcset', 'asset'],
  ['source', 'src', 'media'], ['source', 'srcset', 'asset'], ['audio', 'src', 'media'],
  ['video', 'src', 'media'], ['video', 'poster', 'asset'], ['track', 'src', 'asset'],
  ['script', 'src', 'script'], ['iframe', 'src', 'asset'], ['embed', 'src', 'asset'],
  ['object', 'data', 'asset'], ['form', 'action', 'form'],
]

function rewriteHtml(html, baseUrl, map) {
  let out = html
  // remove CSP meta tags
  out = out.replace(/<meta[^>]+http-equiv=["']?content-security-policy["']?[^>]*>/gi, '')
  // drop <base>
  out = out.replace(/<base\b[^>]*>/gi, '')
  // integrity/crossorigin break after rewriting
  out = out.replace(/\sintegrity=("[^"]*"|'[^']*')/gi, '').replace(/\scrossorigin(=("[^"]*"|'[^']*'))?/gi, '')
  for (const [tag, attr, _hint] of URL_ATTRS) {
    const re = new RegExp(`<${tag}\\b[^>]*\\s${attr}=("[^"]*"|'[^']*')`, 'gi')
    out = out.replace(re, (full, quoted) => {
      const val = quoted.slice(1, -1)
      if (attr === 'srcset') {
        const mapped = val.split(',').map((part) => {
          const t = part.trim()
          if (!t) return ''
          const sp = t.search(/\s/)
          const url = sp === -1 ? t : t.slice(0, sp)
          const rest = sp === -1 ? '' : t.slice(sp)
          const abs = absolutize(url, baseUrl)
          const mappedUrl = abs ? map(abs) : null
          return (mappedUrl ?? url) + rest
        }).filter(Boolean).join(', ')
        return full.replace(quoted, `"${mapped}"`)
      }
      const abs = absolutize(val, baseUrl)
      if (!abs) return full
      const mapped = map(abs)
      return mapped ? full.replace(quoted, `"${mapped}"`) : full
    })
  }
  // inline <style> url(...)
  out = out.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (full, css) => `<style>${rewriteCss(css, baseUrl, map)}</style>`)
  return out
}

function rewriteCss(css, baseUrl, map) {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, _q, ref) => {
      const abs = absolutize(ref.trim(), baseUrl)
      const mapped = abs ? map(abs) : null
      return mapped ? `url("${mapped}")` : full
    })
    .replace(/@import\s+(?:url\()?\s*(['"])([^'"]+)\1/gi, (full, _q, ref) => {
      const abs = absolutize(ref.trim(), baseUrl)
      const mapped = abs ? map(abs) : null
      return mapped ? full.replace(ref, mapped) : full
    })
}

function injectShim(html, basePageUrl, pt) {
  const PTSUFFIX = pt ? `&pt=${encodeURIComponent(pt)}` : ''
  const shim = `<script data-panel-shim>(function(){
  if (window.__panelShim) return; window.__panelShim = true;
  var BASE = ${JSON.stringify(basePageUrl).replace(/</g, '\\u003c')};
  window.__panelBase__ = BASE;
  var PT = ${JSON.stringify(PTSUFFIX).replace(/</g, '\\u003c')};
  // sandboxed (opaque-origin) documents throw on document.cookie and
  // window.localStorage access - install in-memory fakes so sites keep working
  try { document.cookie; } catch (e) {
    var memCookies = '';
    try {
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        get: function () { return memCookies; },
        set: function (v) {
          try {
            var pair = String(v).split(';')[0];
            var eq = pair.indexOf('=');
            if (eq <= 0) return;
            var name = pair.slice(0, eq).trim();
            var parts = memCookies ? memCookies.split('; ') : [];
            var kept = parts.filter(function (c) { return c.split('=')[0] !== name; });
            kept.push(pair);
            memCookies = kept.join('; ');
          } catch (e2) {}
        },
      });
    } catch (e2) {}
  }
  try { window.localStorage.getItem(''); } catch (e) {
    var memStore = function () {
      var m = {};
      return {
        getItem: function (k) { return Object.prototype.hasOwnProperty.call(m, String(k)) ? m[String(k)] : null; },
        setItem: function (k, v) { m[String(k)] = String(v); },
        removeItem: function (k) { delete m[String(k)]; },
        clear: function () { m = {}; },
        key: function (i) { return Object.keys(m)[i] ?? null; },
        get length() { return Object.keys(m).length; },
      };
    };
    try { Object.defineProperty(window, 'localStorage', { configurable: true, value: memStore() }); } catch (e2) {}
    try { Object.defineProperty(window, 'sessionStorage', { configurable: true, value: memStore() }); } catch (e3) {}
  }
  function toProxy(u) {
    try {
      if (u === null || u === undefined) return u;
      u = String(u);
      if (!u || /^(data:|blob:|about:|javascript:|mailto:|tel:|sms:|#)/i.test(u)) return u;
      var abs;
      try { abs = new URL(u, BASE); } catch(e) { return u; }
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return u;
      if (abs.origin === location.origin) {
        if (abs.pathname.indexOf('/api/proxy') === 0) return abs.pathname + abs.search;
        abs = new URL(u, BASE);
      }
      return '/api/proxy?u=' + encodeURIComponent(abs.href) + PT;
    } catch(e) { return u; }
  }
  window.__panelToProxy = toProxy;
  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function(input, init) {
      try {
        if (typeof input === 'string' || input instanceof URL) input = toProxy(String(input));
        else if (input && typeof input.url === 'string') input = new Request(toProxy(input.url), input);
      } catch(e) {}
      return origFetch.call(window, input, init);
    };
  }
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    arguments[1] = toProxy(url);
    return origOpen.apply(this, arguments);
  };
  window.open = function(u) {
    try { var p = toProxy(u); if (p && typeof p === 'string') { window.location.href = p; return null; } } catch(e) {}
    return null;
  };
  try {
    var origPush = history.pushState, origRep = history.replaceState;
    history.pushState = function(s, t, u) { return origPush.call(history, s, t, u ? toProxy(u) : u); };
    history.replaceState = function(s, t, u) { return origRep.call(history, s, t, u ? toProxy(u) : u); };
  } catch(e) {}
  document.addEventListener('click', function(e) {
    try {
      var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!a) return;
      var href = a.getAttribute('href');
      if (!href || /^(#|javascript:|data:|blob:|mailto:|tel:)/i.test(href)) return;
      var proxied = toProxy(href);
      if (proxied && proxied !== href) { e.preventDefault(); window.location.href = proxied; }
    } catch (err) {}
  }, true);
  document.addEventListener('submit', function(e) {
    try {
      var f = e.target;
      if (f && f.getAttribute) {
        var action = f.getAttribute('action');
        if (action) {
          var proxied = toProxy(action);
          if (proxied && proxied !== action) f.setAttribute('action', proxied);
        }
      }
    } catch(err) {}
  }, true);
})();</script>`
  const headOpen = html.search(/<head[^>]*>/i)
  if (headOpen >= 0) {
    const insertAt = html.indexOf('>', headOpen) + 1
    return html.slice(0, insertAt) + '\n' + shim + '\n' + html.slice(insertAt)
  }
  return shim + '\n' + html
}

// ---- KV cookie jar (per principal+host, TTL 6h) ---------------------------------
// The session key comes from handleProxy: 'u:<userId>' for accounts or
// 'pt:<token-prefix>' for open-mode visitors (each gets an isolated jar).

async function storeCookies(sessionKey, host, setCookieHeaders, env) {
  if (!setCookieHeaders || setCookieHeaders.length === 0) return
  const kvKey = `${sessionKey}|${host}`
  const stored = (await env.PANEL_KV.get(kvKey, 'json')) ?? []
  for (const header of setCookieHeaders) {
    const [pair, ...attrs] = header.split(';')
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    let expires = Date.now() + 6 * 3600_000
    for (const a of attrs) {
      const m = a.trim().match(/^expires=(.+)$/i)
      if (m) {
        const d = Date.parse(m[1])
        if (!Number.isNaN(d)) expires = d
      }
      const ma = a.trim().match(/^max-age=(\d+)$/i)
      if (ma) expires = Number(ma[1]) <= 0 ? 0 : Date.now() + Number(ma[1]) * 1000
    }
    const i = stored.findIndex((c) => c.name === name)
    const entry = { name, value, expires }
    if (expires <= Date.now()) { if (i >= 0) stored.splice(i, 1); continue }
    if (i >= 0) stored[i] = entry
    else stored.push(entry)
  }
  await env.PANEL_KV.put(kvKey, JSON.stringify(stored), { expirationTtl: 6 * 3600 })
}

async function cookieHeader(sessionKey, host, env) {
  const kvKey = `${sessionKey}|${host}`
  const stored = (await env.PANEL_KV.get(kvKey, 'json')) ?? []
  const alive = stored.filter((c) => c.expires > Date.now())
  return alive.map((c) => `${c.name}=${c.value}`).join('; ')
}

// ---------------------------------------------------------------- jobs (KV) ----
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024 // 1 GiB default

function jobTtlMinutes(env, kind) {
  const v = Number(kind === 'music' ? env.MUSIC_TTL_MINUTES : env.DL_TTL_MINUTES)
  return Number.isFinite(v) && v > 0 ? v : 60
}

async function saveJob(env, job) {
  const ttl = Math.max(job.ttlMinutes ?? 60, 60)
  await env.PANEL_KV.put(`job:${job.id}`, JSON.stringify(job), { expirationTtl: ttl * 60 + 3600 })
  return job
}

async function getJob(env, id) {
  if (!/^[a-f0-9]{8,40}$/.test(id)) return null
  return env.PANEL_KV.get(`job:${id}`, 'json')
}

/** Iterate every KV key under a prefix (KV lists one page at a time). */
async function* kvKeys(env, prefix) {
  let cursor
  do {
    const list = await env.PANEL_KV.list({ prefix, ...(cursor ? { cursor } : {}) })
    for (const k of list.keys) yield k
    // list_complete === false -> another page follows (real KV paginates at 1000)
    cursor = list.list_complete === false && list.cursor ? list.cursor : undefined
  } while (cursor)
}

async function cleanupExpired(env) {
  let deleted = 0
  for await (const key of kvKeys(env, 'job:')) {
    const job = await env.PANEL_KV.get(key.name, 'json')
    if (!job) continue
    if (job.expiresAt && job.expiresAt < Date.now()) {
      if (job.r2Key) await env.PANEL_R2.delete(job.r2Key).catch(() => {})
      await env.PANEL_KV.delete(key.name)
      deleted++
    }
  }
  return deleted
}

// ------------------------------------------------------------------ routes -----
async function router(request, env, ctx) {
  const url = new URL(request.url)
  const path = url.pathname
  try {
    if (path === '/api/health') return json({ ok: true, service: 'utility-panel', edition: 'cloudflare' })
    if (path === '/' || !path.startsWith('/api/')) return serveUi()

    // ---- account endpoints (no session required) ----------------------------
    if (path === '/api/auth/login' && request.method === 'POST') {
      const ip = clientIp(request)
      if (loginRateLimited(ip)) return errJson('Too many failed attempts. Try again in 10 minutes.', 429)
      const body = await request.json().catch(() => ({}))
      const users = await getUsersDoc(env)
      const user = findUserByUsername(users, String(body.username ?? ''))
      if (!user) {
        await burnDummyVerification() // equalize timing -> no username enumeration
        recordLoginFailure(ip)
        return errJson(GENERIC_LOGIN_ERROR, 401)
      }
      if (!(await verifyPassword(String(body.password ?? ''), user.passwordHash))) {
        recordLoginFailure(ip)
        return errJson(GENERIC_LOGIN_ERROR, 401)
      }
      clearLoginFailures(ip)
      user.lastLoginAt = new Date().toISOString()
      await putUsersDoc(env, users)
      const token = await createSession(env, user.id)
      return json({ ok: true, user: { id: user.id, username: user.username, role: user.role } }, 200, {
        'set-cookie': sessionCookie(token, SESSION_TTL_S),
      })
    }

    if (path === '/api/auth/setup' && request.method === 'POST') {
      const users = await getUsersDoc(env)
      if (users.length > 0) {
        return errJson('Setup is already completed. Ask an administrator to create further accounts.', 409)
      }
      const body = await request.json().catch(() => ({}))
      const username = validateUsername(body.username)
      if (!username.ok) return errJson(username.error)
      const password = validatePassword(body.password)
      if (!password.ok) return errJson(password.error)
      const fresh = await getUsersDoc(env) // re-check: KV may have changed since
      if (fresh.length > 0) {
        return errJson('Setup is already completed. Ask an administrator to create further accounts.', 409)
      }
      const user = {
        id: randomId(12),
        username: username.username,
        passwordHash: await hashPassword(password.password),
        role: 'ADMIN',
        createdAt: new Date().toISOString(),
        lastLoginAt: new Date().toISOString(),
      }
      await putUsersDoc(env, [user])
      // open mode just ended: every anonymous scoped proxy token dies now
      await revokeOpenModeProxyTokens(env).catch(() => {})
      const token = await createSession(env, user.id)
      return json({ ok: true, user: publicUser(user) }, 200, {
        'set-cookie': sessionCookie(token, SESSION_TTL_S),
      })
    }

    if (path === '/api/auth/logout' && request.method === 'POST') {
      // scoped proxy tokens die with the session's owner (read BEFORE deleting)
      const user = await readSessionUser(request, env)
      await destroySession(request, env)
      if (user?.id) await revokeProxyTokens(env, user.id)
      return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) })
    }

    if (path === '/api/auth/session') {
      const user = await readSessionUser(request, env)
      const users = await getUsersDoc(env)
      if (users.length === 0) {
        // open mode: no accounts -> the panel runs without sign-in
        return json({ authenticated: true, openMode: true, user: { id: '', username: 'admin', role: 'ADMIN' } })
      }
      return json({
        authenticated: !!user,
        ...(user ? { user: { id: user.id, username: user.username, role: user.role } } : {}),
      })
    }

    // ---- change own password (any signed-in account) --------------------------
    if (path === '/api/auth/password' && request.method === 'POST') {
      const auth = await requireAuth(request, env)
      if (!auth.ok) return auth.response
      const body = await request.json().catch(() => ({}))
      const password = validatePassword(body.newPassword)
      if (!password.ok) return errJson(password.error)
      const users = await getUsersDoc(env)
      const user = users.find((u) => u.id === auth.user.id)
      if (!user) return errJson('Account not found.', 404)
      if (!(await verifyPassword(String(body.currentPassword ?? ''), user.passwordHash))) {
        return errJson('Current password is incorrect.', 401)
      }
      user.passwordHash = await hashPassword(password.password)
      await putUsersDoc(env, users)
      await revokeUserSessions(env, user.id, auth.user.tokenHash)
      await revokeProxyTokens(env, user.id).catch(() => {})
      return json({ ok: true })
    }

    // ---- user management (administrators only) ---------------------------------
    if (path === '/api/users' && request.method === 'GET') {
      const auth = await requireAdmin(request, env)
      if (!auth.ok) return auth.response
      const users = await getUsersDoc(env)
      return json({ users: users.map(publicUser) })
    }
    if (path === '/api/users' && request.method === 'POST') {
      const auth = await requireAdmin(request, env)
      if (!auth.ok) return auth.response
      const body = await request.json().catch(() => ({}))
      const username = validateUsername(body.username)
      if (!username.ok) return errJson(username.error)
      const password = validatePassword(body.password)
      if (!password.ok) return errJson(password.error)
      const role = body.role === 'ADMIN' ? 'ADMIN' : 'USER'
      const users = await getUsersDoc(env)
      if (findUserByUsername(users, username.username)) return errJson('That username is already taken.', 409)
      users.push({
        id: randomId(12),
        username: username.username,
        passwordHash: await hashPassword(password.password),
        role,
        createdAt: new Date().toISOString(),
        lastLoginAt: null,
      })
      await putUsersDoc(env, users)
      return json({ user: publicUser(users[users.length - 1]) })
    }
    if (path.startsWith('/api/users/')) {
      const parts = path.split('/').filter(Boolean) // api users <id> [password]
      const id = parts[2]
      if (parts.length === 3 && request.method === 'PATCH') {
        const auth = await requireAdmin(request, env)
        if (!auth.ok) return auth.response
        const body = await request.json().catch(() => ({}))
        if (body.role !== 'ADMIN' && body.role !== 'USER') return errJson('Role must be ADMIN or USER.')
        const users = await getUsersDoc(env)
        const target = users.find((u) => u.id === id)
        if (!target) return errJson('User not found.', 404)
        if (target.id === auth.user.id && body.role !== 'ADMIN') {
          return errJson('You cannot demote your own administrator account. Promote another administrator first.')
        }
        const admins = users.filter((u) => u.role === 'ADMIN')
        if (target.role === 'ADMIN' && body.role === 'USER' && admins.length <= 1) {
          return errJson('This is the last administrator - promote another administrator before demoting this one.', 409)
        }
        target.role = body.role
        await putUsersDoc(env, users)
        return json({ ok: true })
      }
      if (parts.length === 3 && request.method === 'DELETE') {
        const auth = await requireAdmin(request, env)
        if (!auth.ok) return auth.response
        const users = await getUsersDoc(env)
        const target = users.find((u) => u.id === id)
        if (!target) return errJson('User not found.', 404)
        if (target.id === auth.user.id) {
          return errJson('Administrators cannot delete their own account here.')
        }
        const admins = users.filter((u) => u.role === 'ADMIN')
        if (target.role === 'ADMIN' && admins.length <= 1) {
          return errJson('This is the last administrator - promote another administrator before deleting this one.', 409)
        }
        await putUsersDoc(env, users.filter((u) => u.id !== id))
        await revokeUserSessions(env, id)
        await revokeProxyTokens(env, id).catch(() => {})
        await deleteUserJobs(env, id)
        return json({ ok: true })
      }
      if (parts[3] === 'password' && request.method === 'POST') {
        const auth = await requireAdmin(request, env)
        if (!auth.ok) return auth.response
        const body = await request.json().catch(() => ({}))
        const password = validatePassword(body.newPassword)
        if (!password.ok) return errJson(password.error)
        const users = await getUsersDoc(env)
        const target = users.find((u) => u.id === id)
        if (!target) return errJson('User not found.', 404)
        target.passwordHash = await hashPassword(password.password)
        await putUsersDoc(env, users)
        await revokeUserSessions(env, id)
        await revokeProxyTokens(env, id).catch(() => {})
        return json({ ok: true })
      }
      return errJson('Not found.', 404)
    }

    if (path === '/api/capabilities') return capabilities(env)

    // ---- proxy: authenticates with its OWN scoped token OR a session -----
    // (must run before the session gate: the sandboxed proxy frame cannot
    // send cookies, so its sub-resources carry a ?pt= proxy token instead)
    if (path === '/api/proxy') return handleProxy(request, url, env)

    const auth = await requireAuth(request, env)
    if (!auth.ok) return auth.response
    const user = auth.user

    if (path === '/api/downloads' && request.method === 'POST') return createDownload(request, env, ctx, user)
    if (path.startsWith('/api/downloads/')) return downloadSubroute(request, url, env, path, user)
    if (path === '/api/music/resolve' && request.method === 'POST') return musicResolve(request, env)
    if (path === '/api/music/playlist' && request.method === 'POST') return musicPlaylist(request, env)
    if (path === '/api/music/export' && request.method === 'POST') return musicExport(request, env, ctx, user)
    if (path === '/api/jobs') {
      const jobs = []
      for await (const k of kvKeys(env, 'job:')) {
        if (jobs.length >= 50) break
        const j = await env.PANEL_KV.get(k.name, 'json')
        // user isolation: regular accounts see only their own jobs
        if (j && (user.role === 'ADMIN' || j.userId === user.id)) jobs.push(j)
      }
      return json({ jobs: jobs.sort((a, b) => b.createdAt - a.createdAt).slice(0, 50) })
    }
    if (path === '/api/system' && request.method === 'POST') {
      const deleted = await cleanupExpired(env)
      return json({ ok: true, deletedArtifacts: deleted })
    }
    return errJson('Not found.', 404)
  } catch (err) {
    return errJson(String(err?.message ?? err).slice(0, 500), 500)
  }
}

/** Removes a deleted user's jobs (KV records + R2 artifacts). */
async function deleteUserJobs(env, userId) {
  for await (const key of kvKeys(env, 'job:')) {
    const job = await env.PANEL_KV.get(key.name, 'json')
    if (!job || job.userId !== userId) continue
    if (job.r2Key) await env.PANEL_R2.delete(job.r2Key).catch(() => {})
    await env.PANEL_KV.delete(key.name).catch(() => {})
  }
}

function capabilities(env) {
  return json({
    edition: 'cloudflare',
    version: '1.2.0',
    features: {
      downloader: { enabled: true, maxBytes: Number(env.MAX_DOWNLOAD_BYTES) || MAX_DOWNLOAD_BYTES, ttlMinutes: jobTtlMinutes(env, 'dl') },
      proxy: { enabled: true },
      archiver: { enabled: false, reason: 'Not possible on Workers (CPU limits + no filesystem crawling). Use the Full edition on a server.' },
      video: { enabled: false, reason: 'Not possible on Workers (yt-dlp is a native binary). Use the Full edition on a server.' },
      music: { enabled: true, spotifyCredentials: !!(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET) },
      inspector: { enabled: false, reason: 'Not possible on Workers (no headless browser). Use the Full edition on a server.' },
    },
  })
}

// ---- downloader -----------------------------------------------------------------
async function createDownload(request, env, ctx, user) {
  const body = await request.json().catch(() => ({}))
  let target
  try {
    target = assertPublicUrl(String(body.url ?? '')).toString()
  } catch (err) {
    return errJson(err.message)
  }
  const id = randomId(10)
  const job = {
    id,
    type: 'download',
    status: 'running',
    url: target,
    label: null,
    fileName: null,
    sizeBytes: 0,
    totalBytes: null,
    error: null,
    r2Key: `dl/${id}`,
    // '' (open-mode implicit owner) -> null, matching the Node edition
    userId: user.id || null,
    username: user.username,
    createdAt: Date.now(),
    ttlMinutes: jobTtlMinutes(env, 'dl'),
  }
  await saveJob(env, job)

  ctx.waitUntil(
    (async () => {
      try {
        const { response, finalUrl } = await guardedFetch(target)
        if (response.status >= 400) throw new Error(`Source responded with HTTP ${response.status}.`)
        const cd = response.headers.get('content-disposition')
        let fileName = 'downloaded-file'
        if (cd) {
          const m = cd.match(/filename\*=(?:UTF-8'')?([^;]+)/i) ?? cd.match(/filename="?([^";]+)"?/i)
          if (m) fileName = decodeURIComponent(m[1].replace(/"/g, '')).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 180) || fileName
        } else {
          const seg = new URL(finalUrl).pathname.split('/').filter(Boolean).pop()
          if (seg) fileName = decodeURIComponent(seg).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 180) || fileName
        }
        const lenHeader = response.headers.get('content-length')
        const limit = Number(env.MAX_DOWNLOAD_BYTES) || MAX_DOWNLOAD_BYTES
        if (lenHeader && Number(lenHeader) > limit) throw new Error(`File is larger than the ${Math.floor(limit / 1024 / 1024)} MB limit.`)
        let received = 0
        let body
        if (lenHeader) {
          // R2 requires a stream of known length: pipe the response through a
          // counting TransformStream into a FixedLengthStream.
          const len = Number(lenHeader)
          const counter = new TransformStream({
            transform(chunk, controller) {
              received += chunk.byteLength
              if (received > limit) {
                controller.error(new Error(`Stream exceeded the ${Math.floor(limit / 1024 / 1024)} MB limit.`))
                return
              }
              controller.enqueue(chunk)
            },
          })
          const fls = new FixedLengthStream(len)
          response.body.pipeThrough(counter).pipeTo(fls.writable).catch(() => {})
          body = fls.readable
        } else {
          // No content-length: buffer in memory (Workers have 128 MB total),
          // capped well below the limit for safety.
          const chunks = []
          const reader = response.body.getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            received += value.byteLength
            if (received > Math.min(limit, 64 * 1024 * 1024)) {
              throw new Error('Stream has no Content-Length and exceeded the 64 MB buffer cap of the Workers edition.')
            }
            chunks.push(value)
          }
          let total = 0
          for (const c of chunks) total += c.byteLength
          const buf = new Uint8Array(total)
          let p = 0
          for (const c of chunks) {
            buf.set(c, p)
            p += c.byteLength
          }
          body = buf
        }
        await env.PANEL_R2.put(`dl/${id}`, body, {
          httpMetadata: { contentType: response.headers.get('content-type') ?? 'application/octet-stream' },
          customMetadata: { fileName, source: finalUrl },
        })
        job.status = 'ready'
        job.label = fileName
        job.fileName = fileName
        job.sizeBytes = received
        job.totalBytes = received
        job.expiresAt = Date.now() + job.ttlMinutes * 60_000
        await saveJob(env, job)
      } catch (err) {
        job.status = 'error'
        job.error = String(err?.message ?? err).slice(0, 800)
        await env.PANEL_R2.delete(`dl/${id}`).catch(() => {})
        await saveJob(env, job)
      }
    })(),
  )

  return json({ job })
}

// ---- downloader ---------------------------------------------------------------

async function downloadSubroute(request, url, env, path, user) {
  const parts = path.split('/').filter(Boolean) // api downloads <id> [file]
  const id = parts[2]
  const job = await getJob(env, id)
  // user isolation: only the owner or an administrator may access a job.
  // Both artifact types live here: plain downloads and music-export ZIPs
  // (the UI links every ready job to /api/downloads/<id>/file).
  if (
    !job ||
    (job.type !== 'download' && job.type !== 'music-export') ||
    (user.role !== 'ADMIN' && job.userId !== user.id)
  ) {
    return errJson('Download job not found.', 404)
  }
  if (parts[3] === 'file') {
    if (job.status !== 'ready') return errJson('Artifact is not ready.', 409)
    const obj = await env.PANEL_R2.get(job.r2Key)
    if (!obj) return errJson('Artifact expired or missing.', 410)
    const headers = new Headers()
    obj.writeHttpMetadata(headers)
    headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(job.fileName ?? 'downloaded-file')}`)
    return new Response(obj.body, { status: 200, headers })
  }
  if (request.method === 'DELETE') {
    await env.PANEL_R2.delete(job.r2Key).catch(() => {})
    job.status = 'canceled'
    job.expiresAt = 0
    await saveJob(env, job)
    return json({ ok: true })
  }
  return json({ job })
}

// ---- proxy ------------------------------------------------------------------------
async function handleProxy(request, url, env) {
  // Auth: scoped proxy token (?pt=) or the normal session/open-mode rules.
  // The frame the UI renders this in is CSP-sandboxed to an OPAQUE origin, so
  // panel cookies never arrive with sub-resource requests - the token is the
  // authorization. Either way, a valid token holder may ONLY reach /api/proxy.
  const ptParam = url.searchParams.get('pt')
  let user
  let jarSession
  let pt
  const tokenRec = await readProxyToken(env, ptParam)
  if (tokenRec) {
    pt = ptParam
    user = { id: tokenRec.userId, username: '', role: 'USER' }
    jarSession = tokenRec.userId ? 'u:' + tokenRec.userId : 'pt:' + String(ptParam).slice(0, 24)
  } else {
    const auth = await requireAuth(request, env)
    if (!auth.ok) return auth.response
    user = auth.user
    if (user.id) {
      jarSession = 'u:' + user.id
      if (request.method === 'GET' || request.method === 'HEAD') {
        pt = await issueProxyToken(env, user)
      }
    } else {
      // open mode: fresh per-visitor token (isolated cookie jar)
      pt = await issueProxyToken(env, user)
      jarSession = 'pt:' + String(pt).slice(0, 24)
    }
  }
  const target = url.searchParams.get('u')
  if (!target) return errJson('Missing ?u= parameter.')
  let targetUrl
  try {
    targetUrl = assertPublicUrl(decodeURIComponent(target))
  } catch (err) {
    return errJson(err.message)
  }
  const sessionKey = jarSession
  try {
    const cookieJar = await cookieHeader(sessionKey, targetUrl.hostname, env)
    const { response, finalUrl } = await guardedFetch(targetUrl.toString(), {
      method: request.method === 'GET' || request.method === 'HEAD' ? request.method : 'POST',
      headers: {
        accept: request.headers.get('accept') ?? 'text/html,application/xhtml+xml,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        ...(cookieJar ? { cookie: cookieJar } : {}),
      },
      body: request.method === 'POST' ? await request.text() : undefined,
    })
    // cookies
    const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
    if (setCookies.length) ctxStoreCookies(sessionKey, new URL(finalUrl).hostname, setCookies, env)

    const ct = response.headers.get('content-type') ?? ''
    const headers = {}
    response.headers.forEach((v, k) => {
      const lower = k.toLowerCase()
      if (HOP_HEADERS.includes(lower) || STRIP_HEADERS.includes(lower)) return
      headers[lower] = v
    })

    if (/text\/html|application\/xhtml/i.test(ct)) {
      let html = await response.text()
      const map = (abs) => proxyUrl(abs, pt)
      html = rewriteHtml(html, finalUrl, map)
      html = injectShim(html, finalUrl, pt)
      return new Response(html, {
        status: response.status,
        headers: {
          ...headers,
          'content-type': ct,
          'cache-control': 'no-store',
          // strict sandbox: opaque origin, scripts/forms/popups allowed but NO
          // panel cookies, NO panel API access, no same-origin privileges
          'content-security-policy': 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads',
          // readable by the sandboxed frame's credentialess fetch/XHR (auth is
          // the scoped token in the URL, never cookies)
          'access-control-allow-origin': '*',
        },
      })
    }
    if (/text\/css/i.test(ct)) {
      const css = await response.text()
      return new Response(rewriteCss(css, finalUrl, (abs) => proxyUrl(abs, pt)), {
        status: response.status,
        headers: { ...headers, 'content-type': ct, 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' },
      })
    }
    return new Response(response.body, {
      status: response.status,
      headers: { ...headers, ...(ct ? { 'content-type': ct } : {}), 'access-control-allow-origin': '*' },
    })
  } catch (err) {
    const message = String(err?.message ?? err)
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{font-family:system-ui;max-width:40rem;margin:4rem auto;padding:0 1rem}code{background:#f3f3f3;padding:.1rem .3rem;border-radius:.25rem}</style></head><body><h1>Proxy error</h1><p>${message.replace(/</g, '&lt;')}</p><p>Target: <code>${targetUrl.toString().replace(/</g, '&lt;')}</code></p></body></html>`
    return new Response(html, { status: 502, headers: { 'content-type': 'text/html; charset=utf-8' } })
  }
}

function ctxStoreCookies(sessionKey, host, setCookies, env) {
  // fire-and-forget cookie storage (waitUntil not available at this depth)
  storeCookies(sessionKey, host, setCookies, env).catch(() => {})
}

// ---- music ------------------------------------------------------------------------
function parseSpotifyUrl(raw) {
  const t = String(raw).trim()
  const uri = t.match(/^spotify:(playlist|album|track|user):([a-zA-Z0-9]+)$/)
  if (uri) return { kind: uri[1], id: uri[2] }
  let u
  try {
    u = new URL(t)
  } catch {
    return null
  }
  if (u.hostname !== 'open.spotify.com' && u.hostname !== 'embed.spotify.com') return null
  const parts = u.pathname.split('/').filter(Boolean)
  if (parts.length >= 2 && ['playlist', 'album', 'track', 'user', 'embed'].includes(parts[0])) {
    if (parts[0] === 'embed') {
      if (parts.length >= 3 && ['playlist', 'album', 'track'].includes(parts[1])) {
        return { kind: parts[1], id: parts[2] }
      }
      return null
    }
    return { kind: parts[0], id: parts[1] }
  }
  return null
}

async function spotifyEmbed(kind, id) {
  const { response } = await guardedFetch(`https://open.spotify.com/embed/${kind}/${id}`, { accept: 'text/html' })
  if (!response.ok) throw new Error(`Spotify returned HTTP ${response.status} for this ${kind}. Is the link public?`)
  const html = await response.text()
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([^<]+)<\/script>/)
  if (!m) throw new Error('Spotify embed page did not contain track data.')
  const data = JSON.parse(m[1])
  const entity = data?.props?.pageProps?.state?.data?.entity
  if (!entity) throw new Error('Spotify embed page did not contain track data.')
  return entity
}

let scClientIdCache = { id: null, at: 0 }

async function soundcloudClientId(env) {
  if (env.SOUNDCLOUD_CLIENT_ID) return env.SOUNDCLOUD_CLIENT_ID
  if (scClientIdCache.id && Date.now() - scClientIdCache.at < 24 * 3600_000) return scClientIdCache.id
  const { response } = await guardedFetch('https://soundcloud.com/', { accept: 'text/html' })
  if (!response.ok) {
    throw new Error(`soundcloud.com returned HTTP ${response.status} - this Worker's IP range may be blocked by the platform (common for datacenter IPs).`)
  }
  const html = await response.text()
  let scripts = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map((m) => new URL(m[1], 'https://soundcloud.com/').toString())
  // player bundles (*.sndcdn.com/assets/*) carry the client_id; scan them first
  const isAppBundle = (u) => /\.sndcdn\.com\/assets\//.test(u)
  scripts = [...scripts.filter(isAppBundle), ...scripts.filter((u) => !isAppBundle(u))]
  for (const s of scripts.slice(0, 20)) {
    const res = await guardedFetch(s)
    if (!res.response.ok) continue
    const text = await res.response.text()
    const m = text.match(/client_id\s*[:=]\s*"([a-zA-Z0-9]{28,45})"/)
    if (m) {
      scClientIdCache = { id: m[1], at: Date.now() }
      return m[1]
    }
  }
  throw new Error('Could not discover a SoundCloud client_id. Set the SOUNDCLOUD_CLIENT_ID secret.')
}

async function scApi(path, env) {
  const clientId = await soundcloudClientId(env)
  const { response } = await guardedFetch(`https://api-v2.soundcloud.com${path}${path.includes('?') ? '&' : '?'}client_id=${encodeURIComponent(clientId)}`, { accept: 'application/json' })
  if (response.status === 401 || response.status === 403) {
    scClientIdCache = { id: null, at: 0 }
    throw new Error(`SoundCloud rejected the client_id (HTTP ${response.status}). Try again shortly or set SOUNDCLOUD_CLIENT_ID.`)
  }
  if (!response.ok) throw new Error(`SoundCloud API error (HTTP ${response.status}).`)
  return response.json()
}

function scTrack(t) {
  const progressive = (t?.media?.transcodings ?? []).find((tr) => tr?.format?.protocol === 'progressive' && tr?.format?.mime_type?.startsWith('audio/mpeg'))
  return {
    provider: 'soundcloud',
    id: String(t?.id ?? ''),
    title: t?.title ?? 'Unknown',
    artist: t?.user?.username ?? 'Unknown',
    durationMs: t?.duration ?? 0,
    hasProgressiveMp3: !!progressive,
    previewUrl: null,
  }
}

async function musicResolve(request, env) {
  const body = await request.json().catch(() => ({}))
  const raw = String(body.url ?? '').trim()
  if (!raw) return errJson('Provide a playlist/profile URL.')
  try {
    const sp = parseSpotifyUrl(raw)
    if (sp) {
      if (sp.kind === 'user') {
        // February 2026: Spotify removed GET /users/{id}/playlists for standard
        // apps - only Extended Quota apps keep access. Explain precisely.
        if (!(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET)) {
          throw new Error('Profile browsing needs Spotify app credentials. Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET secrets (free at developer.spotify.com). Since February 2026 Spotify also requires apps to be approved for Extended Quota for profile access - playlist, album and track links keep working without credentials.')
        }
        const basic = b64urlEncode(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)
        const tokenRes = await fetch('https://accounts.spotify.com/api/token', {
          method: 'POST',
          headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
          body: 'grant_type=client_credentials',
        })
        if (!tokenRes.ok) {
          if (tokenRes.status === 400 || tokenRes.status === 401) {
            throw new Error('Spotify rejected the configured app credentials. Check the SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET secrets.')
          }
          throw new Error(`Spotify token request failed (HTTP ${tokenRes.status}).`)
        }
        const token = (await tokenRes.json()).access_token
        const listsRes = await fetch(`https://api.spotify.com/v1/users/${encodeURIComponent(sp.id)}/playlists?limit=50`, {
          headers: { authorization: `Bearer ${token}` },
        })
        if (listsRes.status === 403 || listsRes.status === 404) {
          throw new Error(`Spotify removed profile browsing from its Web API in February 2026, so this app cannot list that profile (HTTP ${listsRes.status}). Open the profile on spotify.com, open one of its playlists and paste that playlist link here.`)
        }
        if (listsRes.status === 429) throw new Error('Spotify API rate limit reached (HTTP 429). Retry in a moment.')
        if (!listsRes.ok) throw new Error(`Spotify profile lookup failed (HTTP ${listsRes.status}).`)
        const lists = (await listsRes.json()).items ?? []
        return json({
          provider: 'spotify',
          kind: 'profile',
          profile: { username: sp.id },
          profilePlaylists: lists.filter(Boolean).map((p) => ({
            id: p.id, name: p.name, coverUrl: p.images?.[0]?.url ?? null, ownerName: p.owner?.display_name ?? null, trackCount: p.tracks?.total ?? p.items?.total ?? 0,
          })),
        })
      }
      const entity = await spotifyEmbed(sp.kind, sp.id)
      const tracks = (entity.trackList ?? []).map((t) => ({
        provider: 'spotify',
        id: String(t.uri ?? '').split(':').pop() ?? t.uid ?? '',
        title: t.title ?? 'Unknown',
        artist: t.subtitle ?? 'Unknown',
        durationMs: t.duration ?? 0,
        previewUrl: t.audioPreview?.url ?? null,
      }))
      return json({
        provider: 'spotify',
        kind: sp.kind,
        playlist: {
          id: sp.id,
          name: entity.title ?? entity.name ?? 'Spotify ' + sp.kind,
          coverUrl: entity.coverArt?.sources?.[0]?.url ?? null,
          ownerName: entity.subtitle ?? null,
          trackCount: tracks.length,
          tracks,
        },
        tracks,
      })
    }
    let u
    try {
      u = new URL(raw)
    } catch {
      return errJson('Invalid URL.')
    }
    if (u.hostname.endsWith('soundcloud.com')) {
      u.hostname = 'soundcloud.com'
      const data = await scApi(`/resolve?url=${encodeURIComponent(u.toString())}`, env)
      if (data?.kind === 'track') return json({ provider: 'soundcloud', kind: 'track', playlist: { name: data.title }, tracks: [scTrack(data)] })
      if (data?.kind === 'playlist') {
        return json({
          provider: 'soundcloud',
          kind: 'playlist',
          playlist: { name: data.title, trackCount: data.track_count ?? (data.tracks ?? []).length },
          tracks: (data.tracks ?? []).map(scTrack),
        })
      }
      if (data?.kind === 'user') {
        const lists = await scApi(`/users/${data.id}/playlists?limit=50`, env)
        return json({
          provider: 'soundcloud',
          kind: 'profile',
          profile: { username: data.username },
          playlists: (lists?.collection ?? []).map((p) => ({ id: String(p.id), title: p.title, trackCount: p.track_count, permalinkUrl: p.permalink_url })),
        })
      }
      return errJson('Unsupported SoundCloud URL.')
    }
    return errJson('Unsupported URL. Use a Spotify or SoundCloud link.')
  } catch (err) {
    return errJson(String(err?.message ?? err).slice(0, 500), 502)
  }
}

async function musicPlaylist(request, env) {
  const body = await request.json().catch(() => ({}))
  if (body.provider === 'soundcloud' && body.id) {
    const data = await scApi(`/playlists/${Number(body.id)}`, env)
    return json({ provider: 'soundcloud', tracks: (data?.tracks ?? []).map(scTrack), playlist: { name: data.title } })
  }
  if (body.provider === 'spotify' && body.id) {
    const entity = await spotifyEmbed('playlist', String(body.id))
    const tracks = (entity.trackList ?? []).map((t) => ({
      provider: 'spotify',
      id: String(t.uri ?? '').split(':').pop() ?? '',
      title: t.title, artist: t.subtitle ?? '', durationMs: t.duration ?? 0, previewUrl: t.audioPreview?.url ?? null,
    }))
    return json({ provider: 'spotify', tracks, playlist: { name: entity.title } })
  }
  return errJson('Unknown provider/id.')
}

// ---- music export (ZIP built without dependencies: stored/deflated raw) ----------
// Minimal ZIP writer (stored entries are enough for audio files; previews are
// tiny). CRC32 + local headers + central directory, all in-worker.
async function musicExport(request, env, ctx, user) {
  const body = await request.json().catch(() => ({}))
  const tracks = (body.tracks ?? []).filter((t) => t && t.id).slice(0, 50)
  if (tracks.length === 0) return errJson('Select at least one track.')
  const id = randomId(10)
  const job = {
    id,
    type: 'music-export',
    status: 'running',
    label: String(body.playlistName ?? 'playlist').slice(0, 120),
    fileName: 'music-export.zip',
    sizeBytes: 0,
    error: null,
    r2Key: `music/${id}`,
    userId: user.id || null,
    username: user.username,
    createdAt: Date.now(),
    ttlMinutes: jobTtlMinutes(env, 'music'),
  }
  await saveJob(env, job)
  ctx.waitUntil(
    (async () => {
      try {
        const manifest = []
        const files = []
        let index = 0
        for (const t of tracks) {
          index++
          let audio = null
          let note = null
          const safe = `${String(index).padStart(2, '0')} ${(t.artist ?? '')} - ${t.title ?? 'Unknown'}`.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 160)
          if (t.provider === 'spotify') {
            if (t.previewUrl && t.includeAudio !== false) {
              try {
                const { response } = await guardedFetch(t.previewUrl)
                if (response.ok) {
                  // hard cap: previews are ~30s (~0.5 MB); refuse anything huge
                  const PREVIEW_CAP = 16 * 1024 * 1024
                  const lenHeader = Number(response.headers.get('content-length') ?? '')
                  if (Number.isFinite(lenHeader) && lenHeader > PREVIEW_CAP) {
                    throw new Error('Preview response too large.')
                  }
                  const buf = await readCapped(response, PREVIEW_CAP)
                  files.push({ name: `${safe} (30s preview).mp3`, data: buf })
                  audio = { bytes: buf.byteLength, source: '30s public preview' }
                } else note = `Preview HTTP ${response.status}`
              } catch (e) {
                note = `Preview failed: ${e?.message ?? 'error'}`
              }
            } else {
              note = 'Full audio is DRM-protected on Spotify; only the 30s public preview can be exported.'
            }
          } else if (t.provider === 'soundcloud') {
            if (t.includeAudio !== false) {
              try {
                const data = await scApi(`/tracks/${Number(t.id)}`, env)
                const prog = (data?.media?.transcodings ?? []).find((tr) => tr?.format?.protocol === 'progressive' && tr?.format?.mime_type?.startsWith('audio/mpeg'))
                if (!prog) note = 'No progressive MP3 stream exposed for this track.'
                else {
                  const streamRes = await guardedFetch(`${prog.url}?client_id=${encodeURIComponent(await soundcloudClientId(env))}`, { accept: 'application/json' })
                  const streamUrl = (await streamRes.response.json())?.url
                  const audioRes = await guardedFetch(streamUrl)
                  if (!audioRes.response.ok) throw new Error(`HTTP ${audioRes.response.status}`)
                  const buf = await audioRes.response.arrayBuffer()
                  if (buf.byteLength > 64 * 1024 * 1024) throw new Error('Stream too large (>64 MB)')
                  files.push({ name: `${safe}.mp3`, data: new Uint8Array(buf) })
                  audio = { bytes: buf.byteLength, source: 'public progressive stream capture' }
                }
              } catch (e) {
                note = `Stream failed: ${e?.message ?? 'error'}`
              }
            }
          }
          manifest.push({ ...t, audio, note })
        }
        const metadata = { playlistName: body.playlistName ?? 'playlist', exportedAt: new Date().toISOString(), tracks: manifest, note: 'Spotify full tracks are DRM-protected; exports contain the public 30s previews when selected. SoundCloud exports capture the public progressive stream. Respect copyright and platform terms.' }
        files.push({ name: 'metadata.json', data: new TextEncoder().encode(JSON.stringify(metadata, null, 2)) })
        const m3u = ['#EXTM3U', ...manifest.filter((m) => m.audio).map((m) => `#EXTINF:${Math.round((m.durationMs ?? 30000) / 1000)},${m.artist} - ${m.title}`)].join('\n')
        files.push({ name: 'playlist.m3u', data: new TextEncoder().encode(m3u) })
        const zip = buildZip(files)
        await env.PANEL_R2.put(`music/${id}`, zip, { httpMetadata: { contentType: 'application/zip' } })
        job.status = 'ready'
        job.sizeBytes = zip.byteLength
        job.expiresAt = Date.now() + job.ttlMinutes * 60_000
        await saveJob(env, job)
      } catch (err) {
        job.status = 'error'
        job.error = String(err?.message ?? err).slice(0, 800)
        await env.PANEL_R2.delete(`music/${id}`).catch(() => {})
        await saveJob(env, job)
      }
    })(),
  )
  return json({ job })
}

/** Read a body fully into memory, rejecting once it exceeds `cap` bytes. */
async function readCapped(response, cap) {
  const reader = response.body.getReader()
  const chunks = []
  let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    received += value.byteLength
    if (received > cap) throw new Error('Response exceeded the size cap.')
    chunks.push(value)
  }
  const out = new Uint8Array(received)
  let p = 0
  for (const c of chunks) {
    out.set(c, p)
    p += c.byteLength
  }
  return out
}

// Minimal ZIP (stored, no compression) builder for structured-clone-free use.
function buildZip(files) {
  const enc = new TextEncoder()
  const chunks = []
  const central = []
  let offset = 0
  const crcTable = (() => {
    const t = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      t[n] = c >>> 0
    }
    return t
  })()
  function crc32(bytes) {
    let c = 0xffffffff
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  function u16(v) { return new Uint8Array([v & 0xff, (v >> 8) & 0xff]) }
  function u32(v) { return new Uint8Array([v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff]) }
  for (const f of files) {
    const nameBytes = enc.encode(f.name)
    const crc = crc32(f.data)
    const local = [u32(0x04034b50), u16(20), u16(0), u16(0), u16(0x21), u32(crc), u32(f.data.length), u32(f.data.length), u16(nameBytes.length), u16(0)]
    const localBuf = concat([...local, nameBytes, f.data])
    chunks.push(localBuf)
    central.push({ nameBytes, crc, size: f.data.length, offset })
    offset += localBuf.length
  }
  const centralChunks = []
  for (const c of central) {
    centralChunks.push(concat([u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0x21), u32(c.crc), u32(c.size), u32(c.size), u16(c.nameBytes.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(c.offset), c.nameBytes]))
  }
  const centralBuf = concat(centralChunks)
  const end = concat([u32(0x06054b50), u16(0), u16(0), u16(central.length), u16(central.length), u32(centralBuf.length), u32(offset), u16(0)])
  return concat([...chunks, centralBuf, end])

  function concat(arrs) {
    const total = arrs.reduce((s, a) => s + a.length, 0)
    const out = new Uint8Array(total)
    let p = 0
    for (const a of arrs) {
      out.set(a, p)
      p += a.length
    }
    return out
  }
}

// ------------------------------------------------------------------------ UI ---

/**
 * Workers edition UI - bilingual (English + Persian) with RTL support.
 * A compact dictionary + data-i18n attributes keep it dependency-free; the
 * language choice is stored in localStorage ('panel-lang') and flips
 * <html dir> for the full RTL layout. Technical values (URLs, ids, Cloudflare
 * permission names) intentionally stay verbatim.
 */
function serveUi() {
  const html = `<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Utility Panel (Cloudflare edition)</title>
<style>
  :root{--bg:#09090b;--card:#18181b;--border:#27272a;--fg:#fafafa;--muted:#a1a1aa;--accent:#34d399;--accent-fg:#052e21;--danger:#f87171}
  *{box-sizing:border-box}
  body{margin:0;font-family:Vazirmatn,system-ui,-apple-system,"Segoe UI",Tahoma,Roboto,sans-serif;background:var(--bg);color:var(--fg);line-height:1.5}
  .wrap{max-width:46rem;margin:0 auto;padding:1rem}
  header{border-bottom:1px solid var(--border);margin-bottom:1.5rem}
  .hrow{max-width:46rem;margin:0 auto;padding:1rem;display:flex;align-items:center;gap:.6rem}
  .spacer{margin-inline-start:auto}
  .logo{width:2rem;height:2rem;border-radius:.5rem;background:var(--accent);color:var(--accent-fg);display:flex;align-items:center;justify-content:center;font-weight:700}
  .badge{font-size:.65rem;letter-spacing:.08em;border:1px solid var(--border);border-radius:999px;padding:.1rem .5rem;color:var(--muted);text-transform:uppercase}
  h1{font-size:1.25rem;margin:.2rem 0}
  h2{font-size:1rem;margin:1.5rem 0 .5rem;color:var(--muted);font-weight:500}
  .card{background:var(--card);border:1px solid var(--border);border-radius:.75rem;padding:1rem;margin-bottom:1rem}
  .row{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}
  input[type=text],input[type=password],select{flex:1;min-width:14rem;background:#0c0c0e;border:1px solid var(--border);color:var(--fg);border-radius:.5rem;padding:.55rem .75rem;font-size:.9rem}
  input.ltr{direction:ltr;text-align:start;unicode-bidi:plaintext}
  button{background:var(--accent);color:var(--accent-fg);border:none;border-radius:.5rem;padding:.55rem 1rem;font-size:.9rem;font-weight:600;cursor:pointer}
  button.ghost{background:transparent;color:var(--muted);border:1px solid var(--border)}
  button:disabled{opacity:.5;cursor:default}
  .langbtn{border:1px solid var(--border);border-radius:.5rem;overflow:hidden;display:inline-flex}
  .langbtn button{background:transparent;color:var(--muted);border-radius:0;padding:.35rem .6rem;font-size:.8rem}
  .langbtn button.on{background:var(--accent);color:var(--accent-fg)}
  .muted{color:var(--muted);font-size:.85rem}
  .err{color:var(--danger);font-size:.85rem}
  .job{border:1px solid var(--border);border-radius:.5rem;padding:.75rem;margin-bottom:.5rem}
  .bar{height:4px;background:#27272a;border-radius:2px;margin:.5rem 0;overflow:hidden}
  .bar>i{display:block;height:100%;background:var(--accent)}
  .status{font-size:.75rem;padding:.1rem .5rem;border-radius:999px;border:1px solid var(--border)}
  .ok{color:var(--accent);border-color:var(--accent)}
  .fail{color:var(--danger);border-color:var(--danger)}
  iframe{width:100%;height:70vh;border:1px solid var(--border);border-radius:.5rem;background:#fff}
  table{width:100%;border-collapse:collapse;font-size:.8rem}
  td{padding:.35rem .5rem;border-top:1px solid var(--border);max-width:22rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:start}
  .nav{display:flex;gap:.25rem;flex-wrap:wrap;margin-bottom:1rem}
  .nav button{background:transparent;color:var(--muted)}
  .nav button.active{background:var(--accent);color:var(--accent-fg)}
  .hidden{display:none}
  .featoff{opacity:.6}
</style>
</head>
<body>
<header><div class="hrow"><div class="logo">UP</div><div><h1 data-i18n="appName">Utility Panel</h1></div><span class="badge" data-i18n="edition">Cloudflare edition</span>
<div class="spacer row"><span class="muted" id="me"></span><span class="muted" id="usage"></span>
<span class="langbtn" role="group" data-i18n-aria="language"><button id="langEn" type="button">EN</button><button id="langFa" type="button">فا</button></span>
<button class="ghost" id="logout" data-i18n="signOut">Sign out</button></div></div></header>
<div class="wrap">
  <div id="login" class="hidden" style="max-width:22rem;margin:3rem auto">
    <div class="card">
      <h2 style="margin-top:0" id="authTitle" data-i18n="signIn">Sign in</h2>
      <p class="muted" style="margin-top:-.4rem" id="authHint" data-i18n="signInHint">Sign in with your panel account.</p>
      <div class="row"><input type="text" id="user" data-i18n-ph="username" autocomplete="username"></div>
      <div class="row" style="margin-top:.5rem"><input type="password" id="pw" data-i18n-ph="password" autocomplete="current-password"></div>
      <div class="row" style="margin-top:.75rem"><button id="loginBtn" style="width:100%" data-i18n="unlock">Unlock panel</button></div>
      <p class="err" id="loginErr"></p>
    </div>
  </div>
  <div id="app" class="hidden">
    <div class="nav">
      <button data-s="dl" data-i18n="navDownloader">Downloader</button>
      <button data-s="proxy" data-i18n="navProxy">Web proxy</button>
      <button data-s="music" data-i18n="navMusic">Music</button>
      <button data-s="jobs" data-i18n="navJobs">Jobs</button>
      <button data-s="users" id="navUsers" class="hidden" data-i18n="navUsers">Users</button>
      <button data-s="account" id="navAccount" data-i18n="navAccount">Account</button>
      <button data-s="about" data-i18n="navAbout">About</button>
    </div>
    <section id="s-dl">
      <div class="card">
        <p class="muted" style="margin-top:0" data-i18n="dlDesc">The Worker fetches a public file URL and stores it in R2 (streamed; no memory limit), then gives you a download link. Files auto-delete after the retention window.</p>
        <div class="row"><input type="text" class="ltr" id="dlUrl" placeholder="https://example.com/file.zip"><button id="dlGo" data-i18n="fetch">Fetch</button></div>
      </div>
      <div id="dlJobs"></div>
    </section>
    <section id="s-proxy" class="hidden">
      <div class="card">
        <p class="muted" style="margin-top:0" data-i18n="proxyDesc">Browse any website through this Worker. Links, forms and most JavaScript are routed back through the panel. Note the strict 50-subrequest/invocation limit on the free plan - complex pages may partially load.</p>
        <div class="row"><input type="text" class="ltr" id="pxUrl" placeholder="https://example.org"><button id="pxGo" data-i18n="browse">Browse</button></div>
      </div>
      <div id="pxFrame"></div>
    </section>
    <section id="s-music" class="hidden">
      <div class="card">
        <p class="muted" style="margin-top:0" data-i18n="musicDesc">Paste a public Spotify or SoundCloud playlist/album/track/profile URL. Spotify: metadata + 30s public previews (full songs are DRM-protected). SoundCloud: public progressive streams. No DRM bypass.</p>
        <div class="row"><input type="text" class="ltr" id="muUrl" placeholder="https://open.spotify.com/playlist/…"><button id="muGo" data-i18n="lookUp">Look up</button></div>
      </div>
      <div id="muResult"></div>
      <div id="muJobs"></div>
    </section>
    <section id="s-jobs" class="hidden"><div id="allJobs"></div></section>
    <section id="s-users" class="hidden">
      <div class="card">
        <h2 style="margin-top:0" data-i18n="accounts">Accounts</h2>
        <p class="muted" style="margin-top:-.4rem" data-i18n="accountsDesc">Administrators manage accounts. Regular users only see their own jobs.</p>
        <div id="userList"><p class="muted" data-i18n="loading">Loading…</p></div>
      </div>
      <div class="card">
        <h2 style="margin-top:0" data-i18n="createAccount">Create account</h2>
        <p class="muted" style="margin-top:-.4rem" data-i18n="createAccountDesc">Public registration is disabled - accounts are created here.</p>
        <div class="row"><input type="text" class="ltr" id="nuUser" data-i18n-ph="newUserPh"></div>
        <div class="row" style="margin-top:.5rem"><input type="password" id="nuPw" data-i18n-ph="newPwPh"></div>
        <div class="row" style="margin-top:.5rem"><select id="nuRole"><option value="USER" data-i18n="roleUser">Role: User</option><option value="ADMIN" data-i18n="roleAdmin">Role: Admin</option></select></div>
        <div class="row" style="margin-top:.75rem"><button id="nuGo" data-i18n="createAccount">Create account</button></div>
        <p class="err" id="nuErr"></p>
      </div>
    </section>
    <section id="s-account" class="hidden">
      <div class="card">
        <h2 style="margin-top:0" data-i18n="changePw">Change my password</h2>
        <div class="row"><input type="password" id="cpCur" data-i18n-ph="curPwPh" autocomplete="current-password"></div>
        <div class="row" style="margin-top:.5rem"><input type="password" id="cpNew" data-i18n-ph="newPwPh" autocomplete="new-password"></div>
        <div class="row" style="margin-top:.5rem"><input type="password" id="cpNew2" data-i18n-ph="confirmPwPh" autocomplete="new-password"></div>
        <div class="row" style="margin-top:.75rem"><button id="cpGo" data-i18n="changePw">Change password</button></div>
        <p class="err" id="cpErr"></p>
        <p class="muted" data-i18n="changePwNote">Changing your password signs out every other session of your account. You stay signed in here.</p>
      </div>
    </section>
    <section id="s-about" class="hidden">
      <div class="card">
        <h2 style="margin-top:0" data-i18n="aboutTitle">This edition runs on Cloudflare Workers</h2>
        <p class="muted" data-i18n="aboutDesc">Available: file downloader (R2), web proxy, music/playlist discovery and export. Not possible on this runtime: video downloading (yt-dlp is a native binary), the offline website archiver (CPU limits + no filesystem crawling) and the network traffic inspector (no headless browser). Deploy the Full edition on any Node.js server for those - see the repository README.</p>
      </div>
    </section>
  </div>
</div>
<script>
var S=''; // state
var L={
 en:{
  docTitle:'Utility Panel (Cloudflare edition)',appName:'Utility Panel',edition:'Cloudflare edition',signOut:'Sign out',admin:'admin',
  signIn:'Sign in',signInHint:'Sign in with your panel account.',username:'Username',password:'Password',unlock:'Unlock panel',
  navDownloader:'Downloader',navProxy:'Web proxy',navMusic:'Music',navJobs:'Jobs',navUsers:'Users',navAccount:'Account',navAbout:'About',
  dlDesc:'The Worker fetches a public file URL and stores it in R2 (streamed; no memory limit), then gives you a download link. Files auto-delete after the retention window.',
  fetch:'Fetch',proxyDesc:'Browse any website through this Worker. Links, forms and most JavaScript are routed back through the panel. Note the strict 50-subrequest/invocation limit on the free plan - complex pages may partially load.',
  browse:'Browse',lookUp:'Look up',
  musicDesc:'Paste a public Spotify or SoundCloud playlist/album/track/profile URL. Spotify: metadata + 30s public previews (full songs are DRM-protected). SoundCloud: public progressive streams. No DRM bypass.',
  loading:'Loading…',loadingTracks:'Loading tracks…',tracksLabel:'tracks',selectAll:'Select all',exportSelected:'Export selected',
  badgePreview:'preview',badgeMetadata:'metadata',badgeStream:'stream',open:'Open',noJobs:'No jobs yet.',saveFile:'Save file',runningCount:'{n} running',
  accounts:'Accounts',accountsDesc:'Administrators manage accounts. Regular users only see their own jobs.',
  createAccount:'Create account',createAccountDesc:'Public registration is disabled - accounts are created here.',
  newUserPh:'Username (3-32 chars, letters/digits/._-)',newPwPh:'Password (min 8 chars)',roleUser:'Role: User',roleAdmin:'Role: Admin',
  you:'(you)',created:'created',lastSignIn:'last sign-in',never:'never',demote:'Demote',promote:'Promote',resetPw:'Reset pw',del:'Delete',
  managedByOthers:'managed by other admins',noAccounts:'No accounts.',
  newPwFor:'New password for {name} (min 8 characters):',pwResetAlert:'Password reset. All sessions of {name} were signed out.',
  confirmDelete:'Delete account {name}? This removes the account, its sessions, jobs and artifacts. This cannot be undone.',
  changePw:'Change my password',curPwPh:'Current password',newPwPh:'New password (min 8 chars)',confirmPwPh:'Confirm new password',
  changePwBtn:'Change password',pwMismatch:'The two new passwords do not match.',pwChanged:'Password changed. Other sessions of your account were signed out.',
  changePwNote:'Changing your password signs out every other session of your account. You stay signed in here.',
  aboutTitle:'This edition runs on Cloudflare Workers',
  aboutDesc:'Available: file downloader (R2), web proxy, music/playlist discovery and export. Not possible on this runtime: video downloading (yt-dlp is a native binary), the offline website archiver (CPU limits + no filesystem crawling) and the network traffic inspector (no headless browser). Deploy the Full edition on any Node.js server for those - see the repository README.',
  language:'Language',statusRunning:'running',statusReady:'ready',statusError:'error',statusPending:'pending',statusCanceled:'canceled',statusExpired:'expired'
 },
 fa:{
  docTitle:'پنل ابزار (نسخه Cloudflare)',appName:'پنل ابزار',edition:'نسخه Cloudflare',signOut:'خروج',admin:'مدیر',
  signIn:'ورود',signInHint:'با حساب پنل خود وارد شوید.',username:'نام کاربری',password:'رمز عبور',unlock:'باز کردن پنل',
  navDownloader:'دانلودگر',navProxy:'پروکسی وب',navMusic:'موسیقی',navJobs:'کارها',navUsers:'کاربران',navAccount:'حساب کاربری',navAbout:'درباره',
  dlDesc:'ورکر نشانی یک فایل عمومی را دریافت و در R2 ذخیره می‌کند (به‌صورت استریم، بدون محدودیت حافظه) و سپس لینک دانلود می‌دهد. فایل‌ها پس از پایان دوره نگهداری خودکار حذف می‌شوند.',
  fetch:'دریافت',proxyDesc:'هر وب‌سایتی را از طریق همین ورکر مرور کنید. لینک‌ها، فرم‌ها و بیشتر کدهای جاوااسکریپت از مسیر پنل عبور می‌کنند. توجه: در پلن رایگان سقف ۵۰ زیردرخواست در هر فراخوانی است - صفحات پیچیده ممکن است ناقص بارگذاری شوند.',
  browse:'مرور',lookUp:'بررسی',
  musicDesc:'نشانی یک پلی‌لیست/آلبوم/قطعه/پروفایل عمومی از اسپاتیفای یا ساندکلاد را وارد کنید. اسپاتیفای: فراداده + پیش‌نمایش‌های عمومی ۳۰ ثانیه‌ای (قطعات کامل دارای DRM هستند). ساندکلاد: استریم‌های عمومی progressive. دور زدن DRM انجام نمی‌شود.',
  loading:'در حال بارگذاری…',loadingTracks:'در حال بارگذاری قطعات…',tracksLabel:'قطعه',selectAll:'انتخاب همه',exportSelected:'خروجی موارد انتخاب‌شده',
  badgePreview:'پیش‌نمایش',badgeMetadata:'فراداده',badgeStream:'استریم',open:'باز کردن',noJobs:'هنوز کاری وجود ندارد.',saveFile:'ذخیره فایل',runningCount:'{n} در حال اجرا',
  accounts:'حساب‌ها',accountsDesc:'مدیران حساب‌ها را مدیریت می‌کنند. کاربران عادی فقط کارهای خودشان را می‌بینند.',
  createAccount:'ساخت حساب',createAccountDesc:'ثبت‌نام عمومی غیرفعال است - حساب‌ها همین‌جا ساخته می‌شوند.',
  newUserPh:'نام کاربری (۳ تا ۳۲ نویسه: حروف/رقم/._-)',newPwPh:'رمز عبور (حداقل ۸ نویسه)',roleUser:'نقش: کاربر',roleAdmin:'نقش: مدیر',
  you:'(شما)',created:'ساخته‌شده',lastSignIn:'آخرین ورود',never:'هرگز',demote:'سلب مدیریت',promote:'ارتقا به مدیر',resetPw:'بازنشانی رمز',del:'حذف',
  managedByOthers:'توسط مدیران دیگر مدیریت می‌شود',noAccounts:'حسابی وجود ندارد.',
  newPwFor:'رمز عبور جدید برای {name} (حداقل ۸ نویسه):',pwResetAlert:'رمز بازنشانی شد. همه نشست‌های {name} خارج شدند.',
  confirmDelete:'حذف حساب {name}؟ این کار حساب، نشست‌ها، کارها و محتواهایش را حذف می‌کند و بازگشت‌پذیر نیست.',
  changePw:'تغییر رمز عبور من',curPwPh:'رمز عبور فعلی',newPwPh:'رمز عبور جدید (حداقل ۸ نویسه)',confirmPwPh:'تکرار رمز عبور جدید',
  changePwBtn:'تغییر رمز عبور',pwMismatch:'دو رمز عبور جدید یکسان نیستند.',pwChanged:'رمز عبور تغییر کرد. نشست‌های دیگر این حساب خارج شدند.',
  changePwNote:'با تغییر رمز عبور، همه نشست‌های دیگر این حساب خارج می‌شوند. شما در همین صفحه وارد می‌مانید.',
  aboutTitle:'این نسخه روی Cloudflare Workers اجرا می‌شود',
  aboutDesc:'در دسترس: دانلودگر فایل (R2)، پروکسی وب، کشف و خروجی موسیقی/پلی‌لیست. روی این محیط اجرا ممکن نیست: دانلود ویدیو (yt-dlp یک باینری بومی است)، آرشیوساز آفلاین وب‌سایت (سقف CPU و نبود خزیدن سیستم فایل) و بازرس ترافیک شبکه (نبود مرورگر Headless). برای این امکانات نسخه کامل را روی هر سرور Node.js مستقر کنید - راهنمای مخزن را ببینید.',
  language:'زبان',statusRunning:'در حال اجرا',statusReady:'آماده',statusError:'خطا',statusPending:'در انتظار',statusCanceled:'لغوشده',statusExpired:'منقضی'
 }
};
var LANG='en';
try{var pref=localStorage.getItem('panel-lang');if(pref==='fa'||pref==='en')LANG=pref;else if((navigator.language||'').toLowerCase().indexOf('fa')===0)LANG='fa'}catch(e){}
function T(k,vars){var v=(L[LANG]&&L[LANG][k])||L.en[k]||k;if(vars){for(var n in vars)v=v.split('{'+n+'}').join(vars[n])}return String(v)}
function applyI18n(){
  document.documentElement.lang=LANG;document.documentElement.dir=LANG==='fa'?'rtl':'ltr';
  document.title=T('docTitle');
  document.querySelectorAll('[data-i18n]').forEach(function(el){el.textContent=T(el.getAttribute('data-i18n'))});
  document.querySelectorAll('[data-i18n-ph]').forEach(function(el){el.setAttribute('placeholder',T(el.getAttribute('data-i18n-ph')))});
  document.querySelectorAll('[data-i18n-aria]').forEach(function(el){el.setAttribute('aria-label',T(el.getAttribute('data-i18n-aria')))});
  $('langEn').classList.toggle('on',LANG==='en');$('langFa').classList.toggle('on',LANG==='fa');
}
function setLang(l){LANG=l;try{localStorage.setItem('panel-lang',l)}catch(e){}applyI18n()}
$('langEn')&&($('langEn').onclick=function(){setLang('en')});
$('langFa')&&($('langFa').onclick=function(){setLang('fa')});
function ST(s){var m={running:'statusRunning',ready:'statusReady',error:'statusError',pending:'statusPending',canceled:'statusCanceled',expired:'statusExpired'};return m[s]?T(m[s]):s}
function $(id){return document.getElementById(id)}
async function api(path, init){
  var res=await fetch(path,{...init||{},headers:{...(init&&init.body?{'content-type':'application/json'}:{}),...(init&&init.headers||{})},credentials:'same-origin'});
  var data=null; try{data=await res.json()}catch(e){}
  if(!res.ok) throw new Error(data&&data.error||('HTTP '+res.status));
  return data;
}
function fmtBytes(n){n=n||0;if(n<=0)return '\\u20660 B\\u2069';var u=['B','KB','MB','GB','TB'];var i=Math.min(Math.floor(Math.log(n)/Math.log(1024)),4);return '\\u2066'+(n/Math.pow(1024,i)).toFixed(i?1:0)+' '+u[i]+'\\u2069'}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function jobCard(j){
  var st = j.status==='ready'?'ok':(j.status==='error'?'fail':'');
  var h='<div class="job"><div class="row"><div style="min-width:0;flex:1"><div style="font-size:.9rem;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'+esc(j.label||j.url||j.type)+'</div><div class="muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'+esc(j.url||'')+'</div></div><span class="status '+st+'">'+esc(ST(j.status))+'</span></div>';
  if(j.status==='running')h+='<div class="bar"><i style="width:'+(j.progress||5)+'%"></i></div>';
  if(j.error)h+='<div class="err">'+esc(j.error)+'</div>';
  h+='<div class="row" style="margin-top:.5rem">';
  // both downloads and music-export ZIPs are served by the same artifact route
  if(j.status==='ready')h+='<a href="/api/downloads/'+j.id+'/file"><button>'+esc(T('saveFile'))+' ('+fmtBytes(j.sizeBytes)+')</button></a>';
  h+='<span class="muted spacer">'+new Date(j.createdAt).toLocaleString()+'</span></div></div>';
  return h;
}
async function refreshJobs(target, type){
  try{
    var data=await api('/api/jobs');
    var jobs=(data.jobs||[]).filter(function(j){return !type||j.type===type});
    $(target).innerHTML=jobs.length?jobs.map(function(j){return jobCard(j)}).join(''):'<p class="muted">'+esc(T('noJobs'))+'</p>';
    var dl=0; (data.jobs||[]).forEach(function(j){if(j.status==='running')dl++});
    $('usage').textContent=dl?T('runningCount',{n:dl}):'';
  }catch(e){}
}
var ME=null, OPEN=false;
async function ensureAuth(){
  try{
    var s=await api('/api/auth/session');
    if(s.openMode){OPEN=true;showApp();return true}
    if(s.authenticated&&s.user){ME=s.user;showApp();return true}
    authMode();
  }catch(e){authMode()}
  return false;
}
function authMode(){
  $('authTitle').textContent=T('signIn');
  $('authHint').textContent=T('signInHint');
  $('loginBtn').textContent=T('unlock');
  $('login').classList.remove('hidden'); $('app').classList.add('hidden');
}
function showApp(){
  $('login').classList.add('hidden');$('app').classList.remove('hidden');
  if(OPEN){
    // open mode: no account -> hide everything account-related
    $('logout').classList.add('hidden');
    $('me').textContent='';
    $('navUsers').classList.add('hidden');
    $('navAccount').classList.add('hidden');
    return;
  }
  if(ME){
    $('me').textContent=ME.username+(ME.role==='ADMIN'?' \\u00b7 '+T('admin'):'');
    if(ME.role==='ADMIN')$('navUsers').classList.remove('hidden');
  }
}
$('loginBtn').onclick=async function(){
  var u=$('user').value.trim(), pw=$('pw').value;
  if(!u||!pw)return;
  try{
    await api('/api/auth/login',{method:'POST',body:JSON.stringify({username:u,password:pw})});
    location.reload()
  }catch(e){$('loginErr').textContent=e.message}
};
['user','pw'].forEach(function(id){$(id).addEventListener('keydown',function(e){if(e.key==='Enter')$('loginBtn').click()})});
$('logout').onclick=async function(){await api('/api/auth/logout',{method:'POST'}).catch(function(){});location.reload()};
// nav
document.querySelectorAll('.nav button').forEach(function(b){
  b.onclick=function(){
    document.querySelectorAll('.nav button').forEach(function(x){x.classList.remove('active')});
    b.classList.add('active');
    ['dl','proxy','music','jobs','users','account','about'].forEach(function(s){$('s-'+s).classList.toggle('hidden',s!==b.dataset.s)});
    if(b.dataset.s==='users')refreshUsers();
  };
});
document.querySelector('.nav button').classList.add('active');
// downloader
$('dlGo').onclick=async function(){
  var u=$('dlUrl').value.trim(); if(!u)return;
  try{await api('/api/downloads',{method:'POST',body:JSON.stringify({url:u})}); refreshJobs('dlJobs','download')}
  catch(e){alert(e.message)}
};
setInterval(function(){if(!$('app').classList.contains('hidden'))refreshJobs('dlJobs','download')},2000);
// proxy
$('pxGo').onclick=function(){
  var u=$('pxUrl').value.trim(); if(!u)return;
  if(!/^https?:\\/\\//i.test(u))u='https://'+u;
  // NO allow-same-origin: proxied pages get an opaque origin so their
  // JavaScript can never reach panel APIs or cookies
  $('pxFrame').innerHTML='<iframe sandbox="allow-forms allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads" src="/api/proxy?u='+encodeURIComponent(u)+'"></iframe>';
};
// music
var muTracks=[];
$('muGo').onclick=async function(){
  var u=$('muUrl').value.trim(); if(!u)return;
  $('muResult').innerHTML='<p class="muted">'+esc(T('loading'))+'</p>';
  try{
    var data=await api('/api/music/resolve',{method:'POST',body:JSON.stringify({url:u})});
    if(data.kind==='profile'){
      var lists=data.profilePlaylists||data.playlists||[];
      $('muResult').innerHTML=lists.map(function(p){
        return '<div class="job" style="cursor:pointer" data-pl="'+esc(p.id)+'" data-prov="'+esc(data.provider)+'"><div class="row"><div style="flex:1"><b>'+esc(p.name||p.title)+'</b><div class="muted">'+(p.trackCount||0)+' '+esc(T('tracksLabel'))+'</div></div><button class="ghost">'+esc(T('open'))+'</button></div></div>';
      }).join('');
      document.querySelectorAll('[data-pl]').forEach(function(el){
        el.onclick=async function(){
          $('muResult').innerHTML='<p class="muted">'+esc(T('loadingTracks'))+'</p>';
          var d=await api('/api/music/playlist',{method:'POST',body:JSON.stringify({provider:el.dataset.prov,id:el.dataset.pl})});
          renderTracks(d);
        };
      });
    } else { renderTracks(data); }
  }catch(e){$('muResult').innerHTML='<p class="err">'+esc(e.message)+'</p>'}
};
function renderTracks(d){
  muTracks=d.tracks||[];
  $('muResult').innerHTML='<div class="card"><div class="row"><b style="flex:1">'+esc((d.playlist&&d.playlist.name)||'Tracks')+' - '+muTracks.length+' '+esc(T('tracksLabel'))+'</b><button id="muAll">'+esc(T('selectAll'))+'</button><button id="muExport">'+esc(T('exportSelected'))+'</button></div>'
   + muTracks.map(function(t,i){
      var ok=t.provider==='spotify'?!!t.previewUrl:!!t.hasProgressiveMp3;
      return '<div class="row" style="padding:.25rem 0"><input type="checkbox" data-i="'+i+'" id="mtr'+i+'"><label for="mtr'+i+'" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer">'+(i+1)+'. '+esc(t.artist)+' - '+esc(t.title)+'</label><span class="status '+(ok?'ok':'')+'">'+(t.provider==='spotify'?(ok?T('badgePreview'):T('badgeMetadata')):(ok?T('badgeStream'):T('badgeMetadata')))+'</span></div>';
    }).join('')+'</div>';
  $('muAll').onclick=function(){document.querySelectorAll('[data-i]').forEach(function(c){c.checked=true})};
  $('muExport').onclick=async function(){
    var sel=[...document.querySelectorAll('[data-i]')].filter(function(c){return c.checked}).map(function(c){return {...muTracks[Number(c.dataset.i)],includeAudio:true}});
    if(!sel.length)return;
    try{await api('/api/music/export',{method:'POST',body:JSON.stringify({playlistName:(d.playlist&&d.playlist.name)||'selection',tracks:sel})})}
    catch(e){alert(e.message)}
  };
  setInterval(function(){refreshJobs('muJobs','music-export')},2500);
}
// users section (admins)
async function refreshUsers(){
  try{
    var data=await api('/api/users');
    $('userList').innerHTML=(data.users||[]).map(function(u){
      var isMe=ME&&u.id===ME.id;
      return '<div class="job"><div class="row"><div style="flex:1;min-width:0"><b>'+esc(u.username)+'</b>'+(isMe?' <span class="muted">'+esc(T('you'))+'</span>':'')+
        '<div class="muted">'+esc(u.role)+' \\u00b7 '+esc(T('created'))+' '+new Date(u.createdAt).toLocaleString()+' \\u00b7 '+esc(T('lastSignIn'))+' '+(u.lastLoginAt?new Date(u.lastLoginAt).toLocaleString():esc(T('never')))+'</div></div>'+
        (isMe?'<span class="muted">'+esc(T('managedByOthers'))+'</span>':
        '<button class="ghost" data-role="'+u.id+'" data-next="'+(u.role==='ADMIN'?'USER':'ADMIN')+'">'+(u.role==='ADMIN'?esc(T('demote')):esc(T('promote')))+'</button>'+
        '<button class="ghost" data-reset="'+u.id+'" data-name="'+esc(u.username)+'">'+esc(T('resetPw'))+'</button>'+
        '<button class="ghost" data-del="'+u.id+'" data-name="'+esc(u.username)+'">'+esc(T('del'))+'</button>')+
        '</div></div>';
    }).join('')||'<p class="muted">'+esc(T('noAccounts'))+'</p>';
    document.querySelectorAll('[data-role]').forEach(function(b){
      b.onclick=async function(){
        try{await api('/api/users/'+b.dataset.role,{method:'PATCH',body:JSON.stringify({role:b.dataset.next})});refreshUsers()}
        catch(e){alert(e.message)}
      };
    });
    document.querySelectorAll('[data-reset]').forEach(function(b){
      b.onclick=async function(){
        var np=prompt(T('newPwFor',{name:b.dataset.name}));
        if(!np)return;
        try{await api('/api/users/'+b.dataset.reset+'/password',{method:'POST',body:JSON.stringify({newPassword:np})});alert(T('pwResetAlert',{name:b.dataset.name}))}
        catch(e){alert(e.message)}
      };
    });
    document.querySelectorAll('[data-del]').forEach(function(b){
      b.onclick=async function(){
        if(!confirm(T('confirmDelete',{name:b.dataset.name})))return;
        try{await api('/api/users/'+b.dataset.del,{method:'DELETE'});refreshUsers()}
        catch(e){alert(e.message)}
      };
    });
  }catch(e){$('userList').innerHTML='<p class="err">'+esc(e.message)+'</p>'}
}
// create account
$('nuGo').onclick=async function(){
  var u=$('nuUser').value.trim(), pw=$('nuPw').value;
  if(!u||!pw)return;
  try{
    await api('/api/users',{method:'POST',body:JSON.stringify({username:u,password:pw,role:$('nuRole').value})});
    $('nuUser').value='';$('nuPw').value='';$('nuErr').textContent='';refreshUsers()
  }catch(e){$('nuErr').textContent=e.message}
};
// change own password
$('cpGo').onclick=async function(){
  var cur=$('cpCur').value, nw=$('cpNew').value, nw2=$('cpNew2').value;
  if(!cur||!nw)return;
  if(nw!==nw2){$('cpErr').textContent=T('pwMismatch');return}
  try{
    await api('/api/auth/password',{method:'POST',body:JSON.stringify({currentPassword:cur,newPassword:nw})});
    $('cpCur').value='';$('cpNew').value='';$('cpNew2').value='';$('cpErr').textContent='';
    alert(T('pwChanged'))
  }catch(e){$('cpErr').textContent=e.message}
};
// jobs section
setInterval(function(){if(!$('s-jobs').classList.contains('hidden'))refreshJobs('allJobs')},2000);
// init
applyI18n();
ensureAuth();
</script>
</body>
</html>`
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}
