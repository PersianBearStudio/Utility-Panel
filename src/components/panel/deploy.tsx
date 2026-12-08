'use client'

/**
 * Deployment Center - three independent ways to deploy the Utility Panel:
 *
 *   1. "Cloudflare" tab : guided in-panel wizard (BPB-style) - connect a
 *      Cloudflare account, provision R2 + KV, upload the Workers edition,
 *      publish the workers.dev URL, create the first administrator and
 *      verify the live deployment with REAL checks. Every step is safe to
 *      retry; failures show actionable recovery hints.
 *
 *   2. "Server" tab : self-hosted deployment - live diagnostics of this
 *      machine (Node, disk, database, optional binaries), requirement
 *      checklist, copy-paste install/update commands (updates are
 *      non-destructive: .env, db/ and data/ are never touched).
 *
 *   3. "AI agent" tab : a complete, copy-paste-ready prompt (generated from
 *      the ACTUAL deployment on this machine) for an AI coding agent with
 *      terminal/filesystem access - it deploys the existing project, never
 *      rebuilds it, preserves user data, runs tests and reports.
 *
 * Token security: the Cloudflare API token is typed here once, sent once to
 * THIS panel's server over the current connection, and kept only in the
 * panel server's memory (auto-discarded after 30 idle minutes, or via the
 * Disconnect button). It is never written to disk, logs or this browser's
 * storage, and it is never part of any URL.
 *
 * i18n: all UI strings come from src/i18n (en/fa). deployApi attaches i18n
 * keys to client-side network errors so they display translated, while
 * server-provided error text (already actionable) is shown as-is.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useToast } from '@/hooks/use-toast'
import { api, fmtBytes } from './types'
import { buildTokenTemplateUrl, REQUIRED_PERMISSIONS } from '@/lib/cf-token-url'
import { useI18n } from '@/i18n'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clipboard,
  Cloud,
  Download,
  ExternalLink,
  FileText,
  Globe,
  HardDrive,
  Loader2,
  Lock,
  MonitorCheck,
  RefreshCw,
  Rocket,
  Server,
  ShieldCheck,
  Trash2,
} from 'lucide-react'

// ---------------------------------------------------------------- helpers -----

/** Deploy endpoints return { ok, state } or { ok:false, error, hint } - keep the hint. */
async function deployApi(path: string, init?: RequestInit): Promise<any> {
  let res: Response
  try {
    res = await fetch(path, {
      ...init,
      headers: {
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
      credentials: 'same-origin',
    })
  } catch {
    // network failure between the browser and the panel server
    const err: any = new Error('The panel server could not be reached (network error).')
    err.i18nKey = 'deploy.netErr.title'
    err.hint = 'The panel server may be restarting or unreachable. Wait a few seconds and retry - every wizard step is safe to retry and nothing is ever created twice.'
    err.i18nHintKey = 'deploy.netErr.hint'
    throw err
  }
  let body: any = null
  try {
    body = await res.json()
  } catch {
    /* non-json */
  }
  if (!res.ok || body?.ok === false) {
    const err: any = new Error(body?.error ?? `Request failed (HTTP ${res.status}).`)
    err.status = res.status
    err.hint = body?.hint
    err.retryAfterMs = body?.retryAfterMs
    if (!err.hint && (res.status === 502 || res.status === 503 || res.status === 504)) {
      err.hint =
        'The panel server was unreachable or the request timed out (it may have restarted). Wait a few seconds and retry - nothing was duplicated.'
      err.i18nHintKey = 'deploy.netErr.5xx'
    }
    throw err
  }
  return body
}

function CopyButton({ text, label }: { text: string; label?: string }) {
  const { t } = useI18n()
  const { toast } = useToast()
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text)
          toast({ title: t('deploy.copy.copied') })
        } catch {
          toast({ title: t('deploy.copy.failed'), description: t('deploy.copy.failedDescription'), variant: 'destructive' })
        }
      }}
    >
      <Clipboard className="h-3.5 w-3.5 me-1" aria-hidden /> {label ?? t('deploy.copy.copy')}
    </Button>
  )
}

function CommandBlock({ title, lines }: { title: string; lines: string[] }) {
  const text = lines.join('\n')
  return (
    <div className="rounded-md border">
      <div className="flex items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5">
        <span className="text-xs font-medium text-muted-foreground">{title}</span>
        <CopyButton text={text} />
      </div>
      <pre className="overflow-x-auto px-3 py-2 text-xs leading-relaxed" dir="ltr">
        <code>{text}</code>
      </pre>
    </div>
  )
}

function ErrorCard({ message, hint }: { message: string; hint?: string }) {
  return (
    <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-sm">
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-destructive break-words">{message}</p>
          {hint && <p className="text-muted-foreground break-words">{hint}</p>}
        </div>
      </div>
    </div>
  )
}

// ------------------------------------------------------- cloudflare types -----

type WizardState = {
  wizardId: string
  expiresAt: number
  tokenMasked: string | null
  tokenExpiresOn: string | null
  connected: boolean
  accounts: Array<{ id: string; name: string }>
  accountId: string | null
  accountName: string | null
  permissions: Array<{ name: string; permission: string; ok: boolean; error?: string }> | null
  permissionsOk: boolean
  config: { workerName: string; bucketName: string; kvTitle: string; cron: string }
  provisioned: null | {
    bucket: { name: string; status: 'created' | 'reused' }
    kv: { id: string; title: string; status: 'created' | 'reused' }
  }
  deployed: null | {
    at: number
    moduleBytes: number
    compatibilityDate: string
    vars: Record<string, string>
    preservedSecrets: string[]
    removedObsoleteSecrets: string[]
    cron: string
  }
  published: null | { url: string; subdomain: string }
  verified: null | {
    at: number
    health: boolean
    edition: string | null
    version: string | null
    capabilities: Record<string, any> | null
    loginCheck: boolean | null
    detail: string
  }
  adminCreated: null | { username: string; loginCheck: boolean }
  error: null | { step: string; message: string; hint: string; at: number }
  log: Array<{ at: number; step: string; message: string }>
}

const STEPS: Array<{ key: string; labelKey: 'deploy.steps.connect' | 'deploy.steps.account' | 'deploy.steps.provision' | 'deploy.steps.deploy' | 'deploy.steps.publish' | 'deploy.steps.verify' }> = [
  { key: 'connect', labelKey: 'deploy.steps.connect' },
  { key: 'account', labelKey: 'deploy.steps.account' },
  { key: 'provision', labelKey: 'deploy.steps.provision' },
  { key: 'deploy', labelKey: 'deploy.steps.deploy' },
  { key: 'publish', labelKey: 'deploy.steps.publish' },
  { key: 'verify', labelKey: 'deploy.steps.verify' },
]

const WORKERS_COMPAT: Array<{ nameKey: 'deploy.compat.downloader' | 'deploy.compat.proxy' | 'deploy.compat.music' | 'deploy.compat.accounts' | 'deploy.compat.video' | 'deploy.compat.archiver' | 'deploy.compat.inspector'; ok: boolean; noteKey: 'deploy.compat.downloaderNote' | 'deploy.compat.proxyNote' | 'deploy.compat.musicNote' | 'deploy.compat.accountsNote' | 'deploy.compat.videoNote' | 'deploy.compat.archiverNote' | 'deploy.compat.inspectorNote' }> = [
  { nameKey: 'deploy.compat.downloader', ok: true, noteKey: 'deploy.compat.downloaderNote' },
  { nameKey: 'deploy.compat.proxy', ok: true, noteKey: 'deploy.compat.proxyNote' },
  { nameKey: 'deploy.compat.music', ok: true, noteKey: 'deploy.compat.musicNote' },
  { nameKey: 'deploy.compat.accounts', ok: true, noteKey: 'deploy.compat.accountsNote' },
  { nameKey: 'deploy.compat.video', ok: false, noteKey: 'deploy.compat.videoNote' },
  { nameKey: 'deploy.compat.archiver', ok: false, noteKey: 'deploy.compat.archiverNote' },
  { nameKey: 'deploy.compat.inspector', ok: false, noteKey: 'deploy.compat.inspectorNote' },
]

// ------------------------------------------------------------- component -----

export function DeploySection({ openMode }: { openMode: boolean }) {
  const { t } = useI18n()
  return (
    <div className="space-y-6">
      <div className="rounded-xl border bg-gradient-to-br from-primary/10 via-transparent to-primary/5 p-6">
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
          <Rocket className="h-6 w-6 text-primary" aria-hidden /> {t('deploy.title')}
        </h1>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{t('deploy.intro')}</p>
        {openMode && (
          <p className="mt-2 max-w-3xl text-xs text-muted-foreground">{t('deploy.openModeNote')}</p>
        )}
      </div>

      <Tabs defaultValue="cloudflare">
        <TabsList>
          <TabsTrigger value="cloudflare">
            <Cloud className="me-1.5 h-4 w-4" aria-hidden /> {t('deploy.tab.cloudflare')}
          </TabsTrigger>
          <TabsTrigger value="server">
            <Server className="me-1.5 h-4 w-4" aria-hidden /> {t('deploy.tab.server')}
          </TabsTrigger>
          <TabsTrigger value="agent">
            <FileText className="me-1.5 h-4 w-4" aria-hidden /> {t('deploy.tab.agent')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="cloudflare" className="mt-4">
          <CloudflareWizard />
        </TabsContent>
        <TabsContent value="server" className="mt-4">
          <ServerDeployTab />
        </TabsContent>
        <TabsContent value="agent" className="mt-4">
          <AgentPromptTab />
        </TabsContent>
      </Tabs>
    </div>
  )
}

// ------------------------------------------------------- cloudflare wizard ----

function CloudflareWizard() {
  const i18n = useI18n()
  const { t } = i18n
  const { toast } = useToast()
  const [state, setState] = useState<WizardState | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<{ message: string; hint?: string; step?: string } | null>(null)
  const [token, setToken] = useState('')
  // admin credentials for the deployment being created (kept in this tab's
  // memory only for the current wizard; cleared on disconnect/reset)
  const [adminUser, setAdminUser] = useState('')
  const [adminPass, setAdminPass] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [cfgWorker, setCfgWorker] = useState('utility-panel')
  const [cfgBucket, setCfgBucket] = useState('utility-panel-storage')
  const [cfgCron, setCfgCron] = useState('*/10 * * * *')
  const [showLog, setShowLog] = useState(false)
  const stateRef = useRef<WizardState | null>(null)
  stateRef.current = state
  // bounded auto-retry bookkeeping for the verify step ("still booting")
  const stepTriesRef = useRef(0)
  const [verifyAttempt, setVerifyAttempt] = useState(0)

  const resetError = () => setErr(null)

  async function run(step: string, fn: () => Promise<any>): Promise<any> {
    setBusy(step)
    resetError()
    try {
      const res = await fn()
      if (res?.state) setState(res.state)
      return res
    } catch (e: any) {
      setErr({
        message: e?.i18nKey ? t(e.i18nKey as any) : (e?.message ?? String(e)),
        hint: e?.i18nHintKey ? t(e.i18nHintKey as any) : e?.hint,
        step: e?.step ?? step,
      })
      return null
    } finally {
      setBusy(null)
    }
  }

  const handleConnect = () =>
    run('connect', async () => {
      if (!token.trim()) throw new Error(t('deploy.connect.pasteTokenFirst'))
      const res = await deployApi('/api/deploy/cloudflare/connect', {
        method: 'POST',
        body: JSON.stringify({ token }),
      })
      setToken('') // never keep the token in the browser longer than needed
      // single account: select it right away (also probes permissions)
      if (res.state.accounts.length === 1) {
        try {
          const sel = await deployApi('/api/deploy/cloudflare/account', {
            method: 'POST',
            body: JSON.stringify({ wizard: res.state.wizardId, accountId: res.state.accounts[0].id }),
          })
          setState(sel.state)
          setCfgWorker(sel.state.config.workerName)
          setCfgBucket(sel.state.config.bucketName)
          setCfgCron(sel.state.config.cron)
          return sel
        } catch (e: any) {
          setState(res.state)
          setErr({ message: e?.i18nKey ? t(e.i18nKey as any) : (e?.message ?? String(e)), hint: e?.i18nHintKey ? t(e.i18nHintKey as any) : e?.hint, step: 'account' })
          return res
        }
      }
      setCfgWorker(res.state.config.workerName)
      setCfgBucket(res.state.config.bucketName)
      setCfgCron(res.state.config.cron)
      return res
    })

  const handleAccount = (accountId: string) =>
    run('account', () =>
      deployApi('/api/deploy/cloudflare/account', {
        method: 'POST',
        body: JSON.stringify({ wizard: stateRef.current?.wizardId, accountId }),
      }),
    )

  const handleConfigure = () =>
    run('configure', () =>
      deployApi('/api/deploy/cloudflare/configure', {
        method: 'POST',
        body: JSON.stringify({
          wizard: stateRef.current?.wizardId,
          workerName: cfgWorker,
          bucketName: cfgBucket,
          cron: cfgCron,
        }),
      }),
    )

  const handleStep = (step: string, creds?: { username: string; password: string }) => {
    stepTriesRef.current = 0
    setVerifyAttempt(0)
    return attemptStep(step, creds)
  }

  /** Auto-retry budget for "still booting" verify responses (the server also
   *  retries internally; together a fresh worker gets ~2-3 minutes to boot). */
  const MAX_VERIFY_RETRIES = 8

  const attemptStep = (step: string, creds?: { username: string; password: string }): Promise<any> => {
    stepTriesRef.current += 1
    if (step === 'verify') setVerifyAttempt(stepTriesRef.current)
    return run(step, async () => {
      try {
        return await deployApi('/api/deploy/cloudflare/step', {
          method: 'POST',
          body: JSON.stringify({
            wizard: stateRef.current?.wizardId,
            step,
            ...(creds ? { username: creds.username, password: creds.password } : {}),
          }),
        })
      } catch (e: any) {
        // "deployment is still starting up": the server reports retryAfterMs,
        // the deployment itself is fine - keep checking, bounded
        if (
          e?.retryAfterMs &&
          stepTriesRef.current < MAX_VERIFY_RETRIES &&
          stateRef.current // stop quietly if the wizard was reset meanwhile
        ) {
          await new Promise((r) => setTimeout(r, Math.min(e.retryAfterMs, 10_000)))
          return attemptStep(step, creds)
        }
        throw e
      }
    })
  }

  const handleAdmin = () =>
    run('admin', async () => {
      if (!adminUser.trim() || adminPass.length < 8) {
        throw new Error(t('deploy.wizard.adminMissing'))
      }
      return deployApi('/api/deploy/cloudflare/admin', {
        method: 'POST',
        body: JSON.stringify({ wizard: stateRef.current?.wizardId, username: adminUser, password: adminPass }),
      })
    })

  const handleDisconnect = async () => {
    const w = stateRef.current?.wizardId
    setBusy('disconnect')
    try {
      if (w) await deployApi(`/api/deploy/cloudflare/session?wizard=${w}`, { method: 'DELETE' })
    } catch {
      /* expired already - fine */
    }
    setState(null)
    setErr(null)
    setAdminUser('')
    setAdminPass('')
    setBusy(null)
    toast({ title: t('deploy.wizard.tokenDiscarded'), description: t('deploy.wizard.tokenDiscardedDescription') })
  }

  if (!state) {
    return (
      <div className="space-y-4">
        <ConnectCard busy={busy === 'connect'} err={err} token={token} setToken={setToken} onConnect={handleConnect} />
        <WorkersCompatCard />
      </div>
    )
  }

  const phase: string = !state.connected
    ? 'connect'
    : !state.accountId
      ? 'account'
      : !state.provisioned
        ? 'provision'
        : !state.deployed
          ? 'deploy'
          : !state.published
            ? 'publish'
            : !state.verified
              ? 'verify'
              : 'done'

  const failedStep = err?.step ? (err.step === 'admin' ? 'verify' : err.step) : null
  const currentError = err

  return (
    <div className="space-y-4">
      {/* stepper */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Cloud className="h-4 w-4" aria-hidden /> {t('deploy.wizard.title')}
          </CardTitle>
          <CardDescription>{t('deploy.wizard.description')}</CardDescription>
        </CardHeader>
        <CardContent>
          <ol className="flex flex-wrap gap-x-5 gap-y-2">
            {STEPS.map((s) => {
              const idx = STEP_INDEX[s.key]
              const currentIdx = STEP_INDEX[phase] ?? 6
              const done = idx < currentIdx || phase === 'done'
              const failed = failedStep === s.key
              const active = phase === s.key
              return (
                <li key={s.key} className="flex items-center gap-1.5 text-sm">
                  {failed ? (
                    <AlertTriangle className="h-4 w-4 text-destructive" aria-hidden />
                  ) : active && busy === s.key ? (
                    <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden />
                  ) : done ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden />
                  ) : (
                    <span
                      className={`h-2 w-2 rounded-full ${active ? 'bg-primary' : 'bg-muted-foreground/30'}`}
                      aria-hidden
                    />
                  )}
                  <span
                    className={
                      failed ? 'text-destructive' : done || active ? 'text-foreground' : 'text-muted-foreground'
                    }
                  >
                    {t(s.labelKey)}
                  </span>
                </li>
              )
            })}
          </ol>
          <div className="mt-4 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <Lock className="h-3.5 w-3.5" aria-hidden /> {t('deploy.wizard.tokenHeld', { masked: state.tokenMasked ?? '', time: new Date(state.expiresAt).toLocaleTimeString() })}
            </span>
            <Button variant="outline" size="sm" onClick={handleDisconnect} disabled={busy === 'disconnect'}>
              <Trash2 className="h-3.5 w-3.5 me-1" aria-hidden /> {t('deploy.wizard.discardToken')}
            </Button>
          </div>
        </CardContent>
      </Card>

      {currentError && <ErrorCard message={currentError.message} hint={currentError.hint} />}

      {/* step: account */}
      {(phase === 'account' || (state.connected && !state.accountId)) && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('deploy.wizard.chooseAccount')}</CardTitle>
            <CardDescription>{t('deploy.wizard.chooseAccountDescription')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {state.accounts.map((a) => (
              <div key={a.id} className="flex items-center justify-between gap-3 rounded-md border p-3">
                <div className="min-w-0">
                  <p className="truncate font-medium">{a.name}</p>
                  <p className="truncate text-xs text-muted-foreground">{a.id}</p>
                </div>
                <Button size="sm" onClick={() => handleAccount(a.id)} disabled={busy === 'account'}>
                  {busy === 'account' ? <Loader2 className="h-3.5 w-3.5 animate-spin me-1" aria-hidden /> : null}
                  {t('deploy.wizard.select')}
                </Button>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* permissions */}
      {state.permissions && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('deploy.wizard.permissions', { account: state.accountName ? ` on ${state.accountName}` : '' })}</CardTitle>
            <CardDescription>
              {state.permissionsOk ? t('deploy.wizard.permissionsOk') : t('deploy.wizard.permissionsMissing')}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {state.permissions.map((p) => (
              <Badge
                key={p.name}
                variant="outline"
                title={p.ok ? p.permission : `${p.permission} — ${p.error ?? 'missing'}`}
                className={
                  p.ok
                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30'
                    : 'bg-destructive/15 text-destructive border-destructive/30'
                }
              >
                {p.ok ? '✓' : '✗'} {p.permission}
              </Badge>
            ))}
          </CardContent>
        </Card>
      )}

      {/* advanced config (until provision) */}
      {!state.provisioned && state.accountId && (
        <Card>
          <CardHeader>
            <button
              className="flex w-full items-center justify-between text-start"
              onClick={() => setShowAdvanced((v) => !v)}
              aria-expanded={showAdvanced}
            >
              <span className="text-base font-medium">{t('deploy.wizard.advanced')}</span>
              <ChevronDown className={`h-4 w-4 transition-transform ${showAdvanced ? 'rotate-180' : ''}`} aria-hidden />
            </button>
            <CardDescription>{t('deploy.wizard.advancedDescription')}</CardDescription>
          </CardHeader>
          {showAdvanced && (
            <CardContent className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="cfg-worker">{t('deploy.wizard.workerName')}</Label>
                <Input id="cfg-worker" value={cfgWorker} onChange={(e) => setCfgWorker(e.target.value)} placeholder="utility-panel" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cfg-bucket">{t('deploy.wizard.bucketName')}</Label>
                <Input id="cfg-bucket" value={cfgBucket} onChange={(e) => setCfgBucket(e.target.value)} placeholder="utility-panel-storage" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cfg-cron">{t('deploy.wizard.cron')}</Label>
                <Input id="cfg-cron" value={cfgCron} onChange={(e) => setCfgCron(e.target.value)} placeholder="*/10 * * * *" />
              </div>
              <div className="sm:col-span-3">
                <Button size="sm" onClick={handleConfigure} disabled={busy === 'configure'}>
                  {busy === 'configure' ? <Loader2 className="h-3.5 w-3.5 animate-spin me-1" aria-hidden /> : null}
                  {t('deploy.wizard.applyNames')}
                </Button>
              </div>
            </CardContent>
          )}
        </Card>
      )}

      {/* step: provision */}
      {state.accountId && !state.provisioned && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('deploy.wizard.storageStep')}</CardTitle>
            <CardDescription>
              {t('deploy.wizard.storageDescription', { bucket: state.config.bucketName, kv: state.config.kvTitle })}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => handleStep('provision')} disabled={busy === 'provision'}>
              {busy === 'provision' ? <Loader2 className="h-4 w-4 animate-spin me-2" aria-hidden /> : <HardDrive className="h-4 w-4 me-2" aria-hidden />}
              {t('deploy.wizard.createStorage')}
            </Button>
          </CardContent>
        </Card>
      )}

      {/* provision result */}
      {state.provisioned && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('deploy.wizard.storageReady')}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2 text-sm">
            <Badge variant="outline" className="bg-emerald-500/10 border-emerald-500/30">
              {t('deploy.wizard.r2Badge', { name: state.provisioned.bucket.name, status: state.provisioned.bucket.status === 'created' ? t('deploy.wizard.created') : t('deploy.wizard.reused') })}
            </Badge>
            <Badge variant="outline" className="bg-emerald-500/10 border-emerald-500/30">
              {t('deploy.wizard.kvBadge', { title: state.provisioned.kv.title, status: state.provisioned.kv.status === 'created' ? t('deploy.wizard.created') : t('deploy.wizard.reused') })}
            </Badge>
          </CardContent>
        </Card>
      )}

      {/* step: deploy */}
      {state.provisioned && !state.deployed && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('deploy.wizard.deployStep')}</CardTitle>
            <CardDescription>{t('deploy.wizard.deployDescription')}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => handleStep('deploy')} disabled={busy === 'deploy'}>
              {busy === 'deploy' ? <Loader2 className="h-4 w-4 animate-spin me-2" aria-hidden /> : <Cloud className="h-4 w-4 me-2" aria-hidden />}
              {t('deploy.wizard.deployWorker')}
            </Button>
          </CardContent>
        </Card>
      )}

      {/* deploy result */}
      {state.deployed && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('deploy.wizard.workerDeployed')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm text-muted-foreground">
            <p>
              {t('deploy.wizard.moduleSize', {
                kb: (state.deployed.moduleBytes / 1024).toFixed(0),
                date: state.deployed.compatibilityDate,
                cron: state.deployed.cron,
              })}
            </p>
            {Object.keys(state.deployed.vars).length > 0 && (
              <p dir="ltr" className="text-start">
                {t('deploy.wizard.limits', { limits: Object.entries(state.deployed.vars).map(([k, v]) => `${k}=${v}`).join(', ') })}
              </p>
            )}
            {state.deployed.preservedSecrets.length > 0 && (
              <p>{t('deploy.wizard.preservedSecrets', { secrets: state.deployed.preservedSecrets.join(', ') })}</p>
            )}
            {state.deployed.removedObsoleteSecrets.length > 0 && (
              <p>{t('deploy.wizard.removedSecrets', { secrets: state.deployed.removedObsoleteSecrets.join(', ') })}</p>
            )}
          </CardContent>
        </Card>
      )}

      {/* step: publish */}
      {state.deployed && !state.published && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('deploy.wizard.publishStep')}</CardTitle>
            <CardDescription>{t('deploy.wizard.publishDescription')}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => handleStep('publish')} disabled={busy === 'publish'}>
              {busy === 'publish' ? <Loader2 className="h-4 w-4 animate-spin me-2" aria-hidden /> : <Globe className="h-4 w-4 me-2" aria-hidden />}
              {t('deploy.wizard.publish')}
            </Button>
          </CardContent>
        </Card>
      )}

      {/* published result */}
      {state.published && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('deploy.wizard.urlTitle')}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-2">
            <code dir="ltr" className="rounded bg-muted px-2 py-1 text-sm break-all">{state.published.url}</code>
            <CopyButton text={state.published.url} />
            <Button variant="outline" size="sm" onClick={() => window.open(state.published!.url, '_blank', 'noopener')}>
              <ExternalLink className="h-3.5 w-3.5 me-1" aria-hidden /> {t('deploy.wizard.open')}
            </Button>
          </CardContent>
        </Card>
      )}

      {/* step: first admin (optional) */}
      {state.published && !state.adminCreated && phase !== 'done' && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('deploy.wizard.adminStep')}</CardTitle>
            <CardDescription>{t('deploy.wizard.adminDescription')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="wz-admin-user">{t('deploy.wizard.adminUser')}</Label>
                <Input id="wz-admin-user" value={adminUser} onChange={(e) => setAdminUser(e.target.value)} autoComplete="off" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wz-admin-pass">{t('deploy.wizard.adminPass')}</Label>
                <Input
                  id="wz-admin-pass"
                  type="password"
                  value={adminPass}
                  onChange={(e) => setAdminPass(e.target.value)}
                  autoComplete="new-password"
                  minLength={8}
                />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={handleAdmin} disabled={busy === 'admin'}>
                {busy === 'admin' ? <Loader2 className="h-4 w-4 animate-spin me-2" aria-hidden /> : null}
                {t('deploy.wizard.createAdmin')}
              </Button>
              <Button variant="outline" onClick={() => handleStep('verify')} disabled={busy === 'verify'}>
                {busy === 'verify' ? <Loader2 className="h-4 w-4 animate-spin me-2" aria-hidden /> : <MonitorCheck className="h-4 w-4 me-2" aria-hidden />}
                {t('deploy.wizard.skipVerify')}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">{t('deploy.wizard.adminNote')}</p>
          </CardContent>
        </Card>
      )}

      {/* step: verify */}
      {state.published && !state.verified && (state.adminCreated || state.deployed) && phase !== 'done' && state.adminCreated && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('deploy.wizard.verifyStep')}</CardTitle>
            <CardDescription>
              {t('deploy.wizard.verifyDescription', {
                login: state.adminCreated ? t('deploy.wizard.verifyDescriptionLogin') : '',
              })}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button
              onClick={() =>
                state.adminCreated && adminUser && adminPass
                  ? handleStep('verify', { username: adminUser, password: adminPass })
                  : handleStep('verify')
              }
              disabled={busy === 'verify'}
            >
              {busy === 'verify' ? <Loader2 className="h-4 w-4 animate-spin me-2" aria-hidden /> : <MonitorCheck className="h-4 w-4 me-2" aria-hidden />}
              {t('deploy.wizard.verify')}
            </Button>
            {busy === 'verify' && verifyAttempt > 1 && (
              <p className="mt-2 text-xs text-muted-foreground">{t('deploy.wizard.verifyRetrying', { n: verifyAttempt })}</p>
            )}
          </CardContent>
        </Card>
      )}

      {/* verification + summary */}
      {state.verified && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden />
              {t('deploy.wizard.verified', { edition: state.verified.edition ? ` (${state.verified.edition})` : '' })}
            </CardTitle>
            <CardDescription>{state.verified.detail}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <div className="flex flex-wrap gap-2">
              <Badge variant="outline" className={state.verified.health ? 'bg-emerald-500/10 border-emerald-500/30' : ''}>
                {t('deploy.wizard.badgeHealth', { state: state.verified.health ? t('deploy.wizard.ok') : t('deploy.wizard.failed') })}
              </Badge>
              {state.verified.capabilities && (
                <Badge variant="outline" className="bg-emerald-500/10 border-emerald-500/30">
                  {t('deploy.wizard.badgeCapabilities', { version: state.verified.version ?? '?' })}
                </Badge>
              )}
              {state.verified.loginCheck !== null && (
                <Badge
                  variant="outline"
                  className={state.verified.loginCheck ? 'bg-emerald-500/10 border-emerald-500/30' : 'bg-amber-500/10 border-amber-500/30'}
                >
                  {state.verified.loginCheck ? t('deploy.wizard.badgeLoginVerified') : t('deploy.wizard.badgeLoginFailed')}
                </Badge>
              )}
            </div>
            <ul className="list-disc space-y-1 ps-4 text-muted-foreground">
              <li>
                {state.adminCreated
                  ? t('deploy.wizard.openAndSignIn', { url: state.published?.url ?? '', user: state.adminCreated.username })
                  : t('deploy.wizard.openAndSetup', { url: state.published?.url ?? '' })}
              </li>
              <li dir="ltr" className="text-start">{t('deploy.wizard.spotifyHint')}</li>
              <li dir="ltr" className="text-start">{t('deploy.wizard.tokenHint')}</li>
            </ul>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => handleStep('verify')} disabled={busy === 'verify'}>
                {busy === 'verify' ? <Loader2 className="h-3.5 w-3.5 animate-spin me-1" aria-hidden /> : <RefreshCw className="h-3.5 w-3.5 me-1" aria-hidden />}
                {t('deploy.wizard.reVerify')}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <WorkersCompatCard />

      {/* activity log */}
      <Card>
        <CardHeader>
          <button className="flex w-full items-center justify-between text-start" onClick={() => setShowLog((v) => !v)} aria-expanded={showLog}>
            <span className="text-base font-medium">{t('deploy.wizard.activityLog')}</span>
            <ChevronDown className={`h-4 w-4 transition-transform ${showLog ? 'rotate-180' : ''}`} aria-hidden />
          </button>
          <CardDescription>{t('deploy.wizard.activityLogDescription')}</CardDescription>
        </CardHeader>
        {showLog && (
          <CardContent>
            <ul className="space-y-1 text-xs">
              {state.log.map((l, i) => (
                <li key={i} className="flex gap-2">
                  <span className="shrink-0 text-muted-foreground">{new Date(l.at).toLocaleTimeString()}</span>
                  <span className="text-muted-foreground" dir="ltr">[{l.step}]</span>
                  <span className="break-words">{l.message}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        )}
      </Card>
    </div>
  )
}

const STEP_INDEX: Record<string, number> = {
  connect: 0,
  account: 1,
  provision: 2,
  deploy: 3,
  publish: 4,
  verify: 5,
  done: 6,
}

function ConnectCard({
  busy,
  err,
  token,
  setToken,
  onConnect,
}: {
  busy: boolean
  err: { message: string; hint?: string } | null
  token: string
  setToken: (v: string) => void
  onConnect: () => void
}) {
  const { t } = useI18n()
  // one-click flow: 'intro' (nothing opened yet) -> 'awaiting' (the
  // preconfigured Cloudflare token form was opened in a new tab)
  const [formOpened, setFormOpened] = useState(false)
  const tokenUrl = buildTokenTemplateUrl()

  /** Direct user gesture -> popup blockers allow the new tab. */
  const openTokenForm = () => {
    window.open(tokenUrl, '_blank', 'noopener,noreferrer')
    setFormOpened(true)
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Lock className="h-4 w-4" aria-hidden /> {t('deploy.connect.title')}
        </CardTitle>
        <CardDescription>{t('deploy.connect.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!formOpened ? (
          <div className="space-y-3">
            <Button size="lg" onClick={openTokenForm}>
              <Cloud className="h-4 w-4 me-2" aria-hidden /> {t('deploy.connect.button')}
            </Button>
            <p className="text-sm text-muted-foreground">{t('deploy.connect.opensNote')}</p>
          </div>
        ) : (
          <ol className="list-decimal space-y-1.5 ps-4 text-sm text-muted-foreground">
            <li>
              {t('deploy.connect.step1Pre')}{' '}
              <a className="underline" href={tokenUrl} target="_blank" rel="noopener noreferrer">
                {t('deploy.connect.reopen')}
              </a>{' '}
              {t('deploy.connect.step1Post')}
            </li>
            <li>
              {t('deploy.connect.step2Pre')} <strong>{t('deploy.connect.btnContinue')}</strong>
              {t('deploy.connect.step2Mid')} <strong>{t('deploy.connect.btnCreate')}</strong>
              {t('deploy.connect.step2Post')}
            </li>
            <li>{t('deploy.connect.step3')}</li>
          </ol>
        )}

        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">{t('deploy.connect.permissionsTitle')}</p>
          <div className="flex flex-wrap gap-1.5">
            {REQUIRED_PERMISSIONS.map((p) => (
              <Badge key={p.key} variant="outline" title={p.why} className="max-w-full">
                {p.label}
              </Badge>
            ))}
          </div>
        </div>

        <div className="max-w-md space-y-1.5">
          <Label htmlFor="cf-token">{t('deploy.connect.tokenLabel')}</Label>
          <Input
            id="cf-token"
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder={t('deploy.connect.tokenPlaceholder')}
            autoComplete="off"
            onKeyDown={(e) => e.key === 'Enter' && !busy && token.trim() && onConnect()}
          />
        </div>
        {err && <ErrorCard message={err.message} hint={err.hint} />}
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={onConnect} disabled={busy || !token.trim()}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin me-2" aria-hidden /> : null}
            {t('deploy.connect.connectToken')}
          </Button>
          <a
            className="text-xs underline text-muted-foreground"
            href={tokenUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => setFormOpened(true)}
          >
            {t('deploy.connect.popupBlocked')}
          </a>
        </div>
        <p className="flex items-start gap-2 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          {t('deploy.connect.securityNote')}
        </p>
      </CardContent>
    </Card>
  )
}

function WorkersCompatCard() {
  const { t } = useI18n()
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('deploy.compat.title')}</CardTitle>
        <CardDescription>{t('deploy.compat.description')}</CardDescription>
      </CardHeader>
      <CardContent>
        <table className="w-full text-sm">
          <tbody>
            {WORKERS_COMPAT.map((row) => (
              <tr key={row.nameKey} className="border-b last:border-0">
                <td className="py-1.5 pe-3">
                  <span className={row.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'}>
                    {row.ok ? '✓' : '✗'}
                  </span>
                </td>
                <td className="py-1.5 pe-3 font-medium whitespace-nowrap">{t(row.nameKey)}</td>
                <td className="py-1.5 text-muted-foreground">{t(row.noteKey)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </CardContent>
    </Card>
  )
}

// ------------------------------------------------------------ server tab -----

type ServerDiagnostics = {
  ok: boolean
  diagnostics: {
    edition: string
    version: string
    runtime: {
      nodeVersion: string
      platform: string
      arch: string
      uptimeSeconds: number
      pid: number
      port: number
      initSystem: string | null
      runningUnderSystemd: boolean
    }
    storage: { dataDir: string; dataDirExists: boolean; dataDirFreeBytes: number | null }
    database: { configured: string; path: string; exists: boolean; sizeBytes: number | null }
    binaries: {
      ytdlp: { available: boolean; version: string | null; note: string | null }
      ffmpeg: { available: boolean }
      chromium: { available: boolean; note: string | null }
    }
  }
}

function ServerDeployTab() {
  const { t } = useI18n()
  const [diag, setDiag] = useState<ServerDiagnostics | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setBusy(true)
    setErr(null)
    try {
      setDiag(await api<ServerDiagnostics>('/api/deploy/server'))
    } catch (e: any) {
      setErr(e?.message ?? String(e))
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial diagnostics load; setState happens after async fetch
    load()
  }, [load])

  const d = diag?.diagnostics
  const nodeOk = d ? parseInt(d.runtime.nodeVersion.split('.')[0], 10) >= 20 : false
  const diskOk = d?.storage.dataDirFreeBytes == null ? true : d.storage.dataDirFreeBytes > 2 * 1024 * 1024 * 1024

  const requirements: Array<[string, boolean, string]> = d
    ? [
        [t('deploy.server.req.node'), nodeOk, t('deploy.server.req.nodeNote', { version: d.runtime.nodeVersion, platform: d.runtime.platform, arch: d.runtime.arch })],
        [t('deploy.server.req.disk'), diskOk, t('deploy.server.req.diskNote', { dir: d.storage.dataDir, free: d.storage.dataDirFreeBytes != null ? t('deploy.server.req.diskFree', { free: fmtBytes(d.storage.dataDirFreeBytes) }) : '' })],
        [t('deploy.server.req.db'), d.database.exists, t('deploy.server.req.dbNote', { path: d.database.path })],
        [t('deploy.server.req.ytdlp'), d.binaries.ytdlp.available, d.binaries.ytdlp.available ? t('deploy.server.req.ytdlpOk', { version: d.binaries.ytdlp.version ?? '' }) : t('deploy.server.req.ytdlpNote')],
        [t('deploy.server.req.ffmpeg'), d.binaries.ffmpeg.available, d.binaries.ffmpeg.available ? t('deploy.server.req.ffmpegOk') : t('deploy.server.req.ffmpegNote')],
        [t('deploy.server.req.chromium'), d.binaries.chromium.available, d.binaries.chromium.available ? t('deploy.server.req.chromiumOk') : t('deploy.server.req.chromiumNote')],
      ]
    : []

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <MonitorCheck className="h-4 w-4" aria-hidden /> {t('deploy.server.title')}
          </CardTitle>
          <CardDescription>{t('deploy.server.description')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={load} disabled={busy}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin me-1" aria-hidden /> : <RefreshCw className="h-3.5 w-3.5 me-1" aria-hidden />}
              {t('deploy.server.refresh')}
            </Button>
            {d && (
              <span className="text-xs text-muted-foreground" dir="ltr">
                {t('deploy.server.summary', {
                  version: d.version,
                  node: d.runtime.nodeVersion,
                  port: d.runtime.port,
                  uptime: Math.floor(d.runtime.uptimeSeconds / 60),
                  init: d.runtime.initSystem ? t('deploy.server.initSystem', { init: d.runtime.initSystem }) : '',
                  systemd: d.runtime.runningUnderSystemd ? t('deploy.server.runningSystemd') : '',
                })}
              </span>
            )}
          </div>
          {err && <ErrorCard message={err} hint={t('deploy.server.notReachableHint')} />}
          {d && (
            <table className="w-full text-sm">
              <tbody>
                {requirements.map(([name, ok, note]) => (
                  <tr key={name} className="border-b last:border-0">
                    <td className="py-1.5 pe-3">
                      <span className={ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}>
                        {ok ? '✓' : '!'}
                      </span>
                    </td>
                    <td className="py-1.5 pe-3 font-medium">{name}</td>
                    <td className="py-1.5 text-muted-foreground break-all">{note}</td>
                  </tr>
                ))}
                <tr>
                  <td className="py-1.5 pe-3 text-muted-foreground">{t('deploy.server.dbSize')}</td>
                  <td className="py-1.5 pe-3 font-medium" colSpan={2}>
                    {d.database.sizeBytes != null ? fmtBytes(d.database.sizeBytes) : t('deploy.server.empty')}
                  </td>
                </tr>
              </tbody>
            </table>
          )}
          {d && !d.runtime.runningUnderSystemd && (
            <p className="text-xs text-muted-foreground">{t('deploy.server.notSystemd')}</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('deploy.server.installTitle')}</CardTitle>
          <CardDescription>{t('deploy.server.installDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <CommandBlock
            title={t('deploy.server.installBlock')}
            lines={[
              'git clone <your-fork-url> utility-panel && cd utility-panel',
              'cp .env.example .env && nano .env   # DATABASE_URL + DATA_DIR',
              'npm install && npm run db:push && npm run build',
              'sudo cp scripts/utility-panel.service /etc/systemd/system/ 2>/dev/null || true',
              '# or copy the unit file from docs/DEPLOY-SERVER.md',
              'sudo systemctl enable --now utility-panel',
              'curl -s http://127.0.0.1:3000/api/health',
            ]}
          />
          <p className="text-xs text-muted-foreground">{t('deploy.server.installerNote')}</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('deploy.server.updateTitle')}</CardTitle>
          <CardDescription>{t('deploy.server.updateDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <CommandBlock
            title={t('deploy.server.updateBlock')}
            lines={[
              'cd /path/to/utility-panel',
              'systemctl stop utility-panel   # or however it runs',
              'cp db/custom.db db/custom.db.backup-$(date +%F)',
              'git pull --ff-only',
              'npm install',
              'npx prisma db push            # safe: refuses destructive changes, never --accept-data-loss',
              'npm run build',
              'systemctl start utility-panel',
              'curl -s http://127.0.0.1:3000/api/health && node scripts/smoke-test.mjs http://127.0.0.1:3000',
            ]}
          />
          <p className="text-xs text-muted-foreground">{t('deploy.server.rollbackNote')}</p>
        </CardContent>
      </Card>
    </div>
  )
}

// ------------------------------------------------------- agent prompt tab -----

function AgentPromptTab() {
  const { t } = useI18n()
  const { toast } = useToast()
  const [target, setTarget] = useState<'server' | 'cloudflare'>('server')
  const [prompt, setPrompt] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (tg: 'server' | 'cloudflare') => {
    setBusy(true)
    setErr(null)
    try {
      const res = await api<{ ok: boolean; prompt: string }>(`/api/deploy/agent-prompt?target=${tg}`)
      setPrompt(res.prompt)
    } catch (e: any) {
      setErr(e?.message ?? String(e))
      setPrompt(null)
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial prompt generation; setState happens after async fetch
    load(target)
  }, [target, load])

  function download() {
    if (!prompt) return
    const blob = new Blob([prompt], { type: 'text/markdown' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `deploy-agent-prompt-${target}.md`
    a.click()
    URL.revokeObjectURL(url)
    toast({ title: t('deploy.agent.downloaded') })
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <FileText className="h-4 w-4" aria-hidden /> {t('deploy.agent.title')}
          </CardTitle>
          <CardDescription>{t('deploy.agent.description')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant={target === 'server' ? 'default' : 'outline'} size="sm" onClick={() => setTarget('server')}>
              <Server className="h-3.5 w-3.5 me-1" aria-hidden /> {t('deploy.agent.server')}
            </Button>
            <Button variant={target === 'cloudflare' ? 'default' : 'outline'} size="sm" onClick={() => setTarget('cloudflare')}>
              <Cloud className="h-3.5 w-3.5 me-1" aria-hidden /> {t('deploy.agent.cloudflare')}
            </Button>
            <span className="text-xs text-muted-foreground">
              {target === 'server' ? t('deploy.agent.serverNote') : t('deploy.agent.cloudflareNote')}
            </span>
          </div>
          {err && <ErrorCard message={err} hint={t('deploy.agent.adminHint')} />}
          {busy && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {t('deploy.agent.generating')}
            </div>
          )}
          {prompt && (
            <div className="rounded-md border">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('deploy.agent.fileName', { target, chars: prompt.length.toLocaleString() })}
                </span>
                <div className="flex gap-2">
                  <CopyButton text={prompt} label={t('deploy.agent.copyPrompt')} />
                  <Button variant="outline" size="sm" onClick={download}>
                    <Download className="h-3.5 w-3.5 me-1" aria-hidden /> {t('deploy.agent.download')}
                  </Button>
                </div>
              </div>
              <pre className="max-h-[28rem] overflow-auto px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap" dir="ltr">
                <code>{prompt}</code>
              </pre>
            </div>
          )}
          <p className="flex items-start gap-2 text-xs text-muted-foreground">
            <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            {t('deploy.agent.securityNote')}
          </p>
        </CardContent>
      </Card>
    </div>
  )
}
