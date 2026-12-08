import { NextRequest } from 'next/server'
import { errJson, readJsonBody, requireAdmin } from '@/lib/api'
import { createUser, listUsers, validateRole } from '@/lib/users'

export const dynamic = 'force-dynamic'

/** GET /api/users - list accounts (administrators only). Never returns hashes. */
export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response
  const users = await listUsers()
  return Response.json({ users })
}

/**
 * POST /api/users - create a new account (administrators only).
 * Public registration does not exist; this endpoint is the only way to add
 * accounts after the initial setup.
 */
export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response
  let body: { username?: string; password?: string; role?: string }
  try {
    body = await readJsonBody(req)
  } catch {
    return errJson('Invalid request body.')
  }
  const role = validateRole(body.role ?? 'USER')
  if (!role.ok) return errJson(role.error)
  const result = await createUser(String(body.username ?? ''), String(body.password ?? ''), role.role)
  if (!result.ok) return errJson(result.error, result.status)
  return Response.json({
    user: {
      id: result.user.id,
      username: result.user.username,
      role: result.user.role,
      createdAt: result.user.createdAt,
      lastLoginAt: result.user.lastLoginAt,
    },
  })
}
