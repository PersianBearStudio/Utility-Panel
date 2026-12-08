import { NextRequest, NextResponse } from 'next/server'
import { readJsonBody } from '@/lib/api'
import { randomBytes } from 'node:crypto'
import { db } from '@/lib/db'
import { createSession, needsSetup, sessionCookieHeader, toAuthUser } from '@/lib/auth'
import { revokeOpenModeProxyTokens } from '@/lib/proxy'
import { validatePassword, validateUsername } from '@/lib/users'
import { hashPassword } from '@/lib/passwords'

export const dynamic = 'force-dynamic'

/**
 * One-time initial setup: creates the first administrator account.
 * Succeeds ONLY while the User table is empty; afterwards it is permanently
 * disabled (HTTP 409).
 *
 * "Only once" is enforced atomically: the insert is a single conditional SQL
 * statement (`INSERT ... SELECT ... WHERE NOT EXISTS (SELECT 1 FROM User)`),
 * so even two simultaneous first requests cannot both create an account -
 * exactly one row is inserted and the other request sees 0 affected rows.
 */
export async function POST(req: NextRequest) {
  if (!(await needsSetup())) {
    return NextResponse.json(
      { error: 'Setup is already completed. Ask an administrator to create further accounts.' },
      { status: 409 },
    )
  }
  let body: { username?: string; password?: string }
  try {
    body = await readJsonBody(req)
  } catch {
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 })
  }
  const username = validateUsername(body.username)
  if (!username.ok) return NextResponse.json({ error: username.error }, { status: 400 })
  const password = validatePassword(body.password)
  if (!password.ok) return NextResponse.json({ error: password.error }, { status: 400 })

  const passwordHash = await hashPassword(password.password)
  const id = 'c' + randomBytes(11).toString('hex') // cuid-shaped id
  const now = new Date()

  // Atomic guard: inserts the first ADMIN only when no account exists yet.
  const inserted = await db.$executeRaw`
    INSERT INTO User (id, username, passwordHash, role, createdAt, updatedAt, lastLoginAt)
    SELECT ${id}, ${username.username}, ${passwordHash}, 'ADMIN', ${now.toISOString()}, ${now.toISOString()}, NULL
    WHERE NOT EXISTS (SELECT 1 FROM User)
  `
  if (inserted === 0) {
    return NextResponse.json(
      { error: 'Setup is already completed. Ask an administrator to create further accounts.' },
      { status: 409 },
    )
  }

  // open mode just ended: every anonymous scoped proxy token issued while
  // the panel ran open is now invalid
  revokeOpenModeProxyTokens()

  // sign the first administrator in immediately
  await db.user
    .update({ where: { id }, data: { lastLoginAt: new Date() } })
    .catch(() => {})
  const token = await createSession(id)
  return NextResponse.json(
    { ok: true, user: toAuthUser({ id, username: username.username, role: 'ADMIN' }) },
    { headers: { 'set-cookie': sessionCookieHeader(req, token) } },
  )
}
