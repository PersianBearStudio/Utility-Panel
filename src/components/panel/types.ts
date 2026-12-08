'use client'

/**
 * Client-side API helpers and shared DTO types.
 */

export type Json = Record<string, any>

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export async function api<T = Json>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
    credentials: 'same-origin',
  })
  let data: any = null
  try {
    data = await res.json()
  } catch {
    /* non-JSON */
  }
  if (!res.ok) {
    throw new ApiError(data?.error ?? `Request failed (HTTP ${res.status}).`, res.status)
  }
  return data as T
}

export type SessionUser = {
  id: string
  username: string
  role: 'ADMIN' | 'USER'
}

export type SessionResponse = {
  authenticated: boolean
  /** true while no account exists -> the panel runs open, no login screen */
  openMode?: boolean
  user?: SessionUser
}

export type Capabilities = {
  edition: string
  version: string
  features: {
    downloader: { enabled: boolean; maxBytes: number; ttlMinutes: number }
    proxy: { enabled: boolean }
    archiver: { enabled: boolean; maxPages: number; defaultPages: number; respectRobots: boolean }
    video: { enabled: boolean; version: string | null; ffmpeg: boolean; error: string | null; note: string }
    music: { enabled: boolean; spotifyCredentials: boolean; note: string }
    inspector: { enabled: boolean; error: string | null; hint: string | null; ttlMinutes: number }
  }
  storage: { bytes: number; sweeper: { lastRun: number; lastDeleted: number } }
}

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
  payload: Json
  result: Json
  createdAt: string
  updatedAt: string
  expiresAt: string | null
  owner: string | null
}

// U+2066..U+2069 (LTR ISOLATE / POP DIRECTIONAL ISOLATE): keeps numeric+unit
// strings such as "0 B" or "3:45" visually intact when embedded in RTL text.
const LRI = '\u2066'
const PDI = '\u2069'

export function fmtBytes(n: number | null | undefined): string {
  const b = n ?? 0
  if (!Number.isFinite(b) || b <= 0) return `${LRI}0 B${PDI}`
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), units.length - 1)
  return `${LRI}${(b / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}${PDI}`
}

export function fmtDuration(ms: number | null | undefined): string {
  const s = Math.round((ms ?? 0) / 1000)
  if (!Number.isFinite(s) || s <= 0) return `${LRI}0:00${PDI}`
  const m = Math.floor(s / 60)
  return `${LRI}${m}:${String(s % 60).padStart(2, '0')}${PDI}`
}

export function fmtDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString()
  } catch {
    return iso
  }
}

export function artifactUrl(type: string, id: string): string {
  return `/api/artifact/${type}/${id}`
}

export function proxyHref(url: string): string {
  return `/api/proxy?u=${encodeURIComponent(url)}`
}
