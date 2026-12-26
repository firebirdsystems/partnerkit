import { describe, expect, it, vi } from "vitest"
import { minimumPayout, recordPayout, recordSale, updateCharge } from "../src/commissions"
import { sale, setupLedger } from "./helpers/commissions-harness"
import { allRows, rowById } from "./helpers/ledger"

const t = setupLedger()

describe("minimumPayout", () => {
  it("is 25 whole units of the currency", () => {
    expect(minimumPayout("usd")).toBe(2500)
    expect(minimumPayout("USD")).toBe(2500)
    expect(minimumPayout("jpy")).toBe(25)
    expect(minimumPayout("bhd")).toBe(25000)
  })
})

describe("a PayPal reference", () => {
  const payable = async (id: string) => {
    await recordSale(t.env, sale({ id, paymentIntent: id, customerRef: null }))
    t.db.raw.prepare("UPDATE commissions SET state = 'payable' WHERE id = ?").run(id)
  }

  it("is recorded once: a second payout naming it changes nothing", async () => {
    await payable("pi_1")
    expect(await recordPayout(t.env, t.partner, "usd", "PP-1", "a@x")).toMatchObject({ ok: true })
    await payable("pi_2")
    expect(await recordPayout(t.env, t.partner, "usd", "PP-1", "a@x")).toEqual({
      ok: false,
      error: "A payout with PayPal reference PP-1 is already recorded.",
    })
    expect(rowById(t.db, "pi_2")).toMatchObject({ state: "payable", payout_id: null })
    expect(allRows(t.db, "payouts")).toHaveLength(1)
  })

  it("is the same reference in any letter case", async () => {
    await payable("pi_1")
    await recordPayout(t.env, t.partner, "usd", "5AB12345CD678901E", "a@x")
    await payable("pi_2")
    expect(await recordPayout(t.env, t.partner, "usd", "5ab12345cd678901e", "a@x")).toMatchObject({ ok: false })
  })

  it("can be used once a different one has been", async () => {
    await payable("pi_1")
    await recordPayout(t.env, t.partner, "usd", "PP-1", "a@x")
    await payable("pi_2")
    expect(await recordPayout(t.env, t.partner, "usd", "PP-2", "a@x")).toMatchObject({ ok: true })
  })
})

describe("recordPayout", () => {
  const payable = async (id: string, basis: number, currency = "usd") => {
    await recordSale(t.env, sale({ id, paymentIntent: id, basisCents: basis, currency, customerRef: null }))
    t.db.raw.prepare("UPDATE commissions SET state = 'payable' WHERE id = ?").run(id)
  }

  it("pays every payable row in the currency at or above the minimum", async () => {
    await payable("pi_1", 5000) // 1500
    await payable("pi_2", 3334) // 1000
    await payable("pi_eur", 10000, "eur")
    await recordSale(t.env, sale({ id: "pi_held", paymentIntent: "pi_held", customerRef: null }))
    const res = await recordPayout(t.env, t.partner, "usd", "PP-9", "admin@x")
    expect(res).toMatchObject({ ok: true, amountCents: 2500 })
    if (!res.ok) throw new Error()
    expect(res.id).toMatch(/^po_[0-9a-f]{32}$/)
    expect(rowById(t.db, res.id, "payouts")).toMatchObject({
      partner_id: t.partner,
      amount_cents: 2500,
      currency: "usd",
      paypal_ref: "PP-9",
      created_by: "admin@x",
    })
    expect(t.row("pi_1")).toMatchObject({ state: "paid", payout_id: res.id })
    expect(t.row("pi_2")).toMatchObject({ state: "paid", payout_id: res.id })
    expect(t.row("pi_eur")).toMatchObject({ state: "payable", payout_id: null })
    expect(t.row("pi_held").state).toBe("held")
  })

  it("refuses a balance below the minimum", async () => {
    await payable("pi_1", 8330) // 2499
    expect(await recordPayout(t.env, t.partner, "usd", "PP-1", "a@x")).toEqual({
      ok: false,
      error: "The payable balance is below the minimum payout.",
    })
    expect(t.row("pi_1").state).toBe("payable")
    expect(allRows(t.db, "payouts")).toHaveLength(0)
  })

  it("refuses when the balance isn't the one the admin saw", async () => {
    await payable("pi_1", 10000)
    const changed = {
      ok: false,
      error:
        "The payable balance changed since the page loaded, or is below the minimum payout. Reload and check before recording. If you have already sent the money, record it on the partner's page.",
      balanceCents: 3000,
    }
    expect(await recordPayout(t.env, t.partner, "usd", "PP-1", "a@x", 2999)).toEqual(changed)
    expect(t.row("pi_1").state).toBe("payable")
    expect(await recordPayout(t.env, t.partner, "usd", "PP-1", "a@x", 3000)).toMatchObject({
      ok: true,
      amountCents: 3000,
    })
  })

  it("doesn't call a balance below the minimum a changed one", async () => {
    await payable("pi_1", 5000) // 1500
    const res = await recordPayout(t.env, t.partner, "usd", "PP-1", "a@x", 1500)
    expect(res.ok).toBe(false)
    expect(res).not.toHaveProperty("balanceCents")
  })

  it("doesn't blame the PayPal reference when the database fails", async () => {
    await payable("pi_1", 10000)
    vi.spyOn(t.db, "batch").mockRejectedValue(new Error("D1_ERROR: storage operation exceeded timeout"))
    await expect(recordPayout(t.env, t.partner, "usd", "PP-1", "a@x")).rejects.toThrow("exceeded timeout")
  })

  describe("a payment already sent when the balance changed", () => {
    const balance = () =>
      (
        t.db.raw
          .prepare("SELECT coalesce(SUM(amount_cents), 0) AS n FROM commissions WHERE state = 'payable'")
          .get() as {
          n: number
        }
      ).n
    const refund = (amount: number) =>
      updateCharge(t.env, { id: "ch_1", paymentIntent: "pi_1", refunded: { of: 10000, amount, at: 5 } })
    const sent = (cents: number, ref = "PP-1") => recordPayout(t.env, t.partner, "usd", ref, "a@x", cents, true)

    it("is recorded in full, and the excess comes off the next payout", async () => {
      await payable("pi_1", 10000) // 3000
      await refund(5000)
      expect(await recordPayout(t.env, t.partner, "usd", "PP-1", "a@x", 3000)).toMatchObject({
        ok: false,
        balanceCents: 1500,
      })
      const res = await sent(3000)
      expect(res).toMatchObject({ ok: true, amountCents: 3000 })
      if (!res.ok) throw new Error()
      expect(rowById(t.db, res.id, "payouts")).toMatchObject({ amount_cents: 3000, paypal_ref: "PP-1" })
      expect(t.row("pi_1")).toMatchObject({ state: "paid", amount_cents: 1500, payout_id: res.id })
      expect(t.row("pi_1:adj:1")).toMatchObject({
        state: "payable",
        amount_cents: -1500,
        plan: "Payout difference",
        payout_id: null,
        charge_id: null,
      })
      expect(t.row("pi_1:adj:2")).toMatchObject({ state: "paid", amount_cents: 1500, payout_id: res.id })
      expect(balance()).toBe(-1500)

      await payable("pi_2", 20000) // 6000
      expect(await recordPayout(t.env, t.partner, "usd", "PP-2", "a@x")).toMatchObject({ ok: true, amountCents: 4500 })
    })

    it("leaves the sale's later refunds adding up", async () => {
      await payable("pi_1", 10000)
      await refund(5000)
      await sent(3000)
      await refund(10000)
      // 3000 was paid and the sale now earns nothing.
      expect(balance()).toBe(-3000)
      expect(t.row("pi_1:adj:3")).toMatchObject({ plan: "Refund", amount_cents: -1500 })
    })

    it("is recorded when the sale was refunded in full", async () => {
      await payable("pi_1", 10000)
      await refund(10000)
      expect(await sent(3000)).toMatchObject({ ok: true, amountCents: 3000 })
      expect(t.row("pi_1").state).toBe("reversed")
      expect(balance()).toBe(-3000)
    })

    it("leaves the shortfall payable when the balance grew", async () => {
      await payable("pi_1", 10000) // 3000
      await payable("pi_2", 5000) // 1500
      const res = await sent(3000)
      if (!res.ok) throw new Error()
      expect(t.row("pi_1").state).toBe("paid")
      expect(t.row("pi_2").state).toBe("paid")
      expect(balance()).toBe(1500)
      const paid = t.db.raw.prepare("SELECT SUM(amount_cents) AS n FROM commissions WHERE payout_id = ?").get(res.id)
      expect(paid).toEqual({ n: 3000 })
    })

    it("needs no extra rows when the balance is what was sent", async () => {
      await payable("pi_1", 10000)
      expect(await sent(3000)).toMatchObject({ ok: true, amountCents: 3000 })
      expect(allRows(t.db, "commissions")).toHaveLength(1)
    })

    it("can be under the minimum", async () => {
      await payable("pi_1", 10000)
      expect(await sent(1000)).toMatchObject({ ok: true, amountCents: 1000 })
      expect(balance()).toBe(2000)
    })

    it("is refused without an amount, or for a partner with no sales", async () => {
      const refused = {
        ok: false,
        error: "There is no amount to record, or the partner has no sales in that currency.",
      }
      expect(await sent(3000)).toEqual(refused)
      await payable("pi_1", 10000)
      expect(await sent(0)).toEqual(refused)
      expect(await recordPayout(t.env, t.partner, "eur", "PP-1", "a@x", 3000, true)).toEqual(refused)
      expect(allRows(t.db, "payouts")).toHaveLength(0)
    })

    it("still can't reuse a PayPal reference", async () => {
      await payable("pi_1", 10000)
      await sent(1000)
      expect(await sent(1000)).toMatchObject({
        ok: false,
        error: "A payout with PayPal reference PP-1 is already recorded.",
      })
      expect(balance()).toBe(2000)
    })
  })

  it("gives each payout its own id", async () => {
    await payable("pi_1", 10000)
    const a = await recordPayout(t.env, t.partner, "usd", "PP-1", "a@x")
    await payable("pi_2", 10000)
    const b = await recordPayout(t.env, t.partner, "usd", "PP-2", "a@x")
    expect(a.ok && b.ok && a.id !== b.id).toBe(true)
  })
})
