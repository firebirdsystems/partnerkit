/**
 * Runs the webhook handlers on real Stripe events, captured from a sandbox by
 * scripts/capture-stripe-fixtures.py. When Stripe moves a field in a new API
 * version, recapture and these fail where the handlers no longer find it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../src/env"
import { configure, program } from "../src/config"
import { latestTest, startTest, testSale } from "../src/test-referral"
import { createD1 } from "./helpers/d1"
import { insertCommission } from "./helpers/fixtures"
import { deliver, SECRETS } from "./helpers/stripe"
import { setTerms } from "./helpers/terms"
import { fixtures } from "./fixtures/stripe"

let db: ReturnType<typeof createD1>
let env: Env
let f: ReturnType<typeof fixtures>

beforeEach(() => {
  db = createD1()
  env = {
    // Sandbox events are test mode.
    DB: db,
    ALLOW_TEST_EVENTS: "1",
    STRIPE_KEY_CADENCE: "rk_test_fixture",
    STRIPE_WEBHOOK_SECRET_CADENCE: SECRETS.cadence,
    STRIPE_WEBHOOK_SECRET_HARBOR: SECRETS.harbor,
  }
  f = fixtures()
  const stamp = new Date().toISOString()
  db.raw
    .prepare(
      "INSERT INTO partners (id, name, email, paypal_email, status, created_at) VALUES (1, 'Sarah', 'sarah@example.com', NULL, 'active', ?)",
    )
    .run(stamp)
  db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah', 1, ?)").run(stamp)
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})
const EXAMPLE = program()
afterEach(() => {
  configure(EXAMPLE)
  vi.restoreAllMocks()
})

const row = (id: string) =>
  db.raw.prepare("SELECT * FROM commissions WHERE id = ?").get(id) as Record<string, any> | undefined
const iso = (unix: number) => new Date(unix * 1000).toISOString()

/** Stripe's invoice_payments answer for the captured invoice. */
function stubInvoicePayments() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    expect(String(url)).toBe(
      `https://api.stripe.com/v1/invoice_payments?invoice=${f.invoicePaid.data.object.id}&status=paid&limit=100`,
    )
    return new Response(JSON.stringify(f.invoicePayments))
  })
}

describe("captured Stripe events", () => {
  it("are from one API version in each capture", () => {
    const {
      invoicePayments: _,
      invoiceTrial,
      sessionFree,
      invoiceSeat,
      invoiceItem,
      invoiceRestart,
      invoiceTrialEnded,
      ...main
    } = fixtures()
    for (const capture of [
      Object.values(main),
      [invoiceTrial, sessionFree],
      [invoiceSeat, invoiceItem, invoiceRestart, invoiceTrialEnded],
    ])
      expect(new Set(capture.map((e) => e.api_version)).size).toBe(1)
  })

  it("a Cadence invoice.paid records the subscription's commission", async () => {
    const fetch = stubInvoicePayments()
    const invoice = f.invoicePaid.data.object
    const r = await deliver(env, "cadence", f.invoicePaid)
    expect(r).toEqual({ status: 200, body: { received: true, outcome: "recorded" } })
    expect(fetch).toHaveBeenCalledOnce()

    const line = invoice.lines.data[0]
    expect(row(invoice.id)).toMatchObject({
      product: "cadence",
      partner_id: 1,
      code: "sarah",
      plan: "Cadence Family, monthly",
      customer_ref: invoice.customer,
      charge_id: null,
      payment_intent: f.invoicePayments.data[0].payment.payment_intent,
      basis_cents: invoice.total_excluding_tax,
      rate_bps: 2000,
      currency: "usd",
      earned_cents: 200,
      amount_cents: 200,
      state: "held",
      paid_at: iso(invoice.status_transitions.paid_at),
      window_at: iso(line.period.start),
    })
  })

  it("a partial charge.refunded takes the refunded share off the commission", async () => {
    stubInvoicePayments()
    await deliver(env, "cadence", f.invoicePaid)
    const charge = f.refundedPartial.data.object
    // Guards the fixtures: the captured refund must be of the captured invoice's payment.
    expect(charge.payment_intent).toBe(f.invoicePayments.data[0].payment.payment_intent)

    const r = await deliver(env, "cadence", f.refundedPartial)
    expect(r.body.outcome).toBe("charge updated")
    const kept = (charge.amount - charge.amount_refunded) / charge.amount
    expect(row(f.invoicePaid.data.object.id)).toMatchObject({ amount_cents: Math.round(200 * kept), state: "held" })
  })

  it("a charge.refunded that arrives before its invoice still applies", async () => {
    stubInvoicePayments()
    await deliver(env, "cadence", f.refundedPartial)
    await deliver(env, "cadence", f.invoicePaid)
    expect(row(f.invoicePaid.data.object.id)?.amount_cents).toBe(120)
  })

  it("a Harbor checkout.session.completed records the license sale", async () => {
    const session = f.sessionCompleted.data.object
    const r = await deliver(env, "harbor", f.sessionCompleted)
    expect(r.body.outcome).toBe("recorded")
    expect(row(session.payment_intent)).toMatchObject({
      product: "harbor",
      plan: "License",
      payment_intent: session.payment_intent,
      basis_cents: session.amount_total - session.total_details.amount_tax,
      rate_bps: 3000,
      earned_cents: Math.round((session.amount_total - session.total_details.amount_tax) * 0.3),
      paid_at: iso(f.sessionCompleted.created),
    })
  })

  it("a checkout session on the Cadence endpoint is ignored", async () => {
    // A subscription's sale is its invoice; the session would count it twice.
    const r = await deliver(env, "cadence", f.sessionCompleted)
    expect(r.body.outcome).toBe("ignored")
  })

  it("charge.dispute.created reverses the sale on the disputed payment", async () => {
    const dispute = f.disputeCreated.data.object
    insertCommission(db, {
      id: dispute.payment_intent,
      payment_intent: dispute.payment_intent,
      basis_cents: dispute.amount,
    })
    const r = await deliver(env, "harbor", f.disputeCreated)
    expect(r.body.outcome).toBe("charge updated")
    expect(row(dispute.payment_intent)).toMatchObject({
      state: "reversed",
      reversed_reason: "dispute",
      amount_cents: 0,
    })
  })

  /** A held commission on the fully refunded charge's payment, then the refund itself. */
  async function refundInFull() {
    const charge = f.refundedFull.data.object
    const inHold = new Date(Date.now() + 30 * 86_400_000).toISOString()
    insertCommission(db, {
      id: charge.payment_intent,
      payment_intent: charge.payment_intent,
      basis_cents: charge.amount,
      payable_at: inHold,
    })
    await deliver(env, "harbor", f.refundedFull)
    return charge
  }

  it("a full charge.refunded reverses the sale", async () => {
    const charge = await refundInFull()
    expect(row(charge.payment_intent)).toMatchObject({ state: "reversed", reversed_reason: "refund", amount_cents: 0 })
  })

  it("a failed refund (charge.refund.updated) puts the sale back", async () => {
    const charge = await refundInFull()
    const refund = f.refundFailed.data.object
    expect(refund.charge).toBe(charge.id)
    const r = await deliver(env, "harbor", f.refundFailed)
    expect(r.body.outcome).toBe("charge updated")
    expect(row(charge.payment_intent)).toMatchObject({ state: "held", reversed_reason: null, amount_cents: 3000 })
  })

  it("a test-mode event is ignored when ALLOW_TEST_EVENTS is unset, as in production", async () => {
    delete env.ALLOW_TEST_EVENTS
    const r = await deliver(env, "harbor", f.sessionCompleted)
    expect(r.body).toEqual({ received: true, ignored: "test mode" })
    expect(row(f.sessionCompleted.data.object.payment_intent)).toBeUndefined()
  })

  it("an invoice between renewals earns a rate its share, and no fixed amount or first payment", async () => {
    const between = [f.invoiceSeat, f.invoiceItem, f.invoiceRestart]
    // Stripe marks the new plan's whole year as a proration, as it does the added seat.
    for (const event of [f.invoiceSeat, f.invoiceRestart]) {
      const charged = event.data.object.lines.data.filter((l: any) => l.amount > 0)
      expect(charged.map((l: any) => l.parent.subscription_item_details.proration)).toEqual([true])
      expect(event.data.object.billing_reason).toBe("subscription_update")
    }
    expect(f.invoiceItem.data.object.billing_reason).toBe("manual")
    for (const terms of [
      { amounts: { usd: 1500 }, months: 12, holdDays: 60 },
      { rateBps: 2000, payments: 1 as const, holdDays: 60 },
    ]) {
      setTerms("cadence", terms)
      for (const event of between) expect((await deliver(env, "cadence", event)).body.outcome).toBe("between_periods")
    }
    expect(db.raw.prepare("SELECT * FROM commissions").all()).toEqual([])
    setTerms("cadence", { rateBps: 2000, months: 12, holdDays: 60 })
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(f.invoicePayments)))
    for (const event of between) expect((await deliver(env, "cadence", event)).body.outcome).toBe("recorded")
    expect(between.map((e) => [row(e.data.object.id)!.basis_cents, row(e.data.object.id)!.amount_cents])).toEqual([
      [1000, 200],
      [500, 100],
      [8000, 1600],
    ])
    // Dated by the plan paid for, not the credit before it.
    const year = f.invoiceRestart.data.object.lines.data[1].period.start
    expect(row(f.invoiceRestart.data.object.id)).toMatchObject({ window_at: iso(year) })
  })

  it("the first paid invoice of a trial ended early is a payment, though Stripe calls it an update", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(f.invoicePayments)))
    const invoice = f.invoiceTrialEnded.data.object
    expect(invoice.billing_reason).toBe("subscription_update")
    setTerms("cadence", { amounts: { usd: 1500 }, payments: 1, holdDays: 60 })
    expect((await deliver(env, "cadence", f.invoiceTrialEnded)).body.outcome).toBe("recorded")
    expect(row(invoice.id)).toMatchObject({ basis_cents: 1000, amount_cents: 1500, fixed_cents: 1500 })
  })

  it.each(["cadence", "harbor"] as const)(
    "a free %s sale shows a test referral that its code arrived",
    async (product) => {
      const code = await startTest(env, product)
      const event = product === "cadence" ? f.invoiceTrial : f.sessionFree
      const object = event.data.object
      const noted = async () => (await latestTest(env, product))!.events

      // As captured, with a partner's code: nothing is recorded, and the checkout isn't blamed.
      expect((await deliver(env, product, event)).body.outcome).toBe("ignored")
      expect((await noted()).map((e) => e.step)).toEqual(["event"])

      if (product === "cadence") object.parent.subscription_details.metadata.referral_code = code
      else object.client_reference_id = code
      expect((await deliver(env, product, event)).body.outcome).toBe("test referral")
      expect(testSale(await noted())).toMatchObject({ id: object.id, seen: { state: "free" } })

      // The code lost on the way.
      await startTest(env, product)
      if (product === "cadence") object.parent.subscription_details.metadata = {}
      else object.client_reference_id = null
      await deliver(env, product, event)
      expect((await noted()).filter((e) => e.step === "uncoded")).toMatchObject([{ ref: object.id, detail: "none" }])
      expect(db.raw.prepare("SELECT * FROM commissions").all()).toEqual([])
    },
  )
})
