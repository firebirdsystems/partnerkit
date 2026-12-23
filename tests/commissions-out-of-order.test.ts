import { afterEach, describe, expect, it } from "vitest"
import { configure, program } from "../src/config"
import { recordPayout, recordRefundFailure, recordSale, updateCharge } from "../src/commissions"
import { summaryFor } from "../src/partner-data"
import { sale, setupLedger, sub, T0 } from "./helpers/commissions-harness"
import { allRows } from "./helpers/ledger"

const t = setupLedger()

// Stripe doesn't deliver in order. T0 opens a 12-month window; the payment a
// year later is the 13th and earns nothing, whenever it arrives.
const THIRTEENTH = "2027-01-15T10:00:00.000Z"
const thirteenth = (over = {}) => sub("in_13", THIRTEENTH, { basisCents: 20000, chargeId: "ch_13", ...over })
const first = () => recordSale(t.env, sub("in_1", T0))
const adjustments = () => allRows(t.db).filter((r) => r.parent_id)

describe("a sale that arrives before an earlier one", () => {
  it("is reversed when the earlier sale puts it outside the window", async () => {
    expect(await recordSale(t.env, thirteenth())).toBe("recorded")
    expect(await first()).toBe("recorded")
    expect(t.row("in_13")).toMatchObject({ state: "reversed", reversed_reason: "outside_window" })
    expect(t.row("in_1")).toMatchObject({ state: "held", reversed_reason: null })
    expect(adjustments()).toHaveLength(0)
  })

  it("stays when the earlier sale leaves it inside the window", async () => {
    await recordSale(t.env, sub("in_12", "2027-01-08T09:59:59.999Z"))
    await first()
    expect(t.row("in_12")).toMatchObject({ state: "held", reversed_reason: null })
  })

  it("is reversed at the window's edge", async () => {
    await recordSale(t.env, sub("in_edge", "2027-01-14T22:00:00.000Z"))
    await first()
    expect(t.row("in_edge")).toMatchObject({ state: "reversed", reversed_reason: "outside_window" })
  })

  it("leaves other customers and other products alone", async () => {
    await recordSale(t.env, sub("in_other", THIRTEENTH, { customerRef: "cus_2" }))
    await recordSale(t.env, sub("pi_harbor", THIRTEENTH, { product: "harbor" }))
    await first()
    expect(t.row("in_other").state).toBe("held")
    expect(t.row("pi_harbor").state).toBe("held")
  })

  it("is taken back with an adjustment if it was already paid out", async () => {
    await recordSale(t.env, thirteenth())
    t.db.raw.exec("UPDATE commissions SET state = 'payable'")
    expect(await recordPayout(t.env, t.partner, "usd", "PP-1", "me@x")).toMatchObject({ ok: true, amountCents: 4000 })
    await first()
    expect(t.row("in_13")).toMatchObject({ state: "paid", reversed_reason: "outside_window", amount_cents: 4000 })
    expect(adjustments()).toEqual([
      expect.objectContaining({
        id: "in_13:adj:1",
        plan: "Outside window",
        amount_cents: -4000,
        state: "payable",
        partner_id: t.partner,
        currency: "usd",
      }),
    ])
  })

  it("takes back every paid sale outside the window", async () => {
    await recordSale(t.env, thirteenth())
    await recordSale(t.env, sub("in_14", "2027-02-15T10:00:00.000Z", { basisCents: 15000 }))
    t.db.raw.exec("UPDATE commissions SET state = 'payable'")
    await recordPayout(t.env, t.partner, "usd", "PP-1", "me@x")
    await first()
    expect(adjustments().map((r) => [r.id, r.amount_cents])).toEqual([
      ["in_13:adj:1", -4000],
      ["in_14:adj:1", -3000],
    ])
  })

  it("takes back only what a paid sale has left after a refund", async () => {
    await recordSale(t.env, thirteenth())
    t.db.raw.exec("UPDATE commissions SET state = 'payable'")
    await recordPayout(t.env, t.partner, "usd", "PP-1", "me@x")
    await updateCharge(t.env, { id: "ch_13", paymentIntent: null, refunded: { of: 20000, amount: 5000, at: 1 } })
    await first()
    expect(adjustments().map((r) => [r.id, r.amount_cents])).toEqual([
      ["in_13:adj:1", -1000],
      ["in_13:adj:2", -3000],
    ])
  })

  it("is dealt with once, however often the earlier sale is redelivered", async () => {
    await recordSale(t.env, thirteenth())
    t.db.raw.exec("UPDATE commissions SET state = 'payable'")
    await recordPayout(t.env, t.partner, "usd", "PP-1", "me@x")
    await first()
    expect(await first()).toBe("duplicate")
    await recordSale(t.env, sub("in_2", "2026-02-15T10:00:00.000Z"))
    expect(adjustments()).toHaveLength(1)
  })

  it("is reversed by a redelivery if the first delivery stopped after storing the sale", async () => {
    await recordSale(t.env, thirteenth())
    await first()
    t.db.raw.exec("UPDATE commissions SET state = 'held', reversed_reason = NULL WHERE id = 'in_13'")
    expect(await first()).toBe("duplicate")
    expect(t.row("in_13")).toMatchObject({ state: "reversed", reversed_reason: "outside_window" })
  })

  it("stays reversed whatever happens to its charge afterwards", async () => {
    await recordSale(t.env, thirteenth())
    await first()
    await updateCharge(t.env, { id: "ch_13", paymentIntent: null, refunded: { of: 20000, amount: 5000, at: 1 } })
    await updateCharge(t.env, {
      id: "ch_13",
      paymentIntent: null,
      dispute: { id: "dp_1", amount: 20000, status: "won", at: 2 },
    })
    expect(t.row("in_13")).toMatchObject({ state: "reversed", reversed_reason: "outside_window" })
  })

  it("gets no further adjustment from a refund once taken back", async () => {
    await recordSale(t.env, thirteenth())
    t.db.raw.exec("UPDATE commissions SET state = 'payable'")
    await recordPayout(t.env, t.partner, "usd", "PP-1", "me@x")
    await first()
    await updateCharge(t.env, { id: "ch_13", paymentIntent: null, refunded: { of: 20000, amount: 20000, at: 1 } })
    expect(adjustments().map((r) => r.amount_cents)).toEqual([-4000])
  })

  it("gets no adjustment if a refund already took all of a paid sale back", async () => {
    await recordSale(t.env, thirteenth())
    t.db.raw.exec("UPDATE commissions SET state = 'payable'")
    await recordPayout(t.env, t.partner, "usd", "PP-1", "me@x")
    await updateCharge(t.env, { id: "ch_13", paymentIntent: null, refunded: { of: 20000, amount: 20000, at: 1 } })
    await first()
    expect(t.row("in_13").reversed_reason).toBe("outside_window")
    // The refund failing afterwards doesn't pay it again.
    await recordRefundFailure(t.env, { id: "re_1", chargeId: "ch_13", amount: 20000, created: 1, failedAt: 5 })
    expect(adjustments().map((r) => r.amount_cents)).toEqual([-4000])
  })

  it("isn't restored by a won dispute if it was reversed for the dispute first", async () => {
    await recordSale(t.env, thirteenth())
    const dispute = (status: string, when: number) =>
      updateCharge(t.env, {
        id: "ch_13",
        paymentIntent: null,
        dispute: { id: "dp_1", amount: 20000, status, at: when },
      })
    await dispute("needs_response", 1)
    expect(t.row("in_13").reversed_reason).toBe("dispute")
    await first()
    await dispute("won", 2)
    expect(t.row("in_13")).toMatchObject({ state: "reversed", reversed_reason: "outside_window" })
  })

  it("doesn't count as a paying customer once paid out and taken back", async () => {
    t.db.raw
      .prepare("INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (?, 'cadence', 0, ?)")
      .run(t.partner, T0)
    await recordSale(t.env, thirteenth({ customerRef: "cus_9" }))
    t.db.raw.exec("UPDATE commissions SET state = 'paid'")
    await recordSale(t.env, sub("in_1", T0, { customerRef: "cus_9" }))
    const [cadence] = await summaryFor(t.env, t.partner, "2000-01-01T00:00:00.000Z")
    expect(cadence!.lifetime).toMatchObject({ referrals: 1, paid_sales: 1 })
  })

  it("leaves a one-time product's sales alone, even on a redelivery", async () => {
    await recordSale(t.env, sale({ id: "pi_late", paymentIntent: "pi_late", paidAt: THIRTEENTH, windowAt: THIRTEENTH }))
    await recordSale(t.env, sale())
    expect(await recordSale(t.env, sale())).toBe("duplicate")
    expect(t.row("pi_late").state).toBe("held")
  })

  it("leaves sales with no customer alone", async () => {
    await recordSale(t.env, thirteenth({ customerRef: null }))
    await recordSale(t.env, sub("in_1", T0, { customerRef: null }))
    expect(t.row("in_13").state).toBe("held")
  })

  describe("when the product's window has changed since", () => {
    const original = program()
    afterEach(() => configure(original))
    const setMonths = (months: number) =>
      configure({
        ...original,
        products: {
          ...original.products,
          cadence: { ...original.products.cadence!, terms: { ...original.products.cadence!.terms, months } },
        },
      })
    const EIGHTH = "2026-08-15T10:00:00.000Z"

    it("keeps a sale that was inside the window it was recorded under", async () => {
      await recordSale(t.env, sub("in_8", EIGHTH, { basisCents: 20000 }))
      expect(t.row("in_8").window_months).toBe(12)
      t.db.raw.exec("UPDATE commissions SET state = 'payable'")
      await recordPayout(t.env, t.partner, "usd", "PP-1", "me@x")
      setMonths(6)
      await first()
      expect(await first()).toBe("duplicate")
      expect(t.row("in_8")).toMatchObject({ state: "paid", reversed_reason: null })
      expect(adjustments()).toHaveLength(0)
    })

    it("still holds a new sale to the window in force when it arrives", async () => {
      await first()
      setMonths(6)
      expect(await recordSale(t.env, sub("in_8", EIGHTH))).toBe("outside_window")
    })

    it("reverses a sale outside the shorter window it was recorded under, even after the window grows", async () => {
      setMonths(6)
      await recordSale(t.env, sub("in_8", EIGHTH))
      setMonths(12)
      await first()
      expect(t.row("in_8")).toMatchObject({ state: "reversed", reversed_reason: "outside_window" })
    })

    it("leaves a sale recorded with no window alone", async () => {
      await recordSale(t.env, thirteenth())
      t.db.raw.exec("UPDATE commissions SET window_months = NULL")
      await first()
      expect(t.row("in_13").state).toBe("held")
    })
  })

  it("keeps a self-referral marked as one", async () => {
    await recordSale(t.env, thirteenth({ customerEmail: "sarah@example.com" }))
    await first()
    expect(t.row("in_13").reversed_reason).toBe("self_referral")
  })
})
