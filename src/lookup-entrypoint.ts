/**
 * The PartnerLookup entrypoint that product sites bind to:
 *
 *   "services": [{ "binding": "PARTNERS", "service": "partner-program", "entrypoint": "PartnerLookup" }]
 *
 * Calls arrive over the service binding and never through `fetch`, so only Workers on this
 * account that declare the binding can reach it.
 */

import { WorkerEntrypoint } from "cloudflare:workers"
import type { Env } from "./env"
import { lookupPartner, type ReferralPartner } from "./lookup"

export class PartnerLookup extends WorkerEntrypoint<Env> {
  /** The active partner a referral code names, or null. */
  async partner(code: unknown): Promise<ReferralPartner | null> {
    return lookupPartner(this.env, code)
  }
}
