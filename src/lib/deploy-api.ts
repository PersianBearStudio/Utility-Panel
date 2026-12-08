/**
 * Shared helpers for the Deployment Center API routes
 * (src/app/api/deploy/**). All endpoints are ADMIN-only (open mode counts as
 * the owner while no account exists).
 *
 * Token security invariants for every route here:
 *   - the Cloudflare API token only ever arrives in a POST body
 *   - responses carry wizard STATE only (the token never leaves the server)
 *   - request bodies are never logged
 */
import { NextRequest, NextResponse } from 'next/server'
import { WizardError } from './cloudflare-deploy.ts'

export async function readBody(req: NextRequest): Promise<Record<string, any>> {
  try {
    // hard size cap: self-hosted route handlers have no default body limit
    const declared = Number(req.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > 1024 * 1024) return {}
    const raw = await req.text()
    if (raw.length > 1024 * 1024) return {}
    const body = JSON.parse(raw)
    return body && typeof body === 'object' ? body : {}
  } catch {
    return {}
  }
}

/**
 * Runs a wizard engine call and converts the outcome into an HTTP response.
 * WizardErrors (with their recovery hints) become 400s; anything unexpected
 * becomes a 500 without leaking internals. retryAfterMs (still-booting
 * deployments) is forwarded so the wizard UI can auto-retry the step.
 */
export async function wizardResponse(call: () => unknown | Promise<unknown>): Promise<NextResponse> {
  try {
    const state = await call()
    return NextResponse.json({ ok: true, state })
  } catch (err) {
    if (err instanceof WizardError) {
      return NextResponse.json(
        {
          ok: false,
          error: err.message,
          hint: err.hint || undefined,
          step: err.step,
          ...(err.retryAfterMs ? { retryAfterMs: err.retryAfterMs } : {}),
        },
        { status: 400 },
      )
    }
    return NextResponse.json(
      { ok: false, error: 'Unexpected deployment engine error - see the panel server logs.' },
      { status: 500 },
    )
  }
}
