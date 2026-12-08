import { NextRequest, NextResponse } from 'next/server'
import { errJson, jobScope, readJsonBody, requireAuth } from '@/lib/api'
import { config } from '@/lib/config'
import { createJob, registerTask, unregisterTask } from '@/lib/jobs'
import { ensureKindDir, startSweeper, toJobDTO } from '@/lib/tmpstore'
import { guardedFetch } from '@/lib/fetcher'
import { createZipBuilder } from '@/lib/zip'
import { fetchPreview } from '@/lib/spotify'
import { soundcloudStreamUrl } from '@/lib/soundcloud'
import { db } from '@/lib/db'
import path from 'node:path'
import { statSync } from 'node:fs'

export const dynamic = 'force-dynamic'
export const maxDuration = 600

type ExportTrack = {
  provider: 'spotify' | 'soundcloud'
  id: string
  title: string
  artist: string
  durationMs?: number
  previewUrl?: string | null
  includeAudio: boolean
}

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  startSweeper()
  const jobs = await db.job.findMany({
    where: { type: 'music-export', ...jobScope(auth.user) },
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
  let body: { playlistName?: string; tracks?: ExportTrack[]; metadataOnly?: boolean }
  try {
    body = await readJsonBody(req)
  } catch {
    return errJson('Invalid request body.')
  }
  const tracks = (body.tracks ?? []).filter((t) => t && t.id && t.title)
  if (tracks.length === 0) return errJson('Select at least one track.')
  if (tracks.length > 100) return errJson('Up to 100 tracks per export.')

  const playlistName = String(body.playlistName ?? 'playlist').slice(0, 120)
  const job = await createJob('music-export', { playlistName, trackCount: tracks.length, metadataOnly: !!body.metadataOnly }, { label: playlistName, status: 'running', userId: auth.user.id })
  const dir = ensureKindDir('music', job.id)
  const controller = new AbortController()
  registerTask(job.id, { controller, cancel: () => controller.abort() })

  ;(async () => {
    try {
      const zb = createZipBuilder()
      const manifest: any[] = []
      let audioCount = 0
      let skipped = 0
      let index = 0

      for (const track of tracks) {
        if (controller.signal.aborted) throw new Error('Canceled.')
        index++
        const progressBase = Math.floor(((index - 1) / tracks.length) * 100)
        await db.job.update({
          where: { id: job.id },
          data: { progress: progressBase, stage: `track ${index}/${tracks.length}` },
        }).catch(() => {})

        const safeName = `${String(index).padStart(2, '0')} ${track.artist} - ${track.title}`
          .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
          .slice(0, 180)

        let audioInfo: { path: string; bytes: number; source: string } | null = null
        let note: string | null = null

        if (track.provider === 'spotify') {
          if (track.includeAudio && track.previewUrl) {
            try {
              const buf = await fetchPreview(track.previewUrl)
              const p = `${safeName} (30s preview).mp3`
              zb.addBuffer(buf, p)
              audioInfo = { path: p, bytes: buf.length, source: '30-second public preview MP3' }
              audioCount++
            } catch (err: any) {
              note = `Preview download failed: ${err?.message ?? 'error'}`
              skipped++
            }
          } else {
            note = 'Full audio is DRM-protected on Spotify; only the 30s public preview can be exported.'
            skipped++
          }
        } else if (track.provider === 'soundcloud') {
          if (track.includeAudio) {
            try {
              const streamUrl = await soundcloudStreamUrl(Number(track.id))
              if (!streamUrl) {
                note = 'No progressive MP3 stream exposed for this track (HLS-only or restricted).'
                skipped++
              } else {
                const res = await guardedFetch(streamUrl, { timeoutMs: 120_000 })
                if (!res.response.ok) throw new Error(`HTTP ${res.response.status}`)
                const buf = Buffer.from(await res.response.arrayBuffer())
                if (buf.length > 64 * 1024 * 1024) throw new Error('Stream too large (>64 MB)')
                const p = `${safeName}.mp3`
                zb.addBuffer(buf, p)
                audioInfo = { path: p, bytes: buf.length, source: 'public progressive stream capture' }
                audioCount++
              }
            } catch (err: any) {
              note = `Stream download failed: ${err?.message ?? 'error'}`
              skipped++
            }
          } else {
            note = 'Metadata only (audio not selected).'
          }
        }

        manifest.push({
          provider: track.provider,
          id: track.id,
          title: track.title,
          artist: track.artist,
          durationMs: track.durationMs ?? null,
          audio: audioInfo,
          note,
        })
      }

      // metadata.json
      zb.addBuffer(JSON.stringify({ playlistName, exportedAt: new Date().toISOString(), tracks: manifest }, null, 2), 'metadata.json')
      // extended M3U playlist
      const m3u = [
        '#EXTM3U',
        ...manifest
          .filter((m) => m.audio)
          .map((m) => {
            const secs = Math.round((m.durationMs ?? 30000) / 1000)
            return `#EXTINF:${secs},${m.artist} - ${m.title}\n${m.audio!.path}`
          }),
      ].join('\n')
      zb.addBuffer(m3u + '\n', 'playlist.m3u')
      zb.addBuffer(
        [
          `Music export from Utility Panel - ${new Date().toISOString()}`,
          `Playlist: ${playlistName}`,
          '',
          'NOTES:',
          '- Spotify: full tracks are DRM-protected and cannot be exported.',
          '  Exported audio (when selected) is the public 30-second preview sample.',
          '- SoundCloud: exported audio is a capture of the public progressive stream',
          '  the web player serves (what the platform itself exposes).',
          '- Respect copyright and platform terms of service.',
        ].join('\n'),
        'README.txt',
      )

      await db.job.update({ where: { id: job.id }, data: { progress: 95, stage: 'packing ZIP' } }).catch(() => {})
      const zipPath = path.join(dir, 'music-export.zip')
      await zb.finalize(zipPath)
      const size = statSync(zipPath).size
      await db.job.update({
        where: { id: job.id },
        data: {
          status: 'ready',
          progress: 100,
          stage: 'ready',
          fileName: 'music-export.zip',
          filePath: zipPath,
          sizeBytes: BigInt(size),
          totalBytes: BigInt(size),
          expiresAt: new Date(Date.now() + config.musicTtlMinutes * 60_000),
          result: JSON.stringify({
            tracksTotal: tracks.length,
            audioExported: audioCount,
            metadataOnly: skipped,
            playlistName,
          }),
        },
      })
    } catch (err: any) {
      await db.job
        .update({ where: { id: job.id }, data: { status: 'error', error: String(err?.message ?? err).slice(0, 800) } })
        .catch(() => {})
      const { rm } = await import('node:fs/promises')
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    } finally {
      unregisterTask(job.id)
    }
  })()

  return NextResponse.json({ job: toJobDTO((await db.job.findUnique({ where: { id: job.id } }))!) })
}

