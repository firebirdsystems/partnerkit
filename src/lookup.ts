/**
 * Finds the partner a `?ref=` code names, for product sites. Only reachable through the
 * PartnerLookup service binding. A retired code still resolves, because it still credits sales; a
 * pending or disabled partner's doesn't. An open test referral's code resolves too, or the site
 * would drop it.
 */

import { normalizeCode } from "./codes"
import type { Env } from "./env"
import { isOpen, noteForTest, testRun } from "./test-referral"

export interface ReferralPartner {
  code: string
  /** The name the sites' referral bar shows. */
  name: string
}

export async function lookupPartner(env: Env, value: unknown): Promise<ReferralPartner | null> {
  const code = normalizeCode(value)
  if (!code || !env.DB) return null
  const test = await testRun(env, code)
  if (test) {
    if (!isOpen(test)) return null
    await noteForTest(env, code, [{ step: "asked" }])
    return { code, name: "Test referral" }
  }
  const row = await env.DB.prepare(
    `SELECT c.code AS code, p.name AS name FROM codes c JOIN partners p ON p.id = c.partner_id
       WHERE c.code = ? AND p.status = 'active'`,
  )
    .bind(code)
    .first<ReferralPartner>()
  return row ? { code: row.code, name: row.name } : null
}
