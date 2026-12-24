import { afterEach, describe, expect, it, vi } from "vitest"
import { configure, program } from "../src/config"
import { allRows } from "./helpers/ledger"
import { iso, T0 } from "./helpers/stripe-clock"
import { commission, db, evt, hvSession, send, useWebhookHandler } from "./helpers/stripe-handler"

useWebhookHandler()
const EXAMPLE = program()
afterEach(() => void configure(EXAMPLE))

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

  it("says how to stop a site's own id in client_reference_id being taken for a code", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const own = hvSession({ client_reference_id: "user_48213" })
    expect((await send("harbor", evt("checkout.session.completed", own))).body.outcome).toBe("unknown_code")
    const typo = hvSession({ payment_intent: "pi_2", client_reference_id: null, metadata: { referral_code: "sarahh" } })
    expect((await send("harbor", evt("checkout.session.completed", typo))).body.outcome).toBe("unknown_code")
    expect(allRows(db, "unrecorded").map((r) => [r.sale, r.code, r.reason])).toEqual([
      [
        "pi_hv",
        "user_48213",
        'no partner has this code. It came from client_reference_id: if your checkout puts an id of its own there, set codeIn: "metadata" on the product',
      ],
      ["pi_2", "sarahh", "no partner has this code"],
    ])
  })

  it("takes a sale off the not-recorded list when it is sent again and no longer refused for its code", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const listed = () => allRows(db, "unrecorded").map((r) => r.sale)
    const own = evt("checkout.session.completed", hvSession({ client_reference_id: "user_48213" }))
    const typo = evt(
      "checkout.session.completed",
      hvSession({ payment_intent: "pi_2", client_reference_id: null, metadata: { referral_code: "sarahh" } }),
    )
    await send("harbor", own)
    await send("harbor", typo)
    expect(listed()).toEqual(["pi_hv", "pi_2"])

    // The remedy its row gives: the site's own id is no longer read as a code.
    const harbor = EXAMPLE.products.harbor!
    configure({ ...EXAMPLE, products: { ...EXAMPLE.products, harbor: { ...harbor, codeIn: "metadata" } } })
    expect((await send("harbor", own)).body.outcome).toBe("no code")
    expect(listed()).toEqual(["pi_2"])

    // The code is given to a partner who is then disabled: refused, but for a reason that isn't listed.
    db.raw.prepare("UPDATE codes SET code = 'sarahh' WHERE partner_id = 1").run()
    db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE id = 1").run()
    expect((await send("harbor", typo)).body.outcome).toBe("inactive_partner")
    expect(listed()).toEqual([])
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
