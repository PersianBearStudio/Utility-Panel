import { NextRequest, NextResponse } from 'next/server'
import { errJson, readJsonBody, requireAuth } from '@/lib/api'
import { inspectorCapabilities, listCaptures, runInspection } from '@/lib/inspector'
import { assertPublicHttpUrl, assertPublicHost } from '@/lib/ssrf'
import { randomBytes } from 'node:crypto'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  return NextResponse.json({ captures: listCaptures(auth.user) })
}

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  const caps = await inspectorCapabilities()
  if (!caps.available) {
    return errJson(`${caps.error} ${caps.hint ?? ''}`.trim(), 503)
  }
  let body: { url?: string; waitMs?: number; scroll?: boolean }
  try {
    body = await readJsonBody(req)
  } catch {
    return errJson('Invalid request body.')
  }
  const rawUrl = String(body.url ?? '').trim()
  if (!rawUrl) return errJson('Provide a website URL.')
  // full SSRF guard: the headless browser must only ever visit public
  // http(s) hosts - no loopback, private ranges or metadata endpoints
  try {
    const u = assertPublicHttpUrl(rawUrl)
    await assertPublicHost(u.hostname)
  } catch (err: any) {
    return errJson(err?.message ?? 'Invalid URL.')
  }
  const id = randomBytes(8).toString('hex')
  // fire and forget; client polls GET /api/inspect/[id]
  runInspection(id, rawUrl, auth.user.id, { waitMs: Number(body.waitMs) || 0, scroll: !!body.scroll }).catch(() => {})
  return NextResponse.json({ id, status: 'running' })
}
