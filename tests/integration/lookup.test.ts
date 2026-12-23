/**
 * PartnerLookup over RPC, as product sites call it through a service binding.
 * The unit suite only constructs the class. Here the Workers runtime has to
 * find the entrypoint exported by that name from the Worker's main module,
 * and what it returns has to survive serialization.
 */
import { exports } from "cloudflare:workers"
import { env } from "cloudflare:test"
import { beforeEach, describe, expect, it } from "vitest"
import { addPartner, resetDb } from "./helpers"

beforeEach(resetDb)

// The entrypoint the sites bind: { "service": "partner-program", "entrypoint": "PartnerLookup" }.
const lookup = () => exports.PartnerLookup

describe("PartnerLookup over a service binding", () => {
  it("names the active partner behind a code, in any case", async () => {
    await addPartner("sarah")
    expect(await lookup().partner("SARAH")).toEqual({ code: "sarah", name: "Sarah" })
  })

  it("still names the partner behind a retired code", async () => {
    const id = await addPartner("sarah")
    await env.DB.prepare("UPDATE codes SET disabled_at = ? WHERE partner_id = ?")
      .bind(new Date().toISOString(), id)
      .run()
    expect(await lookup().partner("sarah")).toEqual({ code: "sarah", name: "Sarah" })
  })

  it("returns null for a pending or disabled partner's code", async () => {
    await addPartner("pending", "p@example.com", "pending")
    await addPartner("gone", "g@example.com", "disabled")
    expect(await lookup().partner("pending")).toBeNull()
    expect(await lookup().partner("gone")).toBeNull()
  })

  it("returns null for anything that isn't a code", async () => {
    await addPartner("sarah")
    for (const value of ["", "no", "sarah; DROP TABLE codes", 42, null, { code: "sarah" }, ["sarah"]]) {
      expect(await lookup().partner(value)).toBeNull()
    }
  })
})
