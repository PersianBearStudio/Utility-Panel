import { NextRequest, NextResponse } from 'next/server'
import { errJson, readJsonBody, requireAuth } from '@/lib/api'
import { isSoundcloudUrl, soundcloudResolve } from '@/lib/soundcloud'
import { parseSpotifyUrl, spotifyResolve } from '@/lib/spotify'

export const dynamic = 'force-dynamic'

/**
 * POST { url } -> { provider, kind, ... }
 *  - Spotify playlist/album/track URLs: metadata + tracks (no credentials needed)
 *  - Spotify profile URLs: needs SPOTIFY_CLIENT_ID/SECRET (free app credentials)
 *  - SoundCloud track/playlist/profile URLs: public web API
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  let body: { url?: string }
  try {
    body = await readJsonBody(req)
  } catch {
    return errJson('Invalid request body.')
  }
  const rawUrl = String(body.url ?? '').trim()
  if (!rawUrl) return errJson('Provide a playlist/profile URL.')

  try {
    if (isSoundcloudUrl(rawUrl)) {
      const resolved = await soundcloudResolve(rawUrl)
      return NextResponse.json({ provider: 'soundcloud', ...resolved })
    }
    if (parseSpotifyUrl(rawUrl)) {
      const resolved = await spotifyResolve(rawUrl)
      return NextResponse.json({ provider: 'spotify', ...resolved })
    }
    return errJson('Unsupported URL. Use a Spotify (open.spotify.com) or SoundCloud (soundcloud.com) link.')
  } catch (err: any) {
    return errJson(String(err?.message ?? err).slice(0, 500), 502)
  }
}
