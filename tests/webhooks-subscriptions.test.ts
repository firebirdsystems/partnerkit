import { describe, expect, it, vi } from "vitest"
import { addMonths } from "../src/commissions"
import { addPartner } from "./helpers/ledger"
import { deliver, event } from "./helpers/stripe"
import { DAY, T0 } from "./helpers/stripe-clock"
import { cbInvoice, db, env, row, rows, useWorker } from "./helpers/stripe-worker"

useWorker()

describe("Cadence subscriptions", () => {
  it("records an invoice from the code in the subscription's metadata", async () => {
    addPartner(db, "sarah")
    const r = await deliver(env, "cadence", event("invoice.paid", cbInvoice("in_1", T0)))
    expect(r.body.outcome).toBe("recorded")
    expect(row("in_1")).toMatchObject({
      basis_cents: 1000,
      amount_cents: 200,
      rate_bps: 2000,
      customer_ref: "cus_1",
      payment_intent: "pi_in_1",
      plan: "Cadence Family, monthly",
    })
  })

  it("reads the code from the pre-2025 subscription_details location", async () => {
    addPartner(db, "sarah")
    const inv = cbInvoice("in_1", T0, { parent: null, subscription_details: { metadata: { referral_code: "SARAH" } } })
    expect((await deliver(env, "cadence", event("invoice.paid", inv))).body.outcome).toBe("recorded")
  })

  it("skips a $0 trial invoice", async () => {
    addPartner(db, "sarah")
    expect(
      (await deliver(env, "cadence", event("invoice.paid", cbInvoice("in_0", T0, { amount_paid: 0 })))).body.outcome,
    ).toBe("ignored")
  })

  it("skips an invoice without a code", async () => {
    addPartner(db, "sarah")
    const none = cbInvoice("in_1", T0, { parent: { subscription_details: { metadata: {} } } })
    expect((await deliver(env, "cadence", event("invoice.paid", none))).body.outcome).toBe("no code")
  })

  it("earns only on what was collected when credit balance covers part of the invoice", async () => {
    addPartner(db, "sarah")
    const inv = cbInvoice("in_credit", T0, { total: 10800, total_excluding_tax: 10000, amount_paid: 3600 })
    await deliver(env, "cadence", event("invoice.paid", inv))
    expect(row("in_credit")).toMatchObject({ basis_cents: 3333, amount_cents: 667 })
  })

  it("applies an admin-set rate to that partner only", async () => {
    const id = addPartner(db, "sarah")
    addPartner(db, "other", "other@example.com", null)
    db.raw
      .prepare("INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (?, 'cadence', 2500, ?)")
      .run(id, new Date().toISOString())
    await deliver(env, "cadence", event("invoice.paid", cbInvoice("in_1", T0)))
    const theirs = cbInvoice("in_2", T0, {
      customer: "cus_2",
      parent: { subscription_details: { metadata: { referral_code: "other" } } },
    })
    await deliver(env, "cadence", event("invoice.paid", theirs))
    expect(row("in_1")).toMatchObject({ rate_bps: 2500, amount_cents: 250 })
    expect(row("in_2")).toMatchObject({ rate_bps: 2000, amount_cents: 200 })
  })

  it("stops after 12 monthly payments, even when the 13th lands seconds early", async () => {
    addPartner(db, "sarah")
    const first = new Date(T0 * 1000).toISOString()
    for (let m = 0; m <= 12; m++) {
      // Every renewal lands 3 seconds ahead of its monthly anniversary.
      const at = addMonths(first, m).getTime() / 1000 - (m === 0 ? 0 : 3)
      await deliver(env, "cadence", event("invoice.paid", cbInvoice(`in_${m}`, at)))
    }
    expect(rows().map((r) => r.id)).toHaveLength(12)
    expect(row("in_12")).toBeUndefined()
  })

  it("reverses a 13th invoice that arrived before the 1st", async () => {
    addPartner(db, "sarah")
    const at = addMonths(new Date(T0 * 1000).toISOString(), 12).getTime() / 1000
    expect((await deliver(env, "cadence", event("invoice.paid", cbInvoice("in_13", at)))).body.outcome).toBe("recorded")
    expect((await deliver(env, "cadence", event("invoice.paid", cbInvoice("in_1", T0)))).body.outcome).toBe("recorded")
    expect(row("in_13")).toMatchObject({ state: "reversed", reversed_reason: "outside_window" })
    expect(row("in_1").state).toBe("held")
  })

  it("measures the window from the billing period, not a late first payment", async () => {
    addPartner(db, "sarah")
    const periodStart = new Date(T0 * 1000).toISOString()
    const late = cbInvoice("in_0", T0 + 10 * DAY)
    ;(late.lines.data[0] as any).period = { start: T0 }
    await deliver(env, "cadence", event("invoice.paid", late))
    const at = addMonths(periodStart, 12).getTime() / 1000
    expect((await deliver(env, "cadence", event("invoice.paid", cbInvoice("in_12", at)))).body.outcome).toBe(
      "outside_window",
    )
  })

  it("labels and windows an upgrade by the plan paid for, not the proration credit", async () => {
    addPartner(db, "sarah")
    const inv = cbInvoice("in_up", T0, {
      lines: {
        data: [
          {
            amount: -500,
            description: "Unused time on Cadence Family after 15 Jan 2026",
            proration: true,
            period: { start: T0 - 20 * DAY },
          },
          { amount: 9000, description: "1 × Cadence Family (at $90.00 / year)", period: { start: T0 } },
        ],
      },
    })
    await deliver(env, "cadence", event("invoice.paid", inv))
    expect(row("in_up")).toMatchObject({ plan: "Cadence Family, yearly", window_at: new Date(T0 * 1000).toISOString() })
  })

  it("pays an annual plan once", async () => {
    addPartner(db, "sarah")
    const first = new Date(T0 * 1000).toISOString()
    await deliver(env, "cadence", event("invoice.paid", cbInvoice("in_y1", T0, { total_excluding_tax: 10000 })))
    await deliver(env, "cadence", event("invoice.paid", cbInvoice("in_y2", addMonths(first, 12).getTime() / 1000 - 5)))
    expect(rows().map((r) => r.id)).toEqual(["in_y1"])
  })

  it("doesn't restart the window when the customer resubscribes", async () => {
    addPartner(db, "sarah")
    const first = new Date(T0 * 1000).toISOString()
    await deliver(env, "cadence", event("invoice.paid", cbInvoice("in_a", T0)))
    const later = cbInvoice("in_b", addMonths(first, 14).getTime() / 1000, {
      parent: { subscription_details: { subscription: "sub_2", metadata: { referral_code: "sarah" } } },
    })
    expect((await deliver(env, "cadence", event("invoice.paid", later))).body.outcome).toBe("outside_window")
  })

  it("asks Stripe which payment paid the invoice when the event doesn't say", async () => {
    addPartner(db, "sarah")
    env.STRIPE_KEY_CADENCE = "rk_test_x"
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(
          JSON.stringify({ data: [{ payment: { type: "payment_intent", payment_intent: "pi_looked_up" } }] }),
        ),
      )
    await deliver(env, "cadence", event("invoice.paid", cbInvoice("in_1", T0, { payment_intent: undefined })))
    expect(String(fetchMock.mock.calls[0][0])).toContain("invoice_payments?invoice=in_1")
    expect(row("in_1").payment_intent).toBe("pi_looked_up")
  })

  async function payByLegacyCharge() {
    addPartner(db, "sarah")
    env.STRIPE_KEY_CADENCE = "rk_test_x"
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: [{ payment: { type: "charge", charge: "ch_legacy" } }] })),
    )
    await deliver(env, "cadence", event("invoice.paid", cbInvoice("in_1", T0, { payment_intent: undefined })))
  }

  it("records the charge of an invoice paid by a legacy charge", async () => {
    await payByLegacyCharge()
    expect(row("in_1")).toMatchObject({ charge_id: "ch_legacy", payment_intent: null })
  })

  it("matches a refund to such an invoice by charge id", async () => {
    await payByLegacyCharge()
    await deliver(
      env,
      "cadence",
      event("charge.refunded", { id: "ch_legacy", payment_intent: null, amount: 1080, amount_refunded: 1080 }),
    )
    expect(row("in_1").state).toBe("reversed")
  })

  it("500s when the payment lookup fails, so Stripe retries", async () => {
    addPartner(db, "sarah")
    env.STRIPE_KEY_CADENCE = "rk_test_x"
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 500 }))
    const e = event("invoice.paid", cbInvoice("in_1", T0, { payment_intent: undefined }))
    expect((await deliver(env, "cadence", e)).status).toBe(500)
    expect(rows()).toHaveLength(0)
  })

  it("records the sale when the event is redelivered after a failed lookup", async () => {
    addPartner(db, "sarah")
    env.STRIPE_KEY_CADENCE = "rk_test_x"
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 500 }))
    const e = event("invoice.paid", cbInvoice("in_1", T0, { payment_intent: undefined }))
    await deliver(env, "cadence", e)
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: [{ payment: { payment_intent: "pi_x" } }] })),
    )
    expect((await deliver(env, "cadence", e)).body.outcome).toBe("recorded")
  })

  it("records an invoice paid out of band without asking Stripe for a payment", async () => {
    addPartner(db, "sarah")
    const fetchMock = vi.spyOn(globalThis, "fetch")
    const inv = cbInvoice("in_oob", T0, { payment_intent: undefined, paid_out_of_band: true })
    expect((await deliver(env, "cadence", event("invoice.paid", inv))).body.outcome).toBe("recorded")
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
