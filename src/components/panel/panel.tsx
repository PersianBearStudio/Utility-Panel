'use client'

import { useCallback, useEffect, useState } from 'react'
import { LoginView } from './login-view'
import { HomeSection, type SectionKey } from './home'
import { DownloaderSection } from './downloader'
import { ProxySection } from './proxy'
import { ArchiverSection } from './archiver'
import { VideoSection } from './video'
import { MusicSection } from './music'
import { InspectorSection } from './inspector'
import { SystemSection } from './system'
import { UsersSection } from './users'
import { DeploySection } from './deploy'
import { api, fmtBytes, type Capabilities, type SessionResponse, type SessionUser } from './types'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import {
  CloudCog,
  Download,
  FileArchive,
  Globe,
  LayoutDashboard,
  ListMusic,
  LogOut,
  Moon,
  Radar,
  Rocket,
  Server,
  Sun,
  UserCircle,
  Users,
  Video,
} from 'lucide-react'

// adminOnly: only ADMINs once accounts exist (open mode hides nothing it needs)
// ownerOrAdmin: visible to the implicit open-mode owner AND to ADMINs,
// hidden from USER accounts (the Deployment Center acts on the whole install)
const NAV: Array<{ key: SectionKey; labelKey: 'nav.overview' | 'nav.downloads' | 'nav.proxy' | 'nav.archiver' | 'nav.video' | 'nav.music' | 'nav.inspector' | 'nav.system' | 'nav.deploy' | 'nav.users'; icon: typeof Download; adminOnly?: boolean; ownerOrAdmin?: boolean }> = [
  { key: 'home', labelKey: 'nav.overview', icon: LayoutDashboard },
  { key: 'downloads', labelKey: 'nav.downloads', icon: Download },
  { key: 'proxy', labelKey: 'nav.proxy', icon: Globe },
  { key: 'archiver', labelKey: 'nav.archiver', icon: FileArchive },
  { key: 'video', labelKey: 'nav.video', icon: Video },
  { key: 'music', labelKey: 'nav.music', icon: ListMusic },
  { key: 'inspector', labelKey: 'nav.inspector', icon: Radar },
  { key: 'system', labelKey: 'nav.system', icon: Server },
  { key: 'deploy', labelKey: 'nav.deploy', icon: Rocket, ownerOrAdmin: true },
  { key: 'users', labelKey: 'nav.users', icon: Users, adminOnly: true },
]

/** Sections hidden from USER accounts (open mode acts as owner). */
function canSee(
  item: { adminOnly?: boolean; ownerOrAdmin?: boolean },
  sessionUser: SessionUser | null,
  openMode: boolean,
): boolean {
  if (item.ownerOrAdmin) return sessionUser?.role === 'ADMIN' || openMode
  if (item.adminOnly) return sessionUser?.role === 'ADMIN' && !openMode
  return true
}

function useTheme() {
  const [dark, setDark] = useState(() =>
    typeof window === 'undefined' ? true : localStorage.getItem('panel-theme') !== 'light',
  )
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    localStorage.setItem('panel-theme', dark ? 'dark' : 'light')
  }, [dark])
  return { dark, toggle: () => setDark((d) => !d) }
}

/** EN / FA switcher - persists the choice; pure UI state, no reload. */
function LanguageSwitcher() {
  const { lang, setLang, t } = useI18n()
  return (
    <div
      className="inline-flex items-center rounded-md border text-xs"
      role="group"
      aria-label={t('header.language')}
    >
      <button
        onClick={() => setLang('en')}
        aria-pressed={lang === 'en'}
        title={t('header.english')}
        className={cn(
          'px-2 py-1 rounded-s-md transition-colors',
          lang === 'en' ? 'bg-primary text-primary-foreground font-medium' : 'text-muted-foreground hover:bg-muted',
        )}
      >
        EN
      </button>
      <button
        onClick={() => setLang('fa')}
        aria-pressed={lang === 'fa'}
        title={t('header.persian')}
        className={cn(
          'px-2 py-1 rounded-e-md transition-colors font-medium',
          lang === 'fa' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted',
        )}
      >
        فا
      </button>
    </div>
  )
}

export function Panel() {
  const { t } = useI18n()
  const [phase, setPhase] = useState<'checking' | 'login' | 'ready'>('checking')
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null)
  const [sessionUser, setSessionUser] = useState<SessionUser | null>(null)
  // open mode: no accounts exist -> the panel runs without sign-in
  const [openMode, setOpenMode] = useState(false)
  // deep link from the proxy shim: /?proxy=/api/proxy%3Fu%3D...
  // (lazy initializers: safe because SSR only renders the "checking" spinner)
  const [initialProxySeed] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null
    const params = new URLSearchParams(window.location.search)
    const proxy = params.get('proxy')
    if (!proxy) return null
    try {
      const u = new URL(window.location.origin + proxy)
      const target = u.searchParams.get('u')
      return target ? decodeURIComponent(target) : null
    } catch {
      return null
    }
  })
  const [proxySeed, setProxySeed] = useState<string | null>(initialProxySeed)
  const [section, setSection] = useState<SectionKey>(() => (initialProxySeed ? 'proxy' : 'home'))
  const { dark, toggle } = useTheme()

  useEffect(() => {
    if (initialProxySeed) window.history.replaceState({}, '', window.location.pathname)
  }, [initialProxySeed])

  const checkSession = useCallback(async () => {
    try {
      const s = await api<SessionResponse>('/api/auth/session')
      if (!s.authenticated || !s.user) {
        setSessionUser(null)
        setOpenMode(false)
        setPhase('login')
        return
      }
      setSessionUser(s.user)
      setOpenMode(!!s.openMode)
      const caps = await api<Capabilities>('/api/capabilities')
      setCapabilities(caps)
      setPhase('ready')
    } catch {
      setSessionUser(null)
      setOpenMode(false)
      setPhase('login')
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- checkSession is async; setState happens after await
    checkSession()
  }, [checkSession])

  async function logout() {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {})
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- intentional full reload: drops every client cache/state after logout
    window.location.href = '/'
  }

  if (phase === 'checking') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <CloudCog className="h-6 w-6 animate-pulse text-muted-foreground" aria-label={t('loading.app')} />
      </div>
    )
  }

  if (phase === 'login') {
    return <LoginView onAuthenticated={() => {
      setPhase('checking')
      checkSession()
    }} />
  }

  return (
    <div className="min-h-screen flex flex-col bg-background">
      {/* header */}
      <header className="sticky top-0 z-40 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/75">
        <div className="mx-auto flex h-14 max-w-7xl items-center gap-3 px-4">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <CloudCog className="h-4 w-4" aria-hidden />
            </div>
            <span className="font-semibold tracking-tight">{t('app.name')}</span>
            <span className="hidden sm:inline rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
              {capabilities?.edition === 'full' ? t('header.fullEdition') : ''}
            </span>
          </div>
          <div className="ms-auto flex items-center gap-2">
            {sessionUser && !openMode && (
              <span className="hidden sm:inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs text-muted-foreground" title={t('header.signedInAs', { user: sessionUser.username })}>
                <UserCircle className="h-3.5 w-3.5" aria-hidden />
                {sessionUser.username}
                {sessionUser.role === 'ADMIN' && (
                  <span className="rounded-full bg-primary text-primary-foreground px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide">{t('header.admin')}</span>
                )}
              </span>
            )}
            {capabilities && (
              <span className="hidden md:inline text-xs text-muted-foreground">
                {t('header.tempStorage', { size: fmtBytes(capabilities.storage.bytes) })}
              </span>
            )}
            <LanguageSwitcher />
            <button
              className="inline-flex h-9 w-9 items-center justify-center rounded-md hover:bg-muted transition-colors"
              onClick={toggle}
              aria-label={dark ? t('header.toLight') : t('header.toDark')}
            >
              {dark ? <Sun className="h-4 w-4" aria-hidden /> : <Moon className="h-4 w-4" aria-hidden />}
            </button>
            {!openMode && (
              <button
                className="inline-flex h-9 w-9 items-center justify-center rounded-md hover:bg-muted transition-colors"
                onClick={logout}
                aria-label={t('header.signOut')}
                title={t('header.signOut')}
              >
                <LogOut className="h-4 w-4" aria-hidden />
              </button>
            )}
          </div>
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-7xl flex-1 gap-6 px-4 py-6">
        {/* sidebar (desktop) */}
        <nav className="hidden md:flex w-48 shrink-0 flex-col gap-1" aria-label={t('nav.sections')}>
          {NAV.filter((item) => canSee(item, sessionUser, openMode)).map((item) => (
            <button
              key={item.key}
              onClick={() => setSection(item.key)}
              className={cn(
                'flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors text-start',
                section === item.key
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground',
              )}
              aria-current={section === item.key ? 'page' : undefined}
            >
              <item.icon className="h-4 w-4 shrink-0" aria-hidden />
              {t(item.labelKey)}
            </button>
          ))}
        </nav>

        {/* mobile tabs */}
        <div className="fixed bottom-0 start-0 end-0 z-40 md:hidden border-t bg-background/95 backdrop-blur">
          <nav className="flex overflow-x-auto" aria-label={t('nav.sections')}>
            {NAV.filter((item) => canSee(item, sessionUser, openMode)).map((item) => (
              <button
                key={item.key}
                onClick={() => setSection(item.key)}
                className={cn(
                  'flex min-w-16 flex-col items-center gap-1 px-3 py-2.5 text-[10px] transition-colors',
                  section === item.key ? 'text-primary' : 'text-muted-foreground',
                )}
                aria-current={section === item.key ? 'page' : undefined}
              >
                <item.icon className="h-4 w-4" aria-hidden />
                {t(item.labelKey)}
              </button>
            ))}
          </nav>
        </div>

        <main className="min-w-0 flex-1 pb-20 md:pb-0">
          {section === 'home' && capabilities && (
            <HomeSection
              capabilities={capabilities}
              onNavigate={(key) => {
                setSection(key)
                window.scrollTo({ top: 0 })
              }}
            />
          )}
          {section === 'downloads' && capabilities && (
            <DownloaderSection maxBytes={capabilities.features.downloader.maxBytes} />
          )}
          {section === 'proxy' && <ProxySection key={proxySeed ?? 'new'} initialUrl={proxySeed ?? undefined} />}
          {section === 'archiver' && capabilities && (
            <ArchiverSection
              defaultPages={capabilities.features.archiver.defaultPages}
              defaultRobots={capabilities.features.archiver.respectRobots}
            />
          )}
          {section === 'video' && capabilities && (
            <VideoSection
              enabled={capabilities.features.video.enabled}
              reason={capabilities.features.video.error}
            />
          )}
          {section === 'music' && <MusicSection />}
          {section === 'inspector' && capabilities && <InspectorSection capabilities={capabilities} />}
          {section === 'system' && capabilities && <SystemSection capabilities={capabilities} openMode={openMode} />}
          {section === 'deploy' && (sessionUser?.role === 'ADMIN' || openMode) ? (
            <DeploySection openMode={openMode} />
          ) : null}
          {section === 'users' && sessionUser?.role === 'ADMIN' && !openMode && <UsersSection me={sessionUser} />}
          {section === 'users' && !(sessionUser?.role === 'ADMIN' && !openMode) && (
            <p className="text-sm text-muted-foreground">{t('nav.adminRequired')}</p>
          )}
        </main>
      </div>

      <footer className="border-t py-4 text-center text-xs text-muted-foreground">
        {t('app.footer', { version: capabilities?.version ?? '' })}
      </footer>
    </div>
  )
}
