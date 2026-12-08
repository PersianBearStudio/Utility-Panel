import { NextRequest, NextResponse } from 'next/server'
import { errJson, requireAuth } from '@/lib/api'
import { deleteCapture, getCapture } from '@/lib/inspector'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  const { id } = await ctx.params
  const capture = getCapture(id, auth.user)
  if (!capture) return errJson('Capture not found. It may have expired (captures are kept in memory for 30 minutes).', 404)
  const wantExport = new URL(req.url).searchParams.get('export') === '1'
  if (wantExport) {
    return new NextResponse(JSON.stringify(capture, null, 2), {
      headers: {
        'content-type': 'application/json',
        'content-disposition': `attachment; filename="network-capture-${id}.json"`,
      },
    })
  }
  return NextResponse.json({ capture })
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.response
  const { id } = await ctx.params
  return NextResponse.json({ ok: deleteCapture(id, auth.user) })
}
