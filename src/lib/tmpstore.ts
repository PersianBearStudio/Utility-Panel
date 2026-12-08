/**
 * Temporary storage management. All artifacts (fetched files, archives, videos,
 * music exports) live under DATA_DIR/<kind>/<jobId>/ and are deleted
 * automatically once their TTL expires. The sweeper also purges orphaned
 * directories from crashed runs and old job records from the database.
 */
import { mkdirSync, existsSync, statSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { config } from './config.ts'
import { db } from './db.ts'
import type { Job } from '@prisma/client'

export const JOB_KINDS = ['downloads', 'archives', 'videos', 'music'] as const
export type JobKind = (typeof JOB_KINDS)[number]

export function kindDir(kind: JobKind, id: string): string {
  if (!/^[a-z0-9]{5,40}$/i.test(id)) throw new Error('Invalid job id')
  return path.join(config.dataDir, kind, id)
}

export function ensureKindDir(kind: JobKind, id: string): string {
  const dir = kindDir(kind, id)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function removeKindDir(kind: JobKind, id: string): void {
  const dir = kindDir(kind, id)
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
}

/** Total bytes currently used by temporary storage (for the UI badge). */
export function tmpUsageBytes(): number {
  let total = 0
  const walk = (dir: string) => {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(p)
        else if (entry.isFile()) total += statSync(p).size
      }
    } catch {
      /* ignore unreadable dirs */
    }
  }
  for (const kind of JOB_KINDS) walk(path.join(config.dataDir, kind))
  return total
}

// ---- TTL sweeper --------------------------------------------------------------
type SweeperState = { timer?: NodeJS.Timeout; lastRun: number; lastDeleted: number; running: boolean }

const g = globalThis as unknown as { __panelSweeper?: SweeperState }
const state: SweeperState = (g.__panelSweeper ??= { lastRun: 0, lastDeleted: 0, running: false })

export function sweeperInfo(): { lastRun: number; lastDeleted: number } {
  return { lastRun: state.lastRun, lastDeleted: state.lastDeleted }
}

export async function runSweepOnce(): Promise<number> {
  state.running = true
  let deleted = 0
  try {
    const now = new Date()
    // 0. purge expired auth sessions (lazy rows that were never read again)
    await db.session.deleteMany({ where: { expiresAt: { lt: now } } }).catch(() => {})
    // 1. expire finished/running jobs whose TTL passed
    const expired = await db.job.findMany({
      where: { expiresAt: { lt: now }, status: { in: ['ready', 'running', 'pending', 'error', 'canceled'] } },
      select: { id: true, type: true },
    })
    for (const job of expired) {
      const kind = jobKindForType(job.type)
      removeKindDir(kind, job.id)
      await db.job.update({ where: { id: job.id }, data: { status: 'expired', filePath: null } })
      deleted++
    }
    // 2. purge ancient job records entirely (history retention)
    const cutoff = new Date(Date.now() - config.jobHistoryHours * 3600_000)
    const ancient = await db.job.findMany({ where: { createdAt: { lt: cutoff } }, select: { id: true, type: true } })
    for (const job of ancient) {
      removeKindDir(jobKindForType(job.type), job.id)
      await db.job.delete({ where: { id: job.id } })
      deleted++
    }
    // 3. remove orphan directories (no matching job row)
    for (const kind of JOB_KINDS) {
      const dir = path.join(config.dataDir, kind)
      if (!existsSync(dir)) continue
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[a-z0-9]{5,40}$/i.test(entry.name)) continue
        const job = await db.job.findFirst({ where: { id: entry.name, type: startsWithKind(kind) }, select: { id: true } })
        if (!job) {
          removeKindDir(kind, entry.name)
          deleted++
        }
      }
    }
  } finally {
    state.lastRun = Date.now()
    state.lastDeleted = deleted
    state.running = false
  }
  return deleted
}

export function jobKindForType(type: string): JobKind {
  if (type.startsWith('video')) return 'videos'
  switch (type) {
    case 'download':
      return 'downloads'
    case 'archive':
      return 'archives'
    case 'music-export':
      return 'music'
    default:
      return 'downloads'
  }
}

function startsWithKind(kind: JobKind): string {
  // job.type values grouped by directory kind
  switch (kind) {
    case 'downloads':
      return 'download'
    case 'archives':
      return 'archive'
    case 'videos':
      return 'video'
    case 'music':
      return 'music'
  }
}

export function startSweeper(): void {
  if (state.timer) return
  state.timer = setInterval(
    () => {
      if (state.running) return
      runSweepOnce().catch((err) => console.error('[sweeper] sweep failed:', err?.message))
    },
    60_000,
  )
  state.timer.unref?.()
  // initial sweep shortly after boot (cleans crash leftovers)
  setTimeout(() => {
    runSweepOnce().catch(() => {})
  }, 3000).unref?.()
}

// ---- DTO -----------------------------------------------------------------
export type JobDTO = {
  id: string
  type: string
  status: string
  progress: number
  stage: string | null
  url: string | null
  label: string | null
  fileName: string | null
  sizeBytes: number
  totalBytes: number | null
  error: string | null
  payload: Record<string, unknown>
  result: Record<string, unknown>
  createdAt: string
  updatedAt: string
  expiresAt: string | null
  /** owning account username (only present in listings that include it) */
  owner: string | null
}

export function toJobDTO(job: Job & { user?: { username: string } | null }): JobDTO {
  let payload: Record<string, unknown> = {}
  let result: Record<string, unknown> = {}
  try {
    payload = JSON.parse(job.payload || '{}')
  } catch {}
  try {
    result = JSON.parse(job.result || '{}')
  } catch {}
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    progress: job.progress,
    stage: job.stage,
    url: job.url,
    label: job.label,
    fileName: job.fileName,
    sizeBytes: Number(job.sizeBytes ?? 0n),
    totalBytes: job.totalBytes === null ? null : Number(job.totalBytes),
    error: job.error,
    payload,
    result,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    expiresAt: job.expiresAt ? job.expiresAt.toISOString() : null,
    owner: (job as any).user?.username ?? null,
  }
}
