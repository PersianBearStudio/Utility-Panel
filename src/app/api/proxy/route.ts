import { NextRequest, NextResponse } from 'next/server'
import { requireAuth } from '@/lib/api'
import { config } from '@/lib/config'
import { guardedFetch } from '@/lib/fetcher'
import {
  buildShim,
  proxyUrl,
  sanitizeProxyHeaders,
  storeSetCookies,
  cookieHeaderFor,
  jarStats,
  issueProxyToken,
  validateProxyToken,
} from '@/lib/proxy'
import { rewriteHtml, rewriteCss, isHtmlType } from '@/lib/rewriter'
import { SsrfError } from '@/lib/ssrf'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

/**
 * Universal web proxy. GET/POST/... /api/proxy?u=<encoded url>[&pt=<token>]
 * - HTML: rewritten + shim injected, served as text/html inside a strict CSP
 *   sandbox (opaque origin: proxied JavaScript can NEVER reach panel APIs or
 *   cookies - it can only re-enter /api/proxy via the scoped `pt` token)
 * - CSS: url()/@import rewritten
 * - everything else: streamed through with origin headers
 * - Set-Cookie handled per-account in memory
 */
async function handle(req: NextRequest): Promise<NextResponse> {
  // auth: either a scoped proxy token (?pt=) or the normal session/open-mode rules
  const ptParam = new URL(req.url).searchParams.get('pt')
  let jarId: string
  let pt: string | undefined
  const tokenInfo = validateProxyToken(ptParam)
  if (tokenInfo) {
    // named account -> per-account jar; open-mode token -> per-visitor jar
    jarId = tokenInfo.userId ? `u:${tokenInfo.userId}` : `pt:${ptParam!.slice(0, 24)}`
    pt = ptParam!
  } else {
    const auth = await requireAuth(req)
    if (!auth.ok) return auth.response
    if (auth.user.id) {
      jarId = `u:${auth.user.id}`
      if (req.method === 'GET' || req.method === 'HEAD') {
        // cookie-authed entry point: mint the scoped token the sandboxed page
        // will need for its sub-resources
        pt = issueProxyToken(auth.user.id)
      }
    } else {
      // open mode, no account yet: issue a per-visitor token (fresh random ->
      // anonymous visitors never share a cookie jar)
      pt = issueProxyToken('')
      jarId = `pt:${pt.slice(0, 24)}`
    }
  }

  const u = new URL(req.url).searchParams.get('u')
  if (!u) {
    return NextResponse.json({ error: 'Missing ?u= parameter.' }, { status: 400 })
  }
  let target: string
  try {
    target = decodeURIComponent(u)
    new URL(target) // validate
  } catch {
    return NextResponse.json({ error: 'Invalid ?u= parameter.' }, { status: 400 })
  }

  // session id for the cookie jar (per account, or per proxy token for
  // anonymous open-mode visitors)
  const sessionId = jarId
  const method = req.method
  const isFormPost =
    method === 'POST' &&
    (req.headers.get('content-type')?.includes('application/x-www-form-urlencoded') ||
      req.headers.get('content-type')?.includes('multipart/form-data') ||
      req.headers.get('content-type')?.includes('text/plain'))

  let targetUrl: URL
  try {
    targetUrl = new URL(target)
  } catch {
    return NextResponse.json({ error: 'Invalid target URL.' }, { status: 400 })
  }

  try {
    const cookieJar = cookieHeaderFor(sessionId, targetUrl.hostname)
    const fwdHeaders: Record<string, string> = {
      accept: req.headers.get('accept') ?? 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': req.headers.get('accept-language') ?? 'en-US,en;q=0.9',
    }
    if (req.headers.get('range')) fwdHeaders.range = req.headers.get('range')!
    if (cookieJar) fwdHeaders.cookie = cookieJar

    let body: ReadableStream<Uint8Array> | string | undefined
    if (isFormPost && req.headers.get('content-type')?.includes('application/x-www-form-urlencoded')) {
      // form posts need origin-relative fields (page rewrote action) - pass raw
      body = await req.text()
    }

    const { response, finalUrl } = await guardedFetch(target, {
      method,
      headers: fwdHeaders,
      body,
      timeoutMs: 45_000,
    })

    // cookie storage
    const setCookies: string[] = []
    // headers.getSetCookie is available in Node 18.14+/undici
    const anyResponse = response as any
    if (typeof anyResponse.headers?.getSetCookie === 'function') {
      setCookies.push(...anyResponse.headers.getSetCookie())
    }
    if (setCookies.length > 0) {
      storeSetCookies(sessionId, new URL(finalUrl).hostname, setCookies)
    }

    const contentType = response.headers.get('content-type')
    const headers = sanitizeProxyHeaders(response.headers)

    if (response.body && (response.status === 301 || response.status === 302 || response.status === 303 || response.status === 307 || response.status === 308)) {
      // guardedFetch follows redirects itself; this is unreachable, kept for safety
      return NextResponse.json({ error: 'Redirect loop.' }, { status: 502 })
    }

    if (response.status >= 400) {
      // still stream error pages (they are often HTML) - rewrite HTML ones below
    }

    if (isHtmlType(contentType)) {
      let html = await response.text()
      // remove CSP meta tags
      html = html.replace(/<meta[^>]+http-equiv=["']?content-security-policy["']?[^>]*>/gi, '')
      const { html: rewritten } = rewriteHtml(html, finalUrl, (abs) => proxyUrl(abs.toString(), pt))
      const injected = injectShim(rewritten, buildShim(finalUrl, pt))
      return new NextResponse(injected, {
        status: response.status,
        headers: {
          ...headers,
          'content-type': contentType ?? 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-panel-proxied': '1',
          // strict sandbox: opaque origin, scripts/forms/popups allowed but NO
          // panel cookies, NO panel API access, no same-origin privileges
          'content-security-policy':
            'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads',
          // sub-resource fetches from the sandboxed frame are credentialess;
          // authorization is the scoped `pt` token, so the response may be
          // readable cross-origin (a cookie-less request can never pass auth)
          'access-control-allow-origin': '*',
        },
      })
    }

    if (contentType && /text\/css/i.test(contentType)) {
      const css = await response.text()
      const rewritten = rewriteCss(css, finalUrl, (abs) => proxyUrl(abs.toString(), pt))
      return new NextResponse(rewritten, {
        status: response.status,
        headers: {
          ...headers,
          'content-type': contentType,
          'cache-control': 'public, max-age=300',
          'access-control-allow-origin': '*',
        },
      })
    }

    // stream everything else directly
    const stream = response.body
    return new NextResponse(stream as any, {
      status: response.status,
      headers: {
        ...headers,
        ...(contentType ? { 'content-type': contentType } : {}),
        'x-panel-proxied': '1',
        'access-control-allow-origin': '*',
      },
    })
  } catch (err: any) {
    const message = err instanceof SsrfError ? err.message : `Proxy fetch failed: ${err?.message ?? 'network error'}`
    const status = err instanceof SsrfError ? 400 : 502
    // return a small HTML error so the iframe shows something readable
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      body{font-family:system-ui;max-width:40rem;margin:4rem auto;padding:0 1rem;color:#1a1a1a}
      h1{font-size:1.2rem}code{background:#f3f3f3;padding:.1rem .3rem;border-radius:.25rem;font-size:.9em}
    </style></head><body><h1>Proxy error</h1><p>${message.replace(/</g, '&lt;')}</p><p>Target: <code>${target.replace(/</g, '&lt;')}</code></p></body></html>`
    return new NextResponse(html, {
      status,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })
  }
}

function injectShim(html: string, shimScript: string): string {
  const headOpen = html.search(/<head[^>]*>/i)
  if (headOpen >= 0) {
    const insertAt = html.indexOf('>', headOpen) + 1
    return html.slice(0, insertAt) + '\n' + shimScript + '\n' + html.slice(insertAt)
  }
  return shimScript + '\n' + html
}

export async function GET(req: NextRequest) {
  return handle(req)
}
export async function POST(req: NextRequest) {
  return handle(req)
}
export async function PUT(req: NextRequest) {
  return handle(req)
}
export async function PATCH(req: NextRequest) {
  return handle(req)
}
export async function DELETE(req: NextRequest) {
  return handle(req)
}
export async function HEAD(req: NextRequest) {
  return handle(req)
}
