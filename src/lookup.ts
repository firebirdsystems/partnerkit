/**
 * Finds the partner a referral code names, for the product sites' `?ref=` links. Reached only
 * through the PartnerLookup service binding (lookup-entrypoint.ts); there is no HTTP route.
 * A retired code still resolves while its partner is active, because it still credits sales.
 * The codes of pending and disabled partners resolve to null.
 */

import { normalizeCode } from "./codes"
import type { Env } from "./env"

export interface ReferralPartner {
  code: string
  /** The name the sites' referral bar shows. */
  name: string
}

export async function lookupPartner(env: Env, value: unknown): Promise<ReferralPartner | null> {
  const code = normalizeCode(value)
  if (!code || !env.DB) return null
  const row = await env.DB.prepare(
    `SELECT c.code AS code, p.name AS name FROM codes c JOIN partners p ON p.id = c.partner_id
       WHERE c.code = ? AND p.status = 'active'`,
  )
    .bind(code)
    .first<ReferralPartner>()
  return row ? { code: row.code, name: row.name } : null
}
