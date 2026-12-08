/**
 * POST /api/deploy/cloudflare/step
 * Body: { wizard, step } where step is one of:
 *   - "provision" : create-or-reuse the R2 bucket + KV namespace (idempotent)
 *   - "deploy"    : upload cloudflare/worker.js with bindings + cron
 *                   (idempotent; preserves custom vars/secrets on redeploy)
 *   - "publish"   : enable the workers.dev route, final panel URL
 *   - "verify"    : REAL checks against the deployment (health, capabilities,
 *                   optional login roundtrip when username/password are given)
 * Every step is safe to retry - resources that exist are reused, never
 * duplicated.
 */
import { NextRequest } from 'next/server'
import { requireAdmin, errJson } from '@/lib/api.ts'
import { readBody, wizardResponse } from '@/lib/deploy-api.ts'
import { provisionStep, deployStep, publishStep, verifyStep } from '@/lib/cloudflare-deploy.ts'

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response

  const body = await readBody(req)
  const wizard = String(body.wizard ?? '')
  if (!wizard) return errJson('wizard is required.', 400)

  switch (body.step) {
    case 'provision':
      return wizardResponse(() => provisionStep(wizard))
    case 'deploy':
      return wizardResponse(() => deployStep(wizard))
    case 'publish':
      return wizardResponse(() => publishStep(wizard))
    case 'verify':
      return wizardResponse(() =>
        verifyStep(wizard, {
          ...(body.username ? { username: String(body.username) } : {}),
          ...(body.password ? { password: String(body.password) } : {}),
        }),
      )
    default:
      return errJson('Unknown step. Use provision, deploy, publish or verify.', 400)
  }
}
