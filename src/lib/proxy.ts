/**
 * Server-side web proxy engine (BPB-style): fetches a page through the panel's
 * server, rewrites every URL so navigation stays inside the proxy, keeps a
 * per-session per-origin cookie jar in memory, and injects a client shim that
 * routes fetch/XHR/window.open/form submits back through the proxy.
 *
 * Honest capability notes (documented in docs/USAGE.md):
 *  - plain HTML sites, CSS, images, fonts, forms, most XHR/fetch: work
 *  - WebSocket traffic, service workers, apps that hard-require absolute
 *    URLs of their own origin, and document.cookie access: partially break
 */
import { createHash, randomBytes } from 'node:crypto'
import { rewriteHtml, rewriteCss, injectAfterHead, isHtmlType, absolutize } from './rewriter.ts'

export const PROXY_PATH = '/api/proxy'

/**
 * URL of the proxy endpoint for `target`. When `token` (a scoped proxy token,
 * see below) is given it is appended as `&pt=...` so that pages rendered
 * inside the sandboxed proxy frame can load their sub-resources without
 * panel cookies (an opaque-origin document cannot send them).
 */
export function proxyUrl(target: string, token?: string): string {
  const pt = token ? `&pt=${encodeURIComponent(token)}` : ''
  return `${PROXY_PATH}?u=${encodeURIComponent(target)}${pt}`
}

// ---- scoped proxy tokens -------------------------------------------------------
// Proxied pages run inside a sandboxed frame with an OPAQUE origin (CSP
// `sandbox`, see the proxy route): their JavaScript can never read panel
// cookies or call panel APIs - it may only re-enter /api/proxy. Sub-resource
// requests from that frame carry no cookies, so every rewritten URL embeds a
// short-lived scoped token that authorizes PROXY REQUESTS ONLY. The cookie
// jar is keyed per account ('u:<id>') or per token ('pt:<hash>') for
// open-mode visitors, so anonymous visitors never share a jar.
//
// Tokens: 256-bit random, stored server-side as SHA-256 hashes only, TTL 12h,
// revoked on logout / password change / account deletion.

const PROXY_TOKEN_TTL_MS = 12 * 3600_000
const OPEN_MODE_TOKEN_LIMIT = 500 // FIFO cap for anonymous (open-mode) tokens

type ProxyTokenEntry = { hash: string; userId: string; expiresAt: number }
type TokenState = {
  byHash: Map<string, ProxyTokenEntry>
  byUser: Map<string, string> // userId -> raw token (reuse one live token per account)
  anonOrder: string[] // FIFO of open-mode token hashes (evict oldest)
}
const g2 = globalThis as unknown as { __panelProxyTokens?: TokenState }
const tokens: TokenState = (g2.__panelProxyTokens ??= { byHash: new Map(), byUser: new Map(), anonOrder: [] })

function hashProxyToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function pruneProxyTokens(now = Date.now()): void {
  for (const [hash, entry] of tokens.byHash) {
    if (entry.expiresAt <= now) {
      tokens.byHash.delete(hash)
      if (tokens.byUser.get(entry.userId) === hash) tokens.byUser.delete(entry.userId)
      const i = tokens.anonOrder.indexOf(hash)
      if (i >= 0) tokens.anonOrder.splice(i, 1)
    }
  }
}

/** Issue (or reuse) a scoped proxy token bound to an account / open-mode visitor. */
export function issueProxyToken(userId: string): string {
  const now = Date.now()
  pruneProxyTokens(now)
  if (userId) {
    const existing = tokens.byUser.get(userId)
    const entry = existing ? tokens.byHash.get(hashProxyToken(existing)) : undefined
    if (existing && entry && entry.expiresAt - now > 5 * 60_000) return existing
    const token = randomBytes(32).toString('base64url')
    const hash = hashProxyToken(token)
    if (existing) tokens.byHash.delete(hashProxyToken(existing))
    tokens.byHash.set(hash, { hash, userId, expiresAt: now + PROXY_TOKEN_TTL_MS })
    tokens.byUser.set(userId, token)
    return token
  }
  // open mode (no accounts yet): a fresh random token per visitor/page load,
  // capped FIFO so the store cannot grow without bound.
  const token = randomBytes(32).toString('base64url')
  const hash = hashProxyToken(token)
  tokens.byHash.set(hash, { hash, userId: '', expiresAt: now + PROXY_TOKEN_TTL_MS })
  tokens.anonOrder.push(hash)
  while (tokens.anonOrder.length > OPEN_MODE_TOKEN_LIMIT) {
    const evict = tokens.anonOrder.shift()!
    const entry = tokens.byHash.get(evict)
    tokens.byHash.delete(evict)
    if (entry && tokens.byUser.get(entry.userId) === evict) tokens.byUser.delete(entry.userId)
  }
  return token
}

export type ProxyTokenInfo = { userId: string }

/** Validate a scoped proxy token (returns null when unknown/expired). */
export function validateProxyToken(token: string | null | undefined): ProxyTokenInfo | null {
  if (!token) return null
  const entry = tokens.byHash.get(hashProxyToken(token))
  if (!entry || entry.expiresAt <= Date.now()) return null
  return { userId: entry.userId }
}

/** Revoke an account's proxy token (logout, password change, deletion). */
export function revokeProxyTokens(userId: string): void {
  const raw = tokens.byUser.get(userId)
  if (raw) {
    tokens.byHash.delete(hashProxyToken(raw))
    tokens.byUser.delete(userId)
  }
}

/** Open mode ended (first account created): drop all anonymous tokens. */
export function revokeOpenModeProxyTokens(): void {
  for (const hash of [...tokens.anonOrder]) {
    const entry = tokens.byHash.get(hash)
    if (entry && entry.userId === '') tokens.byHash.delete(hash)
  }
  tokens.anonOrder = []
}

/** Test hook: number of live tokens. */
export function proxyTokenCount(): number {
  pruneProxyTokens()
  return tokens.byHash.size
}

// ---- cookie jar (in memory, wiped on restart, 12h TTL) ----------------------
type JarCookie = { name: string; value: string; expires: number }
type JarKey = string
const g = globalThis as unknown as { __panelJar?: Map<JarKey, JarCookie[]> }
const jar: Map<JarKey, JarCookie[]> = (g.__panelJar ??= new Map())

function jarKey(sessionId: string, originHost: string): JarKey {
  return `${sessionId}|${originHost}`
}

export function storeSetCookies(sessionId: string, originHost: string, setCookieHeaders: string[]): void {
  if (setCookieHeaders.length === 0) return
  const key = jarKey(sessionId, originHost)
  const now = Date.now()
  const bucket = jar.get(key) ?? []
  for (const header of setCookieHeaders) {
    for (const line of header.split(/(?<!expires=[A-Za-z]{3}),/i).filter(Boolean)) {
      const [pair, ...attrs] = line.split(';')
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      if (!name) continue
      let expires = now + 12 * 3600_000
      for (const a of attrs) {
        const m = a.trim().match(/^expires=(.+)$/i)
        if (m) {
          const d = Date.parse(m[1])
          if (!Number.isNaN(d)) expires = d
        }
        if (/^max-age=\d+$/i.test(a.trim())) {
          const s = Number(a.trim().split('=')[1])
          if (s <= 0) expires = 0
          else expires = now + s * 1000
        }
      }
      if (expires <= now) {
        const idx = bucket.findIndex((c) => c.name === name)
        if (idx >= 0) bucket.splice(idx, 1)
        continue
      }
      const existing = bucket.findIndex((c) => c.name === name)
      if (existing >= 0) bucket[existing] = { name, value, expires }
      else bucket.push({ name, value, expires })
    }
  }
  jar.set(key, bucket)
}

export function cookieHeaderFor(sessionId: string, originHost: string): string {
  const key = jarKey(sessionId, originHost)
  const bucket = jar.get(key)
  if (!bucket || bucket.length === 0) return ''
  const now = Date.now()
  const alive = bucket.filter((c) => c.expires > now)
  if (alive.length === 0) {
    jar.delete(key)
    return ''
  }
  jar.set(key, alive)
  return alive.map((c) => `${c.name}=${c.value}`).join('; ')
}

export function jarStats(): { sessions: number; hosts: number } {
  const sessions = new Set()
  const hosts = new Set()
  for (const key of jar.keys()) {
    const [s, h] = key.split('|')
    sessions.add(s)
    hosts.add(h)
  }
  return { sessions: sessions.size, hosts: hosts.size }
}

// ---- client shim ----------------------------------------------------------------
/**
 * Vanilla-JS shim injected into every proxied HTML page. `pt` is the scoped
 * proxy token embedded in every generated /api/proxy URL so sub-resources
 * load from the sandboxed (opaque-origin) frame without panel cookies.
 */
export function buildShim(basePageUrl: string, pt?: string): string {
  const PT = pt ? `&pt=${encodeURIComponent(pt)}` : ''
  return `<script data-panel-shim>(function(){
  if (window.__panelShim) return; window.__panelShim = true;
  var BASE = ${JSON.stringify(basePageUrl).replace(/</g, '\\u003c')};
  window.__panelBase__ = BASE;
  var PT = ${JSON.stringify(PT).replace(/</g, '\\u003c')};
  // sandboxed (opaque-origin) documents throw on document.cookie and
  // window.localStorage access - install in-memory fakes so sites keep working
  try { document.cookie; } catch (e) {
    var memCookies = '';
    try {
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        get: function () { return memCookies; },
        set: function (v) {
          try {
            var pair = String(v).split(';')[0];
            var eq = pair.indexOf('=');
            if (eq <= 0) return;
            var name = pair.slice(0, eq).trim();
            var parts = memCookies ? memCookies.split('; ') : [];
            var kept = parts.filter(function (c) { return c.split('=')[0] !== name; });
            kept.push(pair);
            memCookies = kept.join('; ');
          } catch (e2) {}
        },
      });
    } catch (e2) {}
  }
  try { window.localStorage.getItem(''); } catch (e) {
    var memStore = function () {
      var m = {};
      return {
        getItem: function (k) { return Object.prototype.hasOwnProperty.call(m, String(k)) ? m[String(k)] : null; },
        setItem: function (k, v) { m[String(k)] = String(v); },
        removeItem: function (k) { delete m[String(k)]; },
        clear: function () { m = {}; },
        key: function (i) { return Object.keys(m)[i] ?? null; },
        get length() { return Object.keys(m).length; },
      };
    };
    try { Object.defineProperty(window, 'localStorage', { configurable: true, value: memStore() }); } catch (e2) {}
    try { Object.defineProperty(window, 'sessionStorage', { configurable: true, value: memStore() }); } catch (e3) {}
  }
  function toProxy(u) {
    try {
      if (u === null || u === undefined) return u;
      u = String(u);
      if (!u || /^(data:|blob:|about:|javascript:|mailto:|tel:|sms:|#)/i.test(u)) return u;
      var abs;
      try { abs = new URL(u, BASE); } catch(e) { return u; }
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return u;
      if (abs.origin === location.origin) {
        if (abs.pathname.indexOf('/api/proxy') === 0) return abs.pathname + abs.search;
        abs = new URL(u, BASE);
      }
      return '/api/proxy?u=' + encodeURIComponent(abs.href) + PT;
    } catch(e) { return u; }
  }
  window.__panelToProxy = toProxy;
  // 1. fetch
  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function(input, init) {
      try {
        if (typeof input === 'string' || input instanceof URL) {
          var proxied = toProxy(String(input));
          input = proxied;
        } else if (input && typeof input.url === 'string') {
          input = new Request(toProxy(input.url), input);
        }
      } catch(e) {}
      return origFetch.call(window, input, init);
    };
  }
  // 2. XMLHttpRequest
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    arguments[1] = toProxy(url);
    return origOpen.apply(this, arguments);
  };
  // 3. window.open: ask the surrounding panel page to navigate its proxy
  //    frame (sandboxed frames cannot touch window.top directly)
  window.open = function(u) {
    try {
      var abs;
      try { abs = new URL(String(u), BASE); } catch (e) { return null; }
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return null;
      parent.postMessage({ panelProxyNavigate: abs.href }, '*');
    } catch(e) {}
    return null;
  };
  // 4. navigation via location.assign/replace (best effort)
  try {
    var loc = window.location;
    var origAssign = loc.assign ? loc.assign.bind(loc) : null;
    var origReplace = loc.replace ? loc.replace.bind(loc) : null;
    if (origAssign) loc.assign = function(u){ origAssign(toProxy(u)); };
    if (origReplace) loc.replace = function(u){ origReplace(toProxy(u)); };
  } catch(e) {}
  // 5. History API
  try {
    var origPush = history.pushState;
    var origReplaceState = history.replaceState;
    history.pushState = function(s, t, u){ return origPush.call(history, s, t, u ? toProxy(u) : u); };
    history.replaceState = function(s, t, u){ return origReplaceState.call(history, s, t, u ? toProxy(u) : u); };
  } catch(e) {}
  // 6. dynamic <a>/<img>/<script> creation via innerHTML and DOM
  var origSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, value) {
    try {
      var n = String(name).toLowerCase();
      if ((n === 'src' || n === 'href' || n === 'action' || n === 'poster' || n === 'srcset') && this.tagName) {
        var tag = this.tagName.toLowerCase();
        var ok = ['a','img','script','iframe','source','video','audio','form','input','embed','object','track'];
        if (ok.indexOf(tag) >= 0 && typeof value === 'string' && !/^(data:|blob:|javascript:)/i.test(value)) {
          value = toProxy(value);
        }
      }
    } catch(e) {}
    return origSetAttr.call(this, name, value);
  };
  // 7. click safety net: catches links injected via innerHTML (the setAttribute
  //    patch cannot intercept those) and any navigation the rewrites missed.
  document.addEventListener('click', function(e) {
    try {
      var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!a) return;
      var href = a.getAttribute('href');
      if (!href || /^(#|javascript:|data:|blob:|mailto:|tel:)/i.test(href)) return;
      var proxied = toProxy(href);
      if (proxied && proxied !== href) {
        e.preventDefault();
        window.location.href = proxied; // stay inside the proxied frame
      }
    } catch (err) {}
  }, true);
  // 8. form submission safety net
  document.addEventListener('submit', function(e) {
    try {
      var f = e.target;
      if (f && f.getAttribute) {
        var action = f.getAttribute('action');
        if (action) {
          var proxied = toProxy(action);
          if (proxied && proxied !== action) f.setAttribute('action', proxied);
        }
      }
    } catch(err) {}
  }, true);
})();</script>`
}

// ---- response post-processing ------------------------------------------------------
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
  'content-encoding', 'strict-transport-security',
])
/** Headers that would break rendering inside the panel iframe. */
const STRIP_RESPONSE_HEADERS = new Set([
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
  'set-cookie',
  'report-to',
])

export function sanitizeProxyHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower) || STRIP_RESPONSE_HEADERS.has(lower)) return
    out[lower] = value
  })
  return out
}

export { rewriteHtml, rewriteCss, injectAfterHead, isHtmlType, absolutize }
