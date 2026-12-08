/**
 * GET /api/deploy/server - live self-hosted deployment diagnostics
 * (admin-only). Everything the "Server" tab of the Deployment Center and an
 * on-server agent needs to judge an install or update: runtime, disk, db,
 * optional binaries - and NOTHING secret (no env values beyond paths).
 */
import { NextRequest, NextResponse } from 'next/server'
import { existsSync, statSync, statfsSync } from 'node:fs'
import { resolve, isAbsolute } from 'node:path'
import { readFile } from 'node:fs/promises'
import { requireAdmin } from '@/lib/api.ts'
import { config } from '@/lib/config'
import { ytdlpCapabilities } from '@/lib/ytdlp'
import { inspectorCapabilities } from '@/lib/inspector'

export const dynamic = 'force-dynamic'

function diskFree(path: string): number | null {
  try {
    return statfsSync(path).bavail * statfsSync(path).bsize
  } catch {
    return null
  }
}

function fileSize(path: string): number | null {
  try {
    return statSync(path).size
  } catch {
    return null
  }
}

/**
 * SQLite file behind a file: URL (relative to cwd). The `configured` value is
 * credential-masked before it is returned (a non-SQLite DATABASE_URL never
 * echoes its password back to the browser).
 */
function databaseFile(): { configured: string; path: string; exists: boolean; sizeBytes: number | null } {
  const raw = process.env.DATABASE_URL || 'file:db/custom.db'
  const file = raw.startsWith('file:') ? raw.slice(5) : raw
  const abs = isAbsolute(file) ? file : resolve(process.cwd(), file)
  let masked = raw
  try {
    if (raw.includes('://')) {
      const u = new URL(raw)
      if (u.username || u.password) {
        u.username = '***'
        u.password = ''
        masked = u.toString().replace('%2A%2A%2A', '***')
      }
    }
  } catch {
    /* plain path */
  }
  return { configured: masked, path: abs, exists: existsSync(abs), sizeBytes: fileSize(abs) }
}

async function initSystem(): Promise<{ init: string | null; underSystemd: boolean }> {
  let init: string | null = null
  try {
    init = (await readFile('/proc/1/comm', 'utf8')).trim() || null
  } catch {
    /* non-Linux or restricted */
  }
  return { init, underSystemd: !!process.env.INVOCATION_ID || !!process.env.JOURNAL_STREAM }
}

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response

  const dataDir = resolve(process.cwd(), config.dataDir)
  const [video, inspector, sys] = await Promise.all([
    ytdlpCapabilities(),
    inspectorCapabilities(),
    initSystem(),
  ])

  return NextResponse.json({
    ok: true,
    diagnostics: {
      edition: config.edition,
      version: config.version,
      runtime: {
        nodeVersion: process.versions.node,
        platform: process.platform,
        arch: process.arch,
        uptimeSeconds: Math.round(process.uptime()),
        pid: process.pid,
        port: Number(process.env.PORT ?? 3000),
        initSystem: sys.init,
        runningUnderSystemd: sys.underSystemd,
      },
      storage: {
        dataDir,
        dataDirExists: existsSync(dataDir),
        dataDirFreeBytes: diskFree(dataDir),
      },
      database: databaseFile(),
      binaries: {
        ytdlp: { available: video.available, version: video.version ?? null, note: video.error ?? null },
        ffmpeg: { available: video.ffmpegAvailable },
        chromium: { available: inspector.available, note: inspector.error ?? null },
      },
    },
  })
}
