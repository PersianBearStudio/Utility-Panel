import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { errJson, readJsonBody, requireAdmin } from '@/lib/api'
import { revokeUserSessions } from '@/lib/auth'
import { revokeProxyTokens } from '@/lib/proxy'
import { validatePassword } from '@/lib/users'
import { hashPassword } from '@/lib/passwords'

export const dynamic = 'force-dynamic'

/**
 * POST /api/users/<id>/password - administrator password reset.
 * Sets a new password and immediately revokes every session of that account.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response
  const { id } = await ctx.params
  let body: { newPassword?: string }
  try {
    body = await readJsonBody(req)
  } catch {
    return errJson('Invalid request body.')
  }
  const check = validatePassword(body.newPassword)
  if (!check.ok) return errJson(check.error)

  const target = await db.user.findUnique({ where: { id } })
  if (!target) return errJson('User not found.', 404)

  await db.user.update({ where: { id }, data: { passwordHash: await hashPassword(check.password) } })
  await revokeUserSessions(id)
  revokeProxyTokens(id)
  return Response.json({ ok: true })
}
