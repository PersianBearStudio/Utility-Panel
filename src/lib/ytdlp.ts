/**
 * Video downloader engine (yt-dlp wrapper).
 *
 * yt-dlp is an external binary the server must have installed (pip install
 * yt-dlp / package manager / standalone binary). It is NOT bundled with the
 * panel and NOT available on the Cloudflare edition (Workers cannot execute
 * binaries). No DRM circumvention is performed or supported - yt-dlp only
 * accesses publicly streamable formats.
 *
 * Note: some platforms (notably YouTube) aggressively block datacenter IP
 * ranges with "Sign in to confirm you're not a bot" challenges. This is an
 * upstream platform restriction, not a panel bug - see docs/TROUBLESHOOTING.md.
 */
import { spawn } from 'node:child_process'
import { readdirSync, statSync, existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { config } from './config.ts'

export type YtdlpFormat = {
  id: string
  ext: string
  label: string
  height: number | null
  fps: number | null
  vcodec: string
  acodec: string
  filesize: number | null
  protocol: string
  needsMerge: boolean
}

export type YtdlpMetadata = {
  title: string
  uploader: string | null
  durationSeconds: number | null
  thumbnail: string | null
  webpageUrl: string
  extractor: string
  description: string | null
  formats: YtdlpFormat[]
  isLive: boolean
}

export type YtdlpCapabilities = {
  available: boolean
  version: string | null
  ffmpegAvailable: boolean
  jsRuntimeHint: string
  error?: string
}

function run(
  args: string[],
  opts: { timeoutMs: number; onLine?: (line: string) => void; signal?: { aborted: boolean } },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(config.ytdlpPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`yt-dlp timed out after ${Math.round(opts.timeoutMs / 1000)}s.`))
    }, opts.timeoutMs)
    child.stdout.on('data', (d: Buffer) => {
      const text = d.toString()
      stdout += text
      if (opts.onLine) {
        for (const line of text.split(/\r?\n/)) if (line.trim()) opts.onLine(line.trim())
      }
    })
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString()
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(new Error(`Could not start yt-dlp (${config.ytdlpPath}): ${err.message}. Install it with "pip install yt-dlp" or set YTDLP_PATH.`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (opts.signal?.aborted) {
        reject(new Error('Canceled.'))
        return
      }
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })
}

let cachedCaps: YtdlpCapabilities | null = null
export async function ytdlpCapabilities(): Promise<YtdlpCapabilities> {
  if (cachedCaps) return cachedCaps
  let caps: YtdlpCapabilities = { available: false, version: null, ffmpegAvailable: false, jsRuntimeHint: '' }
  try {
    const withRuntime = await run(['--js-runtimes', 'node', '--version'], { timeoutMs: 10_000 })
    if (withRuntime.code === 0) {
      caps = { ...caps, available: true, version: withRuntime.stdout.trim(), jsRuntimeHint: 'node' }
    } else {
      const plain = await run(['--version'], { timeoutMs: 10_000 })
      if (plain.code === 0) caps = { ...caps, available: true, version: plain.stdout.trim(), jsRuntimeHint: 'none' }
    }
  } catch (err: any) {
    try {
      const plain = await run(['--version'], { timeoutMs: 10_000 })
      if (plain.code === 0) {
        caps = { ...caps, available: true, version: plain.stdout.trim(), jsRuntimeHint: 'none' }
      } else {
        caps = { ...caps, error: stderrSummary(plain.stderr) }
      }
    } catch (e: any) {
      caps = { ...caps, error: e?.message ?? 'yt-dlp is not installed' }
    }
  }
  // ffmpeg presence (needed for merging separate video+audio formats)
  try {
    const ff = await new Promise<boolean>((resolve) => {
      const p = spawn('ffmpeg', ['-version'], { stdio: 'ignore' })
      p.on('error', () => resolve(false))
      p.on('close', (c) => resolve(c === 0))
    })
    caps.ffmpegAvailable = ff
  } catch {
    caps.ffmpegAvailable = false
  }
  cachedCaps = caps
  return caps
}

function stderrSummary(stderr: string): string {
  const line = stderr
    .split(/\r?\n/)
    .filter((l) => l.startsWith('ERROR') || l.includes('error'))
    .pop()
  if (!line) return 'yt-dlp failed.'
  // URLs inside messages can be extremely long
  return line.replace(/https?:\/\/\S{40,}/g, '(long url)').slice(0, 500)
}

function jsRuntimeArgs(): string[] {
  return cachedCaps?.jsRuntimeHint === 'node' ? ['--js-runtimes', 'node'] : []
}

/** Probe a video URL: metadata + format list (no download). */
export async function ytdlpProbe(url: string): Promise<YtdlpMetadata> {
  const caps = await ytdlpCapabilities()
  if (!caps.available) throw new Error(caps.error ?? 'yt-dlp is not installed on this server.')
  const res = await run(
    [...jsRuntimeArgs(), '-J', '--no-playlist', '--no-warnings', '--no-call-home', url],
    { timeoutMs: 90_000 },
  )
  if (res.code !== 0) throw new Error(stderrSummary(res.stderr))
  let info: any
  try {
    info = JSON.parse(res.stdout)
  } catch {
    throw new Error('yt-dlp returned data that could not be parsed.')
  }
  if (info?._type === 'playlist' || Array.isArray(info?.entries)) {
    throw new Error('This URL points to a playlist. Paste a single video URL instead.')
  }
  const formats: YtdlpFormat[] = []
  for (const f of info?.formats ?? []) {
    // "none" = definitively absent; null/undefined = unknown (generic
    // extractor single-file formats) - keep those, they are the real file.
    const hasVideo = f.vcodec !== 'none' && f.vcodec !== undefined
    const hasAudio = f.acodec !== 'none' && f.acodec !== undefined
    if (!hasVideo && !hasAudio) continue
    if (f.format_note === 'storyboard' || (f.height === null && f.ext === 'mhtml')) continue
    const unknown = f.vcodec == null && f.acodec == null
    formats.push({
      id: f.format_id,
      ext: f.ext ?? '?',
      label: unknown
        ? `original file ${f.ext ?? ''}`.trim()
        : hasVideo && hasAudio
          ? `${f.height ? f.height + 'p' : 'video'} ${f.ext} (video+audio)`
          : hasVideo
            ? `${f.height ? f.height + 'p' : 'video'} ${f.ext} (video only)`
            : `${f.abr ? Math.round(f.abr) + 'kbps' : 'audio'} ${f.ext} (audio only)`,
      height: f.height ?? null,
      fps: f.fps ?? null,
      vcodec: hasVideo ? (f.vcodec ?? 'unknown') : 'none',
      acodec: hasAudio ? (f.acodec ?? 'unknown') : 'none',
      filesize: f.filesize ?? f.filesize_approx ?? null,
      protocol: f.protocol ?? 'https',
      needsMerge: hasVideo !== hasAudio,
    })
  }
  // dedupe by id (keep last = usually best)
  const byId = new Map<string, YtdlpFormat>()
  for (const f of formats) byId.set(f.id, f)
  return {
    title: info?.title ?? 'Untitled',
    uploader: info?.uploader ?? info?.channel ?? null,
    durationSeconds: info?.duration ?? null,
    thumbnail: info?.thumbnail ?? null,
    webpageUrl: info?.webpage_url ?? url,
    extractor: info?.extractor_key ?? info?.extractor ?? 'generic',
    description: info?.description ? String(info.description).slice(0, 2000) : null,
    isLive: !!info?.is_live,
    formats: [...byId.values()].slice(-40),
  }
}

export type DownloadHandle = { filePath: string; fileName: string; sizeBytes: number; formatId: string }

/** Download a chosen format into targetDir. Returns final merged file info. */
export async function ytdlpDownload(
  url: string,
  formatId: string,
  targetDir: string,
  opts: {
    timeoutMs: number
    maxBytes: number
    onProgress?: (pct: number, downloadedBytes: number, totalBytes: number | null, stage: string) => void
    isCanceled: () => boolean
  },
): Promise<DownloadHandle> {
  const caps = await ytdlpCapabilities()
  if (!caps.available) throw new Error(caps.error ?? 'yt-dlp is not installed on this server.')
  const outTemplate = path.join(targetDir, 'video.%(ext)s')
  const sizeLimit = Math.max(1, Math.floor(opts.maxBytes / 1_000_000))
  const args = [
    ...jsRuntimeArgs(),
    '-f', formatId,
    '--no-playlist',
    '--no-warnings',
    '--newline', // progress lines separated by \n
    '--no-mtime',
    '--max-filesize', `${sizeLimit}m`,
    '-o', outTemplate,
    url,
  ]
  if (config.ytdlpCookiesFile) args.unshift('--cookies', config.ytdlpCookiesFile)

  const signal = { aborted: false }
  const res = await run(args, {
    timeoutMs: opts.timeoutMs,
    signal,
    onLine: (line) => {
      if (opts.isCanceled()) {
        signal.aborted = true
      }
      const pctMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)% of\s+~?\s*([\d.]+)(KiB|MiB|GiB|TiB|B)/)
      if (pctMatch && opts.onProgress) {
        const pct = Math.min(99, parseFloat(pctMatch[1]))
        const mult: Record<string, number> = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 }
        const total = Math.round(parseFloat(pctMatch[2]) * (mult[pctMatch[3]] ?? 1))
        opts.onProgress(pct, Math.round((total * pct) / 100), total, 'downloading')
        return
      }
      if (opts.onProgress) {
        if (line.startsWith('[info] Downloading')) opts.onProgress(0, 0, null, 'resolving formats')
        else if (line.startsWith('[Merger]') || line.includes('Merging formats')) opts.onProgress(97, 0, null, 'merging audio+video')
        else if (line.startsWith('[ExtractAudio]')) opts.onProgress(98, 0, null, 'extracting audio')
      }
    },
  })
  if (signal.aborted) throw new Error('Canceled.')
  if (res.code !== 0) {
    if (stderrSummary(res.stderr).toLowerCase().includes('file is larger than max-filesize')) {
      throw new Error(`File exceeds the ${sizeLimit} MB limit configured for this panel (VIDEO_MAX_BYTES).`)
    }
    throw new Error(stderrSummary(res.stderr))
  }
  // find the produced file
  const files = readdirSync(targetDir)
    .filter((f) => f !== 'video.part' && !f.endsWith('.part') && !f.endsWith('.ytdl'))
    .map((f) => path.join(targetDir, f))
    .filter((f) => statSync(f).isFile() && statSync(f).size > 0)
  if (files.length === 0) throw new Error('yt-dlp finished but no output file was produced.')
  files.sort((a, b) => statSync(b).size - statSync(a).size)
  const best = files[0]
  // clean part files
  for (const f of readdirSync(targetDir)) {
    if (f.endsWith('.part') || f.endsWith('.ytdl')) rmSync(path.join(targetDir, f), { force: true })
  }
  return {
    filePath: best,
    fileName: path.basename(best),
    sizeBytes: statSync(best).size,
    formatId,
  }
}
