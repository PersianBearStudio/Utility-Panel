/**
 * POST /api/deploy/cloudflare/configure
 * Body: { wizard, workerName?, bucketName?, cron? } - optional customization
 * before provisioning (validated; downstream results reset on change).
 */
import { NextRequest } from 'next/server'
import { requireAdmin, errJson } from '@/lib/api.ts'
import { readBody, wizardResponse } from '@/lib/deploy-api.ts'
import { configureWizard } from '@/lib/cloudflare-deploy.ts'

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.response

  const body = await readBody(req)
  if (!body.wizard) return errJson('wizard is required.', 400)
  return wizardResponse(() =>
    configureWizard(String(body.wizard), {
      ...(body.workerName !== undefined ? { workerName: String(body.workerName) } : {}),
      ...(body.bucketName !== undefined ? { bucketName: String(body.bucketName) } : {}),
      ...(body.cron !== undefined ? { cron: String(body.cron) } : {}),
    }),
  )
}
