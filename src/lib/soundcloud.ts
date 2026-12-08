/**
 * SoundCloud module (public web API, no account required).
 *
 * The public API needs a client_id. New app registrations are closed, so the
 * module discovers the current web player's client_id from the soundcloud.com
 * homepage assets (the same id the browser player uses) and caches it for 24h.
 * Set SOUNDCLOUD_CLIENT_ID to pin a known id.
 *
 * Downloads use the progressive MP3/HLS transcoding the public API exposes for
 * playback (a stream capture of publicly playable audio). Tracks the platform
 * marks non-downloadable are still streamable through the public player - the
 * panel only fetches what that player fetches, with clear labelling.
 *
 * KNOWN LIMITATION: soundcloud.com sits behind aggressive bot protection that
 * blocks many datacenter IP ranges with HTTP 403. From a blocked host every
 * SoundCloud request fails until you route egress elsewhere or the block
 * lifts - this is a platform-side restriction (see docs/TROUBLESHOOTING.md).
 */
import { guardedFetch } from './fetcher.ts'
import { config } from './config.ts'

const API = 'https://api-v2.soundcloud.com'

export type ScTrack = {
  id: number
  title: string
  artist: string
  artworkUrl: string | null
  durationMs: number
  downloadable: boolean
  hasProgressiveMp3: boolean
  permalinkUrl: string
}

export type ScPlaylist = {
  id: number
  title: string
  artworkUrl: string | null
  trackCount: number
  permalinkUrl: string
}

// ---- client_id discovery ------------------------------------------------------
let idCache: { id: string; expiresAt: number } | null = null

export async function soundcloudClientId(): Promise<string> {
  if (config.soundcloudClientId) return config.soundcloudClientId
  if (idCache && idCache.expiresAt > Date.now()) return idCache.id
  try {
    const home = await guardedFetch('https://soundcloud.com/', {
      timeoutMs: 20_000,
      headers: { accept: 'text/html' },
    })
    if (!home.response.ok) {
      throw new Error(
        `soundcloud.com returned HTTP ${home.response.status} - this host's IP is likely blocked by the platform (common for datacenter IPs).`,
      )
    }
    const html = await home.response.text()
    let scripts = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map((m) => m[1])
      .map((src) => new URL(src, 'https://soundcloud.com/').toString())
    // The player bundles (*.sndcdn.com/assets/*) carry the client_id; consent
    // and telemetry scripts never do. Try the app bundles first, then the rest.
    const isAppBundle = (u: string) => /\.sndcdn\.com\/assets\//.test(u)
    scripts = [...scripts.filter(isAppBundle), ...scripts.filter((u) => !isAppBundle(u))]
    // Scan candidates until one yields an id (budget guards against huge pages).
    let downloaded = 0
    for (const scriptUrl of scripts.slice(0, 20)) {
      try {
        const res = await guardedFetch(scriptUrl, { timeoutMs: 20_000 })
        if (!res.response.ok) continue
        const text = await res.response.text()
        downloaded += text.length
        const m = text.match(/client_id\s*[:=]\s*"([a-zA-Z0-9]{28,45})"/)
        if (m) {
          idCache = { id: m[1], expiresAt: Date.now() + 24 * 3600_000 }
          return m[1]
        }
        if (downloaded > 25 * 1024 * 1024) break // scanned enough
      } catch {
        /* try next script */
      }
    }
    throw new Error('Could not find a SoundCloud client_id in the web player assets. Set SOUNDCLOUD_CLIENT_ID manually.')
  } catch (err: any) {
    if (err?.message?.includes('blocked by the platform')) throw err
    throw new Error(
      `SoundCloud discovery failed: ${err?.message ?? 'network error'}. ` +
        'If this host is IP-blocked (HTTP 403), set SOUNDCLOUD_CLIENT_ID from a browser session.',
    )
  }
}

async function apiGet(path: string): Promise<any> {
  const clientId = await soundcloudClientId()
  const res = await guardedFetch(`${API}${path}${path.includes('?') ? '&' : '?'}client_id=${encodeURIComponent(clientId)}`, {
    timeoutMs: 25_000,
    headers: { accept: 'application/json' },
  })
  if (res.response.status === 401 || res.response.status === 403) {
    idCache = null // force re-discovery next time
    throw new Error(
      `SoundCloud rejected the client_id (HTTP ${res.response.status}). Try again in a moment - if it persists, set SOUNDCLOUD_CLIENT_ID.`,
    )
  }
  if (!res.response.ok) {
    throw new Error(`SoundCloud API error (HTTP ${res.response.status}).`)
  }
  return res.response.json()
}

export function isSoundcloudUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.hostname === 'soundcloud.com' || u.hostname === 'www.soundcloud.com' || u.hostname === 'm.soundcloud.com' || u.hostname === 'api-v2.soundcloud.com'
  } catch {
    return false
  }
}

function mapTrack(t: any): ScTrack {
  const progressive = (t?.media?.transcodings ?? []).find(
    (tr: any) => tr?.format?.protocol === 'progressive' && tr?.format?.mime_type?.startsWith('audio/mpeg'),
  )
  return {
    id: t?.id ?? 0,
    title: t?.title ?? 'Unknown title',
    artist: t?.user?.username ?? t?.publisher_metadata?.artist ?? 'Unknown artist',
    artworkUrl: t?.artwork_url ? t.artwork_url.replace(/-\w+(?=\.\w+$)/, '-t300x300') : null,
    durationMs: t?.duration ?? 0,
    downloadable: !!t?.downloadable && !!t?.has_downloads_left,
    hasProgressiveMp3: !!progressive,
    permalinkUrl: t?.permalink_url ?? `https://soundcloud.com/${t?.user?.permalink}/${t?.permalink}`,
  }
}

export async function soundcloudResolve(rawUrl: string): Promise<
  | { kind: 'track'; track: ScTrack }
  | { kind: 'playlist'; playlist: ScPlaylist; tracks: ScTrack[] }
  | { kind: 'profile'; profile: { id: number; username: string; avatarUrl: string | null; permalinkUrl: string }; playlists: ScPlaylist[] }
> {
  const url = new URL(rawUrl)
  url.hostname = 'soundcloud.com'
  const data = await apiGet(`/resolve?url=${encodeURIComponent(url.toString())}`)
  if (data?.kind === 'track') {
    return { kind: 'track', track: mapTrack(data) }
  }
  if (data?.kind === 'playlist') {
    const tracks = (data.tracks ?? []).map(mapTrack)
    return {
      kind: 'playlist',
      playlist: {
        id: data.id,
        title: data.title ?? 'SoundCloud playlist',
        artworkUrl: data.artwork_url ?? null,
        trackCount: data.track_count ?? tracks.length,
        permalinkUrl: data.permalink_url ?? rawUrl,
      },
      tracks,
    }
  }
  if (data?.kind === 'user') {
    const playlistsData = await apiGet(`/users/${data.id}/playlists?limit=50`)
    const playlists: ScPlaylist[] = (playlistsData?.collection ?? []).map((p: any) => ({
      id: p.id,
      title: p.title ?? 'Untitled',
      artworkUrl: p.artwork_url ?? null,
      trackCount: p.track_count ?? 0,
      permalinkUrl: p.permalink_url ?? '',
    }))
    return {
      kind: 'profile',
      profile: {
        id: data.id,
        username: data.username ?? 'Unknown',
        avatarUrl: data.avatar_url ?? null,
        permalinkUrl: data.permalink_url ?? rawUrl,
      },
      playlists,
    }
  }
  throw new Error('This SoundCloud URL is not a track, playlist, or public profile.')
}

export async function soundcloudPlaylist(id: number): Promise<{ playlist: ScPlaylist; tracks: ScTrack[] }> {
  const data = await apiGet(`/playlists/${id}`)
  const tracks = (data?.tracks ?? []).map(mapTrack)
  return {
    playlist: {
      id: data.id,
      title: data.title ?? 'SoundCloud playlist',
      artworkUrl: data.artwork_url ?? null,
      trackCount: data.track_count ?? tracks.length,
      permalinkUrl: data.permalink_url ?? '',
    },
    tracks,
  }
}

/** Resolve the public progressive MP3 stream URL for a track. */
export async function soundcloudStreamUrl(trackId: number): Promise<string | null> {
  const clientId = await soundcloudClientId()
  const data = await apiGet(`/tracks/${trackId}`)
  const progressive = (data?.media?.transcodings ?? []).find(
    (tr: any) => tr?.format?.protocol === 'progressive' && tr?.format?.mime_type?.startsWith('audio/mpeg'),
  )
  if (!progressive) return null
  const res = await guardedFetch(`${progressive.url}?client_id=${encodeURIComponent(clientId)}`, {
    timeoutMs: 25_000,
    headers: { accept: 'application/json' },
  })
  if (!res.response.ok) throw new Error(`Stream endpoint failed (HTTP ${res.response.status}).`)
  const stream = await res.response.json()
  return stream?.url ?? null
}
