/**
 * SSRF guard: every user-supplied URL passes through here before the server
 * fetches it. Blocks non-HTTP(S) schemes, private/loopback/link-local/
 * metadata IP ranges (v4 + v6, including IPv4-mapped IPv6), and hostnames that
 * resolve to private addresses. Redirect targets are re-validated on every hop.
 *
 * Residual risk: DNS rebinding between the check and the actual fetch is a
 * known TOCTOU window in Node (undici re-resolves the name). We mitigate by
 * re-validating every redirect hop and recommend binding the panel to
 * localhost or a trusted reverse proxy (see docs/SECURITY.md).
 */
import { lookup } from 'node:dns/promises'
import net from 'node:net'

export class SsrfError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SsrfError'
  }
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'instance-data',
])

// [start, end] inclusive, as BigInt
const V4_RANGES: [bigint, bigint][] = [
  [0n, 0xffffffn], // 0.0.0.0/8 "this network"
  [10n << 24n, (10n << 24n) + 0xffffffn], // 10.0.0.0/8 private
  [100n << 24n | (64n << 16n), 100n << 24n | (127n << 16n) | 0xffffn], // 100.64.0.0/10 CGNAT
  [127n << 24n, 127n << 24n | 0xffffffn], // 127.0.0.0/8 loopback
  [169n << 24n | 254n << 16n, 169n << 24n | 254n << 16n | 0xffffn], // 169.254.0.0/16 link-local
  [172n << 24n | 16n << 16n, 172n << 24n | 31n << 16n | 0xffffn], // 172.16.0.0/12 private
  [192n << 24n, 192n << 24n | 0xffn], // 192.0.0.0/24
  [192n << 24n | 2n << 8n, 192n << 24n | 2n << 8n | 0xffn], // 192.0.2.0/24 TEST-NET-1
  [192n << 24n | 168n << 16n, 192n << 24n | 168n << 16n | 0xffffn], // 192.168.0.0/16 private
  [198n << 24n | 18n << 16n, 198n << 24n | 19n << 16n | 0xffffn], // 198.18.0.0/15 benchmark
  [198n << 24n | 51n << 16n | 100n << 8n, 198n << 24n | 51n << 16n | 100n << 8n | 0xffn], // TEST-NET-2
  [203n << 24n | 113n << 8n, 203n << 24n | 113n << 8n | 0xffn], // 203.0.113.0/24 TEST-NET-3
  [224n << 24n, 239n << 24n | 0xffffffn], // 224.0.0.0/4 multicast
  [240n << 24n, 255n << 24n | 0xffffffn], // 240.0.0.0/4 reserved
]

const V6_RANGES: [bigint, bigint][] = [
  [0n, 1n], // :: and ::1
  // 64:ff9b::/96 NAT64 (embedded IPv4 is checked via the mapped-v4 value too)
  [0x64ff9bn << 96n, (0x64ff9bn << 96n) + (1n << 96n) - 1n],
  // fc00::/7 unique local - first group occupies the top 16 bits (<< 112)
  [0xfc00n << 112n, (0xfdffn << 112n) + (1n << 112n) - 1n],
  // fe80::/10 link local
  [0xfe80n << 112n, (0xfebfn << 112n) + (1n << 112n) - 1n],
  // ff00::/8 multicast
  [0xff00n << 112n, (0xffffn << 112n) + (1n << 112n) - 1n],
]

export function v4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let n = 0n
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null
    const v = Number(p)
    if (v > 255) return null
    n = (n << 8n) | BigInt(v)
  }
  return n
}

export function v6ToBigInt(ip: string): bigint | null {
  let s = ip.toLowerCase()
  // IPv4-mapped: ::ffff:a.b.c.d
  const mapped = s.match(/^(.*:)(((\d{1,3}\.){3}\d{1,3}))$/)
  if (mapped) {
    const prefix = mapped[1]
    const v4 = v4ToBigInt(mapped[2])
    if (v4 === null) return null
    if (prefix === '::ffff:' || prefix === '::') {
      // treat as IPv4 (also catches NAT64 64:ff9b::/96)
      return v4
    }
    return null
  }
  // Handle embedded ipv4 in other prefixes is rare; reject
  if (s.includes('.')) return null
  // Expand :: shorthand
  const dbl = s.split('::')
  if (dbl.length > 2) return null
  let head: string[], tail: string[]
  if (dbl.length === 2) {
    head = dbl[0] === '' ? [] : dbl[0].split(':')
    tail = dbl[1] === '' ? [] : dbl[1].split(':')
  } else {
    head = s.split(':')
    tail = []
  }
  const missing = 8 - head.length - tail.length
  if (missing < 0) return null
  const groups = [...head, ...Array(missing).fill('0'), ...tail]
  if (groups.length !== 8) return null
  let n = 0n
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    n = (n << 16n) | BigInt(parseInt(g, 16))
  }
  return n
}

export function isBlockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const n = v4ToBigInt(ip)
    if (n === null) return true
    return V4_RANGES.some(([a, b]) => n >= a && n <= b)
  }
  if (net.isIPv6(ip)) {
    const n = v6ToBigInt(ip)
    if (n === null) return true
    // v6ToBigInt already folds mapped v4 into a v4 value; check v4 ranges too
    if (V4_RANGES.some(([a, b]) => n >= a && n <= b) && n < (1n << 32n)) return true
    return V6_RANGES.some(([a, b]) => n >= a && n <= b)
  }
  return true // not an IP literal we understand -> treat as blocked (only used for literals)
}

function isBlockedHostnameLiteral(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '')
  if (BLOCKED_HOSTNAMES.has(h)) return true
  if (h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local') || h.endsWith('.home.arpa')) {
    return true
  }
  // IP literal hostnames (incl. bracketed v6, decimal/octal-ish forms dns would parse)
  const unbracketed = h.replace(/^\[|\]$/g, '')
  if (net.isIPv4(unbracketed) || net.isIPv6(unbracketed)) return isBlockedIp(unbracketed)
  // bare decimal / hex / octal IPv4 forms
  if (/^\d{1,10}$/.test(unbracketed)) {
    const n = BigInt(unbracketed)
    if (n <= 0xffffffffn) return isBlockedIp(`${(n >> 24n) & 0xffn}.${(n >> 16n) & 0xffn}.${(n >> 8n) & 0xffn}.${n & 0xffn}`)
  }
  if (/^0x[0-9a-f]+(\.[0-9a-f]+)*$/.test(unbracketed)) return true
  return false
}

/** Validate a user-supplied URL: scheme + userinfo + hostname literal checks. */
export function assertPublicHttpUrl(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new SsrfError(`"${rawUrl}" is not a valid URL.`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfError('Only http:// and https:// URLs are supported.')
  }
  if (url.username || url.password) {
    throw new SsrfError('URLs with embedded credentials are not supported.')
  }
  if (isBlockedHostnameLiteral(url.hostname)) {
    throw new SsrfError('This host is not allowed (private, loopback or metadata address).')
  }
  return url
}

/** Resolve a hostname and confirm every address is public. */
export async function assertPublicHost(hostname: string): Promise<void> {
  if (isBlockedHostnameLiteral(hostname)) {
    throw new SsrfError('This host is not allowed (private, loopback or metadata address).')
  }
  let addresses: { address: string }[]
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true })
  } catch {
    throw new SsrfError(`Could not resolve host "${hostname}".`)
  }
  if (addresses.length === 0) {
    throw new SsrfError(`Could not resolve host "${hostname}".`)
  }
  for (const { address } of addresses) {
    if (isBlockedIp(address)) {
      throw new SsrfError(`Host "${hostname}" resolves to a private address (${address}); refusing to connect.`)
    }
  }
}

/** Validate a redirect Location header against the SSRF policy. */
export function assertRedirectTarget(location: string, fromUrl: URL): URL {
  let next: URL
  try {
    next = new URL(location, fromUrl)
  } catch {
    throw new SsrfError('Server returned an invalid redirect location.')
  }
  return assertPublicHttpUrl(next.toString())
}
