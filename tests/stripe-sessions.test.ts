import { describe, expect, it } from "vitest"
import { allRows } from "./helpers/ledger"
import { iso, T0 } from "./helpers/stripe-clock"
import { commission, db, evt, hvSession, send, useWebhookHandler } from "./helpers/stripe-handler"

useWebhookHandler()

describe("Harbor sessions", () => {
  it("records the sale from the session", async () => {
    const r = await send("harbor", evt("checkout.session.async_payment_succeeded", hvSession({ currency: "EUR" }), T0))
    expect(r.body.outcome).toBe("recorded")
    expect(commission("pi_hv")).toMatchObject({
      product: "harbor",
      code: "sarah",
      plan: "License",
      customer_ref: "cus_hv",
      charge_id: null,
      payment_intent: "pi_hv",
      basis_cents: 4000,
      currency: "eur",
      paid_at: iso(T0),
      window_at: iso(T0),
    })
  })

  it("reads an expanded payment intent and customer", async () => {
    const expanded = hvSession({ payment_intent: { id: "pi_exp" }, customer: { id: "cus_exp" } })
    await send("harbor", evt("checkout.session.completed", expanded))
    expect(commission("pi_exp")).toMatchObject({ customer_ref: "cus_exp" })
  })

  it("defaults to no tax and usd when the session has neither", async () => {
    await send("harbor", evt("checkout.session.completed", hvSession({ total_details: null, currency: undefined })))
    expect(commission("pi_hv")).toMatchObject({ basis_cents: 4320, currency: "usd" })
  })

  it("ignores a session that is unpaid, has no payment intent, or has no amount", async () => {
    for (const over of [
      { payment_status: "unpaid" },
      { payment_status: "no_payment_required" },
      { payment_intent: null },
      { amount_total: null },
      { amount_total: 0 },
      { amount_total: -5 },
    ]) {
      expect((await send("harbor", evt("checkout.session.completed", hvSession(over)))).body.outcome).toBe("ignored")
    }
    expect(allRows(db)).toHaveLength(0)
  })

  it("records a one-cent session", async () => {
    expect(
      (await send("harbor", evt("checkout.session.completed", hvSession({ amount_total: 1, total_details: {} })))).body
        .outcome,
    ).toBe("recorded")
  })

  it('answers "no code" when the session has no usable code', async () => {
    for (const ref of [null, "ab", "has space"]) {
      expect(
        (await send("harbor", evt("checkout.session.completed", hvSession({ client_reference_id: ref })))).body.outcome,
      ).toBe("no code")
    }
  })

  it("checks self-referral against the customer details email, then the session's", async () => {
    const viaDetails = hvSession({ customer_details: { email: "SARAH@example.com" } })
    expect((await send("harbor", evt("checkout.session.completed", viaDetails))).body.outcome).toBe("self_referral")
    const viaSession = hvSession({
      payment_intent: "pi_2",
      customer_details: null,
      customer_email: "sarah@example.com",
    })
    expect((await send("harbor", evt("checkout.session.completed", viaSession))).body.outcome).toBe("self_referral")
    const both = hvSession({
      payment_intent: "pi_3",
      customer_details: { email: "buyer@example.com" },
      customer_email: "sarah@example.com",
    })
    expect((await send("harbor", evt("checkout.session.completed", both))).body.outcome).toBe("recorded")
  })
})
