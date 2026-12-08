import { NextRequest, NextResponse } from 'next/server'
import { clearCookieHeader, destroySession, getUser } from '@/lib/auth'
import { revokeProxyTokens } from '@/lib/proxy'

export const dynamic = 'force-dynamic'

/** Logout = delete the server-side session row + clear the cookie + drop the
 * account's scoped proxy tokens. */
export async function POST(req: NextRequest) {
  const user = await getUser(req)
  if (user?.id) revokeProxyTokens(user.id)
  await destroySession(req)
  return NextResponse.json({ ok: true }, { headers: { 'set-cookie': clearCookieHeader() } })
}
