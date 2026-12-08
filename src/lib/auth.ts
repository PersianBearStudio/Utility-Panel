/**
 * Panel authentication: username + password accounts, with an OPEN MODE.
 *
 * - Open mode: while NO account exists at all, the panel runs wide open - no
 *   login screen, every visitor acts as the owner (ADMIN). This is the
 *   default for a fresh install. Creating the first account (one-time
 *   POST /api/auth/setup) ends open mode and enables sign-in for good.
 * - Passwords: PBKDF2-SHA256 hashes (src/lib/passwords.ts), never plaintext.
 * - Sessions: opaque random tokens in an HttpOnly cookie; only the SHA-256 of
 *   the token is stored in the database, so a database leak exposes no usable
 *   tokens. Deleting the session row immediately invalidates the cookie
 *   (logout, password change/reset, account deletion).
 * - Roles: ADMIN and USER (role-based access control in src/lib/api.ts).
 * - Login attempts are rate limited per client IP, and login responses do not
 *   reveal whether the username exists.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { NextRequest } from 'next/server'
import type { User } from '@prisma/client'
import { db } from './db.ts'

export const SESSION_COOKIE = 'panel_session'
const SESSION_TTL_SECONDS = 12 * 60 * 60 // 12h
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000

export type Role = 'ADMIN' | 'USER'

/**
 * Implicit owner used while the panel runs in open mode (no accounts exist).
 * Jobs created in open mode carry this empty owner id, which is invisible to
 * regular accounts (jobScope filters by the account's own id) - exactly the
 * pre-account, single-owner behavior.
 */
export const OPEN_MODE_USER: AuthUser = { id: '', username: 'admin', role: 'ADMIN' }

/** The authenticated account attached to a request. */
export type AuthUser = {
  id: string
  username: string
  role: Role
}

export function toAuthUser(user: Pick<User, 'id' | 'username' | 'role'>): AuthUser {
  return { id: user.id, username: user.username, role: user.role === 'ADMIN' ? 'ADMIN' : 'USER' }
}

export function isAdmin(user: AuthUser | null | undefined): boolean {
  return user?.role === 'ADMIN'
}

// ---- session tokens ------------------------------------------------------------
// The cookie carries a 256-bit random token; the database stores only its
// SHA-256 hex digest. Stealing the database therefore yields no valid tokens.

export function generateSessionToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

// ---- cookie helpers ---------------------------------------------------------------

export function isHttps(req: NextRequest): boolean {
  const proto = req.headers.get('x-forwarded-proto')
  if (proto) return proto.split(',')[0].trim() === 'https'
  return req.nextUrl.protocol === 'https:'
}

export function sessionCookieHeader(req: NextRequest, token: string): string {
  const secure = isHttps(req) ? '; Secure' : ''
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${secure}`
}

export function clearCookieHeader(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
}

// ---- session store (SQLite via Prisma) ------------------------------------------

export function sessionExpiry(): Date {
  return new Date(Date.now() + SESSION_TTL_MS)
}

export async function createSession(userId: string): Promise<string> {
  const token = generateSessionToken()
  await db.session.create({
    data: { id: hashSessionToken(token), userId, expiresAt: sessionExpiry() },
  })
  return token
}

/**
 * Resolves the account for a request: the signed-in user, the implicit open
 * -mode owner while no account exists, or null when sign-in is required.
 */
export async function getUser(req: NextRequest): Promise<AuthUser | null> {
  const token = req.cookies.get(SESSION_COOKIE)?.value
  if (token) {
    const id = hashSessionToken(token)
    const session = await db.session.findUnique({ where: { id }, include: { user: true } })
    if (session && session.expiresAt.getTime() > Date.now()) return toAuthUser(session.user)
    if (session) await db.session.delete({ where: { id } }).catch(() => {})
  }
  // no valid session: open mode while no account exists, otherwise sign-in required
  return (await needsSetup()) ? OPEN_MODE_USER : null
}

/** Deletes one session (by cookie token). Used by logout. */
export async function destroySession(req: NextRequest): Promise<void> {
  const token = req.cookies.get(SESSION_COOKIE)?.value
  if (!token) return
  await db.session.delete({ where: { id: hashSessionToken(token) } }).catch(() => {})
}

/** Deletes every session of a user, optionally keeping the current one. */
export async function revokeUserSessions(userId: string, exceptToken?: string): Promise<void> {
  const exceptId = exceptToken ? hashSessionToken(exceptToken) : null
  if (exceptId) {
    await db.session.deleteMany({ where: { userId, NOT: { id: exceptId } } })
  } else {
    await db.session.deleteMany({ where: { userId } })
  }
}

// ---- setup state ------------------------------------------------------------------

/** True while no account exists yet -> the panel runs in open mode. */
export async function needsSetup(): Promise<boolean> {
  const count = await db.user.count()
  return count === 0
}

// ---- login rate limiting (per IP AND per username, in memory) ----------------
//
// Two buckets: per-IP (behind a reverse proxy the client IP comes from
// x-forwarded-for) and per-username. The username bucket makes the limit hold
// even when an attacker spoofs a different X-Forwarded-For on every request;
// the IP bucket slows down distributed password spraying of many usernames.

type Bucket = { count: number; resetAt: number }
const loginBuckets = new Map<string, Bucket>()

function limited(key: string): boolean {
  const now = Date.now()
  const b = loginBuckets.get(key)
  if (!b || b.resetAt < now) return false
  return b.count >= 5
}

function recordFailure(key: string): void {
  const now = Date.now()
  const b = loginBuckets.get(key)
  if (!b || b.resetAt < now) {
    loginBuckets.set(key, { count: 1, resetAt: now + 10 * 60_000 })
  } else {
    b.count += 1
  }
}

function clearFailures(key: string): void {
  loginBuckets.delete(key)
}

export function loginRateLimited(ip: string, username: string): boolean {
  return limited(`ip:${ip}`) || limited(`user:${normalizeLoginKey(username)}`)
}

export function recordLoginFailure(ip: string, username: string): void {
  recordFailure(`ip:${ip}`)
  recordFailure(`user:${normalizeLoginKey(username)}`)
}

export function clearLoginFailures(ip: string, username: string): void {
  clearFailures(`ip:${ip}`)
  clearFailures(`user:${normalizeLoginKey(username)}`)
}

function normalizeLoginKey(username: string): string {
  return username.trim().toLowerCase().slice(0, 100)
}

export function clientIp(req: NextRequest): string {
  return (
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip') ||
    'unknown'
  )
}

/** Used by inspector to mask sensitive values before display/storage. */
export function maskSecretValue(value: string | undefined): string {
  if (!value) return '(none)'
  const keep = Math.min(4, Math.floor(value.length / 4))
  return value.slice(0, keep) + '•'.repeat(8)
}
