/**
 * Spotify module.
 *
 * Two access paths, both public and legal (no DRM circumvention - Spotify
 * audio itself is encrypted and is NEVER downloaded):
 *
 * 1. WITHOUT credentials: the public embed pages (open.spotify.com/embed/...)
 *    expose playlist/album/track metadata, cover art, and 30-second public
 *    preview MP3s (the same samples the Spotify web player plays).
 * 2. WITH credentials (SPOTIFY_CLIENT_ID/SECRET, free Spotify app):
 *    the official Web API. NOTE (February 2026): Spotify removed
 *    GET /users/{user_id} and GET /users/{user_id}/playlists for standard
 *    apps - profile browsing now only works for apps with Extended Quota.
 *    GET /playlists/{id}/tracks was renamed to /playlists/{id}/items and
 *    playlist contents are only returned for playlists the authenticated
 *    user owns or collaborates on; for arbitrary public playlists the embed
 *    page remains the reliable source. See docs/MUSIC.md.
 *
 * Full track audio is only available on Spotify's encrypted streaming and
 * cannot and will not be exported.
 */
import { guardedFetch } from './fetcher.ts'
import { config } from './config.ts'

export type SpotifyTrack = {
  id: string
  title: string
  artist: string
  durationMs: number
  isPlayable: boolean
  playabilityReason?: string
  previewUrl: string | null
}

export type SpotifyPlaylist = {
  id: string
  name: string
  coverUrl: string | null
  ownerName: string | null
  trackCount: number
  source: 'embed' | 'web-api'
}

export type SpotifyParsedUrl =
  | { kind: 'playlist'; id: string }
  | { kind: 'album'; id: string }
  | { kind: 'track'; id: string }
  | { kind: 'user'; id: string }
  | null

/** Error thrown for Web API responses; `status` lets callers branch precisely. */
export class SpotifyApiError extends Error {
  status: number
  retryAfterMs: number | null
  constructor(message: string, status: number, retryAfterMs: number | null = null) {
    super(message)
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

/** Shared, accurate explanation of Spotify's February 2026 API change. */
export const PROFILE_REMOVAL_EXPLANATION =
  'Since February 2026, Spotify no longer returns other users\' profiles or public playlists to third-party apps ' +
  '(only apps approved for Extended Quota keep access). Playlist, album and track links continue to work without credentials.'

export function parseSpotifyUrl(raw: string): SpotifyParsedUrl {
  const t = raw.trim()
  // spotify:playlist:37i9dQZF1DXcBWIGoYBM5M
  const uri = t.match(/^spotify:(playlist|album|track|user):([a-zA-Z0-9]+)$/)
  if (uri) return { kind: uri[1] as any, id: uri[2] }
  let u: URL
  try {
    u = new URL(t)
  } catch {
    return null
  }
  if (u.hostname !== 'open.spotify.com' && u.hostname !== 'embed.spotify.com') return null
  const parts = u.pathname.split('/').filter(Boolean)
  if (parts.length >= 2 && ['playlist', 'album', 'track', 'user', 'embed'].includes(parts[0])) {
    if (parts[0] === 'embed') {
      // open.spotify.com/embed/playlist/<id>
      if (parts.length >= 3 && ['playlist', 'album', 'track'].includes(parts[1])) {
        return { kind: parts[1] as any, id: parts[2] }
      }
      return null
    }
    return { kind: parts[0] as any, id: parts[1] }
  }
  return null
}

function trackFromEmbed(t: any): SpotifyTrack {
  const id = String(t?.uri ?? '').split(':').pop() ?? t?.uid ?? ''
  return {
    id,
    title: t?.title ?? 'Unknown title',
    artist: t?.subtitle ?? 'Unknown artist',
    durationMs: t?.duration ?? 0,
    isPlayable: t?.isPlayable ?? true,
    playabilityReason: t?.playabilityReason,
    previewUrl: t?.audioPreview?.url ?? null,
  }
}

async function fetchEmbed(kind: 'playlist' | 'album' | 'track', id: string): Promise<any> {
  const res = await guardedFetch(`https://open.spotify.com/embed/${kind}/${id}`, {
    timeoutMs: 20_000,
    headers: { accept: 'text/html' },
  })
  if (!res.response.ok) {
    throw new Error(`Spotify returned HTTP ${res.response.status} for this ${kind}. Is the link public?`)
  }
  const html = await res.response.text()
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([^<]+)<\/script>/)
  if (!m) throw new Error('Spotify embed page did not contain track data (layout may have changed).')
  const data = JSON.parse(m[1])
  const entity = data?.props?.pageProps?.state?.data?.entity
  if (!entity || (!entity.trackList && !entity.uri)) throw new Error('Spotify embed page did not contain track data.')
  return entity
}

export async function spotifyPlaylistFromEmbed(id: string): Promise<SpotifyPlaylist & { tracks: SpotifyTrack[] }> {
  const entity = await fetchEmbed('playlist', id)
  const tracks = (entity.trackList ?? []).map(trackFromEmbed)
  return {
    id,
    name: entity.title ?? entity.name ?? 'Spotify playlist',
    coverUrl: entity.coverArt?.sources?.[0]?.url ?? null,
    ownerName: entity.subtitle ?? null,
    trackCount: tracks.length,
    source: 'embed',
    tracks,
  }
}

// ---- official Web API (optional credentials) -------------------------------------

let tokenCache: { token: string; expiresAt: number } | null = null

/** Test hook: clear the cached token + discovery state between unit tests. */
export function _resetSpotifyForTests(): void {
  tokenCache = null
}

export function spotifyCredentialsConfigured(): boolean {
  return !!(config.spotifyClientId && config.spotifyClientSecret)
}

export async function spotifyApiToken(): Promise<string> {
  if (tokenCache && tokenCache.expiresAt > Date.now() + 30_000) return tokenCache.token
  if (!spotifyCredentialsConfigured()) {
    throw new SpotifyApiError(
      'Spotify credentials are not configured. Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET to use Spotify Web API features.',
      0,
    )
  }
  const basic = Buffer.from(`${config.spotifyClientId}:${config.spotifyClientSecret}`).toString('base64')
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  })
  if (!res.ok) {
    let code = ''
    try {
      code = String((await res.json())?.error ?? '')
    } catch {
      /* non-json body */
    }
    if (res.status === 400 || res.status === 401 || code === 'invalid_client') {
      // Never echo credentials back - only the API's own error code.
      throw new SpotifyApiError(
        `Spotify rejected the configured app credentials (HTTP ${res.status}, ${code || 'invalid_client'}). ` +
          'Check SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET.',
        res.status,
      )
    }
    throw new SpotifyApiError(`Spotify token request failed (HTTP ${res.status}).`, res.status)
  }
  const data: any = await res.json()
  tokenCache = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 }
  return tokenCache.token
}

async function apiGet(path: string, opts: { allowRetry?: boolean } = {}): Promise<any> {
  const token = await spotifyApiToken()
  const res = await fetch(`https://api.spotify.com/v1${path}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (res.ok) return res.json()
  if (res.status === 401 && opts.allowRetry !== false) {
    // cached token expired server-side: refresh once and retry once
    tokenCache = null
    return apiGet(path, { allowRetry: false })
  }
  let code = ''
  try {
    code = String((await res.json())?.error?.message ?? '')
  } catch {
    /* non-json body */
  }
  if (res.status === 429) {
    const ra = Number(res.headers.get('retry-after') ?? 0)
    const wait = Number.isFinite(ra) && ra > 0 ? ` Retry after ~${ra}s.` : ''
    throw new SpotifyApiError(`Spotify API rate limit reached (HTTP 429).${wait}`, 429, (ra || 5) * 1000)
  }
  throw new SpotifyApiError(
    `Spotify API ${path} failed (HTTP ${res.status}).${code ? ` ${code.slice(0, 160)}` : ''}`,
    res.status,
  )
}

/**
 * Public playlists of a profile.
 *
 * Requires credentials AND (since February 2026) an app approved for Extended
 * Quota - Spotify removed this endpoint for standard apps with no replacement.
 * Callers should map 403/404 SpotifyApiErrors to a clear removal explanation.
 */
export async function spotifyUserPlaylists(userId: string): Promise<SpotifyPlaylist[]> {
  const data = await apiGet(`/users/${encodeURIComponent(userId)}/playlists?limit=50`)
  return (data.items ?? [])
    .filter((p: any) => p)
    .map((p: any) => ({
      id: p.id,
      name: p.name,
      coverUrl: p.images?.[0]?.url ?? null,
      ownerName: p.owner?.display_name ?? null,
      trackCount:
        p.tracks?.total ?? p.items?.total ?? 0 /* Feb 2026 field rename: tracks -> items */,
      source: 'web-api' as const,
    }))
}

/**
 * Full playlist data via the Web API (requires credentials).
 *
 * Post-Feb-2026 the track listing endpoint was renamed /tracks -> /items with
 * new field names, and playlist contents are only served for playlists the
 * authenticated user owns/collaborates on. Extended-Quota apps keep the old
 * endpoint. Both shapes are tried; when neither yields contents this throws
 * so the caller can fall back to the public embed page.
 */
export async function spotifyPlaylistTracksFromApi(id: string): Promise<SpotifyPlaylist & { tracks: SpotifyTrack[] }> {
  const meta = await apiGet(`/playlists/${encodeURIComponent(id)}`)
  let items: any = null
  try {
    // pre-Feb-2026 endpoint (still live for Extended Quota apps)
    items = await apiGet(`/playlists/${encodeURIComponent(id)}/tracks?limit=100`)
  } catch {
    /* removed for this app - try the renamed endpoint */
  }
  if (!items) {
    // renamed endpoint (standard apps): contents only for owned/collaborated playlists
    items = await apiGet(`/playlists/${encodeURIComponent(id)}/items?limit=100`)
  }
  const raw: any[] = items?.items ?? []
  const tracks: SpotifyTrack[] = raw
    .map((it: any) => {
      const t = it?.track ?? it?.item // old shape: .track | new shape: .item
      if (!t || !t.name) return null
      return {
        id: t.id ?? '',
        title: t.name,
        artist: (t.artists ?? []).map((a: any) => a.name).join(', ') || 'Unknown artist',
        durationMs: t.duration_ms ?? 0,
        isPlayable: t.is_playable !== false,
        previewUrl: t.preview_url ?? null,
      } as SpotifyTrack
    })
    .filter((t: SpotifyTrack | null): t is SpotifyTrack => !!t)
  if (tracks.length === 0) {
    throw new SpotifyApiError(
      'Spotify no longer returns playlist contents to this app (February 2026 Web API change).',
      403,
    )
  }
  return {
    id,
    name: meta.name ?? 'Spotify playlist',
    coverUrl: meta.images?.[0]?.url ?? null,
    ownerName: meta.owner?.display_name ?? null,
    trackCount: meta.tracks?.total ?? meta.items?.total ?? tracks.length,
    source: 'web-api',
    tracks,
  }
}

/** Map Spotify Web API failures to precise, actionable messages. */
function explainProfileApiError(err: any): Error {
  if (err instanceof SpotifyApiError && (err.status === 403 || err.status === 404)) {
    return new Error(
      `Spotify removed profile browsing from its Web API in February 2026, so this app cannot list that profile (HTTP ${err.status}). ` +
        `${PROFILE_REMOVAL_EXPLANATION} Tip: open the profile on spotify.com, open one of its playlists and paste that playlist link here.`,
    )
  }
  if (err instanceof SpotifyApiError && err.status === 429) return err
  return err
}

/** Best-effort: credentials + Web API when available, embed page otherwise. */
export async function spotifyResolve(rawUrl: string): Promise<{
  kind: 'profile' | 'playlist' | 'album' | 'track'
  profilePlaylists?: SpotifyPlaylist[]
  playlist?: SpotifyPlaylist & { tracks: SpotifyTrack[] }
}> {
  const parsed = parseSpotifyUrl(rawUrl)
  if (!parsed) throw new Error('Not a Spotify URL. Use open.spotify.com playlist/album/track/user links or spotify: URIs.')
  if (parsed.kind === 'user') {
    if (!spotifyCredentialsConfigured()) {
      throw new Error(
        'Profile browsing needs Spotify app credentials (free): create an app at developer.spotify.com, then set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET. ' +
          PROFILE_REMOVAL_EXPLANATION,
      )
    }
    try {
      const playlists = await spotifyUserPlaylists(parsed.id)
      return { kind: 'profile', profilePlaylists: playlists }
    } catch (err: any) {
      throw explainProfileApiError(err)
    }
  }
  if (parsed.kind === 'playlist') {
    if (spotifyCredentialsConfigured()) {
      try {
        return { kind: 'playlist', playlist: await spotifyPlaylistTracksFromApi(parsed.id) }
      } catch {
        // fall through to embed - the reliable public source for arbitrary playlists
      }
    }
    return { kind: 'playlist', playlist: await spotifyPlaylistFromEmbed(parsed.id) }
  }
  if (parsed.kind === 'album' || parsed.kind === 'track') {
    const entity = await fetchEmbed(parsed.kind, parsed.id)
    const tracks = (entity.trackList ?? []).map(trackFromEmbed)
    const single: SpotifyTrack =
      tracks.length > 0
        ? tracks[0]
        : {
            id: parsed.id,
            title: entity.title ?? 'Unknown title',
            artist: entity.subtitle ?? 'Unknown artist',
            durationMs: entity.duration ?? 0,
            isPlayable: true,
            previewUrl: null,
          }
    return {
      kind: parsed.kind,
      playlist: {
        id: parsed.id,
        name: entity.title ?? `Spotify ${parsed.kind}`,
        coverUrl: entity.coverArt?.sources?.[0]?.url ?? null,
        ownerName: entity.subtitle ?? null,
        trackCount: tracks.length || 1,
        source: 'embed',
        tracks: tracks.length > 0 ? tracks : [single],
      },
    }
  }
  throw new Error('Unsupported Spotify URL.')
}

/** Download a 30-second preview MP3 (the public sample, NOT the full song). */
export async function fetchPreview(previewUrl: string): Promise<Buffer> {
  const res = await guardedFetch(previewUrl, { timeoutMs: 30_000 })
  if (!res.response.ok) throw new Error(`Preview download failed (HTTP ${res.response.status}).`)
  return Buffer.from(await res.response.arrayBuffer())
}
