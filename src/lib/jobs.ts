/**
 * Job helpers: creation, updates, and an in-process registry of running tasks
 * (for cancellation). Persisted in SQLite via Prisma so the UI survives
 * dev-server reloads and production restarts.
 */
import { db } from './db.ts'
import { toJobDTO } from './tmpstore.ts'
import type { Job } from '@prisma/client'

export type JobStatus = 'pending' | 'running' | 'ready' | 'error' | 'canceled' | 'expired'

export async function createJob(
  type: string,
  payload: Record<string, unknown>,
  data: Partial<Pick<Job, 'url' | 'label' | 'status' | 'expiresAt'>> & { userId?: string | null } = {},
): Promise<Job> {
  return db.job.create({
    data: {
      type,
      status: data.status ?? 'pending',
      payload: JSON.stringify(payload),
      url: data.url ?? null,
      label: data.label ?? null,
      expiresAt: data.expiresAt ?? null,
      // '' (open-mode implicit owner) -> null: jobs without a real account
      // owner are the documented "legacy" rows, visible to admins only.
      userId: data.userId || null,
    },
  })
}

export async function patchJob(id: string, data: Partial<Job>): Promise<void> {
  await db.job.update({ where: { id }, data })
}

export async function failJob(id: string, message: string): Promise<void> {
  await db.job.update({ where: { id }, data: { status: 'error', error: message.slice(0, 2000) } })
}

// ---- running task registry (cancellation) --------------------------------------
type TaskEntry = { controller: AbortController; cancel: () => void }
const g = globalThis as unknown as { __panelTasks?: Map<string, TaskEntry> }
const tasks: Map<string, TaskEntry> = (g.__panelTasks ??= new Map())

export function registerTask(id: string, entry: TaskEntry): void {
  tasks.set(id, entry)
}

export function unregisterTask(id: string): void {
  tasks.delete(id)
}

export function cancelTask(id: string): boolean {
  const entry = tasks.get(id)
  if (!entry) return false
  entry.controller.abort()
  entry.cancel()
  tasks.delete(id)
  return true
}

export function listRunning(): string[] {
  return [...tasks.keys()]
}
