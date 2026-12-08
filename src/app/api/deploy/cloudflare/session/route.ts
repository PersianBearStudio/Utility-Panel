/**
 * GET    /api/deploy/cloudflare/session?wizard=ID - current wizard state
 *        (never includes the token; 404 once expired or disconnected)
 * DELETE /api/deploy/cloudflare/session?wizard=ID - discard the token NOW
 */
import { NextRequest } from 'next/server'
import { requireAdmin, errJson } from '@/lib/api.ts'
import { wizardState, disconnectWizard } from '@/lib/cloudflare-deploy.ts'

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response

  const wizard = req.nextUrl.searchParams.get('wizard')
  if (!wizard) return errJson('wizard is required.', 400)
  const state = wizardState(wizard)
  if (!state) {
    return errJson('No such deployment session (expired after 30 min or disconnected).', 404)
  }
  return Response.json({ ok: true, state })
}

export async function DELETE(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response

  const wizard = req.nextUrl.searchParams.get('wizard')
  if (!wizard) return errJson('wizard is required.', 400)
  const removed = disconnectWizard(wizard)
  if (!removed) {
    return errJson('No such deployment session.', 404)
  }
  return Response.json({ ok: true, removed })
}
