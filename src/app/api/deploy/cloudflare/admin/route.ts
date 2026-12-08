/**
 * POST /api/deploy/cloudflare/admin
 * Body: { wizard, username, password } - creates the FIRST administrator on
 * the freshly deployed panel through its public one-time setup API, then
 * proves it with a real login roundtrip. (409 = setup already completed.)
 */
import { NextRequest } from 'next/server'
import { requireAdmin, errJson } from '@/lib/api.ts'
import { readBody, wizardResponse } from '@/lib/deploy-api.ts'
import { adminStep } from '@/lib/cloudflare-deploy.ts'

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response

  const body = await readBody(req)
  if (!body.wizard || !body.username || !body.password) {
    return errJson('wizard, username and password are required.', 400)
  }
  return wizardResponse(() =>
    adminStep(String(body.wizard), {
      username: String(body.username),
      password: String(body.password),
    }),
  )
}
