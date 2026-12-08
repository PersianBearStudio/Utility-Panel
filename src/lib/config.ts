/**
 * Central configuration: every tunable comes from environment variables with
 * safe defaults. No credentials are ever hardcoded. Authentication is handled
 * by the account system (User/Session tables) - see src/lib/auth.ts.
 */

function intEnv(name: string, def: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return def
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n)) return def
  return Math.min(Math.max(n, min), max)
}

function strEnv(name: string, def = ''): string {
  const raw = process.env[name]
  return raw === undefined ? def : raw
}

function boolEnv(name: string, def: boolean): boolean {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return def
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())
}

const MIB = 1024 * 1024

export const config = {
  appName: 'Utility Panel',
  version: '1.2.0',
  edition: 'full' as const,

  /** Where temporary artifacts live. Deleted automatically after their TTL. */
  dataDir: strEnv('DATA_DIR', 'data'),

  // ---- temp storage limits -------------------------------------------------
  maxDownloadBytes: intEnv('MAX_DOWNLOAD_BYTES', 2 * 1024 * MIB, 1024), // 2 GiB
  downloadTtlMinutes: intEnv('DOWNLOAD_TTL_MINUTES', 60, 1),
  archiveTtlMinutes: intEnv('ARCHIVE_TTL_MINUTES', 120, 1),
  videoTtlMinutes: intEnv('VIDEO_TTL_MINUTES', 120, 1),
  musicTtlMinutes: intEnv('MUSIC_TTL_MINUTES', 60, 1),
  /** Job records and orphaned directories older than this are purged. */
  jobHistoryHours: intEnv('JOB_HISTORY_HOURS', 24, 1),

  // ---- outbound fetch behaviour ---------------------------------------------
  fetchTimeoutMs: intEnv('FETCH_TIMEOUT_MS', 60_000, 1000),
  maxRedirects: intEnv('FETCH_MAX_REDIRECTS', 5, 0, 10),
  userAgent:
    strEnv('FETCH_USER_AGENT') ||
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 UtilityPanel/1.0',

  // ---- archiver -------------------------------------------------------------
  archiveDefaultPages: intEnv('ARCHIVE_DEFAULT_PAGES', 5, 1),
  archiveMaxPages: intEnv('ARCHIVE_MAX_PAGES', 30, 1),
  archiveMaxBytes: intEnv('ARCHIVE_MAX_BYTES', 512 * MIB, MIB),
  archiveRespectRobots: boolEnv('ARCHIVE_RESPECT_ROBOTS', true),

  // ---- video (yt-dlp) ---------------------------------------------------------
  ytdlpPath: strEnv('YTDLP_PATH', 'yt-dlp'),
  ytdlpCookiesFile: strEnv('YTDLP_COOKIES_FILE', ''),
  videoMaxBytes: intEnv('VIDEO_MAX_BYTES', 4 * 1024 * MIB, MIB),

  // ---- music ------------------------------------------------------------------
  spotifyClientId: strEnv('SPOTIFY_CLIENT_ID', ''),
  spotifyClientSecret: strEnv('SPOTIFY_CLIENT_SECRET', ''),
  soundcloudClientId: strEnv('SOUNDCLOUD_CLIENT_ID', ''),

  // ---- inspector ---------------------------------------------------------------
  playwrightChromiumPath: strEnv('PLAYWRIGHT_CHROMIUM_PATH', ''),
  inspectorMaxWaitMs: intEnv('INSPECTOR_MAX_WAIT_MS', 30_000, 1000),
  /** Inspector captures are kept in memory only, for this long. */
  inspectorTtlMinutes: intEnv('INSPECTOR_TTL_MINUTES', 30, 1),
}

// NOTE (v1.1.0): authentication moved from the fixed PANEL_PASSWORD secret to
// username/password accounts (User + Session tables, one-time initial setup).
// The old PANEL_PASSWORD and SESSION_SECRET variables are no longer used.

export function bytesHuman(bytes: number | bigint | null | undefined): string {
  const b = typeof bytes === 'bigint' ? Number(bytes) : (bytes ?? 0)
  if (!Number.isFinite(b) || b <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), units.length - 1)
  return `${(b / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}
