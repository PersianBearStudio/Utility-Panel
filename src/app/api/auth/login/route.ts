import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { readJsonBody, errJson } from '@/lib/api'
import {
  clientIp,
  clearLoginFailures,
  createSession,
  loginRateLimited,
  recordLoginFailure,
  sessionCookieHeader,
} from '@/lib/auth'
import { findUserByUsername, normalizeUsername } from '@/lib/users'
import { burnDummyVerification, verifyPassword } from '@/lib/passwords'

export const dynamic = 'force-dynamic'

const GENERIC_ERROR = 'Invalid username or password.'

export async function POST(req: NextRequest) {
  let body: { username?: string; password?: string }
  try {
    body = await readJsonBody(req)
  } catch (err: any) {
    return errJson(err?.message ?? 'Invalid request body.', 413)
  }
  const ip = clientIp(req)
  const username = normalizeUsername(body.username)
  if (loginRateLimited(ip, username)) {
    return NextResponse.json(
      { error: 'Too many failed attempts. Try again in 10 minutes.' },
      { status: 429 },
    )
  }
  const password = String(body.password ?? '')

  const user = await findUserByUsername(username).catch(() => null)
  if (!user) {
    // burn a full hash verification so timing does not reveal
    // whether the username exists (username enumeration protection)
    await burnDummyVerification()
    recordLoginFailure(ip, username)
    return NextResponse.json({ error: GENERIC_ERROR }, { status: 401 })
  }
  const ok = await verifyPassword(password, user.passwordHash)
  if (!ok) {
    recordLoginFailure(ip, username)
    return NextResponse.json({ error: GENERIC_ERROR }, { status: 401 })
  }

  clearLoginFailures(ip, username)
  await db.user
    .update({ where: { id: user.id }, data: { lastLoginAt: new Date() } })
    .catch(() => {})
  const token = await createSession(user.id)
  return NextResponse.json(
    { ok: true, user: { id: user.id, username: user.username, role: user.role } },
    { headers: { 'set-cookie': sessionCookieHeader(req, token) } },
  )
}
