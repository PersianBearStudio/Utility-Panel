import { NextRequest, NextResponse } from 'next/server'
import { errJson, readJsonBody, requireAuth } from '@/lib/api'
import { soundcloudPlaylist } from '@/lib/soundcloud'
import { spotifyPlaylistFromEmbed, spotifyPlaylistTracksFromApi, spotifyCredentialsConfigured } from '@/lib/spotify'

export const dynamic = 'force-dynamic'

/** POST { provider, id } -> full playlist with tracks */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  let body: { provider?: string; id?: string }
  try {
    body = await readJsonBody(req)
  } catch {
    return errJson('Invalid request body.')
  }
  const provider = String(body.provider ?? '')
  const id = String(body.id ?? '').trim()
  if (!id) return errJson('Provide a playlist id.')
  try {
    if (provider === 'soundcloud') {
      const data = await soundcloudPlaylist(Number(id))
      return NextResponse.json({ provider, kind: 'playlist', ...data })
    }
    if (provider === 'spotify') {
      if (spotifyCredentialsConfigured()) {
        try {
          const viaApi = await spotifyPlaylistTracksFromApi(id)
          return NextResponse.json({ provider, kind: 'playlist', playlist: viaApi, tracks: viaApi.tracks })
        } catch {
          /* fall back to embed */
        }
      }
      const playlist = await spotifyPlaylistFromEmbed(id)
      return NextResponse.json({ provider, kind: 'playlist', playlist, tracks: playlist.tracks })
    }
    return errJson('Unknown provider. Use "spotify" or "soundcloud".')
  } catch (err: any) {
    return errJson(String(err?.message ?? err).slice(0, 500), 502)
  }
}
