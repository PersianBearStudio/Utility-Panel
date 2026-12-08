'use client'

import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/hooks/use-toast'
import { api, fmtBytes, type Capabilities } from './types'
import { CloudCog, Info, KeyRound, Loader2, Recycle, Server, ShieldCheck } from 'lucide-react'
import { useI18n, localizeApiError } from '@/i18n'

type SystemInfo = {
  usageBytes: number
  usageHuman: string
  limits: Record<string, number>
  sweeper: { lastRun: number; lastDeleted: number }
}

export function SystemSection({ capabilities, openMode }: { capabilities: Capabilities; openMode: boolean }) {
  const i18n = useI18n()
  const { t } = i18n
  const [info, setInfo] = useState<SystemInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const { toast } = useToast()

  // change-password form
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [changing, setChanging] = useState(false)

  async function refresh() {
    try {
      setInfo(await api<SystemInfo>('/api/system'))
    } catch {
      /* ignore */
    }
  }
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial usage fetch; setState happens after async fetch
    refresh()
    const timer = setInterval(refresh, 5000)
    return () => clearInterval(timer)
  }, [])

  async function cleanup() {
    setBusy(true)
    try {
      const res = await api<{ deletedArtifacts: number }>('/api/system', { method: 'POST' })
      toast({ title: t('system.cleanupFinished'), description: t('system.cleanupFinishedDescription', { count: res.deletedArtifacts }) })
      refresh()
    } catch (err: any) {
      toast({ title: t('system.cleanupFailed'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setBusy(false)
    }
  }

  async function changePassword(e?: React.FormEvent) {
    e?.preventDefault()
    if (changing || !currentPassword || !newPassword) return
    if (newPassword !== confirmPassword) {
      toast({ title: t('system.passwordMismatch'), description: t('system.passwordMismatchDescription'), variant: 'destructive' })
      return
    }
    setChanging(true)
    try {
      await api('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      })
      toast({ title: t('system.passwordChanged'), description: t('system.passwordChangedDescription') })
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
    } catch (err: any) {
      toast({ title: t('system.passwordChangeFailed'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setChanging(false)
    }
  }

  const f = capabilities.features
  const rows: Array<[string, boolean, string]> = [
    [t('system.features.downloader'), f.downloader.enabled, t('system.features.downloaderNote', { max: fmtBytes(f.downloader.maxBytes), ttl: f.downloader.ttlMinutes })],
    [t('system.features.proxy'), f.proxy.enabled, t('system.features.proxyNote')],
    [t('system.features.archiver'), f.archiver.enabled, t('system.features.archiverNote', { max: f.archiver.maxPages })],
    [t('system.features.video'), f.video.enabled, f.video.enabled ? t('system.features.videoNote', { info: `yt-dlp ${f.video.version}${f.video.ffmpeg ? ' + ffmpeg' : ''}` }) : f.video.error ?? t('system.features.videoUnavailable')],
    [t('system.features.music'), f.music.enabled, f.music.spotifyCredentials ? t('system.features.musicNoteCreds') : t('system.features.musicNoteNoCreds')],
    [t('system.features.inspector'), f.inspector.enabled, f.inspector.enabled ? t('system.features.inspectorNote', { ttl: f.inspector.ttlMinutes }) : t('system.features.inspectorMissing')],
  ]

  return (
    <div className="space-y-6">
      {!openMode && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <KeyRound className="h-4 w-4" aria-hidden /> {t('system.account')}
            </CardTitle>
            <CardDescription>{t('system.accountDescription')}</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={changePassword} className="space-y-3 max-w-md">
              <div className="space-y-1.5">
                <Label htmlFor="cur-pw">{t('system.currentPassword')}</Label>
                <Input
                  id="cur-pw"
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  disabled={changing}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-pw">{t('system.newPassword')}</Label>
                <Input
                  id="new-pw"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder={t('system.newPasswordPlaceholder')}
                  disabled={changing}
                  required
                  minLength={8}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="confirm-pw">{t('system.confirmPassword')}</Label>
                <Input
                  id="confirm-pw"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  disabled={changing}
                  required
                  minLength={8}
                />
              </div>
              <Button type="submit" disabled={changing || !currentPassword || !newPassword || !confirmPassword}>
                {changing ? <Loader2 className="h-4 w-4 animate-spin me-1" aria-hidden /> : null}
                {t('system.changePassword')}
              </Button>
              <p className="text-xs text-muted-foreground">{t('system.passwordNote')}</p>
            </form>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Server className="h-4 w-4" aria-hidden /> {t('system.server')}
          </CardTitle>
          <CardDescription>{t('system.serverDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              [t('system.storageInUse'), info?.usageHuman ?? '…'],
              [t('system.lastSweep'), info?.sweeper.lastRun ? new Date(info.sweeper.lastRun).toLocaleTimeString() : t('system.sweepPending')],
              [t('system.cleanedLastSweep'), String(info?.sweeper.lastDeleted ?? '…')],
              [t('system.edition'), t('system.editionFull')],
            ].map(([label, value]) => (
              <div key={label} className="rounded-md border p-3">
                <div className="text-lg font-semibold">{value}</div>
                <div className="text-xs text-muted-foreground">{label}</div>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap gap-3">
            <Button onClick={cleanup} disabled={busy} size="sm">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin me-1" aria-hidden /> : <Recycle className="h-3.5 w-3.5 me-1" aria-hidden />}
              {t('system.cleanupNow')}
            </Button>
            <Button variant="outline" size="sm" onClick={refresh}>
              {t('system.refresh')}
            </Button>
          </div>
          <ul className="text-xs text-muted-foreground space-y-1 list-disc ps-4">
            <li>{t('system.note1')}</li>
            <li>{t('system.note2', { hours: info?.limits.jobHistoryHours ?? 24 })}</li>
            <li>{t('system.note3')}</li>
          </ul>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <CloudCog className="h-4 w-4" aria-hidden /> {t('system.featureStatus')}
          </CardTitle>
          <CardDescription>{t('system.featureStatusDescription')}</CardDescription>
        </CardHeader>
        <CardContent>
          <table className="w-full text-sm">
            <tbody>
              {rows.map(([name, ok, note]) => (
                <tr key={name} className="border-b last:border-0">
                  <td className="py-2 pe-3">
                    <span className={ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}>●</span>
                  </td>
                  <td className="py-2 pe-3 font-medium whitespace-nowrap">{name}</td>
                  <td className="py-2 text-muted-foreground">{note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <ShieldCheck className="h-4 w-4" aria-hidden /> {t('system.security')}
          </CardTitle>
        </CardHeader>
        <CardContent className="text-sm text-muted-foreground space-y-2">
          <p className="flex gap-2">
            <Info className="h-4 w-4 shrink-0 mt-0.5" aria-hidden />
            {t('system.securityNote1')}
          </p>
          <p className="flex gap-2">
            <Info className="h-4 w-4 shrink-0 mt-0.5" aria-hidden />
            {t('system.securityNote2')}
          </p>
        </CardContent>
      </Card>
    </div>
  )
}
