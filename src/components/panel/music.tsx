'use client'

import { useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { ScrollArea } from '@/components/ui/scroll-area'
import { useToast } from '@/hooks/use-toast'
import { api, artifactUrl, fmtBytes, fmtDate, fmtDuration, JobDTO } from './types'
import { useJobList } from './hooks'
import { StatusBadge, JobProgressRow } from './downloader'
import { Download, ListMusic, Loader2, Music2, Play, RefreshCw, Users } from 'lucide-react'
import { useI18n, localizeApiError } from '@/i18n'

type Track = {
  provider: 'spotify' | 'soundcloud'
  id: string
  title: string
  artist: string
  durationMs?: number
  previewUrl?: string | null
  hasProgressiveMp3?: boolean
  downloadable?: boolean
}

type ResolveResult = {
  provider: 'spotify' | 'soundcloud'
  kind: 'profile' | 'playlist' | 'track' | 'album'
  profile?: { id: number | string; username: string; avatarUrl: string | null; permalinkUrl: string }
  profilePlaylists?: Array<{ id: string; name: string; coverUrl: string | null; ownerName: string | null; trackCount: number }>
  playlists?: Array<{ id: number; title: string; artworkUrl: string | null; trackCount: number; permalinkUrl: string }>
  playlist?: { id: string | number; name: string; coverUrl: string | null; ownerName: string | null; trackCount: number; tracks?: Track[] }
  tracks?: Track[]
}

export function MusicSection() {
  const i18n = useI18n()
  const { t } = i18n
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [resolved, setResolved] = useState<ResolveResult | null>(null)
  const [selected, setSelected] = useState<Record<string, Track>>({})
  const [activePlaylist, setActivePlaylist] = useState<{ name: string } | null>(null)
  const [includeAudio, setIncludeAudio] = useState(true)
  const [exporting, setExporting] = useState(false)
  const { toast } = useToast()
  const list = useJobList('/api/music/export', { intervalMs: 2500 })

  const tracks: Track[] = useMemo(() => {
    const list = resolved?.tracks ?? resolved?.playlist?.tracks ?? []
    const provider = resolved?.provider ?? 'spotify'
    return list.map((t) => ({ ...t, provider: (t.provider ?? provider) as Track['provider'] }))
  }, [resolved])
  const allSelected = tracks.length > 0 && tracks.every((tr) => selected[keyOf(tr)])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!url.trim() || busy) return
    setBusy(true)
    setResolved(null)
    setSelected({})
    try {
      const data = await api<ResolveResult>('/api/music/resolve', { method: 'POST', body: JSON.stringify({ url }) })
      setResolved(data)
      const list = data.tracks ?? data.playlist?.tracks ?? []
      if (list.length) setActivePlaylist({ name: data.playlist?.name ?? data.profile?.username ?? t('music.tracks') })
    } catch (err: any) {
      toast({ title: t('music.couldNotRead'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setBusy(false)
    }
  }

  async function openPlaylist(provider: string, id: string) {
    setBusy(true)
    setResolved(null)
    try {
      const data = await api<ResolveResult>('/api/music/playlist', { method: 'POST', body: JSON.stringify({ provider, id }) })
      setResolved({ ...data, provider: provider as any, kind: 'playlist' })
      if (data.tracks?.length) setActivePlaylist({ name: data.playlist?.name ?? t('music.tracks') })
      setSelected({})
    } catch (err: any) {
      toast({ title: t('music.couldNotOpenPlaylist'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setBusy(false)
    }
  }

  function keyOf(t: Track): string {
    return `${t.provider}:${t.id}`
  }

  function toggle(tr: Track) {
    const key = keyOf(tr)
    setSelected((prev) => {
      const copy = { ...prev }
      if (copy[key]) delete copy[key]
      else copy[key] = tr
      return copy
    })
  }

  function toggleAll() {
    if (allSelected) setSelected({})
    else setSelected(Object.fromEntries(tracks.map((tr) => [keyOf(tr), tr])))
  }

  async function exportSelection() {
    const chosen = Object.values(selected)
    if (chosen.length === 0) return
    setExporting(true)
    try {
      await api('/api/music/export', {
        method: 'POST',
        body: JSON.stringify({
          playlistName: activePlaylist?.name ?? 'selection',
          tracks: chosen.map((tr) => ({ ...tr, includeAudio })),
        }),
      })
      toast({ title: t('music.exportStarted'), description: t('music.exportStartedDescription', { count: chosen.length }) })
    } catch (err: any) {
      toast({ title: t('music.exportFailed'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setExporting(false)
    }
  }

  const scTracks = tracks.filter((tr) => tr.provider === 'soundcloud')
  const scExportable = scTracks.filter((tr) => tr.hasProgressiveMp3).length
  const spTracks = tracks.filter((tr) => tr.provider === 'spotify')
  const spPreviewable = spTracks.filter((tr) => tr.previewUrl).length

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <ListMusic className="h-4 w-4" aria-hidden /> {t('music.title')}
          </CardTitle>
          <CardDescription>{t('music.description')}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="flex flex-col sm:flex-row gap-2">
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={t('music.urlPlaceholder')}
              className="flex-1"
              aria-label={t('music.urlLabel')}
            />
            <Button type="submit" disabled={busy || !url.trim()}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Music2 className="h-4 w-4 me-1" aria-hidden />}
              {t('music.lookUp')}
            </Button>
          </form>
        </CardContent>
      </Card>

      {/* profile results */}
      {resolved?.kind === 'profile' && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <Users className="h-4 w-4" aria-hidden />
              {t('music.publicPlaylists', { name: resolved.profile?.username ?? t('music.profile') })}
            </CardTitle>
            <CardDescription>{t('music.choosePlaylist')}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-2">
            {(resolved.provider === 'spotify' ? resolved.profilePlaylists ?? [] : resolved.playlists ?? []).map((p: any) => (
              <button
                key={String(p.id)}
                onClick={() => openPlaylist(resolved.provider, String(p.id))}
                className="flex items-center gap-3 rounded-lg border p-3 text-start hover:bg-muted/50 transition-colors"
              >
                {p.coverUrl ?? p.artworkUrl ? (
                  <img src={p.coverUrl ?? p.artworkUrl} alt="" className="h-12 w-12 rounded object-cover" />
                ) : (
                  <div className="h-12 w-12 rounded bg-muted flex items-center justify-center">
                    <Music2 className="h-5 w-5 text-muted-foreground" aria-hidden />
                  </div>
                )}
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{p.name ?? p.title}</p>
                  <p className="text-xs text-muted-foreground">{p.trackCount} {t('music.tracks')}</p>
                </div>
              </button>
            ))}
          </CardContent>
        </Card>
      )}

      {/* track list */}
      {tracks.length > 0 && (
        <Card>
          <CardHeader>
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div>
                <CardTitle className="text-base">{activePlaylist?.name}</CardTitle>
                <CardDescription>
                  {tracks.length} {t('music.tracks')} ·{' '}
                  {resolved?.provider === 'spotify'
                    ? t('music.tracksWithPreviews', { count: spPreviewable })
                    : t('music.tracksWithStreams', { count: scExportable })}
                </CardDescription>
              </div>
              <div className="flex items-center gap-2">
                <Switch id="include-audio" checked={includeAudio} onCheckedChange={setIncludeAudio} aria-label={t('music.includeAudioLabel')} />
                <Label htmlFor="include-audio" className="text-sm text-muted-foreground">{t('music.includeAudio')}</Label>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={allSelected} onCheckedChange={toggleAll} aria-label={t('music.selectAllTracks')} />
                {t('music.selectAll')}
              </label>
              <Button size="sm" disabled={exporting || Object.keys(selected).length === 0} onClick={exportSelection}>
                {exporting ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <Download className="h-3.5 w-3.5 me-1" aria-hidden />}
                {t('music.exportSelected', { count: Object.keys(selected).length })}
              </Button>
            </div>
            <ScrollArea className="max-h-96">
              <ul className="divide-y">
                {tracks.map((tr, i) => {
                  const key = keyOf(tr)
                  const audioOk = tr.provider === 'spotify' ? !!tr.previewUrl : !!tr.hasProgressiveMp3
                  return (
                    <li key={key} className="flex items-center gap-3 py-2">
                      <span className="w-6 text-end text-xs text-muted-foreground">{i + 1}</span>
                      <Checkbox checked={!!selected[key]} onCheckedChange={() => toggle(tr)} aria-label={t('music.selectTrack', { title: tr.title })} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm">{tr.title}</p>
                        <p className="truncate text-xs text-muted-foreground">{tr.artist}</p>
                      </div>
                      <span className="text-xs text-muted-foreground">{fmtDuration(tr.durationMs)}</span>
                      {tr.provider === 'spotify' && tr.previewUrl && (
                        <a
                          href={tr.previewUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="rounded-md border p-1.5 hover:bg-muted transition-colors"
                          aria-label={t('music.playPreview', { title: tr.title })}
                          title={t('music.previewTitle')}
                        >
                          <Play className="h-3.5 w-3.5" aria-hidden />
                        </a>
                      )}
                      <Badge variant="outline" className={audioOk ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30' : 'bg-zinc-500/10 text-zinc-500 border-zinc-500/30'}>
                        {tr.provider === 'spotify' ? (audioOk ? t('music.badge.preview') : t('music.badge.metadata')) : audioOk ? t('music.badge.stream') : t('music.badge.metadata')}
                      </Badge>
                    </li>
                  )
                })}
              </ul>
            </ScrollArea>
            <p className="text-xs text-muted-foreground">{t('music.exportNote')}</p>
          </CardContent>
        </Card>
      )}

      {/* exports */}
      <div className="space-y-3">
        <h2 className="text-sm font-medium text-muted-foreground">{t('music.exports')}</h2>
        {list.loading ? (
          <p className="text-sm text-muted-foreground">{t('jobs.loading')}</p>
        ) : list.jobs.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('music.noExports')}</p>
        ) : (
          list.jobs.map((job: JobDTO) => (
            <Card key={job.id}>
              <CardContent className="p-4 space-y-2">
                <div className="flex items-start justify-between gap-3">
                  <p className="font-medium text-sm">{job.label}</p>
                  <StatusBadge status={job.status} />
                </div>
                <JobProgressRow job={job} />
                {job.error && <p className="text-xs text-destructive">{job.error}</p>}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {job.status === 'ready' && (
                    <Button asChild size="sm">
                      <a href={artifactUrl('music', job.id)} download="music-export.zip">
                        <Download className="h-3.5 w-3.5 me-1" aria-hidden /> {t('music.saveZip', { size: fmtBytes(job.sizeBytes) })}
                      </a>
                    </Button>
                  )}
                  <span className="ms-auto text-xs text-muted-foreground">{fmtDate(job.createdAt)}</span>
                </div>
              </CardContent>
            </Card>
          ))
        )}
      </div>
    </div>
  )
}
