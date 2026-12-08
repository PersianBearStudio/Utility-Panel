import { NextRequest, NextResponse } from 'next/server'
import { canAccessJob, errJson, jobScope, readJsonBody, requireAuth } from '@/lib/api'
import { config } from '@/lib/config'
import { assertPublicHttpUrl, SsrfError } from '@/lib/ssrf'
import { guardedFetch, readBodyWithLimit, fileNameFromResponse } from '@/lib/fetcher'
import { createJob, registerTask, unregisterTask } from '@/lib/jobs'
import { ensureKindDir, startSweeper, toJobDTO } from '@/lib/tmpstore'
import { createWriteStream } from 'node:fs'
import { unlink } from 'node:fs/promises'
import path from 'node:path'
import { db } from '@/lib/db'
import { formatBytes } from '@/lib/fetcher'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  startSweeper()
  const jobs = await db.job.findMany({
    where: { type: 'download', ...jobScope(auth.user) },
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
  let body: { url?: string }
  try {
    body = await readJsonBody(req)
  } catch {
    return errJson('Invalid request body.')
  }
  const rawUrl = String(body.url ?? '').trim()
  if (!rawUrl) return errJson('Provide a file URL.')
  let url: URL
  try {
    url = assertPublicHttpUrl(rawUrl)
  } catch (err: any) {
    return errJson(err instanceof SsrfError ? err.message : `Invalid URL: ${err?.message ?? ''}`, 400)
  }

  const job = await createJob('download', { url: url.toString() }, { url: url.toString(), status: 'running', userId: auth.user.id })
  const dir = ensureKindDir('downloads', job.id)
  const controller = new AbortController()
  registerTask(job.id, {
    controller,
    cancel: () => {
      controller.abort(new Error('canceled'))
    },
  })

  // background transfer
  ;(async () => {
    try {
      const { response, finalUrl } = await guardedFetch(url.toString(), {
        signal: controller.signal,
        timeoutMs: config.fetchTimeoutMs * 5,
      })
      if (!response.ok && response.status >= 400) {
        throw new Error(`Source responded with HTTP ${response.status}.`)
      }
      const fileName = fileNameFromResponse(response, finalUrl)
      const tmpPath = path.join(dir, 'part-' + fileName)
      const stream = createWriteStream(tmpPath)
      const write = (chunk: Uint8Array) =>
        new Promise<void>((resolve, reject) => {
          stream.write(chunk, (e) => (e ? reject(e) : resolve()))
        })
      await db.job.update({
        where: { id: job.id },
        data: { stage: 'downloading', label: fileName },
      })
      const received = await readBodyWithLimit(response, write, {
        maxBytes: config.maxDownloadBytes,
        signal: controller.signal,
        onProgress: (recv, total) => {
          db.job
            .update({
              where: { id: job.id },
              data: {
                progress: total ? Math.min(99, Math.floor((recv / total) * 100)) : 0,
                sizeBytes: BigInt(recv),
                totalBytes: total === null ? null : BigInt(total),
                stage: total ? `downloading ${Math.floor((recv / total) * 100)}%` : `downloading ${formatBytes(recv)}`,
              },
            })
            .catch(() => {})
        },
      })
      await new Promise<void>((resolve, reject) => stream.end((e) => (e ? reject(e) : resolve())))
      const finalPath = path.join(dir, fileName)
      await unlink(finalPath).catch(() => {})
      const { rename } = await import('node:fs/promises')
      await rename(tmpPath, finalPath)
      await db.job.update({
        where: { id: job.id },
        data: {
          status: 'ready',
          progress: 100,
          stage: 'ready',
          fileName,
          filePath: finalPath,
          sizeBytes: BigInt(received),
          totalBytes: BigInt(received),
          expiresAt: new Date(Date.now() + config.downloadTtlMinutes * 60_000),
          result: JSON.stringify({
            finalUrl,
            contentType: response.headers.get('content-type'),
          }),
        },
      })
    } catch (err: any) {
      await db.job
        .update({
          where: { id: job.id },
          data: {
            status: 'error',
            error: String(err?.message ?? err).slice(0, 1000),
            stage: 'failed',
          },
        })
        .catch(() => {})
      // remove partial file
      const { rm } = await import('node:fs/promises')
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    } finally {
      unregisterTask(job.id)
    }
  })()

  return NextResponse.json({ job: toJobDTO((await db.job.findUnique({ where: { id: job.id } }))!) })
}
