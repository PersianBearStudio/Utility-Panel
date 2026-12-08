/**
 * URL rewriting core shared by the Web Proxy and the Website Archiver.
 *
 * All rewriting is driven by one abstraction: an UrlMapper that receives an
 * absolute URL (plus a hint about where it appeared) and returns either a
 * replacement string or null (leave untouched). The proxy maps URLs back to
 * /api/proxy?u=..., the archiver maps them to local file paths inside the ZIP.
 *
 * Never throws: unknown/malformed URLs are left as-is.
 */
import * as cheerio from 'cheerio'

export type UrlHint =
  | 'link'
  | 'asset'
  | 'style'
  | 'media'
  | 'form'
  | 'meta'
  | 'script'

export type UrlMapper = (absUrl: URL, hint: UrlHint) => string | null

export function absolutize(ref: string, base: string): string | null {
  if (!ref) return null
  const t = ref.trim()
  if (!t) return null
  if (
    /^(data:|blob:|about:|javascript:|mailto:|tel:|sms:|irc:|ftp:|ws:|wss:|chrome:|moz-extension:|#)/i.test(t)
  ) {
    return null
  }
  try {
    return new URL(t, base).toString()
  } catch {
    return null
  }
}

const URL_ATTRS: Array<[string, string, UrlHint]> = [
  ['a', 'href', 'link'],
  ['a', 'ping', 'link'],
  ['area', 'href', 'link'],
  ['img', 'src', 'asset'],
  ['img', 'srcset', 'asset'],
  ['img', 'data-src', 'asset'],
  ['img', 'data-srcset', 'asset'],
  ['img', 'data-original', 'asset'],
  ['img', 'data-background', 'asset'],
  ['source', 'src', 'media'],
  ['source', 'srcset', 'asset'],
  ['audio', 'src', 'media'],
  ['video', 'src', 'media'],
  ['video', 'poster', 'asset'],
  ['track', 'src', 'asset'],
  ['script', 'src', 'script'],
  ['iframe', 'src', 'asset'],
  ['embed', 'src', 'asset'],
  ['object', 'data', 'asset'],
  ['input[type=image]', 'src', 'asset'],
  ['form', 'action', 'form'],
  ['blockquote', 'cite', 'link'],
  ['q', 'cite', 'link'],
  ['del', 'cite', 'link'],
  ['ins', 'cite', 'link'],
]

/** Rewrite srcset="url 1x, url2 2x" style attributes. */
export function rewriteSrcset(srcset: string, base: string, map: UrlMapper): string {
  return srcset
    .split(',')
    .map((part) => {
      const t = part.trim()
      if (!t) return ''
      const spaceIdx = t.search(/\s/)
      const url = spaceIdx === -1 ? t : t.slice(0, spaceIdx)
      const rest = spaceIdx === -1 ? '' : t.slice(spaceIdx)
      const abs = absolutize(url, base)
      if (!abs) return t
      try {
        const mapped = map(new URL(abs), 'asset')
        return mapped ? mapped + rest : t
      } catch {
        return t
      }
    })
    .filter((s) => s.length > 0)
    .join(', ')
}

/** Rewrite url(...) / @import inside CSS text. */
export function rewriteCss(css: string, cssBaseUrl: string, map: UrlMapper): string {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, _q, ref) => {
      const abs = absolutize(ref.trim(), cssBaseUrl)
      if (!abs) return full
      try {
        const mapped = map(new URL(abs), 'style')
        if (!mapped) return full
        return `url("${mapped}")`
      } catch {
        return full
      }
    })
    .replace(/@import\s+(?:url\()?\s*(['"])([^'"]+)\1/gi, (full, _q, ref) => {
      const abs = absolutize(ref.trim(), cssBaseUrl)
      if (!abs) return full
      try {
        const mapped = map(new URL(abs), 'style')
        if (!mapped) return full
        return full.replace(ref, mapped)
      } catch {
        return full
      }
    })
}

export type HtmlRewriteResult = {
  html: string
  /** absolute URLs discovered (mapped or not) with their hint */
  discovered: Set<{ url: string; hint: UrlHint }>
}

export type HtmlRewriteOptions = {
  /** remove integrity/SRI attributes that would fail after rewriting */
  dropIntegrity?: boolean
  /** called for every <style> block and style="" attribute after rewrite */
}

/**
 * Rewrite every URL-bearing attribute and inline style in an HTML document.
 * Collects all discovered absolute URLs into `discovered`.
 */
export function rewriteHtml(html: string, baseUrl: string, map: UrlMapper, opts: HtmlRewriteOptions = {}): HtmlRewriteResult {
  const $ = cheerio.load(html)
  const discovered = new Set<{ url: string; hint: UrlHint }>()

  const visit = (ref: string | undefined, hint: UrlHint, attr?: string): string => {
    if (!ref) return ''
    const abs = absolutize(ref, baseUrl)
    if (!abs) return ref ?? ''
    discovered.add({ url: abs, hint })
    try {
      const mapped = map(new URL(abs), hint)
      if (mapped !== null) return mapped
    } catch {
      /* leave */
    }
    return ref
  }

  for (const [sel, attr, hint] of URL_ATTRS) {
    $(sel).each((_, el) => {
      const $el = $(el)
      const val = $el.attr(attr)
      if (val === undefined) return
      if (attr === 'srcset' || attr === 'data-srcset') {
        $el.attr(attr, rewriteSrcset(val, baseUrl, map))
        val.split(',').forEach((p) => {
          const u = absolutize(p.trim().split(/\s+/)[0], baseUrl)
          if (u) discovered.add({ url: u, hint: 'asset' })
        })
      } else {
        $el.attr(attr, visit(val, hint))
      }
    })
  }

  // inline style="... url(...) ..."
  $('*').each((_, el) => {
    const style = $(el).attr('style')
    if (style && style.includes('url(')) {
      $(el).attr('style', rewriteCss(style, baseUrl, map))
    }
  })

  // <style> blocks
  $('style').each((_, el) => {
    const css = $(el).html()
    if (css) $(el).text(rewriteCss(css, baseUrl, map))
  })

  // meta refresh
  $('meta[http-equiv="refresh" i]').each((_, el) => {
    const content = $(el).attr('content') ?? ''
    const m = content.match(/^(\s*\d+\s*;\s*url\s*=\s*)(.+)$/i)
    if (m) {
      const abs = absolutize(m[2].replace(/^['"]|['"]$/g, ''), baseUrl)
      if (abs) {
        const mapped = visit(abs, 'meta')
        $(el).attr('content', m[1] + mapped)
      }
    }
  })

  // <base> would change how relative URLs resolve after rewriting -> drop it
  $('base').remove()

  if (opts.dropIntegrity !== false) {
    $('[integrity]').removeAttr('integrity')
    $('[crossorigin]').removeAttr('crossorigin')
  }

  // record discovered srcset urls even when attr handling skipped them above
  return { html: $.html(), discovered }
}

/** Inject the proxy client shim right after <head> (or at document start). */
export function injectAfterHead(html: string, snippet: string): string {
  const headOpen = html.search(/<head[^>]*>/i)
  if (headOpen >= 0) {
    const insertAt = html.indexOf('>', headOpen) + 1
    return html.slice(0, insertAt) + '\n' + snippet + '\n' + html.slice(insertAt)
  }
  const htmlOpen = html.search(/<html[^>]*>/i)
  if (htmlOpen >= 0) {
    const insertAt = html.indexOf('>', htmlOpen) + 1
    return html.slice(0, insertAt) + '\n' + snippet + '\n' + html.slice(insertAt)
  }
  return snippet + '\n' + html
}

/** True when the content type is HTML. */
export function isHtmlType(contentType: string | null): boolean {
  return !!contentType && /text\/html|application\/xhtml\+/i.test(contentType)
}

/** True when the content type is CSS. */
export function isCssType(contentType: string | null): boolean {
  if (!contentType) return false
  if (/text\/css/i.test(contentType)) return true
  // common mislabelled css
  return /text\/plain/i.test(contentType) === false ? false : false
}

/** Extract all absolute http(s) URLs referenced in text (JS, CSS leftovers). */
export function extractExternalUrls(text: string, max = 200): string[] {
  const urls = new Set<string>()
  const re = /https?:\/\/[^\s"'`<>()\\]+/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null && urls.size < max) {
    try {
      const u = new URL(m[0])
      urls.add(u.origin + u.pathname)
    } catch {
      /* skip */
    }
  }
  return [...urls]
}
