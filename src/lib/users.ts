/**
 * User-management helpers shared by the admin API routes: validation,
 * safe public DTOs (password hashes are never included), and the
 * "never lock yourself out" guards around the last administrator.
 */
import type { User } from '@prisma/client'
import { db } from './db.ts'
import { hashPassword, validatePassword } from './passwords.ts'
export { validatePassword }
import { toAuthUser, type AuthUser, type Role } from './auth.ts'

export const USERNAME_MIN = 3
export const USERNAME_MAX = 32
const USERNAME_RE = /^[a-z0-9._-]+$/

export function normalizeUsername(raw: unknown): string {
  return String(raw ?? '').trim().toLowerCase()
}

export function validateUsername(raw: unknown): { ok: true; username: string } | { ok: false; error: string } {
  const username = normalizeUsername(raw)
  if (username.length < USERNAME_MIN || username.length > USERNAME_MAX) {
    return { ok: false, error: `Username must be ${USERNAME_MIN}-${USERNAME_MAX} characters.` }
  }
  if (!USERNAME_RE.test(username)) {
    return { ok: false, error: 'Username may only contain letters, digits, dots, dashes and underscores.' }
  }
  return { ok: true, username }
}

export function validateRole(raw: unknown): { ok: true; role: Role } | { ok: false; error: string } {
  if (raw === 'ADMIN' || raw === 'USER') return { ok: true, role: raw }
  return { ok: false, error: 'Role must be ADMIN or USER.' }
}

/** Everything the API ever returns about a user - no password hash. */
export type UserDTO = {
  id: string
  username: string
  role: Role
  createdAt: Date
  lastLoginAt: Date | null
}

export function toUserDTO(user: User): UserDTO {
  return {
    id: user.id,
    username: user.username,
    role: user.role === 'ADMIN' ? 'ADMIN' : 'USER',
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  }
}

export async function listUsers(): Promise<UserDTO[]> {
  const users = await db.user.findMany({ orderBy: { createdAt: 'asc' } })
  return users.map(toUserDTO)
}

export async function findUserByUsername(username: string): Promise<User | null> {
  return db.user.findUnique({ where: { username } })
}

export async function countAdmins(): Promise<number> {
  return db.user.count({ where: { role: 'ADMIN' } })
}

/**
 * Create an account. Fails with a user-facing message for invalid input or a
 * duplicate username. `role` must be validated by the caller for non-setup
 * contexts (the initial setup forces ADMIN).
 */
export async function createUser(
  username: string,
  password: string,
  role: Role,
): Promise<{ ok: true; user: User } | { ok: false; error: string; status: number }> {
  const uname = validateUsername(username)
  if (!uname.ok) return { ok: false, error: uname.error, status: 400 }
  const pw = validatePassword(password)
  if (!pw.ok) return { ok: false, error: pw.error, status: 400 }
  const roleCheck = validateRole(role)
  if (!roleCheck.ok) return { ok: false, error: roleCheck.error, status: 400 }
  const existing = await findUserByUsername(uname.username)
  if (existing) return { ok: false, error: 'That username is already taken.', status: 409 }
  const user = await db.user.create({
    data: { username: uname.username, passwordHash: await hashPassword(pw.password), role: roleCheck.role },
  })
  return { ok: true, user }
}

/** Guard: demoting or deleting the last remaining administrator is refused. */
export async function canRemoveAdmin(target: User): Promise<boolean> {
  if (target.role !== 'ADMIN') return true
  const admins = await countAdmins()
  return admins > 1
}

export function selfCheck(actor: AuthUser, target: User): string | null {
  if (actor.id === target.id) {
    return 'Administrators cannot change or delete their own account here. Use the password change form or delete your account from a different administrator session.'
  }
  return null
}
