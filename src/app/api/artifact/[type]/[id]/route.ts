import { NextRequest, NextResponse } from 'next/server'
import { canAccessJob, errJson, requireAuth } from '@/lib/api'
import { db } from '@/lib/db'
import { createReadStream, statSync, existsSync } from 'node:fs'
import { Readable } from 'node:stream'
import path from 'node:path'

export const dynamic = 'force-dynamic'

const TYPE_TO_JOB: Record<string, string[]> = {
  download: ['download'],
  archive: ['archive'],
  video: ['video-download'],
  music: ['music-export'],
}

/** GET /api/artifact/{type}/{id} -> streams the finished artifact (owner or admin only). */
export async function GET(req: NextRequest, ctx: { params: Promise<{ type: string; id: string }> }) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  const { type, id } = await ctx.params
  const jobTypes = TYPE_TO_JOB[type]
  if (!jobTypes) return errJson('Unknown artifact type.', 400)

  const job = await db.job.findUnique({ where: { id } })
  if (!job || !jobTypes.includes(job.type) || !canAccessJob(auth.user, job)) return errJson('Job not found.', 404)
  if (job.status === 'expired') return errJson('This artifact expired and its file was deleted.', 410)
  if (job.status !== 'ready' || !job.filePath || !job.fileName) {
    return errJson('Artifact is not ready yet.', 409)
  }
  const safeDir = path.dirname(job.filePath)
  const safePath = path.join(safeDir, path.basename(job.filePath))
  if (!existsSync(safePath)) return errJson('Artifact file is missing (already cleaned up?).', 410)

  const size = statSync(safePath).size
  const stream = Readable.toWeb(createReadStream(safePath)) as ReadableStream<Uint8Array>
  const ext = path.extname(job.fileName).toLowerCase()
  const mimeMap: Record<string, string> = {
    '.zip': 'application/zip',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.mkv': 'video/x-matroska',
  }
  const downloadName = job.fileName.replace(/["\r\n]/g, '')
  return new NextResponse(stream, {
    headers: {
      'content-type': mimeMap[ext] ?? 'application/octet-stream',
      'content-length': String(size),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      'cache-control': 'no-store',
    },
  })
}
