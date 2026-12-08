/**
 * GET /api/deploy/agent-prompt?target=server|cloudflare - generates the
 * copy-paste-ready prompt for an AI coding agent with terminal/filesystem
 * access to this machine, adapted to the ACTUAL deployment (real versions,
 * port, feature status). Admin-only; the prompt contains no secrets.
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin, errJson } from '@/lib/api.ts'
import { config } from '@/lib/config'
import { buildServerDeployPrompt, buildCloudflareDeployPrompt, maskDatabaseUrl } from '@/lib/agent-prompt.ts'
import { ytdlpCapabilities } from '@/lib/ytdlp'
import { inspectorCapabilities } from '@/lib/inspector'
import { spotifyCredentialsConfigured } from '@/lib/spotify'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response

  const target = req.nextUrl.searchParams.get('target') ?? 'server'
  if (target !== 'server' && target !== 'cloudflare') {
    return errJson('target must be "server" or "cloudflare".', 400)
  }

  const [video, inspector] = await Promise.all([ytdlpCapabilities(), inspectorCapabilities()])
  const prompt =
    target === 'cloudflare'
      ? buildCloudflareDeployPrompt({
          version: config.version,
          nodeVersion: process.versions.node,
          port: Number(process.env.PORT ?? 3000),
          dataDir: config.dataDir,
          databaseUrl: maskDatabaseUrl(process.env.DATABASE_URL || 'file:db/custom.db'),
          features: {
            video: video.available,
            inspector: inspector.available,
            ffmpeg: video.ffmpegAvailable,
            spotifyCredentials: spotifyCredentialsConfigured(),
          },
        })
      : buildServerDeployPrompt({
          version: config.version,
          nodeVersion: process.versions.node,
          port: Number(process.env.PORT ?? 3000),
          dataDir: config.dataDir,
          databaseUrl: maskDatabaseUrl(process.env.DATABASE_URL || 'file:db/custom.db'),
          features: {
            video: video.available,
            inspector: inspector.available,
            ffmpeg: video.ffmpegAvailable,
            spotifyCredentials: spotifyCredentialsConfigured(),
          },
        })

  return NextResponse.json({ ok: true, target, prompt })
}
