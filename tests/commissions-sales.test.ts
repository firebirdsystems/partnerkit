import { afterEach, describe, expect, it, vi } from "vitest"
import { recordSale, updateCharge } from "../src/commissions"
import { configure, program } from "../src/config"
import type { D1Database } from "../src/d1"
import { summaryFor } from "../src/partner-data"
import { at, sale, setupLedger, sub, T0 } from "./helpers/commissions-harness"
import { allRows } from "./helpers/ledger"

const t = setupLedger()

/** The program the suite runs under, put back after the tests that change it. */
const EXAMPLE = program()
afterEach(() => configure(EXAMPLE))

describe("recordSale", () => {
  it("records a held sale at the program rate, payable after the hold", async () => {
    expect(await recordSale(t.env, sale())).toBe("recorded")
    const c = t.row("pi_1")
    expect(c).toMatchObject({
      product: "harbor",
      partner_id: t.partner,
      code: "sarah",
      plan: "License",
      customer_ref: "cus_1",
      charge_id: null,
      payment_intent: "pi_1",
      basis_cents: 10000,
      rate_bps: 3000,
      currency: "usd",
      earned_cents: 3000,
      amount_cents: 3000,
      paid_at: T0,
      window_at: T0,
      payable_at: at(T0, 60),
      state: "held",
      reversed_reason: null,
      parent_id: null,
    })
    expect(c.created_at).toBe(c.updated_at)
    expect(Date.parse(c.created_at)).toBeGreaterThan(Date.now() - 60_000)
  })

  it("rounds the commission to the nearest cent", async () => {
    await recordSale(t.env, sale({ basisCents: 1005 })) // 301.5
    expect(t.row("pi_1").earned_cents).toBe(302)
    await recordSale(t.env, sale({ id: "pi_2", paymentIntent: "pi_2", basisCents: 1001 })) // 300.3
    expect(t.row("pi_2").earned_cents).toBe(300)
  })

  it("uses the partner's own rate on that product only", async () => {
    t.db.raw
      .prepare("INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (?, 'harbor', 0, ?)")
      .run(t.partner, T0)
    await recordSale(t.env, sale())
    expect(t.row("pi_1")).toMatchObject({ rate_bps: 0, earned_cents: 0, amount_cents: 0 })
    await recordSale(t.env, sub("in_1", T0))
    expect(t.row("in_1")).toMatchObject({ rate_bps: 2000, earned_cents: 200 })
  })

  it("uses the product's hold", async () => {
    const { cadence, harbor } = EXAMPLE.products
    configure({
      ...EXAMPLE,
      products: { cadence: cadence!, harbor: { ...harbor!, terms: { ...harbor!.terms, holdDays: 3 } } },
    })
    await recordSale(t.env, sale({ paidAt: "2026-03-01T00:00:00.000Z", windowAt: "2026-02-01T00:00:00.000Z" }))
    expect(t.row("pi_1")).toMatchObject({
      payable_at: "2026-03-04T00:00:00.000Z",
      window_at: "2026-02-01T00:00:00.000Z",
    })
  })

  it("refuses an unknown code", async () => {
    expect(await recordSale(t.env, sale({ code: "nobody" }))).toBe("unknown_code")
    expect(allRows(t.db)).toHaveLength(0)
  })

  it("ignores a sale for a pending or disabled partner", async () => {
    t.db.raw.prepare("UPDATE partners SET status = 'pending'").run()
    expect(await recordSale(t.env, sale())).toBe("inactive_partner")
    t.db.raw.prepare("UPDATE partners SET status = 'disabled'").run()
    expect(await recordSale(t.env, sale())).toBe("inactive_partner")
    expect(allRows(t.db)).toHaveLength(0)
    expect(console.warn).toHaveBeenCalledWith(
      '[partners] harbor sale pi_1 has code "sarah", which belongs to a disabled partner; ignored',
    )
  })

  it("refuses a product the config doesn't list", async () => {
    expect(await recordSale(t.env, sale({ product: "widget" }))).toBe("no_program")
    expect(await recordSale(t.env, sale({ product: "toString" }))).toBe("no_program")
    expect(allRows(t.db)).toHaveLength(0)
  })

  it("takes the terms from the config, not the database", async () => {
    expect(t.db.raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'programs'").get()).toEqual({ n: 0 })
    await recordSale(t.env, sale())
    expect(t.row("pi_1")).toMatchObject({ rate_bps: 3000, payable_at: at(T0, 60) })
  })

  it("pays a one-time product on every sale to the same customer", async () => {
    await recordSale(t.env, sale())
    expect(
      await recordSale(t.env, sale({ id: "pi_2", paymentIntent: "pi_2", paidAt: at(T0, 800), windowAt: at(T0, 800) })),
    ).toBe("recorded")
  })

  it("windows a subscription from the customer's first sale", async () => {
    expect(await recordSale(t.env, sub("in_1", T0))).toBe("recorded")
    expect(await recordSale(t.env, sub("in_2", "2027-01-14T21:59:59.999Z"))).toBe("recorded")
    expect(await recordSale(t.env, sub("in_3", "2027-01-14T22:00:00.000Z"))).toBe("outside_window")
  })

  it("gives each customer a window of their own", async () => {
    await recordSale(t.env, sub("in_1", T0))
    expect(await recordSale(t.env, sub("in_4", "2027-06-01T00:00:00.000Z", { customerRef: "cus_2" }))).toBe("recorded")
  })

  it("measures the window from the earliest sale, whatever order they arrive in", async () => {
    await recordSale(t.env, sub("in_2", "2026-06-15T10:00:00.000Z"))
    await recordSale(t.env, sub("in_1", T0))
    expect(await recordSale(t.env, sub("in_3", "2027-01-15T10:00:00.000Z"))).toBe("outside_window")
  })

  it("doesn't window a sale with no customer", async () => {
    await recordSale(t.env, sub("in_1", T0, { customerRef: null }))
    expect(await recordSale(t.env, sub("in_2", "2028-01-01T00:00:00.000Z", { customerRef: null }))).toBe("recorded")
  })

  it("doesn't measure the window from an adjustment row", async () => {
    await recordSale(t.env, sub("in_1", "2026-06-15T10:00:00.000Z"))
    t.db.raw
      .prepare(
        `INSERT INTO commissions (id, parent_id, product, partner_id, code, plan, customer_ref, basis_cents, rate_bps,
        currency, earned_cents, amount_cents, paid_at, window_at, payable_at, state, created_at, updated_at)
      VALUES ('in_1:adj:1', 'in_1', 'cadence', ?, 'sarah', 'Refund', 'cus_1', 0, 2000, 'usd', -1, -1, ?2, ?2, ?2, 'payable', ?2, ?2)`,
      )
      .run(t.partner, T0)
    expect(await recordSale(t.env, sub("in_2", "2027-01-20T00:00:00.000Z"))).toBe("recorded")
  })

  describe("self-referral", () => {
    it("reverses a sale to the partner's own email or PayPal email", async () => {
      expect(await recordSale(t.env, sale({ customerEmail: " SARAH@example.com" }))).toBe("self_referral")
      expect(t.row("pi_1")).toMatchObject({ state: "reversed", reversed_reason: "self_referral", amount_cents: 3000 })
      expect(
        await recordSale(t.env, sale({ id: "pi_2", paymentIntent: "pi_2", customerEmail: "sarah.pay@EXAMPLE.com" })),
      ).toBe("self_referral")
    })

    it("records a sale normally when the emails don't match", async () => {
      expect(await recordSale(t.env, sale({ customerEmail: null }))).toBe("recorded")
      t.db.raw.prepare("UPDATE partners SET paypal_email = NULL").run()
      expect(await recordSale(t.env, sale({ id: "pi_2", paymentIntent: "pi_2" }))).toBe("recorded")
      expect(
        await recordSale(t.env, sale({ id: "pi_3", paymentIntent: "pi_3", customerEmail: "sarah.pay@example.com" })),
      ).toBe("recorded")
      expect(t.row("pi_3")).toMatchObject({ state: "held", reversed_reason: null })
    })

    it("stays reversed when a refund comes and goes", async () => {
      await recordSale(t.env, sale({ customerEmail: "sarah@example.com" }))
      await updateCharge(t.env, {
        id: "ch_1",
        paymentIntent: "pi_1",
        refunded: { of: 10000, amount: 10000, at: 100 },
      })
      await updateCharge(t.env, { id: "ch_1", paymentIntent: "pi_1", refunded: { of: 10000, amount: 0, at: 200 } })
      expect(t.row("pi_1")).toMatchObject({ state: "reversed", reversed_reason: "self_referral", amount_cents: 3000 })
    })
  })

  describe("finding the payment", () => {
    it("records the payment it finds", async () => {
      const findPayments = vi.fn(async () => [{ paymentIntent: "pi_found", chargeId: "ch_found", amount: 1000 }])
      expect(await recordSale(t.env, sub("in_1", T0, { paymentIntent: null, findPayments }))).toBe("recorded")
      expect(t.row("in_1")).toMatchObject({ payment_intent: "pi_found", charge_id: "ch_found" })
      expect(findPayments).toHaveBeenCalledTimes(1)
    })

    it("doesn't look for the payment of a sale that earns nothing", async () => {
      const findPayments = vi.fn(async () => [{ paymentIntent: "pi_found", chargeId: "ch_found", amount: 1000 }])
      await recordSale(t.env, sub("in_1", T0))
      for (const s of [
        sub("in_1", T0, { findPayments }), // duplicate
        sub("in_2", T0, { code: "nobody", findPayments }),
        sub("in_3", "2027-06-01T00:00:00.000Z", { findPayments }), // outside the window
      ])
        await recordSale(t.env, s)
      expect(findPayments).not.toHaveBeenCalled()
    })

    it("applies a refund already on the payment it finds", async () => {
      await updateCharge(t.env, {
        id: "ch_found",
        paymentIntent: "pi_found",
        refunded: { of: 1000, amount: 1000, at: 1 },
      })
      const findPayments = async () => [{ paymentIntent: "pi_found", chargeId: null, amount: 1000 }]
      await recordSale(t.env, sub("in_1", T0, { paymentIntent: null, findPayments }))
      expect(t.row("in_1")).toMatchObject({ state: "reversed", reversed_reason: "refund", amount_cents: 0 })
    })
  })

  describe("a sale settled by several payments", () => {
    const pay = (n: number, amount: number) => ({ paymentIntent: `pi_${n}`, chargeId: null, amount })
    const settled = (...payments: ReturnType<typeof pay>[]) =>
      sub("in_1", T0, { paymentIntent: null, findPayments: async () => payments })
    const refund = (n: number, amount: number, refunded: number) =>
      updateCharge(t.env, {
        id: `ch_${n}`,
        paymentIntent: `pi_${n}`,
        refunded: { of: amount, amount: refunded, at: 100 },
      })

    it("gets a commission per payment, adding up to the sale's", async () => {
      expect(await recordSale(t.env, settled(pay(1, 333), pay(2, 333), pay(3, 334)))).toBe("recorded")
      const rows = allRows(t.db)
      expect(rows.map((r) => [r.id, r.payment_intent])).toEqual([
        ["in_1", "pi_1"],
        ["in_1:pay:2", "pi_2"],
        ["in_1:pay:3", "pi_3"],
      ])
      expect(rows.reduce((n, r) => n + r.basis_cents, 0)).toBe(1000)
      expect(rows.reduce((n, r) => n + r.earned_cents, 0)).toBe(200)
    })

    it("stores what each payment put in, and the sale's whole charge only when there is one payment", async () => {
      const charged = async (id: string, ...payments: ReturnType<typeof pay>[]) => {
        await recordSale(t.env, { ...settled(...payments), id, customerRef: id, chargedCents: 1200 })
        return allRows(t.db)
          .filter((r) => r.customer_ref === id)
          .map((r) => r.charged_cents)
      }
      expect(await charged("in_a", pay(1, 700), pay(2, 500))).toEqual([700, 500])
      // Stripe gave no amount: with several payments, whose share is whose isn't known.
      expect(await charged("in_b", pay(3, 700), pay(4, 0))).toEqual([700, null])
      expect(await charged("in_c", pay(5, 0))).toEqual([1200])
    })

    it("counts as one sale in the totals", async () => {
      await recordSale(t.env, settled(pay(1, 500), pay(2, 500)))
      const totals = async () => (await summaryFor(t.env, t.partner, T0))[0]!
      expect((await totals()).lifetime).toMatchObject({ referrals: 1, paid_sales: 1, earned: 200 })
      expect((await totals()).month.paid_sales).toBe(1)
      await refund(1, 500, 500)
      expect((await totals()).lifetime).toMatchObject({ paid_sales: 1, earned: 100 })
      await refund(2, 500, 500)
      expect((await totals()).lifetime).toMatchObject({ referrals: 0, paid_sales: 0 })
    })

    it("loses only what the refunded payment earned", async () => {
      await recordSale(t.env, settled(pay(1, 250), pay(2, 750)))
      await refund(2, 750, 750)
      expect(t.row("in_1")).toMatchObject({ state: "held", amount_cents: 50 })
      expect(t.row("in_1:pay:2")).toMatchObject({ state: "reversed", reversed_reason: "refund" })
    })

    it("applies refunds that arrived first, and is recorded once", async () => {
      await refund(2, 500, 250)
      await recordSale(t.env, settled(pay(2, 500), pay(1, 500)))
      expect(t.row("in_1:pay:2").amount_cents).toBe(50)
      expect(await recordSale(t.env, settled(pay(1, 500), pay(2, 500)))).toBe("duplicate")
      expect(allRows(t.db)).toHaveLength(2)
    })

    it("reconciles every payment on a redelivery", async () => {
      await recordSale(t.env, settled(pay(1, 500), pay(2, 500)))
      t.db.raw
        .prepare(
          "INSERT INTO charges (id, payment_intent, amount, amount_refunded, refunded_at, updated_at) VALUES ('ch_2', 'pi_2', 500, 500, 1, ?)",
        )
        .run(T0)
      expect(await recordSale(t.env, settled())).toBe("duplicate")
      expect(t.row("in_1:pay:2").state).toBe("reversed")
    })

    it("puts it all on the first payment when no amounts are given", async () => {
      await recordSale(t.env, settled(pay(1, 0), pay(2, 0)))
      expect(t.row("in_1").earned_cents).toBe(200)
      expect(t.row("in_1:pay:2").earned_cents).toBe(0)
    })
  })

  it("earns on every weekly and daily payment before the window's end", async () => {
    // 12 months from T0 is day 365, so day 364 is both the 53rd weekly payment and the last daily one.
    await recordSale(t.env, sub("in_1", T0))
    expect(await recordSale(t.env, sub("in_364", at(T0, 364)))).toBe("recorded")
    expect(await recordSale(t.env, sub("in_365", at(T0, 365)))).toBe("outside_window")
  })

  it("reconciles an existing row on a redelivery", async () => {
    await recordSale(t.env, sale())
    t.db.raw
      .prepare(
        "INSERT INTO charges (id, payment_intent, amount, amount_refunded, refunded_at, updated_at) VALUES ('ch_1', 'pi_1', 10000, 5000, 1, ?)",
      )
      .run(T0)
    expect(await recordSale(t.env, sale())).toBe("duplicate")
    expect(t.row("pi_1").amount_cents).toBe(1500)
    expect(allRows(t.db)).toHaveLength(1)
  })

  it("reconciles a redelivered sale matched by charge id alone", async () => {
    await recordSale(t.env, sub("in_1", T0, { chargeId: "ch_1", paymentIntent: null }))
    t.db.raw
      .prepare(
        "INSERT INTO charges (id, payment_intent, amount, amount_refunded, refunded_at, updated_at) VALUES ('ch_1', NULL, 1000, 1000, 1, ?)",
      )
      .run(T0)
    expect(await recordSale(t.env, sub("in_1", T0, { chargeId: "ch_1", paymentIntent: null }))).toBe("duplicate")
    expect(t.row("in_1").state).toBe("reversed")
  })

  it("answers duplicate when a concurrent delivery inserted the row first", async () => {
    // The existence check misses the row, as if it ran before the other delivery's insert.
    const racing: D1Database = {
      ...t.db,
      prepare: (sql) => {
        const s = t.db.prepare(sql)
        if (!sql.startsWith("SELECT charge_id, payment_intent FROM commissions")) return s
        return { ...s, bind: () => ({ ...s, first: async () => null }) } as any
      },
    }
    await recordSale(t.env, sale())
    expect(await recordSale({ DB: racing }, sale({ plan: "Other" }))).toBe("duplicate")
    expect(t.row("pi_1").plan).toBe("License")
    expect(await recordSale({ DB: racing }, sale({ customerEmail: "sarah@example.com" }))).toBe("duplicate")
  })
})
