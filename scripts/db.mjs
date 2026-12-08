#!/usr/bin/env node
/**
 * Prisma CLI wrapper: resolves a relative SQLite DATABASE_URL against the
 * PROJECT ROOT before invoking prisma, so `npm run db:push`, dev servers and
 * the production standalone build all open the exact same database file
 * (the Prisma CLI alone would resolve it against prisma/schema.prisma,
 * splitting the database across locations - see src/lib/db.ts).
 *
 * Usage: node scripts/db.mjs <prisma args...>   (e.g. push --accept-data-loss)
 * Reads DATABASE_URL from the process environment or a local .env file.
 */
import { spawnSync } from 'node:child_process'
import { resolve, isAbsolute } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '..', '..')

function readEnvFile(name) {
  const p = resolve(root, name)
  if (!existsSync(p)) return null
  const m = readFileSync(p, 'utf8').match(/^\s*DATABASE_URL\s*=\s*(.+)\s*$/m)
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : null
}

let url = process.env.DATABASE_URL || readEnvFile('.env') || readEnvFile('.env.local') || 'file:db/custom.db'
if (url.startsWith('file:')) {
  const file = url.slice('file:'.length)
  const sep = file.indexOf('?')
  const query = sep >= 0 ? file.slice(sep) : ''
  let target = sep >= 0 ? file.slice(0, sep) : file
  if (!target.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(target)) {
    target = resolve(root, target)
    url = `file:${target}${query}`
  }
}
const env = { ...process.env, DATABASE_URL: url }

const args = process.argv.slice(2)
const bin = resolve(root, 'node_modules', '.bin', 'prisma')
const child = spawnSync(bin, args, { stdio: 'inherit', env, cwd: root, shell: false })
process.exit(child.status ?? 1)
