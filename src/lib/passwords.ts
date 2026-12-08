/**
 * Password hashing for both editions (Node server + Cloudflare Workers).
 *
 * Algorithm: PBKDF2-HMAC-SHA256, 600,000 iterations, 128-bit random salt,
 * 256-bit derived key - the OWASP-recommended configuration for PBKDF2-SHA256.
 *
 * Why PBKDF2 and not Argon2id? The Cloudflare Workers edition is a
 * zero-dependency single-file Worker; the only KDF available there without
 * shipping a WASM blob is WebCrypto PBKDF2. Using the identical algorithm and
 * hash format in BOTH editions means an account database can move between
 * editions unchanged, and verification cost is uniform. The stored hash is
 * self-describing (`pbkdf2-sha256$<iterations>$<salt>$<hash>`), so a future
 * upgrade (e.g. to Argon2id on the server edition) can rehash transparently
 * on next successful login.
 */

const ITERATIONS = 600_000
const KEY_BITS = 256
const SALT_BYTES = 16
const ALGO = 'pbkdf2-sha256'

const subtle = (): SubtleCrypto => {
  const c = globalThis.crypto
  if (!c?.subtle) throw new Error('WebCrypto (crypto.subtle) is not available in this runtime.')
  return c.subtle
}

export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_LENGTH = 512

export function validatePassword(raw: unknown): { ok: true; password: string } | { ok: false; error: string } {
  const password = typeof raw === 'string' ? raw : ''
  if (password.length < PASSWORD_MIN_LENGTH) {
    return { ok: false, error: `Password must be at least ${PASSWORD_MIN_LENGTH} characters.` }
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return { ok: false, error: `Password must be at most ${PASSWORD_MAX_LENGTH} characters.` }
  }
  return { ok: true, password }
}

function toB64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromB64url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await subtle().importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await subtle().deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as unknown as BufferSource, iterations },
    key,
    KEY_BITS,
  )
  return new Uint8Array(bits)
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

/** Hash a plaintext password -> `pbkdf2-sha256$<iterations>$<salt>$<hash>`. */
export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(SALT_BYTES)
  crypto.getRandomValues(salt)
  const hash = await derive(password, salt, ITERATIONS)
  return `${ALGO}$${ITERATIONS}$${toB64url(salt)}$${toB64url(hash)}`
}

/**
 * Verify a plaintext password against a stored hash.
 * Returns false for malformed hashes (never throws).
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    const parts = String(stored ?? '').split('$')
    if (parts.length !== 4 || parts[0] !== ALGO) return false
    const iterations = Number.parseInt(parts[1], 10)
    if (!Number.isFinite(iterations) || iterations < 1 || iterations > 10_000_000) return false
    const salt = fromB64url(parts[2])
    const expected = fromB64url(parts[3])
    const actual = await derive(password, salt, iterations)
    return timingSafeEqualBytes(actual, expected)
  } catch {
    return false
  }
}

let dummyHashPromise: Promise<string> | null = null

/**
 * Burn roughly the same CPU as a real verification when the username does not
 * exist, so attackers cannot enumerate valid usernames through response
 * timing. Call this, ignore the result, and return the same generic error.
 */
export async function burnDummyVerification(): Promise<boolean> {
  dummyHashPromise ??= hashPassword('timing-equalizer-dummy-password')
  const stored = await dummyHashPromise
  await verifyPassword('wrong-password-attempt', stored)
  return false
}
