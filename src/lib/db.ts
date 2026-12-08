import { PrismaClient } from '@prisma/client'
import path from 'node:path'

/**
 * SQLite URLs must be absolute, or every consumer resolves them against ITS
 * OWN base directory: the Prisma CLI against prisma/ (the schema location),
 * a built standalone server against .next/standalone/prisma/ (a directory
 * that is wiped by every `npm run build`). A relative `file:db/custom.db`
 * therefore split the database in two - and the standalone copy silently
 * lost all accounts on the next rebuild. Normalizing relative paths against
 * the process CWD (the project root for both `npm run dev` and the
 * documented `npm start`) pins the database to one stable location for every
 * runtime mode.
 */
function normalizeDatabaseUrl(): string {
  const raw = process.env.DATABASE_URL || 'file:db/custom.db'
  if (!raw.startsWith('file:')) return raw // postgres/mysql: pass through
  const file = raw.slice('file:'.length)
  const sep = file.indexOf('?')
  const query = sep >= 0 ? file.slice(sep) : ''
  let target = sep >= 0 ? file.slice(0, sep) : file
  if (target.startsWith('/')) return raw // already absolute
  if (/^[A-Za-z]:[\\/]/.test(target)) return raw // windows absolute
  target = path.resolve(process.cwd(), target)
  return `file:${target}${query}`
}

process.env.DATABASE_URL = normalizeDatabaseUrl()

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
}

export const db =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: ['query'],
  })

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = db
