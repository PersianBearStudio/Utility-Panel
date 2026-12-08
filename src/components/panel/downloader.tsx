'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { Badge } from '@/components/ui/badge'
import { useToast } from '@/hooks/use-toast'
import { api, artifactUrl, fmtBytes, fmtDate, JobDTO, proxyHref } from './types'
import { useJobList } from './hooks'
import { Download, Link2, Loader2, Trash2, X } from 'lucide-react'
import { useI18n, localizeApiError } from '@/i18n'

const STATUS_BADGE: Record<string, string> = {
  running: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30',
  ready: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
  error: 'bg-red-500/15 text-red-600 dark:text-red-400 border-red-500/30',
  canceled: 'bg-zinc-500/15 text-zinc-500 border-zinc-500/30',
  expired: 'bg-zinc-500/15 text-zinc-500 border-zinc-500/30',
  pending: 'bg-zinc-500/15 text-zinc-500 border-zinc-500/30',
}

const STATUS_KEY: Record<string, 'jobs.status.running' | 'jobs.status.ready' | 'jobs.status.error' | 'jobs.status.canceled' | 'jobs.status.expired' | 'jobs.status.pending'> = {
  running: 'jobs.status.running',
  ready: 'jobs.status.ready',
  error: 'jobs.status.error',
  canceled: 'jobs.status.canceled',
  expired: 'jobs.status.expired',
  pending: 'jobs.status.pending',
}

export function StatusBadge({ status }: { status: string }) {
  const { t } = useI18n()
  return (
    <Badge variant="outline" className={STATUS_BADGE[status] ?? ''}>
      {STATUS_KEY[status] ? t(STATUS_KEY[status]) : status}
    </Badge>
  )
}

export function JobProgressRow({ job }: { job: JobDTO }) {
  const { t } = useI18n()
  return (
    <div className="space-y-1">
      <Progress
        value={job.status === 'ready' ? 100 : job.progress}
        className="h-1.5"
        aria-label={t('jobs.progress', { pct: job.progress })}
      />
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>{job.stage ?? job.status}</span>
        <span>
          {fmtBytes(job.sizeBytes)}
          {job.totalBytes ? ` / ${fmtBytes(job.totalBytes)}` : ''}
        </span>
      </div>
    </div>
  )
}

export function DownloaderSection({ maxBytes }: { maxBytes: number }) {
  const i18n = useI18n()
  const { t } = i18n
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const { toast } = useToast()
  const list = useJobList('/api/downloads')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!url || busy) return
    setBusy(true)
    try {
      await api('/api/downloads', { method: 'POST', body: JSON.stringify({ url }) })
      toast({ title: t('downloader.started'), description: t('downloader.startedDescription') })
      setUrl('')
      list.refresh()
    } catch (err: any) {
      toast({ title: t('downloader.couldNotStart'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setBusy(false)
    }
  }

  async function cancel(id: string) {
    try {
      await api(`/api/downloads/${id}`, { method: 'DELETE' })
      list.refresh()
    } catch (err: any) {
      toast({ title: t('downloader.cancelFailed'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Download className="h-4 w-4" aria-hidden /> {t('downloader.title')}
          </CardTitle>
          <CardDescription>{t('downloader.description', { max: fmtBytes(maxBytes) })}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="flex flex-col sm:flex-row gap-2">
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={t('downloader.urlPlaceholder')}
              disabled={busy}
              className="flex-1"
              aria-label={t('downloader.urlLabel')}
            />
            <Button type="submit" disabled={busy || !url.trim()}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Download className="h-4 w-4" aria-hidden />}
              {t('downloader.fetch')}
            </Button>
          </form>
        </CardContent>
      </Card>

      <div className="space-y-3">
        <h2 className="text-sm font-medium text-muted-foreground">{t('jobs.recent')}</h2>
        {list.loading ? (
          <p className="text-sm text-muted-foreground">{t('jobs.loading')}</p>
        ) : list.jobs.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('downloader.noneYet')}</p>
        ) : (
          list.jobs.map((job) => (
            <Card key={job.id}>
              <CardContent className="p-4 space-y-2">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-sm" title={job.label ?? job.url ?? ''}>
                      {job.label ?? job.url}
                    </p>
                    <p className="text-xs text-muted-foreground truncate" title={job.url ?? ''}>
                      {job.url}
                    </p>
                  </div>
                  <StatusBadge status={job.status} />
                </div>
                <JobProgressRow job={job} />
                {job.error && <p className="text-xs text-destructive">{job.error}</p>}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {job.status === 'ready' && (
                    <>
                      <Button asChild size="sm" variant="default">
                        <a href={artifactUrl('download', job.id)} download={job.fileName ?? undefined}>
                          <Download className="h-3.5 w-3.5 me-1" aria-hidden /> {t('downloader.saveFile')}
                        </a>
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          const link = `${window.location.origin}${proxyHref(job.url ?? '')}`
                          navigator.clipboard?.writeText(link)
                          toast({ title: t('downloader.proxiedCopied'), description: t('downloader.proxiedCopiedDescription') })
                        }}
                      >
                        <Link2 className="h-3.5 w-3.5 me-1" aria-hidden /> {t('downloader.copyProxied')}
                      </Button>
                    </>
                  )}
                  {(job.status === 'running' || job.status === 'pending') && (
                    <Button size="sm" variant="outline" onClick={() => cancel(job.id)}>
                      <X className="h-3.5 w-3.5 me-1" aria-hidden /> {t('downloader.cancel')}
                    </Button>
                  )}
                  {job.status !== 'running' && job.status !== 'pending' && (
                    <Button size="sm" variant="ghost" onClick={() => cancel(job.id)}>
                      <Trash2 className="h-3.5 w-3.5 me-1" aria-hidden /> {t('downloader.remove')}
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
