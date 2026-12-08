/**
 * POST /api/deploy/cloudflare/connect
 * Body: { token } - the Cloudflare API token ( arrives ONLY here, is kept in
 * server memory for the wizard session, and is never echoed back ).
 * Response: { ok, state } - wizard state incl. accounts to pick from.
 */
import { NextRequest } from 'next/server'
import { requireAdmin, errJson } from '@/lib/api.ts'
import { readBody, wizardResponse } from '@/lib/deploy-api.ts'
import { connectWizard } from '@/lib/cloudflare-deploy.ts'

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response

  const body = await readBody(req)
  if (!body.token || typeof body.token !== 'string') {
    return errJson('A Cloudflare API token is required.', 400)
  }
  return wizardResponse(() => connectWizard(body.token))
}
