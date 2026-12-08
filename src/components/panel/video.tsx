'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { useToast } from '@/hooks/use-toast'
import { api, artifactUrl, fmtBytes, fmtDate, fmtDuration, JobDTO } from './types'
import { useJobList, useJobPolling } from './hooks'
import { StatusBadge, JobProgressRow } from './downloader'
import { Clapperboard, Download, Film, Loader2, Trash2, Video } from 'lucide-react'
import { useI18n, localizeApiError } from '@/i18n'

type YtFormat = {
  id: string
  ext: string
  label: string
  height: number | null
  vcodec: string
  acodec: string
  filesize: number | null
  needsMerge: boolean
}

type YtMetadata = {
  title: string
  uploader: string | null
  durationSeconds: number | null
  thumbnail: string | null
  webpageUrl: string
  extractor: string
  formats: YtFormat[]
  isLive: boolean
}

export function VideoSection({ enabled, reason }: { enabled: boolean; reason: string | null }) {
  const i18n = useI18n()
  const { t } = i18n
  const [url, setUrl] = useState('')
  const [probing, setProbing] = useState(false)
  const [probeId, setProbeId] = useState<string | null>(null)
  const [downloadIds, setDownloadIds] = useState<string[]>([])
  const [starting, setStarting] = useState<string | null>(null)
  const { toast } = useToast()
  const list = useJobList('/api/videos', { intervalMs: 2500 })
  const probeJob = useJobPolling(probeId, (id) => `/api/videos/${id}`)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!url.trim() || probing) return
    setProbing(true)
    try {
      const data = await api<{ job: JobDTO }>('/api/videos', { method: 'POST', body: JSON.stringify({ url }) })
      setProbeId(data.job.id)
    } catch (err: any) {
      toast({ title: t('video.couldNotProbe'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setProbing(false)
    }
  }

  async function download(formatId: string) {
    if (!probeJob) return
    setStarting(formatId)
    try {
      const data = await api<{ job: JobDTO }>('/api/videos', {
        method: 'POST',
        body: JSON.stringify({ probeId: probeJob.id, format: formatId }),
      })
      setDownloadIds((ids) => [...ids, data.job.id])
      toast({ title: t('video.started'), description: t('video.startedDescription') })
    } catch (err: any) {
      toast({ title: t('video.couldNotStart'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setStarting(null)
    }
  }

  async function remove(id: string) {
    try {
      await api(`/api/videos/${id}`, { method: 'DELETE' })
      list.refresh()
    } catch (err: any) {
      toast({ title: t('video.removeFailed'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    }
  }

  const metadata: YtMetadata | undefined = (probeJob?.result as any)?.metadata
  const readyProbe = probeJob?.status === 'ready' && metadata

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Video className="h-4 w-4" aria-hidden /> {t('video.title')}
          </CardTitle>
          <CardDescription>{t('video.description')}</CardDescription>
        </CardHeader>
        <CardContent>
          {!enabled ? (
            <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-600 dark:text-amber-400">
              {reason ?? t('video.notInstalledDefault')}
            </div>
          ) : (
            <form onSubmit={submit} className="flex flex-col sm:flex-row gap-2">
              <Input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder={t('video.urlPlaceholder')}
                className="flex-1"
                aria-label={t('video.urlLabel')}
              />
              <Button type="submit" disabled={probing || !url.trim()}>
                {probing ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Film className="h-4 w-4 me-1" aria-hidden />}
                {t('video.lookUp')}
              </Button>
            </form>
          )}
        </CardContent>
      </Card>

      {readyProbe && (
        <Card>
          <CardContent className="p-4 space-y-3">
            <div className="flex gap-4">
              {metadata.thumbnail && (
                <img src={metadata.thumbnail} alt="" className="w-36 rounded-md object-cover aspect-video" />
              )}
              <div className="min-w-0 flex-1">
                <p className="font-medium text-sm">{metadata.title}</p>
                <p className="text-xs text-muted-foreground">
                  {metadata.uploader} · {fmtDuration((metadata.durationSeconds ?? 0) * 1000)} · {metadata.extractor}
                </p>
                {metadata.isLive && <p className="text-xs text-amber-500">{t('video.liveStream')}</p>}
              </div>
            </div>
            <div className="rounded-md border max-h-64 overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="bg-muted/50 sticky top-0">
                  <tr>
                    <th className="text-start p-2 font-medium">{t('video.format')}</th>
                    <th className="text-start p-2 font-medium hidden sm:table-cell">{t('video.size')}</th>
                    <th className="p-2 font-medium w-24">{t('video.action')}</th>
                  </tr>
                </thead>
                <tbody>
                  {[...metadata.formats].reverse().map((f) => (
                    <tr key={f.id} className="border-t">
                      <td className="p-2">{f.label}</td>
                      <td className="p-2 text-muted-foreground hidden sm:table-cell">
                        {f.filesize ? fmtBytes(f.filesize) : t('video.unknown')}
                        {f.needsMerge ? ` ${t('video.merges')}` : ''}
                      </td>
                      <td className="p-2">
                        <Button size="sm" variant="outline" className="w-full" disabled={starting === f.id} onClick={() => download(f.id)}>
                          {starting === f.id ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Download className="h-3 w-3 me-1" aria-hidden />}
                          {t('video.get')}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      {probeJob && probeJob.status === 'error' && (
        <Card className="border-destructive/40">
          <CardContent className="p-4 text-sm text-destructive">{probeJob.error}</CardContent>
        </Card>
      )}

      <div className="space-y-3">
        <h2 className="text-sm font-medium text-muted-foreground">{t('video.downloads')}</h2>
        {list.loading ? (
          <p className="text-sm text-muted-foreground">{t('jobs.loading')}</p>
        ) : list.jobs.filter((j) => j.type === 'video-download' || j.status === 'error').length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('video.noneYet')}</p>
        ) : (
          list.jobs
            .filter((j) => j.type === 'video-download')
            .map((job) => (
              <Card key={job.id}>
                <CardContent className="p-4 space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-sm">{job.label ?? job.url}</p>
                      <p className="text-xs text-muted-foreground truncate">{job.url}</p>
                    </div>
                    <StatusBadge status={job.status} />
                  </div>
                  <JobProgressRow job={job} />
                  {job.error && <p className="text-xs text-destructive">{job.error}</p>}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {job.status === 'ready' && (
                      <Button asChild size="sm">
                        <a href={artifactUrl('video', job.id)} download={job.fileName ?? undefined}>
                          <Download className="h-3.5 w-3.5 me-1" aria-hidden /> {t('video.save', { name: job.fileName ?? '', size: fmtBytes(job.sizeBytes) })}
                        </a>
                      </Button>
                    )}
                    {job.status !== 'ready' && job.status !== 'error' && (
                      <Button size="sm" variant="outline" onClick={() => remove(job.id)}>{t('video.cancel')}</Button>
                    )}
                    {(job.status === 'ready' || job.status === 'error' || job.status === 'canceled') && (
                      <Button size="sm" variant="ghost" onClick={() => remove(job.id)}>
                        <Trash2 className="h-3.5 w-3.5 me-1" aria-hidden /> {t('video.remove')}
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
