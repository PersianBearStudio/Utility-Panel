import { NextRequest, NextResponse } from 'next/server'
import { errJson, jobScope, readJsonBody, requireAuth } from '@/lib/api'
import { config } from '@/lib/config'
import { assertPublicHttpUrl, SsrfError } from '@/lib/ssrf'
import { createJob, registerTask, unregisterTask } from '@/lib/jobs'
import { ensureKindDir, startSweeper, toJobDTO } from '@/lib/tmpstore'
import { runArchive } from '@/lib/archiver'
import { statSync } from 'node:fs'
import path from 'node:path'
import { db } from '@/lib/db'

export const dynamic = 'force-dynamic'
export const maxDuration = 600

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  startSweeper()
  const jobs = await db.job.findMany({
    where: { type: 'archive', ...jobScope(auth.user) },
    orderBy: { createdAt: 'desc' },
    take: 30,
    include: { user: { select: { username: true } } },
  })
  return NextResponse.json({ jobs: jobs.map(toJobDTO) })
}

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  startSweeper()
  let body: { url?: string; maxPages?: number; respectRobots?: boolean }
  try {
    body = await readJsonBody(req)
  } catch {
    return errJson('Invalid request body.')
  }
  const rawUrl = String(body.url ?? '').trim()
  if (!rawUrl) return errJson('Provide a website URL.')
  let url: URL
  try {
    url = assertPublicHttpUrl(rawUrl)
  } catch (err: any) {
    return errJson(err instanceof SsrfError ? err.message : `Invalid URL: ${err?.message ?? ''}`, 400)
  }
  const maxPages = Math.min(Math.max(Number(body.maxPages) || config.archiveDefaultPages, 1), config.archiveMaxPages)
  const respectRobots = body.respectRobots ?? config.archiveRespectRobots

  const job = await createJob('archive', { url: url.toString(), maxPages, respectRobots }, { url: url.toString(), status: 'running', userId: auth.user.id })
  const dir = ensureKindDir('archives', job.id)
  const controller = new AbortController()
  registerTask(job.id, { controller, cancel: () => controller.abort(new Error('canceled')) })

  ;(async () => {
    try {
      let canceled = false
      controller.signal.addEventListener('abort', () => {
        canceled = true
      })
      const handle = await runArchive(
        job.id,
        { url: url.toString(), maxPages, respectRobots },
        dir,
        async (patch) => {
          await db.job
            .update({
              where: { id: job.id },
              data: {
                ...(patch.progress !== undefined ? { progress: patch.progress } : {}),
                ...(patch.stage ? { stage: patch.stage } : {}),
              },
            })
            .catch(() => {})
        },
        () => canceled || controller.signal.aborted,
      )
      const size = statSync(handle.zipPath).size
      await db.job.update({
        where: { id: job.id },
        data: {
          status: 'ready',
          progress: 100,
          stage: 'ready',
          label: handle.report.pages.find((p) => p.title)?.title || url.hostname,
          fileName: 'site.zip',
          filePath: handle.zipPath,
          sizeBytes: BigInt(size),
          totalBytes: BigInt(size),
          expiresAt: new Date(Date.now() + config.archiveTtlMinutes * 60_000),
          result: JSON.stringify({
            report: {
              ...handle.report,
              // report can be large; keep zip entry as the detailed source
              externalRefs: handle.report.externalRefs.slice(0, 100),
              pages: handle.report.pages.slice(0, 100),
              assets: handle.report.assets.slice(0, 300),
            },
            zipBytes: size,
          }),
        },
      })
    } catch (err: any) {
      await db.job
        .update({
          where: { id: job.id },
          data: { status: 'error', error: String(err?.message ?? err).slice(0, 1000), stage: 'failed' },
        })
        .catch(() => {})
      const { rm } = await import('node:fs/promises')
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    } finally {
      unregisterTask(job.id)
    }
  })()

  return NextResponse.json({ job: toJobDTO((await db.job.findUnique({ where: { id: job.id } }))!) })
}
