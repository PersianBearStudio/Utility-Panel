'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { api, JobDTO } from './types'

/** Polls a list-returning endpoint while `active` is true. */
export function useJobList(
  endpoint: string,
  options?: { intervalMs?: number },
): {
  jobs: JobDTO[]
  refresh: () => Promise<void>
  loading: boolean
  error: string | null
} {
  const [jobs, setJobs] = useState<JobDTO[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const interval = options?.intervalMs ?? 1500
  const stopped = useRef(false)

  const refresh = useCallback(async () => {
    try {
      const data = await api<{ jobs: JobDTO[] }>(endpoint)
      if (!stopped.current) {
        setJobs(data.jobs ?? [])
        setError(null)
      }
    } catch (err: any) {
      if (err?.status === 401) window.location.reload()
      else if (!stopped.current) setError(err.message)
    } finally {
      if (!stopped.current) setLoading(false)
    }
  }, [endpoint])

  useEffect(() => {
    stopped.current = false
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch; setState happens after async fetch
    refresh()
    const timer = setInterval(() => {
      const anyActive = true // keep list fresh; cheap endpoint
      if (anyActive) refresh()
    }, interval)
    return () => {
      stopped.current = true
      clearInterval(timer)
    }
  }, [refresh, interval])

  return { jobs, refresh, loading, error }
}

/** Poll a single job endpoint until it leaves pending/running. */
export function useJobPolling(id: string | null, endpoint: (id: string) => string, intervalMs = 1200) {
  const [data, setData] = useState<JobDTO | null>(null)
  useEffect(() => {
    if (!id) return
    let stopped = false
    const tick = async () => {
      try {
        const res = await api<{ job: JobDTO }>(endpoint(id))
        if (!stopped) setData(res.job)
      } catch {
        /* keep last state */
      }
    }
    tick()
    const timer = setInterval(tick, intervalMs)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [id, endpoint, intervalMs])
  return id ? data : null
}
