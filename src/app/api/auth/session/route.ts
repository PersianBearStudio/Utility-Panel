import { NextRequest, NextResponse } from 'next/server'
import { getUser, needsSetup } from '@/lib/auth'

export const dynamic = 'force-dynamic'

/**
 * Session state for the frontend:
 *   { authenticated: true, openMode: true, user: {...} }   -> no accounts yet: open panel
 *   { authenticated: false }                                -> accounts exist: show login
 *   { authenticated: true, user: {...} }                   -> signed in
 * Never returns anything secret.
 */
export async function GET(req: NextRequest) {
  const [user, open] = await Promise.all([getUser(req), needsSetup()])
  if (open) {
    return NextResponse.json({
      authenticated: true,
      openMode: true,
      user: { id: user?.id ?? '', username: user?.username ?? 'admin', role: user?.role ?? 'ADMIN' },
    })
  }
  return NextResponse.json({
    authenticated: !!user,
    ...(user ? { user } : {}),
  })
}
