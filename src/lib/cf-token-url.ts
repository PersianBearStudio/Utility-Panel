/**
 * One-click Cloudflare authorization.
 *
 * Cloudflare officially supports pre-filled API-token creation URLs ("API
 * token template URLs", documented at
 * https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/).
 * The URL below opens the dashboard's token-creation form with every
 * permission, resource scope and name the deployment wizard needs already
 * selected - the user only clicks "Continue to summary" and "Create Token".
 *
 * Format (user tokens):
 *   https://dash.cloudflare.com/profile/api-tokens
 *     ?permissionGroupKeys=<URL-encoded JSON>
 *     &accountId=*
 *     &zoneId=all
 *     &name=<token name>
 *
 * The keys are Cloudflare's short permission keys; unknown keys are dropped
 * silently by the dashboard, so every key here is verified against
 * Cloudflare's published permission reference:
 *   - workers_scripts / workers_kv_storage / workers_r2 (edit)
 *   - account_settings (read)
 * Note there is no separate "Workers Subdomain" permission group - reading
 * the account's workers.dev subdomain and enabling a script's workers.dev
 * route are covered by Workers Scripts: Edit + Account Settings: Read.
 *
 * This module is intentionally client-safe (pure, no Node APIs) so the wizard
 * UI, the server engine and the docs/tests all share ONE source of truth.
 */

/** The exact permissions the Cloudflare deployment wizard writes with. */
export type RequiredPermission = {
  /** Cloudflare short permission key (must match the dashboard exactly). */
  key: 'workers_scripts' | 'workers_kv_storage' | 'workers_r2' | 'account_settings'
  /** Access level in the URL scheme: 'edit' (full CRUDL) or 'read'. */
  type: 'edit' | 'read'
  /** Human label, matching the Cloudflare dashboard wording. */
  label: string
  /** Why the wizard needs it - shown to the user before they authorize. */
  why: string
}

export const REQUIRED_PERMISSIONS: RequiredPermission[] = [
  {
    key: 'workers_scripts',
    type: 'edit',
    label: 'Workers Scripts: Edit',
    why: 'upload and update the Worker, set the cleanup schedule and enable the workers.dev URL',
  },
  {
    key: 'workers_kv_storage',
    type: 'edit',
    label: 'Workers KV Storage: Edit',
    why: 'create or reuse the KV namespace (accounts, sessions, jobs)',
  },
  {
    key: 'workers_r2',
    type: 'edit',
    label: 'Workers R2 Storage: Edit',
    why: 'create or reuse the R2 bucket (downloaded files)',
  },
  {
    key: 'account_settings',
    type: 'read',
    label: 'Account Settings: Read',
    why: 'list your accounts and read the workers.dev subdomain',
  },
]

export const TOKEN_TEMPLATE_URL_BASE = 'https://dash.cloudflare.com/profile/api-tokens'

/** The permissionGroupKeys JSON payload (not URL-encoded). */
export function permissionGroupKeysJson(): string {
  return JSON.stringify(REQUIRED_PERMISSIONS.map((p) => ({ key: p.key, type: p.type })))
}

/**
 * Builds the official preconfigured token-creation URL. All required
 * permissions AND resource scopes (all accounts, all zones) are preselected -
 * the user only confirms the summary and creates the token.
 */
export function buildTokenTemplateUrl(tokenName = 'Utility Panel Deployment'): string {
  const params = new URLSearchParams({
    permissionGroupKeys: permissionGroupKeysJson(),
    accountId: '*',
    zoneId: 'all',
    name: tokenName,
  })
  return `${TOKEN_TEMPLATE_URL_BASE}?${params.toString()}`
}
