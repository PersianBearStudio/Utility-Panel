'use client'

import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { fmtBytes, type Capabilities } from './types'
import { Download, FileArchive, Globe, ListMusic, Radar, Video } from 'lucide-react'
import { useI18n } from '@/i18n'

export type SectionKey =
  | 'home'
  | 'downloads'
  | 'proxy'
  | 'archiver'
  | 'video'
  | 'music'
  | 'inspector'
  | 'system'
  | 'deploy'
  | 'users'

export function HomeSection({
  capabilities,
  onNavigate,
}: {
  capabilities: Capabilities
  onNavigate: (key: SectionKey) => void
}) {
  const { t } = useI18n()
  const features: Array<{
    key: SectionKey
    icon: typeof Download
    titleKey: 'home.fileDownloader.title' | 'home.webProxy.title' | 'home.archiver.title' | 'home.video.title' | 'home.music.title' | 'home.inspector.title'
    descriptionKey: 'home.fileDownloader.description' | 'home.webProxy.description' | 'home.archiver.description' | 'home.video.description' | 'home.music.description' | 'home.inspector.description'
    status: { label: string; ok: boolean }
  }> = [
    {
      key: 'downloads',
      icon: Download,
      titleKey: 'home.fileDownloader.title',
      descriptionKey: 'home.fileDownloader.description',
      status: { label: t('home.status.available'), ok: true },
    },
    {
      key: 'proxy',
      icon: Globe,
      titleKey: 'home.webProxy.title',
      descriptionKey: 'home.webProxy.description',
      status: { label: t('home.status.available'), ok: true },
    },
    {
      key: 'archiver',
      icon: FileArchive,
      titleKey: 'home.archiver.title',
      descriptionKey: 'home.archiver.description',
      status: { label: t('home.status.available'), ok: true },
    },
    {
      key: 'video',
      icon: Video,
      titleKey: 'home.video.title',
      descriptionKey: 'home.video.description',
      status: capabilities.features.video.enabled
        ? { label: `yt-dlp ${capabilities.features.video.version ?? ''}`, ok: true }
        : { label: t('home.status.ytdlpMissing'), ok: false },
    },
    {
      key: 'music',
      icon: ListMusic,
      titleKey: 'home.music.title',
      descriptionKey: 'home.music.description',
      status: capabilities.features.music.spotifyCredentials
        ? { label: t('home.status.fullMode'), ok: true }
        : { label: t('home.status.noSpotifyCredentials'), ok: true },
    },
    {
      key: 'inspector',
      icon: Radar,
      titleKey: 'home.inspector.title',
      descriptionKey: 'home.inspector.description',
      status: capabilities.features.inspector.enabled
        ? { label: t('home.status.chromiumReady'), ok: true }
        : { label: t('home.status.chromiumMissing'), ok: false },
    },
  ]

  return (
    <div className="space-y-6">
      <div className="rounded-xl border bg-gradient-to-br from-primary/10 via-transparent to-primary/5 p-6">
        <h1 className="text-2xl font-semibold tracking-tight">{t('home.title')}</h1>
        <p className="mt-1 text-sm text-muted-foreground max-w-2xl">
          {t('home.intro', { size: fmtBytes(capabilities.storage.bytes) })}
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {features.map((f) => (
          <Card
            key={f.key}
            className="cursor-pointer transition-colors hover:border-primary/40"
            onClick={() => onNavigate(f.key)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => e.key === 'Enter' && onNavigate(f.key)}
          >
            <CardContent className="p-5">
              <div className="flex items-start justify-between gap-2">
                <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <f.icon className="h-5 w-5" aria-hidden />
                </div>
                <Badge
                  variant="outline"
                  className={f.status.ok ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30' : 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30'}
                >
                  {f.status.label}
                </Badge>
              </div>
              <h2 className="mt-3 font-medium">{t(f.titleKey)}</h2>
              <p className="mt-1 text-sm text-muted-foreground">{t(f.descriptionKey)}</p>
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  )
}
