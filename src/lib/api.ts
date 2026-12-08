/**
 * Small helpers shared by all API routes: authentication/authorization
 * guards, job-ownership scoping, and JSON responses.
 */
import { NextRequest, NextResponse } from 'next/server'
import { getUser, isAdmin, type AuthUser } from './auth.ts'

export function json(data: unknown, init?: ResponseInit): NextResponse {
  return NextResponse.json(data, init)
}

export function errJson(message: string, status = 400, extra: Record<string, unknown> = {}): NextResponse {
  return NextResponse.json({ error: message, ...extra }, { status })
}

/**
 * Parse a JSON request body with a hard size cap (default 1 MiB). Self-hosted
 * Next.js route handlers have NO built-in body limit, so every mutating
 * endpoint uses this to stay immune to memory-exhaustion payloads.
 */
export async function readJsonBody<T = Record<string, unknown>>(
  req: NextRequest,
  maxBytes = 1024 * 1024,
): Promise<T> {
  const declared = Number(req.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error('Request body too large.')
  }
  const raw = await req.text()
  if (raw.length > maxBytes) throw new Error('Request body too large.')
  if (!raw) return {} as T
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object') return {} as T
  return parsed as T
}

export type AuthResult = { ok: true; user: AuthUser } | { ok: false; response: NextResponse }

/** Any authenticated account may pass. */
export async function requireAuth(req: NextRequest): Promise<AuthResult> {
  const user = await getUser(req)
  if (!user) {
    return { ok: false, response: NextResponse.json({ error: 'Not signed in.' }, { status: 401 }) }
  }
  return { ok: true, user }
}

/** Administrator accounts only (user management, all-users data). */
export async function requireAdmin(req: NextRequest): Promise<AuthResult> {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth
  if (!isAdmin(auth.user)) {
    return { ok: false, response: NextResponse.json({ error: 'Administrator access required.' }, { status: 403 }) }
  }
  return auth
}

/**
 * Prisma `where` filter for job listings: everyone sees only their own jobs;
 * administrators additionally see everything (including legacy rows created
 * before the account system, which have no owner).
 */
export function jobScope(user: AuthUser): { userId?: string } {
  return isAdmin(user) ? {} : { userId: user.id }
}

/** Ownership check for a single job row. Admins may access any job. */
export function canAccessJob(user: AuthUser, job: { userId: string | null }): boolean {
  return isAdmin(user) || job.userId === user.id
}
