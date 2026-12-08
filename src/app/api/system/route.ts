import { NextRequest, NextResponse } from 'next/server'
import { config } from '@/lib/config'
import { requireAuth } from '@/lib/api'
import { runSweepOnce, sweeperInfo, tmpUsageBytes, startSweeper } from '@/lib/tmpstore'
import { formatBytes } from '@/lib/fetcher'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  startSweeper()
  const usage = tmpUsageBytes()
  return NextResponse.json({
    usageBytes: usage,
    usageHuman: formatBytes(usage),
    limits: {
      maxDownloadBytes: config.maxDownloadBytes,
      downloadTtlMinutes: config.downloadTtlMinutes,
      archiveTtlMinutes: config.archiveTtlMinutes,
      videoTtlMinutes: config.videoTtlMinutes,
      musicTtlMinutes: config.musicTtlMinutes,
      inspectorTtlMinutes: config.inspectorTtlMinutes,
      jobHistoryHours: config.jobHistoryHours,
    },
    sweeper: sweeperInfo(),
  })
}

/** Manual "clean up now" button. */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  const deleted = await runSweepOnce()
  return NextResponse.json({ ok: true, deletedArtifacts: deleted })
}
