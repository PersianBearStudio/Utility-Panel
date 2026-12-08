'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ScrollArea } from '@/components/ui/scroll-area'
import { useToast } from '@/hooks/use-toast'
import { api, artifactUrl, fmtBytes, fmtDate } from './types'
import { useJobList } from './hooks'
import { StatusBadge, JobProgressRow } from './downloader'
import { Archive, Download, ExternalLink, FileArchive, Loader2 } from 'lucide-react'
import { useI18n, localizeApiError } from '@/i18n'

type Report = {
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

export function ArchiverSection({ defaultPages, defaultRobots }: { defaultPages: number; defaultRobots: boolean }) {
  const i18n = useI18n()
  const { t } = i18n
  const [url, setUrl] = useState('')
  const [maxPages, setMaxPages] = useState(String(defaultPages))
  const [respectRobots, setRespectRobots] = useState(defaultRobots)
  const [busy, setBusy] = useState(false)
  const [reportJobId, setReportJobId] = useState<string | null>(null)
  const [report, setReport] = useState<Report | null>(null)
  const { toast } = useToast()
  const list = useJobList('/api/archives', { intervalMs: 2500 })

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!url.trim() || busy) return
    setBusy(true)
    try {
      await api('/api/archives', {
        method: 'POST',
        body: JSON.stringify({ url, maxPages: Number(maxPages) || undefined, respectRobots }),
      })
      toast({ title: t('archiver.started'), description: t('archiver.startedDescription') })
    } catch (err: any) {
      toast({ title: t('archiver.couldNotStart'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: string) {
    try {
      await api(`/api/archives/${id}`, { method: 'DELETE' })
      list.refresh()
    } catch (err: any) {
      toast({ title: t('archiver.removeFailed'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    }
  }

  function openReport(jobId: string, result: any) {
    setReportJobId(jobId)
    setReport(result?.report ?? null)
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <FileArchive className="h-4 w-4" aria-hidden /> {t('archiver.title')}
          </CardTitle>
          <CardDescription>{t('archiver.description')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={submit} className="flex flex-col sm:flex-row gap-2">
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={t('archiver.urlPlaceholder')}
              className="flex-1"
              aria-label={t('archiver.urlLabel')}
            />
            <Button type="submit" disabled={busy || !url.trim()}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Archive className="h-4 w-4 me-1" aria-hidden />}
              {t('archiver.archive')}
            </Button>
          </form>
          <div className="flex flex-col sm:flex-row gap-4 items-start sm:items-center">
            <div className="flex items-center gap-2">
              <Label htmlFor="pages" className="text-sm text-muted-foreground">{t('archiver.pagesToSave')}</Label>
              <Input
                id="pages"
                type="number"
                min={1}
                max={30}
                value={maxPages}
                onChange={(e) => setMaxPages(e.target.value)}
                className="w-20"
              />
            </div>
            <div className="flex items-center gap-2">
              <Switch id="robots" checked={respectRobots} onCheckedChange={setRespectRobots} aria-label={t('archiver.respectRobotsAria')} />
              <Label htmlFor="robots" className="text-sm text-muted-foreground">{t('archiver.respectRobotsLabel')}</Label>
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="space-y-3">
        <h2 className="text-sm font-medium text-muted-foreground">{t('archiver.archives')}</h2>
        {list.loading ? (
          <p className="text-sm text-muted-foreground">{t('jobs.loading')}</p>
        ) : list.jobs.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('archiver.noneYet')}</p>
        ) : (
          list.jobs.map((job) => {
            const rep = (job.result as any)?.report as Report | undefined
            return (
              <Card key={job.id}>
                <CardContent className="p-4 space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-sm">{job.label ?? job.url}</p>
                      <p className="text-xs text-muted-foreground truncate">{job.url}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      {rep && (
                        <Badge variant="outline" className={rep.offlineAssessment === 'full' ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30' : 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30'}>
                          {rep.offlineAssessment === 'full' ? t('archiver.fullyOffline') : t('archiver.partial')}
                        </Badge>
                      )}
                      <StatusBadge status={job.status} />
                    </div>
                  </div>
                  <JobProgressRow job={job} />
                  {job.error && <p className="text-xs text-destructive">{job.error}</p>}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {job.status === 'ready' && (
                      <>
                        <Button asChild size="sm">
                          <a href={artifactUrl('archive', job.id)} download="site.zip">
                            <Download className="h-3.5 w-3.5 me-1" aria-hidden /> {t('archiver.downloadZip', { size: fmtBytes(job.sizeBytes) })}
                          </a>
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => openReport(job.id, job.result)}>
                          <ExternalLink className="h-3.5 w-3.5 me-1" aria-hidden /> {t('archiver.viewReport')}
                        </Button>
                      </>
                    )}
                    {job.status !== 'ready' && job.status !== 'error' && (
                      <Button size="sm" variant="outline" onClick={() => remove(job.id)}>{t('archiver.cancel')}</Button>
                    )}
                    {(job.status === 'ready' || job.status === 'error' || job.status === 'canceled') && (
                      <Button size="sm" variant="ghost" onClick={() => remove(job.id)}>{t('archiver.remove')}</Button>
                    )}
                    <span className="ms-auto text-xs text-muted-foreground">{fmtDate(job.createdAt)}</span>
                  </div>
                </CardContent>
              </Card>
            )
          })
        )}
      </div>

      <Dialog open={!!report} onOpenChange={(o) => !o && setReport(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('archiver.report.title')}</DialogTitle>
            <DialogDescription>{report ? new URL(report.seedUrl).hostname : ''}</DialogDescription>
          </DialogHeader>
          {report && (
            <div className="space-y-4 text-sm">
              <div className="rounded-md border bg-muted/40 p-3 text-xs leading-relaxed">{report.assessmentNote}</div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {[
                  [t('archiver.report.pages'), report.totals.pages],
                  [t('archiver.report.assets'), report.totals.assets],
                  [t('archiver.report.totalSize'), fmtBytes(report.totals.bytes)],
                  [t('archiver.report.failures'), report.totals.failures],
                ].map(([label, value]) => (
                  <div key={String(label)} className="rounded-md border p-3">
                    <div className="text-xl font-semibold">{value}</div>
                    <div className="text-xs text-muted-foreground">{label}</div>
                  </div>
                ))}
              </div>
              {report.skippedByRobots.length > 0 && (
                <div>
                  <h3 className="font-medium mb-1">{t('archiver.report.skippedByRobots', { count: report.skippedByRobots.length })}</h3>
                  <p className="text-xs text-muted-foreground">{report.skippedByRobots.slice(0, 5).join(', ')}…</p>
                </div>
              )}
              <div>
                <h3 className="font-medium mb-1">{t('archiver.report.pagesList', { count: report.pages.length })}</h3>
                <ScrollArea className="max-h-40">
                  <ul className="space-y-1 text-xs">
                    {report.pages.map((p, i) => (
                      <li key={i} className="flex items-center justify-between gap-2">
                        <span className="truncate">{p.title ?? p.url}</span>
                        <span className={p.status === 'ok' ? 'text-emerald-500' : 'text-destructive'}>{p.status}</span>
                      </li>
                    ))}
                  </ul>
                </ScrollArea>
              </div>
              <div>
                <h3 className="font-medium mb-1">{t('archiver.report.assetsList', { count: report.assets.length })}</h3>
                <ScrollArea className="max-h-40">
                  <ul className="space-y-1 text-xs">
                    {report.assets.map((a, i) => (
                      <li key={i} className="flex items-center justify-between gap-2">
                        <span className="truncate">{a.file || a.url}</span>
                        <span className="text-muted-foreground whitespace-nowrap">
                          {a.kind} · {fmtBytes(a.bytes)} {a.status !== 'ok' ? `· ${a.status}` : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                </ScrollArea>
              </div>
              {report.externalRefs.length > 0 && (
                <div>
                  <h3 className="font-medium mb-1">{t('archiver.report.externalRefs', { count: report.externalRefs.length })}</h3>
                  <p className="text-xs text-muted-foreground mb-1">{t('archiver.report.externalRefsNote')}</p>
                  <ScrollArea className="max-h-40">
                    <ul className="space-y-1 text-xs font-mono break-all">
                      {report.externalRefs.map((u, i) => (
                        <li key={i}>{u}</li>
                      ))}
                    </ul>
                  </ScrollArea>
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
