/**
 * Offline Website Archiver engine.
 *
 * Crawls a seed page (same-host links only, up to a page cap), downloads every
 * referenced static asset (CSS, JS, images, fonts, media - including
 * cross-origin assets because most real sites host them on CDNs), rewrites
 * every reference to a RELATIVE local path, and packages the result as a ZIP.
 *
 * What this honestly cannot do (also reported in the archive report):
 *  - server-rendered dynamic content that requires the live backend/API
 *  - JavaScript that builds URLs at runtime from absolute origin strings
 *    (original JS files are kept; only HTML/CSS references are rewritten)
 *  - pages behind logins (we fetch as a plain anonymous visitor)
 *  - WebSocket / streaming endpoints
 * The report lists every remaining absolute URL ("externalRefs") so the user
 * can see exactly what still needs the network.
 */
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { guardedFetch, formatBytes } from './fetcher.ts'
import { rewriteHtml, rewriteCss, absolutize } from './rewriter.ts'
import { config } from './config.ts'
import { createZipBuilder } from './zip.ts'

export type ArchivePayload = {
  url: string
  maxPages?: number
  respectRobots?: boolean
}

export type ArchiveReport = {
  seedUrl: string
  createdAt: string
  pages: Array<{ url: string; file: string; status: string; title?: string; bytes: number }>
  assets: Array<{ url: string; file: string; kind: string; bytes: number; status: string; crossOrigin: boolean }>
  skippedByRobots: string[]
  externalRefs: string[]
  warnings: string[]
  totals: { pages: number; assets: number; bytes: number; failures: number }
  offlineAssessment: 'full' | 'partial'
  assessmentNote: string
}

type Plan = {
  pageUrls: Map<string, string> // absUrl -> local file path
  assetUrls: Map<string, string> // absUrl -> kind (css|js|img|font|media|other)
}

function hostKey(u: URL): string {
  return u.hostname.toLowerCase().replace(/^www\./, '')
}

function sameSite(a: URL, b: URL): boolean {
  return hostKey(a) === hostKey(b)
}

function pathIsRoot(s: string): boolean {
  return s === '' || s === '/'
}

/** Deterministic local path for an absolute URL. Never throws. */
function pathFor(url: URL, kind: 'page' | 'asset', seedHostKey: string): string {
  let dir = decodeURIComponent(url.pathname).replace(/\\/g, '/')
  dir = dir.replace(/^\/+/, '')
  dir = dir.replace(/\.\.+/g, '.')
  const segments = dir.split('/').filter((s) => s !== '' && s !== '.' && s !== '..')
  const last = segments.length > 0 ? segments[segments.length - 1] : ''
  const hasExt = /\.[a-z0-9]{1,8}$/i.test(last)

  const prefix = hostKey(url) === seedHostKey ? '' : `_external/${hostKey(url)}/`

  if (kind === 'page') {
    if (segments.length === 0) return 'index.html'
    if (hasExt && /\.(html?|xhtml)$/i.test(last)) return segments.join('/')
    return segments.join('/') + '/index.html'
  }
  // asset
  if (segments.length === 0) {
    const q = url.search ? '-' + Buffer.from(url.search).toString('hex').slice(0, 8) : ''
    return `${prefix}root-asset${q}${guessExt(url, '')}`
  }
  let local = segments.join('/')
  if (!hasExt) {
    const q = url.search ? '-' + Buffer.from(url.search).toString('hex').slice(0, 8) : ''
    local += q + guessExt(url, '.bin')
  } else if (url.search) {
    // same path different query -> avoid collisions
    local += '.' + Buffer.from(url.search).toString('hex').slice(0, 6) + '.' + (last.split('.').pop() ?? 'bin')
  }
  return prefix + local
}

function guessExt(url: URL, def: string): string {
  const ct = url.pathname // caller passes content-type? simplified
  return def
}

function kindFromHint(hint: string, url: URL): string {
  const p = url.pathname.toLowerCase()
  if (hint === 'style' || p.endsWith('.css')) return 'css'
  if (hint === 'script' || p.endsWith('.js') || p.endsWith('.mjs')) return 'js'
  if (/\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)$/.test(p)) return 'img'
  if (/\.(woff2?|ttf|otf|eot)$/.test(p)) return 'font'
  if (/\.(mp4|webm|mov|mp3|ogg|wav|m4a|m3u8|ts)$/.test(p)) return 'media'
  if (hint === 'media') return 'media'
  return 'other'
}

/** Very small robots.txt parser: disallow/allow prefixes per agent group. */
function parseRobots(txt: string): { disallow: string[]; allow: string[] } {
  const lines = txt.split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim())
  const groups: Array<{ agents: string[]; disallow: string[]; allow: string[] }> = []
  let current: { agents: string[]; disallow: string[]; allow: string[] } | null = null
  for (const line of lines) {
    const m = line.match(/^(user-agent|disallow|allow)\s*:\s*(.*)$/i)
    if (!m) continue
    const key = m[1].toLowerCase()
    const val = m[2].trim()
    if (key === 'user-agent') {
      if (!current || current.disallow.length > 0 || current.allow.length > 0) {
        current = { agents: [], disallow: [], allow: [] }
        groups.push(current)
      }
      current.agents.push(val.toLowerCase())
    } else if (current) {
      ;(key === 'disallow' ? current.disallow : current.allow).push(val)
    }
  }
  const star = groups.find((g) => g.agents.includes('*')) ?? { agents: [], disallow: [], allow: [] }
  return { disallow: star.disallow.filter(Boolean), allow: star.allow.filter(Boolean) }
}

function robotsBlocks(robots: { disallow: string[]; allow: string[] }, url: URL): boolean {
  const p = url.pathname + url.search
  let blocked = false
  let bestLen = -1
  for (const d of robots.disallow) {
    if (p.startsWith(d) && d.length > bestLen) {
      blocked = true
      bestLen = d.length
    }
  }
  for (const a of robots.allow) {
    if (p.startsWith(a) && a.length >= bestLen) {
      blocked = false
      bestLen = a.length
    }
  }
  return blocked
}

// simple concurrency pool
async function runPool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let idx = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = idx++
      if (i >= items.length) break
      await worker(items[i])
    }
  })
  await Promise.all(runners)
}

export type ArchiveJobHandle = {
  report: ArchiveReport
  siteDir: string
  zipPath: string
}

export async function runArchive(
  jobId: string,
  payload: ArchivePayload,
  workDir: string,
  onUpdate: (patch: { progress?: number; stage?: string; label?: string }) => Promise<void>,
  isCanceled: () => boolean,
): Promise<ArchiveJobHandle> {
  const seedUrl = new URL(payload.url)
  const seedHost = hostKey(seedUrl)
  const maxPages = Math.min(payload.maxPages ?? config.archiveDefaultPages, config.archiveMaxPages)
  const respectRobots = payload.respectRobots ?? config.archiveRespectRobots

  const siteDir = path.join(workDir, 'site')
  mkdirSync(siteDir, { recursive: true })
  const report: ArchiveReport = {
    seedUrl: seedUrl.toString(),
    createdAt: new Date().toISOString(),
    pages: [],
    assets: [],
    skippedByRobots: [],
    externalRefs: [],
    warnings: [],
    totals: { pages: 0, assets: 0, bytes: 0, failures: 0 },
    offlineAssessment: 'full',
    assessmentNote: '',
  }

  let robots: { disallow: string[]; allow: string[] } | null = null
  if (respectRobots) {
    try {
      const rob = await guardedFetch(new URL('/robots.txt', seedUrl).toString(), { timeoutMs: 15_000 })
      if (rob.response.ok) robots = parseRobots(await rob.response.text())
    } catch {
      /* no robots -> fine */
    }
  }

  // ---- plan URLs from every page ---------------------------------------------
  const plan: Plan = { pageUrls: new Map(), assetUrls: new Map() }
  const pageQueue: string[] = [seedUrl.toString()]
  const queued = new Set<string>(pageQueue)
  const fetchedPages = new Map<string, string>() // absUrl -> html

  const queuePage = (url: string) => {
    queued.add(url)
    pageQueue.push(url)
  }

  const planUrl = (abs: string, hint: string) => {
    const u = new URL(abs)
    if (robots && robotsBlocks(robots, u)) {
      if (!report.skippedByRobots.includes(abs)) report.skippedByRobots.push(abs)
      return
    }
    const kind = kindFromHint(hint, u)
    if (!plan.assetUrls.has(abs)) plan.assetUrls.set(abs, kind)
  }

  const discoverFromHtmlDiscovered = (html: string, pageUrl: string) => {
    const res = rewriteHtml(html, pageUrl, () => null)
    for (const { url, hint } of res.discovered) {
      const u = new URL(url)
      if (hint === 'link') {
        // ignore non-page link targets (mailto handled upstream)
        if (!sameSite(u, seedUrl) && u.hostname !== 'localhost') {
          continue
        }
        if (!sameSite(u, seedUrl)) continue
        const clean = u.origin + u.pathname + u.search
        if (pageQueue.length + plan.pageUrls.size < maxPages + 1 && !queued.has(clean)) queuePage(clean)
      } else {
        planUrl(url, hint === 'script' ? 'script' : hint === 'style' ? 'style' : hint === 'media' ? 'media' : 'asset')
      }
    }
    return res.html
  }

  // ---- phase 1: fetch pages (planning + caching html) ---------------------------
  const pagePathMap = new Map<string, string>() // absUrl -> local path
  const assetPathMap = new Map<string, string>() // absUrl -> local path
  const pathOwners = new Map<string, string>() // localPath -> absUrl (collision guard)

  const claimPath = (abs: string, kind: 'page' | 'asset'): string => {
    const u = new URL(abs)
    let local = pathFor(u, kind, seedHost)
    const owner = pathOwners.get(local)
    if (owner !== undefined && owner !== abs) {
      const ext = path.extname(local) || ''
      const base = ext ? local.slice(0, -ext.length) : local
      const hash = Buffer.from(abs).toString('hex').slice(0, 6)
      local = `${base}.${hash}${ext}`
      report.warnings.push(`Path collision: ${abs} stored as ${local}`)
    }
    pathOwners.set(local, abs)
    return local
  }

  let fetchedBytes = 0
  const pageCount = () => plan.pageUrls.size

  while (pageQueue.length > 0 && plan.pageUrls.size < maxPages && !isCanceled()) {
    const pageUrl = pageQueue.shift()!
    const isSeed = pageUrl === seedUrl.toString()
    if (robots && robotsBlocks(robots, new URL(pageUrl))) {
      report.skippedByRobots.push(pageUrl)
      continue
    }
    if (!isSeed && new URL(pageUrl).pathname.toLowerCase().match(/\.(png|jpe?g|gif|webp|avif|svg|ico|zip|pdf|rar|tar|gz|mp4|webm|mp3|dmg|exe|apk|woff2?|ttf)$/)) {
      continue // anchor pointing at a file: treat as asset below
    }
    onUpdate({ stage: `Reading page ${pageQueue.length === 0 && plan.pageUrls.size === 0 ? '1' : plan.pageUrls.size + 1}/${maxPages}`, progress: 5 + Math.floor((pageCount() / maxPages) * 30) })
    try {
      const res = await guardedFetch(pageUrl, { timeoutMs: 30_000 })
      if (!res.response.ok) {
        report.pages.push({ url: pageUrl, file: '', status: `HTTP ${res.response.status}`, bytes: 0 })
        report.totals.failures++
        continue
      }
      const ct = res.response.headers.get('content-type') ?? ''
      if (!/text\/html|application\/xhtml/i.test(ct)) {
        // not a page after all -> asset
        if (!plan.assetUrls.has(pageUrl)) plan.assetUrls.set(pageUrl, kindFromHint('asset', new URL(pageUrl)))
        queued.delete(pageUrl)
        continue
      }
      const local = claimPath(pageUrl, 'page')
      plan.pageUrls.set(pageUrl, local)
      const html = await res.response.text()
      fetchedPages.set(pageUrl, html)
      discoverFromHtmlDiscovered(html, pageUrl)
      const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim()
      report.pages.push({ url: pageUrl, file: local, status: 'ok', title, bytes: html.length })
    } catch (err: any) {
      report.pages.push({ url: pageUrl, file: '', status: `error: ${err?.message ?? 'failed'}`, bytes: 0 })
      report.totals.failures++
    }
  }

  if (isCanceled()) throw new Error('Canceled.')

  // ---- phase 2: fetch assets ------------------------------------------------------
  const assetList = [...plan.assetUrls.keys()]
  const ASSET_CAP = 400
  const assetLimit = Math.min(assetList.length, ASSET_CAP)
  if (assetList.length > ASSET_CAP) report.warnings.push(`Asset cap reached (${ASSET_CAP} of ${assetList.length} discovered); some resources were not fetched.`)

  await runPool(assetList.slice(0, assetLimit), 4, async (absUrl) => {
    if (isCanceled()) return
    if (fetchedBytes > config.archiveMaxBytes) {
      report.warnings.push(`Total size cap ${formatBytes(config.archiveMaxBytes)} reached; remaining assets skipped.`)
      return
    }
    try {
      const res = await guardedFetch(absUrl, { timeoutMs: 30_000 })
      if (!res.response.ok) {
        report.assets.push({ url: absUrl, file: '', kind: plan.assetUrls.get(absUrl) ?? 'other', bytes: 0, status: `HTTP ${res.response.status}`, crossOrigin: hostKey(new URL(absUrl)) !== seedHost })
        report.totals.failures++
        return
      }
      const buf = Buffer.from(await res.response.arrayBuffer())
      if (fetchedBytes + buf.length > config.archiveMaxBytes) {
        report.assets.push({ url: absUrl, file: '', kind: 'other', bytes: 0, status: 'size cap', crossOrigin: false })
        report.totals.failures++
        return
      }
      fetchedBytes += buf.length
      const local = claimPath(absUrl, 'asset')
      assetPathMap.set(absUrl, local)
      const absPath = path.join(siteDir, local)
      mkdirSync(path.dirname(absPath), { recursive: true })
      writeFileSync(absPath, buf)
      report.assets.push({
        url: absUrl,
        file: local,
        kind: plan.assetUrls.get(absUrl) ?? 'other',
        bytes: buf.length,
        status: 'ok',
        crossOrigin: hostKey(new URL(absUrl)) !== seedHost,
      })
      report.totals.bytes += buf.length
      // CSS may reference more assets (imports, fonts) -> discover + fetch
      const ct = res.response.headers.get('content-type') ?? ''
      if (/text\/css/i.test(ct) || /\.css(\?|$)/i.test(new URL(absUrl).pathname)) {
        const cssText = buf.toString('utf8')
        const cssBase = absUrl
        const refs: Array<[string, string]> = []
        cssText.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (_f, _q, ref) => {
          refs.push([ref.trim(), 'style'])
          return _f
        })
        cssText.replace(/@import\s+(?:url\()?\s*(['"])([^'"]+)\1/gi, (_f, _q, ref) => {
          refs.push([ref.trim(), 'style'])
          return _f
        })
        for (const [ref, hint] of refs) {
          const abs = absolutize(ref, cssBase)
          if (!abs) continue
          if (!plan.assetUrls.has(abs)) {
            plan.assetUrls.set(abs, 'css')
            assetList.push(abs)
          }
        }
      }
    } catch (err: any) {
      report.assets.push({ url: absUrl, file: '', kind: plan.assetUrls.get(absUrl) ?? 'other', bytes: 0, status: `error: ${err?.message ?? 'failed'}`, crossOrigin: false })
      report.totals.failures++
    }
    const done = report.assets.length
    onUpdate({
      stage: `Downloading assets (${done}/${assetLimit})`,
      progress: 35 + Math.min(45, Math.floor((done / Math.max(assetLimit, 1)) * 45)),
    })
  })

  if (isCanceled()) throw new Error('Canceled.')

  // ---- phase 3: rewrite pages + css with relative local paths ------------------------
  onUpdate({ stage: 'Rewriting links for offline use', progress: 82 })
  const urlToLocal = (absUrl: URL): string | null => {
    const abs = absUrl.toString()
    if (assetPathMap.has(abs)) return assetPathMap.get(abs) ?? null
    if (plan.pageUrls.has(abs)) return plan.pageUrls.get(abs) ?? null
    // asset stored without query? try stripped variant
    if (absUrl.search) {
      const clean = absUrl.origin + absUrl.pathname
      if (assetPathMap.has(clean)) return assetPathMap.get(clean) ?? null
    }
    return null
  }

  const relativeTo = (fromLocal: string, toLocal: string): string => {
    const from = path.dirname('/' + fromLocal)
    let rel = path.relative(from, '/' + toLocal)
    if (!rel.startsWith('.')) rel = './' + rel // keep it explicitly relative
    return rel.split(path.sep).join('/')
  }

  for (const [pageUrl, local] of plan.pageUrls) {
    const html = fetchedPages.get(pageUrl)
    if (!html) continue
    const mapper = (abs: URL): string | null => {
      const local2 = urlToLocal(abs)
      if (local2) return relativeTo(local, local2)
      // leave absolute (recorded as external ref)
      if (!report.externalRefs.includes(abs.toString())) report.externalRefs.push(abs.toString())
      return null
    }
    const { html: rewritten } = rewriteHtml(html, pageUrl, mapper, { dropIntegrity: true })
    const absPath = path.join(siteDir, local)
    mkdirSync(path.dirname(absPath), { recursive: true })
    writeFileSync(absPath, rewritten)
  }

  for (const [absUrl, local] of assetPathMap) {
    const absPath = path.join(siteDir, local)
    if (!existsSync(absPath)) continue
    if (!/\.(css|html)$/i.test(local)) continue
    const css = readFileSync(absPath, 'utf8')
    const pageDir = path.dirname(local)
    const cssUrl = absUrl
    const rewritten = rewriteCss(css, cssUrl, (abs) => {
      const local2 = urlToLocal(abs)
      if (local2) {
        const from = pageDir === '.' || pageDir === '' ? '' : pageDir
        let rel = path.relative('/' + (from || ''), '/' + local2)
        rel = rel.split(path.sep).join('/')
        if (!rel.startsWith('.')) rel = './' + rel
        return rel
      }
      if (!report.externalRefs.includes(abs.toString())) report.externalRefs.push(abs.toString())
      return null
    })
    writeFileSync(absPath, rewritten)
  }

  // ---- phase 4: assessment + report + zip -------------------------------------------
  // scan final output for leftover absolute URLs (JS included) BEFORE assessing
  const leftovers = new Set<string>()
  for (const local of [...plan.pageUrls.values(), ...assetPathMap.values()]) {
    if (leftovers.size >= 200) break
    const p = path.join(siteDir, local)
    if (!existsSync(p)) continue
    if (!/\.(html?|css|js|mjs|json)$/i.test(local)) continue
    try {
      const text = readFileSync(p, 'utf8').slice(0, 512 * 1024)
      const re = /https?:\/\/[a-z0-9.-]+[^\s"'`<>)]*/gi
      let m: RegExpExecArray | null
      while ((m = re.exec(text)) !== null && leftovers.size < 200) {
        try {
          const u = new URL(m[0])
          if (hostKey(u) !== seedHost) leftovers.add(u.origin + u.pathname)
        } catch {}
      }
    } catch {}
  }
  for (const l of leftovers) if (!report.externalRefs.includes(l)) report.externalRefs.push(l)

  report.externalRefs = report.externalRefs.slice(0, 200)
  const failedAssets = report.assets.filter((a) => a.status !== 'ok').length
  report.totals.pages = report.pages.filter((p) => p.status === 'ok').length
  report.totals.assets = report.assets.filter((a) => a.status === 'ok').length
  report.offlineAssessment = report.externalRefs.length > 0 || failedAssets > 0 ? 'partial' : 'full'
  report.assessmentNote =
    report.externalRefs.length > 0
      ? `Static layout and assets are stored locally, but ${report.externalRefs.length} reference(s) still point at live external services (APIs, CDNs, analytics, cross-site links). Open report.json inside the ZIP for the full list. JavaScript that builds URLs at runtime is kept as-is and may still call live services.`
      : failedAssets > 0
        ? `All discovered references were localized, but ${failedAssets} asset(s) failed to download; those pages will show missing resources.`
        : 'All discovered HTML pages and static assets were captured and localized. Dynamic/server-rendered behavior may still require the original server.'

  writeFileSync(path.join(siteDir, 'report.json'), JSON.stringify(report, null, 2))

  onUpdate({ stage: 'Packaging ZIP', progress: 92 })
  const zipPath = path.join(workDir, 'site.zip')
  const zb = createZipBuilder()
  zb.addDirectory(siteDir, '')
  await zb.finalize(zipPath)

  onUpdate({ stage: 'Done', progress: 100 })
  return { report, siteDir, zipPath }
}
