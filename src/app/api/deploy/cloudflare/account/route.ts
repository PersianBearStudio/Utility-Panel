/**
 * POST /api/deploy/cloudflare/account
 * Body: { wizard, accountId } - pick the account to deploy into; the token's
 * permissions on that account are probed and reported.
 */
import { NextRequest } from 'next/server'
import { requireAdmin, errJson } from '@/lib/api.ts'
import { readBody, wizardResponse } from '@/lib/deploy-api.ts'
import { selectAccount } from '@/lib/cloudflare-deploy.ts'

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response

  const body = await readBody(req)
  if (!body.wizard || !body.accountId) {
    return errJson('wizard and accountId are required.', 400)
  }
  return wizardResponse(() => selectAccount(String(body.wizard), String(body.accountId)))
}
