'use client'

import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/hooks/use-toast'
import { api, fmtBytes, type Capabilities } from './types'
import { Activity, Download, Loader2, Radar, Trash2 } from 'lucide-react'
import { useI18n, localizeApiError } from '@/i18n'

type Entry = {
  id: number
  url: string
  method: string
  resourceType: string
  status: number | null
  contentType: string | null
  transferredBytes: number | null
  contentLength: number | null
  requestHeaders: Record<string, string>
  responseHeaders: Record<string, string>
  ttfbMs: number | null
  totalMs: number | null
  fromCache: boolean
  remoteIp: string | null
  error: string | null
}

type Capture = {
  id: string
  url: string
  finalUrl: string
  title: string
  status: 'running' | 'ready' | 'error'
  entries: Entry[]
  consoleErrors: string[]
  screenshotBase64: string | null
  error: string | null
  pageLoadMs: number | null
}

const TYPE_COLORS: Record<string, string> = {
  document: 'bg-violet-500/15 text-violet-600 dark:text-violet-400 border-violet-500/30',
  script: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30',
  xhr: 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/30',
  fetch: 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/30',
  stylesheet: 'bg-sky-500/15 text-sky-600 dark:text-sky-400 border-sky-500/30',
  image: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
  font: 'bg-pink-500/15 text-pink-600 dark:text-pink-400 border-pink-500/30',
  media: 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30',
  websocket: 'bg-orange-500/15 text-orange-600 dark:text-orange-400 border-orange-500/30',
}

export function InspectorSection({ capabilities }: { capabilities: Capabilities }) {
  const i18n = useI18n()
  const { t } = i18n
  const [url, setUrl] = useState('')
  const [waitMs, setWaitMs] = useState('2000')
  const [scroll, setScroll] = useState(false)
  const [captureId, setCaptureId] = useState<string | null>(null)
  const [capture, setCapture] = useState<Capture | null>(null)
  const [filterType, setFilterType] = useState<string>('all')
  const [filterStatus, setFilterStatus] = useState<string>('all')
  const [search, setSearch] = useState('')
  const [detail, setDetail] = useState<Entry | null>(null)
  const [starting, setStarting] = useState(false)
  const { toast } = useToast()

  useEffect(() => {
    if (!captureId) return
    let stopped = false
    const tick = async () => {
      try {
        const data = await api<{ capture: Capture }>(`/api/inspect/${captureId}`)
        if (!stopped) setCapture(data.capture)
      } catch {
        /* keep last state */
      }
    }
    const first = setTimeout(tick, 0)
    const timer = setInterval(tick, 1000)
    return () => {
      stopped = true
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [captureId])

  const typeCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const e of capture?.entries ?? []) counts.set(e.resourceType, (counts.get(e.resourceType) ?? 0) + 1)
    return counts
  }, [capture])

  const totalTransferred = useMemo(
    () => (capture?.entries ?? []).reduce((sum, e) => sum + (e.transferredBytes ?? 0), 0),
    [capture],
  )

  const filtered = useMemo(() => {
    return (capture?.entries ?? []).filter((e) => {
      if (filterType !== 'all' && e.resourceType !== filterType) return false
      if (filterStatus !== 'all') {
        if (filterStatus === 'error' && !(e.status === null || e.status >= 400 || e.error)) return false
        if (filterStatus === 'ok' && !(e.status !== null && e.status < 400 && !e.error)) return false
      }
      if (search && !e.url.toLowerCase().includes(search.toLowerCase())) return false
      return true
    })
  }, [capture, filterType, filterStatus, search])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!url.trim() || starting) return
    setStarting(true)
    setCapture(null)
    try {
      const data = await api<{ id: string }>('/api/inspect', {
        method: 'POST',
        body: JSON.stringify({ url, waitMs: Number(waitMs) || 0, scroll }),
      })
      setCaptureId(data.id)
    } catch (err: any) {
      toast({ title: t('inspector.couldNotStart'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setStarting(false)
    }
  }

  if (!capabilities.features.inspector.enabled) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Radar className="h-4 w-4" aria-hidden /> {t('inspector.title')}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-600 dark:text-amber-400">
            {capabilities.features.inspector.error ?? t('inspector.notAvailable')}{' '}
            {capabilities.features.inspector.hint}
          </div>
        </CardContent>
      </Card>
    )
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Radar className="h-4 w-4" aria-hidden /> {t('inspector.title')}
          </CardTitle>
          <CardDescription>{t('inspector.description', { minutes: capabilities.features.inspector.ttlMinutes })}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={submit} className="flex flex-col sm:flex-row gap-2">
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={t('inspector.urlPlaceholder')}
              className="flex-1"
              aria-label={t('inspector.urlLabel')}
            />
            <Button type="submit" disabled={starting || !url.trim()}>
              {starting || capture?.status === 'running' ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              ) : (
                <Activity className="h-4 w-4 me-1" aria-hidden />
              )}
              {t('inspector.capture')}
            </Button>
          </form>
          <div className="flex flex-wrap gap-4 items-center">
            <div className="flex items-center gap-2">
              <Label htmlFor="wait" className="text-sm text-muted-foreground">{t('inspector.extraWait')}</Label>
              <Input id="wait" type="number" min={0} max={10000} step={500} value={waitMs} onChange={(e) => setWaitMs(e.target.value)} className="w-24" />
              <span className="text-xs text-muted-foreground">{t('inspector.ms')}</span>
            </div>
            <div className="flex items-center gap-2">
              <Switch id="scroll" checked={scroll} onCheckedChange={setScroll} aria-label={t('inspector.scroll')} />
              <Label htmlFor="scroll" className="text-sm text-muted-foreground">{t('inspector.scroll')}</Label>
            </div>
          </div>
        </CardContent>
      </Card>

      {capture && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            {[
              [t('inspector.stat.requests'), String(capture.entries.length)],
              [t('inspector.stat.transferred'), fmtBytes(totalTransferred)],
              [t('inspector.stat.pageLoad'), capture.pageLoadMs !== null ? `${(capture.pageLoadMs / 1000).toFixed(2)}s` : '—'],
              [t('inspector.stat.errors'), String(capture.entries.filter((e) => e.error || (e.status ?? 200) >= 400).length)],
              [t('inspector.stat.status'), capture.status],
            ].map(([label, value]) => (
              <div key={label} className="rounded-md border p-3">
                <div className="text-xl font-semibold">{value}</div>
                <div className="text-xs text-muted-foreground">{label}</div>
              </div>
            ))}
          </div>

          {capture.error && (
            <Card className="border-destructive/40">
              <CardContent className="p-4 text-sm text-destructive">{capture.error}</CardContent>
            </Card>
          )}

          <div className="grid md:grid-cols-4 gap-4">
            {capture.screenshotBase64 && (
              <div className="md:col-span-1">
                <p className="text-xs text-muted-foreground mb-2">{t('inspector.screenshot')}</p>
                <img
                  src={`data:image/jpeg;base64,${capture.screenshotBase64}`}
                  alt={t('inspector.screenshotOf', { title: capture.title || capture.url })}
                  className="w-full rounded-md border"
                />
              </div>
            )}
            <div className={capture.screenshotBase64 ? 'md:col-span-3' : 'md:col-span-4'}>
              <div className="flex flex-wrap gap-2 mb-2 items-center">
                <Select value={filterType} onValueChange={setFilterType}>
                  <SelectTrigger size="sm" className="w-32">
                    <SelectValue placeholder={t('inspector.col.type')} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('inspector.allTypes')}</SelectItem>
                    {[...typeCounts.keys()].sort().map((ty) => (
                      <SelectItem key={ty} value={ty}>
                        {ty} ({typeCounts.get(ty)})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={filterStatus} onValueChange={setFilterStatus}>
                  <SelectTrigger size="sm" className="w-32">
                    <SelectValue placeholder={t('inspector.col.status')} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('inspector.anyStatus')}</SelectItem>
                    <SelectItem value="ok">{t('inspector.successful')}</SelectItem>
                    <SelectItem value="error">{t('inspector.failed')}</SelectItem>
                  </SelectContent>
                </Select>
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t('inspector.filterUrl')}
                  className="flex-1 min-w-40 h-8"
                  aria-label={t('inspector.filterUrlLabel')}
                />
                <Button asChild size="sm" variant="outline">
                  <a href={`/api/inspect/${capture.id}?export=1`} download={`network-capture-${capture.id}.json`}>
                    <Download className="h-3.5 w-3.5 me-1" aria-hidden /> {t('inspector.exportJson')}
                  </a>
                </Button>
                <Button size="sm" variant="ghost" onClick={async () => { await api(`/api/inspect/${capture.id}`, { method: 'DELETE' }).catch(() => {}); setCapture(null); setCaptureId(null) }}>
                  <Trash2 className="h-3.5 w-3.5 me-1" aria-hidden /> {t('inspector.discard')}
                </Button>
              </div>
              <div className="rounded-md border overflow-hidden">
                <div className="overflow-x-auto max-h-[28rem] overflow-y-auto">
                  <table className="w-full text-xs font-mono">
                    <thead className="bg-muted/50 sticky top-0">
                      <tr>
                        <th className="p-2 text-start font-medium">{t('inspector.col.method')}</th>
                        <th className="p-2 text-start font-medium">{t('inspector.col.url')}</th>
                        <th className="p-2 text-start font-medium">{t('inspector.col.type')}</th>
                        <th className="p-2 text-start font-medium">{t('inspector.col.status')}</th>
                        <th className="p-2 text-end font-medium">{t('inspector.col.size')}</th>
                        <th className="p-2 text-end font-medium">{t('inspector.col.time')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.map((entry) => (
                        <tr
                          key={entry.id}
                          className="border-t cursor-pointer hover:bg-muted/40 transition-colors"
                          onClick={() => setDetail(entry)}
                        >
                          <td className="p-2 whitespace-nowrap">{entry.method}</td>
                          <td className="p-2 max-w-72 truncate" title={entry.url}>
                            {entry.url}
                          </td>
                          <td className="p-2">
                            <Badge variant="outline" className={TYPE_COLORS[entry.resourceType] ?? ''}>
                              {entry.resourceType}
                            </Badge>
                          </td>
                          <td className={`p-2 ${entry.error || (entry.status ?? 0) >= 400 ? 'text-destructive' : 'text-emerald-600 dark:text-emerald-400'}`}>
                            {entry.error ? entry.error.slice(0, 12) : entry.status ?? '—'}
                            {entry.fromCache && <span className="text-muted-foreground">{t('inspector.cache')}</span>}
                          </td>
                          <td className="p-2 text-end whitespace-nowrap">{fmtBytes(entry.transferredBytes)}</td>
                          <td className="p-2 text-end whitespace-nowrap">
                            {entry.totalMs !== null ? `${entry.totalMs} ms` : '—'}
                          </td>
                        </tr>
                      ))}
                      {filtered.length === 0 && (
                        <tr>
                          <td colSpan={6} className="p-4 text-center text-muted-foreground">
                            {capture.status === 'running' ? t('inspector.capturing') : t('inspector.noMatching')}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
              {capture.consoleErrors.length > 0 && (
                <div className="mt-3">
                  <p className="text-xs text-muted-foreground mb-1">{t('inspector.consoleErrors', { count: capture.consoleErrors.length })}</p>
                  <ScrollArea className="max-h-24 rounded-md border p-2">
                    <ul className="text-xs font-mono space-y-1">
                      {capture.consoleErrors.slice(0, 10).map((c, i) => (
                        <li key={i} className="text-destructive whitespace-pre-wrap">{c}</li>
                      ))}
                    </ul>
                  </ScrollArea>
                </div>
              )}
            </div>
          </div>
        </>
      )}

      <Dialog open={!!detail} onOpenChange={(o) => !o && setDetail(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="font-mono text-sm break-all flex items-center gap-2">
              <span>{detail?.method}</span>
              <Badge variant="outline" className={TYPE_COLORS[detail?.resourceType ?? ''] ?? ''}>{detail?.resourceType}</Badge>
              <span className={detail && (detail.error || (detail.status ?? 0) >= 400) ? 'text-destructive' : 'text-emerald-600 dark:text-emerald-400'}>{detail?.status ?? '—'}</span>
            </DialogTitle>
            <DialogDescription className="font-mono text-xs break-all">{detail?.url}</DialogDescription>
          </DialogHeader>
          {detail && (
            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {[
                  [t('inspector.detail.transferred'), fmtBytes(detail.transferredBytes)],
                  [t('inspector.detail.contentLength'), detail.contentLength !== null ? fmtBytes(detail.contentLength) : '—'],
                  [t('inspector.detail.ttfb'), detail.ttfbMs !== null ? `${detail.ttfbMs} ms` : '—'],
                  [t('inspector.detail.total'), detail.totalMs !== null ? `${detail.totalMs} ms` : '—'],
                ].map(([l, v]) => (
                  <div key={l} className="rounded-md border p-2">
                    <div className="font-semibold text-sm">{v}</div>
                    <div className="text-muted-foreground">{l}</div>
                  </div>
                ))}
              </div>
              {detail.remoteIp && (
                <p className="text-muted-foreground">
                  {t('inspector.detail.remoteIp', { ip: detail.remoteIp })}
                </p>
              )}
              {([
                [t('inspector.detail.requestHeaders'), detail.requestHeaders],
                [t('inspector.detail.responseHeaders'), detail.responseHeaders],
              ] as Array<[string, Record<string, string>]>).map(([title, headers]) => (
                <div key={title}>
                  <h3 className="font-medium mb-1">{title}</h3>
                  <ScrollArea className="max-h-40 rounded-md border p-2">
                    <table className="w-full font-mono">
                      <tbody>
                        {Object.entries(headers).map(([k, v]) => (
                          <tr key={k}>
                            <td className="py-0.5 pe-3 align-top whitespace-nowrap text-muted-foreground">{k}</td>
                            <td className="py-0.5 break-all">{v}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollArea>
                </div>
              ))}
              <p className="text-muted-foreground">{t('inspector.maskedNote')}</p>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
