import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { errJson, readJsonBody, requireAuth } from '@/lib/api'
import { createSession, revokeUserSessions, sessionCookieHeader, SESSION_COOKIE } from '@/lib/auth'
import { revokeProxyTokens } from '@/lib/proxy'
import { hashPassword, validatePassword, verifyPassword } from '@/lib/passwords'

export const dynamic = 'force-dynamic'

/**
 * Change the signed-in account's own password.
 * Requires the current password; on success all OTHER sessions of this
 * account are revoked (the current session stays signed in and is re-issued).
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  let body: { currentPassword?: string; newPassword?: string }
  try {
    body = await readJsonBody(req)
  } catch {
    return errJson('Invalid request body.')
  }
  const currentPassword = String(body.currentPassword ?? '')
  const newPassword = String(body.newPassword ?? '')
  const check = validatePassword(newPassword)
  if (!check.ok) return errJson(check.error)

  const user = await db.user.findUnique({ where: { id: auth.user.id } })
  if (!user) return errJson('Account not found.', 404)

  const ok = await verifyPassword(currentPassword, user.passwordHash)
  if (!ok) return errJson('Current password is incorrect.', 401)

  const passwordHash = await hashPassword(newPassword)
  await db.user.update({ where: { id: user.id }, data: { passwordHash } })
  await revokeUserSessions(user.id, req.cookies.get(SESSION_COOKIE)?.value)
  revokeProxyTokens(user.id)

  // re-issue the current session so the cookie stays valid
  const token = await createSession(user.id)
  return NextResponse.json(
    { ok: true },
    { headers: { 'set-cookie': sessionCookieHeader(req, token) } },
  )
}
