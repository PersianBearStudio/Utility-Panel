'use client'

import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { proxyHref } from './types'
import { ExternalLink, Globe, Loader2, RotateCw } from 'lucide-react'
import { useI18n } from '@/i18n'

export function ProxySection({ initialUrl }: { initialUrl?: string }) {
  const { t } = useI18n()
  const [url, setUrl] = useState(initialUrl ?? '')
  const [active, setActive] = useState<string | null>(initialUrl ?? null)
  const [loading, setLoading] = useState(false)
  const frameRef = useRef<HTMLIFrameElement>(null)

  // proxied pages run in a sandboxed frame and cannot touch window.top;
  // their window.open() asks us to navigate the proxy frame via postMessage
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      const target = e.data?.panelProxyNavigate
      if (typeof target !== 'string' || !active) return
      let u: URL
      try {
        u = new URL(target)
      } catch {
        return
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return
      setUrl(target)
      setActive(target)
      setLoading(true)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [active])

  function go(e?: React.FormEvent) {
    e?.preventDefault()
    let target = url.trim()
    if (!target) return
    if (!/^https?:\/\//i.test(target)) target = 'https://' + target
    setUrl(target)
    setActive(target)
    setLoading(true)
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Globe className="h-4 w-4" aria-hidden /> {t('proxy.title')}
          </CardTitle>
          <CardDescription>{t('proxy.description')}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={go} className="flex flex-col sm:flex-row gap-2">
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={t('proxy.urlPlaceholder')}
              className="flex-1"
              aria-label={t('proxy.urlLabel')}
            />
            <Button type="submit" disabled={!url.trim()}>
              <Globe className="h-4 w-4 me-1" aria-hidden /> {t('proxy.browse')}
            </Button>
            {active && (
              <>
                <Button type="button" variant="outline" onClick={() => { setLoading(true); if (frameRef.current) frameRef.current.src = proxyHref(active) }}>
                  <RotateCw className="h-4 w-4" aria-hidden /> {t('proxy.reload')}
                </Button>
                <Button asChild variant="outline">
                  <a href={proxyHref(active)} target="_blank" rel="noopener noreferrer">
                    <ExternalLink className="h-4 w-4 me-1" aria-hidden /> {t('proxy.newTab')}
                  </a>
                </Button>
              </>
            )}
          </form>
        </CardContent>
      </Card>

      {active && (
        <Card className="overflow-hidden">
          <CardContent className="p-0">
            <div className="relative">
              {loading && (
                <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/80 backdrop-blur-sm">
                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {t('proxy.loadingSite', { host: new URL(active, window.location.href).hostname })}
                  </div>
                </div>
              )}
              <iframe
                ref={frameRef}
                src={proxyHref(active)}
                title={t('proxy.frameTitle')}
                className="w-full h-[70vh] min-h-[500px] bg-white"
                onLoad={() => setLoading(false)}
                referrerPolicy="no-referrer"
                // NO allow-same-origin: proxied pages get an opaque origin so
                // their JavaScript can never reach panel APIs or cookies
                sandbox="allow-forms allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads"
              />
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  )
}
