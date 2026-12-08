import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { errJson, readJsonBody, requireAdmin } from '@/lib/api'
import { revokeUserSessions } from '@/lib/auth'
import { revokeProxyTokens } from '@/lib/proxy'
import { canRemoveAdmin, selfCheck } from '@/lib/users'
import { cancelTask } from '@/lib/jobs'
import { jobKindForType, removeKindDir } from '@/lib/tmpstore'

export const dynamic = 'force-dynamic'

/**
 * PATCH /api/users/<id> - change an account's role (administrators only).
 * Guarded: the last administrator can never be demoted.
 */
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response
  const { id } = await ctx.params
  let body: { role?: string }
  try {
    body = await readJsonBody(req)
  } catch {
    return errJson('Invalid request body.')
  }
  if (body.role !== 'ADMIN' && body.role !== 'USER') return errJson('Role must be ADMIN or USER.')

  const target = await db.user.findUnique({ where: { id } })
  if (!target) return errJson('User not found.', 404)
  if (auth.user.id === target.id && body.role !== 'ADMIN') {
    return errJson('You cannot demote your own administrator account. Promote another administrator first.')
  }
  if (target.role === 'ADMIN' && body.role === 'USER' && !(await canRemoveAdmin(target))) {
    return errJson('This is the last administrator - promote another administrator before demoting this one.', 409)
  }
  await db.user.update({ where: { id }, data: { role: body.role } })
  return Response.json({ ok: true })
}

/**
 * DELETE /api/users/<id> - remove an account (administrators only).
 * Deletes the account, its sessions, and its jobs/artifacts. Guarded:
 * no self-delete, and the last administrator can never be deleted.
 */
export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response
  const { id } = await ctx.params

  const target = await db.user.findUnique({ where: { id } })
  if (!target) return errJson('User not found.', 404)
  const self = selfCheck(auth.user, target)
  if (self) return errJson(self, 400)
  if (!(await canRemoveAdmin(target))) {
    return errJson('This is the last administrator - promote another administrator before deleting this one.', 409)
  }

  // stop running tasks and remove this user's artifacts from disk
  const jobs = await db.job.findMany({ where: { userId: id }, select: { id: true, type: true } })
  for (const job of jobs) {
    cancelTask(job.id)
    removeKindDir(jobKindForType(job.type), job.id)
  }
  await revokeUserSessions(id)
  revokeProxyTokens(id)
  // jobs + sessions rows cascade-delete with the user
  await db.user.delete({ where: { id } })
  return Response.json({ ok: true, removedJobs: jobs.length })
}
