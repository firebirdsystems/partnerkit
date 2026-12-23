import { describe, expect, it } from "vitest"
import { addPartner } from "./helpers/ledger"
import { deliver, event, SECRETS } from "./helpers/stripe"
import { DAY, T0 } from "./helpers/stripe-clock"
import { cbInvoice, db, env, hvSession, row, rows, useWorker } from "./helpers/stripe-worker"

useWorker()

describe("signatures and routing", () => {
  it("rejects a bad signature", async () => {
    const r = await deliver(env, "harbor", event("checkout.session.completed", hvSession()), "whsec_wrong")
    expect(r.status).toBe(400)
  })

  it("rejects one account's event on the other account's endpoint", async () => {
    addPartner(db, "sarah")
    const r = await deliver(env, "cadence", event("checkout.session.completed", hvSession()), SECRETS.harbor)
    expect(r.status).toBe(400)
    expect(rows()).toHaveLength(0)
  })

  it("ignores a test-mode event when ALLOW_TEST_EVENTS is unset", async () => {
    addPartner(db, "sarah")
    delete env.ALLOW_TEST_EVENTS
    const e = { ...event("checkout.session.completed", hvSession()), livemode: false }
    const r = await deliver(env, "harbor", e)
    expect(r.body.ignored).toBe("test mode")
    expect(rows()).toHaveLength(0)
  })

  it("503s when the account's secret isn't set", async () => {
    delete env.STRIPE_WEBHOOK_SECRET_HARBOR
    const r = await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    expect(r.status).toBe(503)
  })
})

describe("Harbor sales", () => {
  it("records 30% of the pre-tax, post-discount amount, held 60 days", async () => {
    addPartner(db, "sarah")
    const e = event("checkout.session.completed", hvSession(), T0)
    const r = await deliver(env, "harbor", e)
    expect(r.body.outcome).toBe("recorded")
    const c = row("pi_hv_1")
    expect(c).toMatchObject({
      product: "harbor",
      code: "sarah",
      plan: "License",
      basis_cents: 4000,
      amount_cents: 1200,
      state: "held",
    })
    expect(c.payable_at).toBe(new Date((T0 + 60 * DAY) * 1000).toISOString())
  })

  it("answers a redelivered event as a duplicate", async () => {
    addPartner(db, "sarah")
    const e = event("checkout.session.completed", hvSession())
    await deliver(env, "harbor", e)
    expect((await deliver(env, "harbor", e)).body.duplicate).toBe(true)
    expect(rows()).toHaveLength(1)
  })

  it("records a payment once when a second event reports it", async () => {
    addPartner(db, "sarah")
    await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    const again = await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    expect(again.body.outcome).toBe("duplicate")
    expect(rows()).toHaveLength(1)
  })

  it("ignores a sale with an unknown code", async () => {
    addPartner(db, "sarah")
    expect(
      (await deliver(env, "harbor", event("checkout.session.completed", hvSession({ client_reference_id: "nobody" }))))
        .body.outcome,
    ).toBe("unknown_code")
    expect(rows()).toHaveLength(0)
  })

  it("ignores a sale on a disabled partner's code", async () => {
    const id = addPartner(db, "sarah")
    db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE id = ?").run(id)
    expect((await deliver(env, "harbor", event("checkout.session.completed", hvSession()))).body.outcome).toBe(
      "inactive_partner",
    )
    expect(rows()).toHaveLength(0)
  })

  it("still credits a retired code", async () => {
    const id = addPartner(db, "sarah")
    db.raw.prepare("UPDATE codes SET disabled_at = ? WHERE code = 'sarah'").run(new Date().toISOString())
    db.raw
      .prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah2', ?, ?)")
      .run(id, new Date().toISOString())
    expect((await deliver(env, "harbor", event("checkout.session.completed", hvSession()))).body.outcome).toBe(
      "recorded",
    )
  })

  it("records a self-referral as reversed", async () => {
    addPartner(db, "sarah")
    const e = event("checkout.session.completed", hvSession({ customer_details: { email: "Sarah.Pay@Example.com " } }))
    expect((await deliver(env, "harbor", e)).body.outcome).toBe("self_referral")
    expect(row("pi_hv_1")).toMatchObject({ state: "reversed", reversed_reason: "self_referral" })
  })

  it("ignores an invoice on Harbor's endpoint", async () => {
    addPartner(db, "sarah")
    expect((await deliver(env, "harbor", event("invoice.paid", cbInvoice("in_1", T0)))).body.outcome).toBe("ignored")
  })

  it("ignores a checkout session on Cadence's endpoint", async () => {
    addPartner(db, "sarah")
    expect((await deliver(env, "cadence", event("checkout.session.completed", hvSession()))).body.outcome).toBe(
      "ignored",
    )
  })
})
