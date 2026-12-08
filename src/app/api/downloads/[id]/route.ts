import { NextRequest, NextResponse } from 'next/server'
import { canAccessJob, errJson, requireAuth } from '@/lib/api'
import { cancelTask } from '@/lib/jobs'
import { removeKindDir, startSweeper, toJobDTO } from '@/lib/tmpstore'
import { db } from '@/lib/db'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  const { id } = await ctx.params
  const job = await db.job.findUnique({ where: { id } })
  if (!job || job.type !== 'download' || !canAccessJob(auth.user, job)) return errJson('Download job not found.', 404)
  return NextResponse.json({ job: toJobDTO(job) })
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  const { id } = await ctx.params
  const job = await db.job.findUnique({ where: { id } })
  if (!job || job.type !== 'download' || !canAccessJob(auth.user, job)) return errJson('Download job not found.', 404)
  cancelTask(id)
  removeKindDir('downloads', id)
  await db.job.update({ where: { id }, data: { status: 'canceled', filePath: null, fileName: null, stage: 'canceled by user' } })
  return NextResponse.json({ ok: true })
}
