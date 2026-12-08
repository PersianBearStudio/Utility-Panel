/**
 * Network Traffic Inspector: loads a URL in headless Chromium (Playwright),
 * records every network request via the Chrome DevTools Protocol (including
 * dynamically generated requests from JavaScript), and keeps the capture in
 * MEMORY ONLY (never written to disk, auto-deleted after a TTL).
 *
 * Sensitive headers (cookies, authorization, api keys...) are masked before
 * the capture is stored - the raw values are never retained.
 *
 * Requires the `playwright` npm package + a Chromium download
 * (npx playwright install chromium). Not available on the Cloudflare edition.
 */
import { config } from './config.ts'

export type InspectEntry = {
  id: number
  url: string
  method: string
  resourceType: string
  status: number | null
  contentType: string | null
  transferredBytes: number | null
  contentLength: number | null
  requestHeaders: Record<string, string> // sensitive values masked
  responseHeaders: Record<string, string> // sensitive values masked
  ttfbMs: number | null
  totalMs: number | null
  fromCache: boolean
  remoteIp: string | null
  error: string | null
}

export type InspectCapture = {
  id: string
  /** owning account - captures are isolated per user */
  userId: string
  url: string
  finalUrl: string
  title: string
  status: 'running' | 'ready' | 'error'
  startedAt: number
  finishedAt: number | null
  entries: InspectEntry[]
  consoleErrors: string[]
  screenshotBase64: string | null
  error: string | null
  pageLoadMs: number | null
}

const SENSITIVE_HEADERS = new Set([
  'cookie',
  'set-cookie',
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'x-access-token',
  'x-session-token',
  'x-refresh-token',
  'x-csrf-token',
  'x-xsrf-token',
  'private-token',
  'secret',
  'api-key',
  'apikey',
])

function maskHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase()
    if (SENSITIVE_HEADERS.has(lower)) {
      out[k] = `(masked ${v.length} chars - not stored)`
    } else {
      out[k] = v
    }
  }
  return out
}

// ---- in-memory session store (never persisted) ---------------------------------
type Store = { captures: Map<string, InspectCapture>; sweeper?: NodeJS.Timeout }
const g = globalThis as unknown as { __panelInspector?: Store }
const store: Store = (g.__panelInspector ??= { captures: new Map() })

function pruneStore(): void {
  if (!store.sweeper) {
    store.sweeper = setInterval(() => {
      const cutoff = Date.now() - config.inspectorTtlMinutes * 60_000
      for (const [id, cap] of store.captures) {
        if (cap.finishedAt && cap.finishedAt < cutoff) store.captures.delete(id)
        if (!cap.finishedAt && cap.startedAt < cutoff - 5 * 60_000) store.captures.delete(id)
      }
    }, 60_000)
    store.sweeper.unref?.()
  }
}

function canSee(capture: InspectCapture, user: { id: string; role: string }): boolean {
  return user.role === 'ADMIN' || capture.userId === user.id
}

export function getCapture(
  id: string,
  user: { id: string; role: string },
): InspectCapture | undefined {
  const cap = store.captures.get(id)
  if (!cap || !canSee(cap, user)) return undefined
  return cap
}

export function listCaptures(
  user: { id: string; role: string },
): Array<Pick<InspectCapture, 'id' | 'url' | 'status' | 'startedAt' | 'title'>> {
  return [...store.captures.values()]
    .filter((c) => canSee(c, user))
    .map((c) => ({
      id: c.id,
      url: c.url,
      status: c.status,
      startedAt: c.startedAt,
      title: c.title,
    }))
}

export function deleteCapture(id: string, user: { id: string; role: string }): boolean {
  const cap = store.captures.get(id)
  if (!cap || !canSee(cap, user)) return false
  return store.captures.delete(id)
}

// ---- capability check -----------------------------------------------------------
export async function inspectorCapabilities(): Promise<{ available: boolean; error?: string; hint?: string }> {
  try {
    const pw = await import('playwright')
    return { available: true }
  } catch (err: any) {
    return {
      available: false,
      error: 'Playwright is not installed on this server.',
      hint: 'Run: npm install playwright && npx playwright install chromium (see docs/USAGE.md)',
    }
  }
}

// ---- capture engine ----------------------------------------------------------------
type CdpRequest = {
  url: string
  method: string
  type: string
  requestHeaders: Record<string, string>
  startTs: number
  wallTime: number
  status?: number
  responseHeaders?: Record<string, string>
  responseTs?: number
  finishTs?: number
  transferred?: number
  remoteIp?: string
  fromCache?: boolean
  error?: string
}

export async function runInspection(
  captureId: string,
  targetUrl: string,
  userId: string,
  opts: { waitMs?: number; scroll?: boolean },
): Promise<void> {
  pruneStore()
  const capture: InspectCapture = {
    id: captureId,
    userId,
    url: targetUrl,
    finalUrl: targetUrl,
    title: '',
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    entries: [],
    consoleErrors: [],
    screenshotBase64: null,
    error: null,
    pageLoadMs: null,
  }
  store.captures.set(captureId, capture)

  let chromium: any
  try {
    const pw = await import('playwright')
    chromium = pw.chromium
  } catch {
    capture.status = 'error'
    capture.error = 'Playwright is not installed. Run: npm install playwright && npx playwright install chromium'
    capture.finishedAt = Date.now()
    return
  }

  const requests = new Map<string, CdpRequest>()
  let counter = 0

  const launchArgs = ['--disable-blink-features=AutomationControlled']
  if (process.env.PLAYWRIGHT_LAUNCH_ARGS) launchArgs.push(...process.env.PLAYWRIGHT_LAUNCH_ARGS.split(' ').filter(Boolean))

  let browser: any = null
  try {
    try {
      browser = await chromium.launch({
        headless: true,
        args: launchArgs,
        ...(config.playwrightChromiumPath ? { executablePath: config.playwrightChromiumPath } : {}),
      })
    } catch (firstErr: any) {
      // sandbox environments often cannot use the chromium sandbox - retry without it
      const msg = String(firstErr?.message ?? '')
      if (/sandbox|SUID|no-sandbox/i.test(msg)) {
        browser = await chromium.launch({
          headless: true,
          args: [...launchArgs, '--no-sandbox', '--disable-setuid-sandbox'],
          ...(config.playwrightChromiumPath ? { executablePath: config.playwrightChromiumPath } : {}),
        })
      } else {
        throw firstErr
      }
    }

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent: config.userAgent,
    })
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false })

    cdp.on('Network.requestWillBeSent', (ev: any) => {
      requests.set(ev.requestId, {
        url: ev.request.url,
        method: ev.request.method,
        type: ev.type ?? 'Other',
        requestHeaders: ev.request.headers ?? {},
        startTs: ev.timestamp,
        wallTime: ev.wallTime,
      })
    })
    cdp.on('Network.requestWillBeSentExtraInfo', (ev: any) => {
      const r = requests.get(ev.requestId)
      if (r && ev.headers) r.requestHeaders = { ...r.requestHeaders, ...ev.headers }
    })
    cdp.on('Network.responseReceived', (ev: any) => {
      const r = requests.get(ev.requestId)
      if (r) {
        r.status = ev.response.status
        r.responseHeaders = ev.response.headers ?? {}
        r.responseTs = ev.timestamp
        r.remoteIp = ev.response.remoteIPAddress ?? null
        if (ev.response.fromDiskCache || ev.response.fromPrefetchCache) r.fromCache = true
      }
    })
    cdp.on('Network.loadingFinished', (ev: any) => {
      const r = requests.get(ev.requestId)
      if (r) {
        r.finishTs = ev.timestamp
        r.transferred = ev.encodedDataLength ?? null
      }
    })
    cdp.on('Network.loadingFailed', (ev: any) => {
      const r = requests.get(ev.requestId)
      if (r) {
        r.error = ev.errorText ?? ev.blockedReason ?? 'failed'
        r.finishTs = ev.timestamp
      }
    })

    page.on('pageerror', (err: Error) => {
      capture.consoleErrors.push(`Page error: ${err.message}`.slice(0, 300))
    })
    page.on('console', (msg: any) => {
      if (msg?.type() === 'error') {
        const text = msg.text?.() ?? ''
        if (!text.includes('favicon')) capture.consoleErrors.push(String(text).slice(0, 300))
      }
    })

    const loadStart = Date.now()
    const response = await page.goto(targetUrl, {
      waitUntil: 'networkidle',
      timeout: config.inspectorMaxWaitMs,
    })
    capture.finalUrl = page.url()
    capture.title = (await page.title().catch(() => '')) ?? ''
    capture.pageLoadMs = Date.now() - loadStart
    capture.status = 'ready' as any // provisional; entries appended below

    if (opts.scroll) {
      try {
        await page.evaluate(async () => {
          await new Promise<void>((resolve) => {
            let total = 0
            const step = 700
            const timer = setInterval(() => {
              window.scrollBy(0, step)
              total += step
              if (total >= document.body.scrollHeight) {
                clearInterval(timer)
                resolve()
              }
            }, 250)
            setTimeout(() => {
              clearInterval(timer)
              resolve()
            }, 4000)
          })
        })
      } catch {
        /* page may block scripts */
      }
    }

    const extraWait = Math.min(opts.waitMs ?? 0, 10_000)
    if (extraWait > 0) await page.waitForTimeout(extraWait).catch(() => {})

    // screenshot (small, jpeg)
    try {
      const shot = await page.screenshot({ type: 'jpeg', quality: 55, fullPage: false })
      capture.screenshotBase64 = shot.toString('base64')
    } catch {
      capture.screenshotBase64 = null
    }

    await cdp.send('Network.disable').catch(() => {})
    await context.close().catch(() => {})

    // serialize entries
    const firstWall = Math.min(...[...requests.values()].map((r) => r.wallTime))
    const entries: InspectEntry[] = []
    for (const [requestId, r] of requests) {
      counter++
      const contentType = r.responseHeaders?.['content-type'] ?? r.responseHeaders?.['Content-Type'] ?? null
      const contentLengthHeader = r.responseHeaders?.['content-length'] ?? r.responseHeaders?.['Content-Length'] ?? null
      entries.push({
        id: counter,
        url: r.url,
        method: r.method,
        resourceType: mapResourceType(r.type),
        status: r.status ?? null,
        contentType,
        transferredBytes: r.transferred ?? null,
        contentLength: contentLengthHeader ? Number(contentLengthHeader) : null,
        requestHeaders: maskHeaders(r.requestHeaders),
        responseHeaders: maskHeaders(r.responseHeaders),
        ttfbMs: r.responseTs !== undefined ? Math.round((r.responseTs - r.startTs) * 1000) : null,
        totalMs: r.finishTs !== undefined ? Math.round((r.finishTs - r.startTs) * 1000) : null,
        fromCache: !!r.fromCache,
        remoteIp: r.remoteIp ?? null,
        error: r.error ?? null,
      })
    }
    entries.sort((a, b) => a.id - b.id)
    capture.entries = entries
    capture.finishedAt = Date.now()
    if (!response?.ok() && response) {
      capture.error = `Page responded with HTTP ${response.status()}.`
    }
  } catch (err: any) {
    capture.status = 'error'
    capture.error = String(err?.message ?? err).slice(0, 500)
    capture.finishedAt = Date.now()
  } finally {
    try {
      await browser?.close()
    } catch {}
  }
}

function mapResourceType(t: string): string {
  const map: Record<string, string> = {
    Document: 'document',
    Stylesheet: 'stylesheet',
    Image: 'image',
    Media: 'media',
    Font: 'font',
    Script: 'script',
    XHR: 'xhr',
    Fetch: 'fetch',
    EventSource: 'eventsource',
    WebSocket: 'websocket',
    Manifest: 'manifest',
    Other: 'other',
  }
  return map[t] ?? t.toLowerCase()
}
