import { NextRequest, NextResponse } from 'next/server'
import { config } from '@/lib/config'
import { ytdlpCapabilities } from '@/lib/ytdlp'
import { inspectorCapabilities } from '@/lib/inspector'
import { spotifyCredentialsConfigured } from '@/lib/spotify'
import { sweeperInfo, tmpUsageBytes } from '@/lib/tmpstore'

export const dynamic = 'force-dynamic'

/**
 * This endpoint is intentionally public (deploy wizards + smoke tests probe
 * it before an account exists), so it must never echo raw tool errors - those
 * can embed server-side binary paths. Replace them with a fixed hint.
 */
const GENERIC_TOOL_ERROR = 'Not installed or not runnable on this server. See docs/DEPLOY-SERVER.md.'

export async function GET(_req: NextRequest) {
  const video = await ytdlpCapabilities()
  const inspector = await inspectorCapabilities()
  return NextResponse.json({
    edition: 'full',
    version: config.version,
    features: {
      downloader: {
        enabled: true,
        maxBytes: config.maxDownloadBytes,
        ttlMinutes: config.downloadTtlMinutes,
      },
      proxy: { enabled: true },
      archiver: {
        enabled: true,
        maxPages: config.archiveMaxPages,
        defaultPages: config.archiveDefaultPages,
        respectRobots: config.archiveRespectRobots,
      },
      video: {
        enabled: video.available,
        version: video.version,
        ffmpeg: video.ffmpegAvailable,
        error: video.available ? null : GENERIC_TOOL_ERROR,
        note: 'yt-dlp frontend. Platform reachability depends on the host IP reputation.',
      },
      music: {
        enabled: true,
        spotifyCredentials: spotifyCredentialsConfigured(),
        note: 'Metadata + public previews (Spotify) / public streams (SoundCloud). No DRM circumvention.',
      },
      inspector: {
        enabled: inspector.available,
        error: inspector.available ? null : GENERIC_TOOL_ERROR,
        hint: inspector.available ? null : 'Install Chromium/Playwright (docs/DEPLOY-SERVER.md).',
        ttlMinutes: config.inspectorTtlMinutes,
      },
    },
    storage: { bytes: tmpUsageBytes(), sweeper: sweeperInfo() },
  })
}
