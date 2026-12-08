/**
 * Controlled outbound fetch:
 *  - SSRF validation on the initial URL and on EVERY redirect hop
 *  - wall-clock timeout via AbortController
 *  - manual redirect handling so private-IP hops cannot slip through
 *  - optional size ceiling while streaming the body
 */
import { config } from './config.ts'
import { assertPublicHttpUrl, assertPublicHost, assertRedirectTarget, SsrfError } from './ssrf.ts'

export type GuardedFetchOptions = {
  method?: string
  headers?: Record<string, string>
  timeoutMs?: number
  maxRedirects?: number
  /** when true, cross-origin redirects drop the Authorization header */
  body?: ReadableStream<Uint8Array> | string | undefined
  /** caller-supplied abort signal */
  signal?: AbortSignal
}

export type GuardedFetchResult = {
  response: Response
  finalUrl: string
  redirects: string[]
}

function forwardedHeaders(url: URL, headers?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = {
    'user-agent': config.userAgent,
    accept: headers?.accept ?? '*/*',
    'accept-language': headers?.['accept-language'] ?? 'en-US,en;q=0.9',
  }
  if (headers?.range) h.range = headers.range
  if (headers?.referer && headers.referer.startsWith('http')) h.referer = headers.referer
  // only forward Authorization to the exact same origin
  if (headers?.authorization) {
    try {
      const ru = new URL(headers.referer ?? '')
      if (ru.origin === url.origin) h.authorization = headers.authorization
    } catch {
      /* drop */
    }
  }
  return h
}

export async function guardedFetch(rawUrl: string, opts: GuardedFetchOptions = {}): Promise<GuardedFetchResult> {
  const maxRedirects = opts.maxRedirects ?? config.maxRedirects
  const timeoutMs = opts.timeoutMs ?? config.fetchTimeoutMs
  let current = assertPublicHttpUrl(rawUrl)
  await assertPublicHost(current.hostname)

  const redirects: string[] = []
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
    const onOuterAbort = () => controller.abort(new Error('canceled'))
    opts.signal?.addEventListener('abort', onOuterAbort, { once: true })
    let response: Response
    try {
      response = await fetch(current.toString(), {
        method: opts.method ?? 'GET',
        headers: forwardedHeaders(current, opts.headers),
        body: opts.body,
        redirect: 'manual',
        signal: controller.signal,
      })
    } catch (err: any) {
      if (err?.name === 'AbortError' || err?.message === 'timeout') {
        throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s while fetching ${current.hostname}.`)
      }
      if (err?.message === 'canceled') throw new Error('Request canceled.')
      throw new Error(`Could not fetch ${current.hostname}: ${err?.message ?? 'network error'}`)
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onOuterAbort)
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      if (!location) throw new Error(`${current.hostname} redirected without a Location header (HTTP ${response.status}).`)
      const next = assertRedirectTarget(location, current)
      // revalidate every hop, including brand new hosts
      await assertPublicHost(next.hostname)
      redirects.push(next.toString())
      current = next
      if (hop === maxRedirects) {
        throw new SsrfError(`Too many redirects (more than ${maxRedirects}).`)
      }
      continue
    }
    return { response, finalUrl: current.toString(), redirects }
  }
  throw new SsrfError(`Too many redirects (more than ${maxRedirects}).`)
}

/**
 * Read a response body to a Node Writable with a byte ceiling, progress
 * callback and abort support.
 */
export async function readBodyWithLimit(
  response: Response,
  write: (chunk: Uint8Array) => Promise<void> | void,
  opts: {
    maxBytes: number
    signal?: AbortSignal
    onProgress?: (received: number, total: number | null) => void
  },
): Promise<number> {
  const totalHeader = response.headers.get('content-length')
  let total: number | null = null
  if (totalHeader && /^\d+$/.test(totalHeader)) total = Number(totalHeader)
  if (total !== null && total > opts.maxBytes) {
    throw new Error(
      `File is ${formatBytes(total)} which exceeds the ${formatBytes(opts.maxBytes)} limit. ` +
        `(Raise MAX_DOWNLOAD_BYTES to allow larger files.)`,
    )
  }
  if (!response.body) return 0
  const reader = response.body.getReader()
  let received = 0
  let lastTick = 0
  try {
    for (;;) {
      if (opts.signal?.aborted) throw new Error('Canceled.')
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > opts.maxBytes) {
        try {
          await reader.cancel()
        } catch {}
        throw new Error(
          `Stream aborted: exceeded the ${formatBytes(opts.maxBytes)} size limit. (Raise the limit env var to allow more.)`,
        )
      }
      await write(value)
      const now = Date.now()
      if (opts.onProgress && now - lastTick > 250) {
        lastTick = now
        opts.onProgress(received, total)
      }
    }
  } catch (err: any) {
    if (err?.name === 'AbortError') throw new Error('Canceled.')
    throw err
  }
  opts.onProgress?.(received, total)
  return received
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1)
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

/** Sanitize a filename coming from a URL or Content-Disposition header. */
export function safeFileName(candidate: string, fallback = 'file'): string {
  let name = decodeURIComponent(candidate).trim()
  // take last path segment if it looks like a path
  if (name.includes('/')) name = name.split('/').filter(Boolean).pop() ?? ''
  name = name.replace(/[\\:*?"<>|\x00-\x1f]/g, '_').replace(/\.+/g, '.').replace(/^\.+/, '')
  if (!name || name === '.' || name === '..') return fallback
  if (name.length > 180) {
    const ext = path_ext(name)
    name = name.slice(0, 180 - ext.length) + ext
  }
  return name
}

function path_ext(name: string): string {
  const m = name.match(/(\.[a-z0-9]{1,10})$/i)
  return m ? m[1] : ''
}

/** Best-effort filename from a response / final URL. */
export function fileNameFromResponse(response: Response, finalUrl: string): string {
  const cd = response.headers.get('content-disposition')
  if (cd) {
    const star = cd.match(/filename\*=(?:UTF-8'')?([^;]+)/i)
    if (star) return safeFileName(decodeURIComponent(star[1].replace(/"^"$/g, '')))
    const plain = cd.match(/filename="?([^";]+)"?/i)
    if (plain) return safeFileName(plain[1])
  }
  try {
    const u = new URL(finalUrl)
    const seg = u.pathname.split('/').filter(Boolean).pop()
    if (seg) return safeFileName(decodeURIComponent(seg))
  } catch {}
  return 'downloaded-file'
}
