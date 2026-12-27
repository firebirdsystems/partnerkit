import { beforeEach, describe, expect, it } from "vitest"
import { recordPayout, recordRefundFailure, recordSale, sweep, updateCharge } from "../src/commissions"
import { sale, setupLedger, T0 } from "./helpers/commissions-harness"
import { allRows, rowById } from "./helpers/ledger"

const t = setupLedger()

describe("refunds and disputes", () => {
  const refund = (amount: number, when: number, id = "ch_1", pi: string | null = "pi_1", total = 10000) =>
    updateCharge(t.env, { id, paymentIntent: pi, refunded: { of: total, amount, at: when } })
  const dispute = (status: string, when: number, amount = 10000, id = "dp_1") =>
    updateCharge(t.env, { id: "ch_1", paymentIntent: "pi_1", dispute: { id, amount, status, at: when } })
  const stored = (id = "dp_1") => rowById(t.db, id, "disputes")!
  const charge = () => rowById(t.db, "ch_1", "charges")!

  beforeEach(async () => {
    // Paid today, so its hold is still running.
    await recordSale(t.env, sale({ paidAt: new Date().toISOString() }))
  })

  it("stores the charge, keeping the first payment intent it learns", async () => {
    await updateCharge(t.env, { id: "ch_1", paymentIntent: null, refunded: { of: 10000, amount: 100, at: 5 } })
    expect(charge()).toMatchObject({
      payment_intent: null,
      amount: 10000,
      amount_refunded: 100,
      refunded_at: 5,
    })
    await refund(200, 6, "ch_1", "pi_1")
    await refund(300, 7, "ch_1", "pi_other")
    expect(charge()).toMatchObject({ payment_intent: "pi_1", amount_refunded: 300, refunded_at: 7 })
  })

  it("keeps the charge's amount when a dispute reports a partial one", async () => {
    await refund(0, 5)
    await dispute("needs_response", 6, 4000)
    expect(charge()).toMatchObject({
      amount: 10000,
      amount_refunded: 0,
      refunded_at: 5,
    })
    expect(stored()).toMatchObject({ charge_id: "ch_1", amount: 4000, status: "needs_response", status_at: 6 })
    await dispute("won", 7, 4000)
    expect(charge()).toMatchObject({ amount: 10000, refunded_at: 5 })
    expect(stored()).toMatchObject({ status: "won", status_at: 7 })
  })

  it("starts a dispute-only charge with nothing refunded", async () => {
    await dispute("warning_needs_response", 6)
    expect(charge()).toMatchObject({
      amount: null,
      amount_refunded: 0,
      refunded_at: null,
    })
    expect(t.row("pi_1").state).toBe("held")
  })

  it("takes the larger total from reports in the same second", async () => {
    await refund(3000, 10)
    await refund(2000, 10)
    expect(t.row("pi_1").amount_cents).toBe(2100)
  })

  it("orders reports by Stripe's time, not by arrival", async () => {
    await refund(3000, 10)
    await refund(5000, 9)
    expect(t.row("pi_1").amount_cents).toBe(2100)
    await refund(0, 11)
    expect(t.row("pi_1")).toMatchObject({ amount_cents: 3000, state: "held" })
  })

  it("reduces the commission pro rata on a partial refund", async () => {
    await refund(2500, 1)
    expect(t.row("pi_1")).toMatchObject({
      amount_cents: 2250,
      earned_cents: 3000,
      state: "held",
      reversed_reason: null,
    })
  })

  it("reverses the commission on a full refund", async () => {
    await refund(10000, 2)
    expect(t.row("pi_1")).toMatchObject({ amount_cents: 0, state: "reversed", reversed_reason: "refund" })
  })

  // Stripe won't refund more than the charge, but the amount must not go negative if it does.
  it("never goes below zero when refunded for more than the charge", async () => {
    await refund(12000, 3)
    expect(t.row("pi_1").amount_cents).toBe(0)
  })

  it("restores a reversed sale to held while its hold is running", async () => {
    await refund(10000, 1)
    await refund(0, 2)
    expect(t.row("pi_1").state).toBe("held")
  })

  it("restores a reversed sale to payable once its hold is over", async () => {
    t.db.raw.prepare("UPDATE commissions SET payable_at = '2000-01-01T00:00:00.000Z'").run()
    await refund(10000, 3)
    await refund(0, 4)
    expect(t.row("pi_1")).toMatchObject({ state: "payable", reversed_reason: null, amount_cents: 3000 })
  })

  it("keeps a payable row payable through a partial refund", async () => {
    t.db.raw.prepare("UPDATE commissions SET state = 'payable'").run()
    await refund(5000, 1)
    expect(t.row("pi_1")).toMatchObject({ state: "payable", amount_cents: 1500 })
  })

  it("only touches a row when something changes", async () => {
    await refund(5000, 1)
    const stamp = "2000-01-01T00:00:00.000Z"
    t.db.raw.prepare("UPDATE commissions SET updated_at = ?").run(stamp)
    await refund(5000, 2)
    expect(t.row("pi_1").updated_at).toBe(stamp)
  })

  it("blocks the commission for open and lost disputes only", async () => {
    for (const [status, blocked] of [
      ["warning_needs_response", false],
      ["needs_response", true],
      ["warning_under_review", false],
      ["under_review", true],
      ["won", false],
      ["warning_closed", false],
      ["lost", true],
      ["prevented", false],
    ] as const) {
      await dispute(status, 100 + Math.random())
      t.db.raw.prepare("UPDATE disputes SET status_at = 0").run()
      await dispute(status, 1)
      expect([status, t.row("pi_1").state]).toEqual([status, blocked ? "reversed" : "held"])
      expect(t.row("pi_1").reversed_reason).toBe(blocked ? "dispute" : null)
    }
  })

  it("takes the later arrival between open statuses in the same second", async () => {
    await dispute("needs_response", 10)
    await dispute("under_review", 10)
    expect(stored().status).toBe("under_review")
  })

  it("keeps a final status over an open one from the same second", async () => {
    await dispute("under_review", 10)
    await dispute("lost", 10)
    await dispute("needs_response", 10)
    expect(stored().status).toBe("lost")
  })

  it("orders dispute updates by Stripe's time, not by arrival", async () => {
    await dispute("lost", 10)
    await dispute("won", 9)
    expect(stored().status).toBe("lost")
    await dispute("won", 11)
    expect(stored().status).toBe("won")
  })

  it("takes off only the disputed share, whether or not the charge's amount is known", async () => {
    await dispute("needs_response", 1, 1000)
    expect(t.row("pi_1")).toMatchObject({ state: "held", reversed_reason: null, amount_cents: 2700 })
    await refund(0, 2)
    await dispute("lost", 3, 1000)
    expect(t.row("pi_1")).toMatchObject({ state: "held", amount_cents: 2700 })
    await dispute("won", 4, 1000)
    expect(t.row("pi_1").amount_cents).toBe(3000)
  })

  it("adds a refund and a dispute together, up to the whole charge", async () => {
    await refund(2000, 1)
    await dispute("lost", 2, 3000)
    expect(t.row("pi_1")).toMatchObject({ state: "held", amount_cents: 1500 })
    // The refunded part was disputed too.
    await dispute("lost", 3, 10000)
    expect(t.row("pi_1")).toMatchObject({ state: "reversed", reversed_reason: "dispute", amount_cents: 0 })
  })

  it("keeps a lost dispute's share when another dispute on the charge is won", async () => {
    await dispute("lost", 1, 10000)
    await dispute("needs_response", 2, 10000, "dp_2")
    await dispute("won", 3, 10000, "dp_2")
    expect(t.row("pi_1")).toMatchObject({ state: "reversed", reversed_reason: "dispute" })
  })

  it("adds up several disputes on one charge", async () => {
    await dispute("lost", 1, 1000)
    await dispute("needs_response", 1, 4000, "dp_2")
    expect(t.row("pi_1").amount_cents).toBe(1500)
    await dispute("won", 2, 4000, "dp_2")
    expect(t.row("pi_1").amount_cents).toBe(2700)
  })

  it("measures a dispute against a payment's share of every invoice it paid", async () => {
    // One $100 payment, split between two invoices.
    t.db.raw.exec("DELETE FROM commissions")
    const paidAt = new Date().toISOString()
    const half = (id: string) => sale({ id, paymentIntent: "pi_1", customerRef: null, basisCents: 5000, paidAt })
    await recordSale(t.env, half("in_a"))
    await dispute("lost", 1, 5000)
    await recordSale(t.env, half("in_b"))
    expect([t.row("in_a"), t.row("in_b")].map((r) => [r.state, r.amount_cents])).toEqual([
      ["held", 750],
      ["held", 750],
    ])
  })

  it("takes the whole commission when nothing says what was paid", async () => {
    t.db.raw.exec("UPDATE commissions SET charged_cents = NULL")
    await dispute("needs_response", 1, 1000)
    expect(t.row("pi_1")).toMatchObject({ state: "reversed", reversed_reason: "dispute" })
  })

  it("gives dispute as the reason when the charge was also fully refunded", async () => {
    await refund(10000, 1)
    await dispute("needs_response", 1)
    expect(t.row("pi_1")).toMatchObject({ state: "reversed", reversed_reason: "dispute" })
  })

  it("prefers the charge named over another charge on the same payment intent", async () => {
    await refund(10000, 1, "ch_old", "pi_1")
    await refund(0, 1, "ch_new", "pi_1")
    expect(t.row("pi_1").state).toBe("held")
    await recordSale(t.env, sale({ id: "in_c", chargeId: "ch_old", paymentIntent: null, customerRef: null }))
    expect(t.row("in_c").state).toBe("reversed")
  })

  it("treats a zero-amount charge as unrefunded", async () => {
    await refund(0, 1, "ch_1", "pi_1", 0)
    expect(t.row("pi_1")).toMatchObject({ amount_cents: 3000, state: "held" })
  })

  describe("a sale that earned nothing", () => {
    beforeEach(async () => {
      t.db.raw
        .prepare("INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (?, 'harbor', 0, ?)")
        .run(t.partner, T0)
      await recordSale(t.env, sale({ id: "pi_0", paymentIntent: "pi_0", paidAt: new Date().toISOString() }))
    })
    const refund0 = (amount: number) =>
      updateCharge(t.env, { id: "ch_0", paymentIntent: "pi_0", refunded: { of: 10000, amount, at: 1 } })

    it("still stands after a partial refund or a won dispute", async () => {
      await refund0(1000)
      await updateCharge(t.env, {
        id: "ch_0",
        paymentIntent: "pi_0",
        dispute: { id: "dp_1", amount: 10000, status: "won", at: 2 },
      })
      expect(t.row("pi_0")).toMatchObject({ state: "held", reversed_reason: null })
    })

    it("is reversed by a full refund, and restored if the refund fails", async () => {
      await refund0(10000)
      expect(t.row("pi_0")).toMatchObject({ state: "reversed", reversed_reason: "refund" })
      await recordRefundFailure(t.env, { id: "re_0", chargeId: "ch_0", amount: 10000, created: 1, failedAt: 2 })
      expect(t.row("pi_0")).toMatchObject({ state: "held", reversed_reason: null })
    })

    it("is reversed by an open dispute, and restored when it is won", async () => {
      const dispute0 = (status: string, at: number) =>
        updateCharge(t.env, { id: "ch_0", paymentIntent: "pi_0", dispute: { id: "dp_1", amount: 10000, status, at } })
      await dispute0("needs_response", 1)
      expect(t.row("pi_0")).toMatchObject({ state: "reversed", reversed_reason: "dispute" })
      await dispute0("won", 2)
      expect(t.row("pi_0")).toMatchObject({ state: "held", reversed_reason: null })
    })
  })

  describe("a sale that earned one cent", () => {
    it("is reversed when a partial refund rounds it to nothing, and restored if the refund fails", async () => {
      await recordSale(
        t.env,
        sale({ id: "pi_c", paymentIntent: "pi_c", basisCents: 3, paidAt: new Date().toISOString() }),
      )
      expect(t.row("pi_c").amount_cents).toBe(1)
      await updateCharge(t.env, { id: "ch_c", paymentIntent: "pi_c", refunded: { of: 3, amount: 2, at: 1 } })
      expect(t.row("pi_c")).toMatchObject({ state: "reversed", reversed_reason: "refund", amount_cents: 0 })
      await recordRefundFailure(t.env, { id: "re_c", chargeId: "ch_c", amount: 2, created: 1, failedAt: 2 })
      expect(t.row("pi_c")).toMatchObject({ state: "held", amount_cents: 1 })
    })
  })

  describe("failed refunds", () => {
    const fail = (id: string, amount: number, created: number, failedAt: number) =>
      recordRefundFailure(t.env, { id, chargeId: "ch_1", amount, created, failedAt })

    it("adds back a refund that failed after the total counting it", async () => {
      await refund(10000, 100)
      await fail("re_1", 4000, 90, 150)
      expect(rowById(t.db, "re_1", "refund_failures")).toMatchObject({
        charge_id: "ch_1",
        amount: 4000,
        created: 90,
        failed_at: 150,
      })
      expect(t.row("pi_1")).toMatchObject({ state: "held", amount_cents: 1200 })
    })

    it("counts a redelivered failure once", async () => {
      await refund(10000, 100)
      await fail("re_1", 4000, 90, 150)
      await fail("re_1", 4000, 90, 150)
      expect(t.row("pi_1").amount_cents).toBe(1200)
    })

    it("counts a failure created and failed in the same second as the total", async () => {
      await refund(10000, 100)
      await fail("re_1", 1000, 100, 100)
      expect(t.row("pi_1").amount_cents).toBe(300)
    })

    // A failure in the same second as the report may or may not be in its total.
    it("doesn't add back a same-second failure larger than the total", async () => {
      await refund(0, 100)
      await fail("re_1", 5000, 90, 100)
      expect(t.row("pi_1")).toMatchObject({ state: "held", amount_cents: 3000 })
    })

    it("doesn't add back same-second failures that together exceed what is left", async () => {
      await refund(6000, 100)
      await fail("re_later", 2000, 90, 150)
      await fail("re_a", 3000, 90, 100)
      await fail("re_b", 3000, 95, 100)
      // 6000 less the later 2000; the tied 6000 can't be in the 4000 left.
      expect(t.row("pi_1").amount_cents).toBe(1800)
    })

    // Known limit: the report may already leave out a same-second failure that
    // fits. The commission is then too high until Stripe's next report.
    it("adds back a same-second failure that fits in the total", async () => {
      await refund(5000, 100)
      await fail("re_1", 5000, 90, 100)
      expect(t.row("pi_1").amount_cents).toBe(3000)
      await refund(5000, 101)
      expect(t.row("pi_1").amount_cents).toBe(1500)
    })

    it("keeps the earliest time when a failure is reported twice", async () => {
      await refund(5000, 100)
      await fail("re_1", 5000, 90, 150)
      await fail("re_1", 5000, 90, 95)
      expect(rowById(t.db, "re_1", "refund_failures")!.failed_at).toBe(95)
      // It failed before the report, so the report's total stands.
      expect(t.row("pi_1").amount_cents).toBe(1500)
      await fail("re_1", 5000, 90, 200)
      expect(rowById(t.db, "re_1", "refund_failures")!.failed_at).toBe(95)
    })

    it("never earns more than the sale did, whatever the failures add up to", async () => {
      await refund(2000, 100)
      await fail("re_1", 5000, 90, 150)
      await fail("re_2", 5000, 91, 160)
      expect(t.row("pi_1").amount_cents).toBe(3000)
    })

    it("pays back no more than was taken when the sale was paid out", async () => {
      t.db.raw.exec("UPDATE commissions SET state = 'payable'")
      await recordPayout(t.env, t.partner, "usd", "PP-1", "me@x")
      await refund(0, 100)
      await fail("re_1", 5000, 90, 100)
      expect(allRows(t.db)).toHaveLength(1)
    })

    it("ignores a failure the total already left out", async () => {
      await refund(6000, 100)
      await fail("re_late", 4000, 101, 200) // created after the report
      await fail("re_early", 1000, 10, 99) // failed before the report
      expect(t.row("pi_1").amount_cents).toBe(1200)
    })
  })

  describe("after payout", () => {
    beforeEach(async () => {
      await recordSale(t.env, sale({ id: "pi_2", paymentIntent: "pi_2", customerRef: "cus_2" }))
      await sweep(t.env, "2100-01-01T00:00:00.000Z")
      expect(await recordPayout(t.env, t.partner, "usd", "PP-1", "me@x")).toMatchObject({ ok: true, amountCents: 6000 })
    })
    const adjustments = () => allRows(t.db).filter((r) => r.parent_id)

    it("claws back a partial refund on an adjustment row", async () => {
      await refund(5000, 1)
      expect(adjustments()).toEqual([
        expect.objectContaining({
          id: "pi_1:adj:1",
          parent_id: "pi_1",
          plan: "Refund",
          amount_cents: -1500,
          earned_cents: -1500,
          basis_cents: 0,
          state: "payable",
          partner_id: t.partner,
          code: "sarah",
          product: "harbor",
          currency: "usd",
          rate_bps: 3000,
          window_at: T0,
          payment_intent: "pi_1",
          charge_id: null,
          customer_ref: "cus_1",
        }),
      ])
      expect(t.row("pi_1")).toMatchObject({ state: "paid", amount_cents: 3000 })
    })

    it("claws back only the difference on a later refund", async () => {
      await refund(5000, 1)
      await refund(10000, 2)
      expect(t.row("pi_1:adj:2")).toMatchObject({ plan: "Refund", amount_cents: -1500 })
      await refund(10000, 3)
      expect(adjustments()).toHaveLength(2)
    })

    it("reinstates a clawed-back dispute when it is won", async () => {
      await dispute("needs_response", 1)
      expect(t.row("pi_1:adj:1")).toMatchObject({ plan: "Dispute", amount_cents: -3000 })
      await dispute("won", 2)
      expect(t.row("pi_1:adj:2")).toMatchObject({ plan: "Reinstated", amount_cents: 3000 })
      expect(adjustments().reduce((s, r) => s + r.amount_cents, 0)).toBe(0)
    })

    it("claws back a partial dispute's share, and labels a later refund as a refund", async () => {
      await dispute("lost", 1, 1000)
      expect(t.row("pi_1:adj:1")).toMatchObject({ plan: "Dispute", amount_cents: -300 })
      await refund(5000, 2)
      expect(t.row("pi_1:adj:2")).toMatchObject({ plan: "Refund", amount_cents: -1500 })
    })

    it("leaves adjustments alone when reconciling", async () => {
      await refund(10000, 1)
      t.db.raw.prepare("UPDATE commissions SET state = 'paid' WHERE parent_id IS NOT NULL").run()
      await refund(10000, 2)
      expect(t.row("pi_1:adj:1")).toMatchObject({ amount_cents: -3000, state: "paid" })
    })
  })
})

it("rounds a share of exactly half a cent up, as the sale itself is", async () => {
  // Earns 50, and 29 of the 100 paid is kept: 14.5.
  await recordSale(t.env, sale({ basisCents: 167, chargedCents: 100 }))
  await updateCharge(t.env, { id: "ch_1", paymentIntent: "pi_1", refunded: { of: 100, amount: 71, at: 5 } })
  expect(t.row("pi_1")).toMatchObject({ earned_cents: 50, amount_cents: 15 })
})
