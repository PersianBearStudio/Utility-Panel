import { NextRequest, NextResponse } from 'next/server'
import { canAccessJob, errJson, jobScope, readJsonBody, requireAuth } from '@/lib/api'
import { config } from '@/lib/config'
import { assertPublicHttpUrl, assertPublicHost } from '@/lib/ssrf'
import { createJob, registerTask, unregisterTask } from '@/lib/jobs'
import { ensureKindDir, startSweeper, toJobDTO } from '@/lib/tmpstore'
import { ytdlpCapabilities, ytdlpDownload, ytdlpProbe } from '@/lib/ytdlp'
import { db } from '@/lib/db'

export const dynamic = 'force-dynamic'
export const maxDuration = 900

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  startSweeper()
  const jobs = await db.job.findMany({
    where: { type: { in: ['video-probe', 'video-download'] }, ...jobScope(auth.user) },
    orderBy: { createdAt: 'desc' },
    take: 30,
    include: { user: { select: { username: true } } },
  })
  return NextResponse.json({ jobs: jobs.map(toJobDTO) })
}

/**
 * POST { url }             -> probe only (metadata + formats)
 * POST { probeId, format }  -> download that format from the probed job
 * POST { url, format }     -> probe then immediately download
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  const user = auth.user // narrowed const: usable inside the nested helpers below
  startSweeper()
  const caps = await ytdlpCapabilities()
  if (!caps.available) {
    return errJson(
      `Video downloading is unavailable: ${caps.error ?? 'yt-dlp is not installed.'} Install it on the server (pip install yt-dlp) or set YTDLP_PATH.`,
      503,
    )
  }

  let body: { url?: string; probeId?: string; format?: string }
  try {
    body = await readJsonBody(req)
  } catch {
    return errJson('Invalid request body.')
  }

  // download from an existing probe?
  if (body.probeId && body.format) {
    const probeJob = await db.job.findUnique({ where: { id: body.probeId } })
    if (
      !probeJob ||
      probeJob.type !== 'video-probe' ||
      probeJob.status !== 'ready' ||
      !canAccessJob(auth.user, probeJob)
    ) {
      return errJson('Probe job not found (it may have expired). Probe the URL again.', 404)
    }
    const meta = JSON.parse(probeJob.result || '{}') as { metadata?: any }
    const sourceUrl = probeJob.url!
    return startDownload(sourceUrl, body.format, meta.metadata)
  }

  const rawUrl = String(body.url ?? '').trim()
  if (!rawUrl) return errJson('Provide a video page URL.')
  try {
    // SSRF guard, both layers: hostname literal + DNS resolution (no private
    // hosts). yt-dlp resolves and follows redirects itself, so redirect hops
    // cannot be re-validated - documented residual, see docs/SECURITY.md.
    const u = assertPublicHttpUrl(rawUrl)
    await assertPublicHost(u.hostname)
  } catch (err: any) {
    return errJson(err.message)
  }
  if (body.format) return startDownload(rawUrl, body.format)

  // probe only
  const job = await createJob('video-probe', { url: rawUrl }, { url: rawUrl, status: 'running', userId: auth.user.id })
  ;(async () => {
    try {
      const metadata = await ytdlpProbe(rawUrl)
      await db.job.update({
        where: { id: job.id },
        data: {
          status: 'ready',
          progress: 100,
          stage: 'formats ready',
          label: metadata.title,
          result: JSON.stringify({ metadata }),
        },
      })
    } catch (err: any) {
      await db.job
        .update({ where: { id: job.id }, data: { status: 'error', error: String(err?.message ?? err).slice(0, 800) } })
        .catch(() => {})
    } finally {
      unregisterTask(job.id)
    }
  })()
  return NextResponse.json({ job: toJobDTO((await db.job.findUnique({ where: { id: job.id } }))!) })

  async function startDownload(sourceUrl: string, formatId: string, knownMeta?: any): Promise<NextResponse> {
    const job = await createJob('video-download', { url: sourceUrl, format: formatId }, { url: sourceUrl, status: 'running', label: knownMeta?.title ?? null, userId: user.id })
    const dir = ensureKindDir('videos', job.id)
    const controller = new AbortController()
    registerTask(job.id, { controller, cancel: () => controller.abort() })
    ;(async () => {
      try {
        await db.job.update({ where: { id: job.id }, data: { stage: 'starting yt-dlp' } })
        const handle = await ytdlpDownload(sourceUrl, formatId, dir, {
          timeoutMs: 15 * 60_000,
          maxBytes: config.videoMaxBytes,
          isCanceled: () => controller.signal.aborted,
          onProgress: (pct, recv, total, stage) => {
            db.job
              .update({
                where: { id: job.id },
                data: {
                  progress: pct,
                  stage,
                  sizeBytes: BigInt(recv),
                  ...(total ? { totalBytes: BigInt(total) } : {}),
                },
              })
              .catch(() => {})
          },
        })
        await db.job.update({
          where: { id: job.id },
          data: {
            status: 'ready',
            progress: 100,
            stage: 'ready',
            fileName: handle.fileName,
            filePath: handle.filePath,
            sizeBytes: BigInt(handle.sizeBytes),
            totalBytes: BigInt(handle.sizeBytes),
            expiresAt: new Date(Date.now() + config.videoTtlMinutes * 60_000),
          },
        })
      } catch (err: any) {
        await db.job
          .update({
            where: { id: job.id },
            data: { status: 'error', error: String(err?.message ?? err).slice(0, 800) },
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
}
