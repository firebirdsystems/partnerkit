/** Fixed amounts and first payment only, in the ledger. */
import { describe, expect, it } from "vitest"
import { payOn, recordPayout, recordSale, updateCharge, type Payment } from "../src/commissions"
import { at, sale, setupLedger, sub, T0 } from "./helpers/commissions-harness"
import { allRows } from "./helpers/ledger"
import { FIRST_ONLY, FIXED, reconfigure, setTerms } from "./helpers/terms"

const t = setupLedger()

const state = (id: string) => {
  const { state, reversed_reason, amount_cents } = t.row(id)
  return { state, reversed_reason, amount_cents }
}
const held = (amount_cents: number) => ({ state: "held", reversed_reason: null, amount_cents })
const outside = (amount_cents: number) => ({ state: "reversed", reversed_reason: "outside_window", amount_cents })
const adjustments = () =>
  allRows(t.db)
    .filter((r) => r.parent_id)
    .map((r) => [r.id, r.plan, r.amount_cents, r.state])
const unrecorded = () => allRows(t.db, "unrecorded").map((r) => [r.sale, r.code, r.reason])
const payOut = async () => {
  reconfigure((now) => ({ ...now, minimumPayout: 1 }))
  t.db.raw.exec("UPDATE commissions SET state = 'payable' WHERE state = 'held'")
  return recordPayout(t.env, t.partner, "usd", `PP-${Math.random()}`, "me@x")
}
const own = (table: "partner_rates" | "partner_amounts", values: string) =>
  t.db.raw.exec(
    `INSERT INTO ${table} VALUES ${values.replaceAll("?", String(t.partner)).replaceAll("@", "'2026-01-01'")}`,
  )

describe("payOn", () => {
  const rate = { rateBps: 2000, months: 12, holdDays: 60 }

  it("pays a product's rate, or the partner's own", () => {
    expect(payOn(rate, "usd")).toEqual({ rateBps: 2000, fixedCents: null })
    expect(payOn(rate, "usd", { rateBps: 0 })).toEqual({ rateBps: 0, fixedCents: null })
    expect(payOn(rate, "usd", { rateBps: null, cents: null })).toEqual({ rateBps: 2000, fixedCents: null })
  })

  it("pays a rate in any currency, and ignores an own amount", () => {
    expect(payOn(rate, "eur", { cents: 900 })).toEqual({ rateBps: 2000, fixedCents: null })
  })

  it("pays a product's amount in the sale's currency, or the partner's own", () => {
    expect(payOn(FIXED, "usd")).toEqual({ rateBps: 0, fixedCents: 1500 })
    expect(payOn(FIXED, "jpy")).toEqual({ rateBps: 0, fixedCents: 2000 })
    expect(payOn(FIXED, "usd", { cents: 0 })).toEqual({ rateBps: 0, fixedCents: 0 })
    expect(payOn(FIXED, "usd", { cents: null })).toEqual({ rateBps: 0, fixedCents: 1500 })
  })

  it("ignores an own rate on a product that pays amounts", () => {
    expect(payOn(FIXED, "usd", { rateBps: 5000 })).toEqual({ rateBps: 0, fixedCents: 1500 })
  })

  it("pays nothing in a currency with no amount, an own one or not", () => {
    expect(payOn(FIXED, "eur")).toBeNull()
    expect(payOn(FIXED, "eur", { cents: 900 })).toBeNull()
    expect(payOn(FIXED, "toString")).toBeNull()
  })

  it("pays an amount of 0", () => {
    expect(payOn({ amounts: { usd: 0 }, months: null, holdDays: 0 }, "usd")).toEqual({ rateBps: 0, fixedCents: 0 })
  })
})

describe("a product that pays a fixed amount", () => {
  it("earns the amount, whatever was paid", async () => {
    setTerms("cadence", FIXED)
    expect(await recordSale(t.env, sub("in_1", T0, { basisCents: 1000 }))).toBe("recorded")
    expect(await recordSale(t.env, sub("in_2", at(T0, 30), { basisCents: 100 }))).toBe("recorded")
    expect(t.row("in_1")).toMatchObject({
      basis_cents: 1000,
      rate_bps: 0,
      fixed_cents: 1500,
      earned_cents: 1500,
      amount_cents: 1500,
      window_months: 12,
      window_payments: null,
      state: "held",
      payable_at: at(T0, 60),
    })
    expect(t.row("in_2")).toMatchObject({ basis_cents: 100, earned_cents: 1500, amount_cents: 1500 })
  })

  it("goes by the currency of the sale", async () => {
    setTerms("cadence", FIXED)
    await recordSale(t.env, sub("in_1", T0, { currency: "jpy", basisCents: 500 }))
    expect(t.row("in_1")).toMatchObject({ currency: "jpy", fixed_cents: 2000, amount_cents: 2000 })
  })

  it("leaves a rate's rows without one", async () => {
    await recordSale(t.env, sub("in_1", T0))
    expect(t.row("in_1")).toMatchObject({ rate_bps: 2000, fixed_cents: null, window_months: 12, window_payments: null })
  })

  it("records nothing for a currency with no amount, and lists the sale until one is added", async () => {
    setTerms("cadence", FIXED)
    const eur = sub("in_1", T0, { currency: "eur" })
    expect(await recordSale(t.env, eur)).toBe("no_amount")
    expect(allRows(t.db)).toEqual([])
    expect(unrecorded()).toEqual([
      [
        "in_1",
        "sarah",
        "it was paid in EUR, and the product's amounts in the config have none for that currency. To record it, add one and deploy, then resend the event from Stripe",
      ],
    ])
    setTerms("cadence", { ...FIXED, amounts: { ...FIXED.amounts, eur: 1400 } })
    expect(await recordSale(t.env, eur)).toBe("recorded")
    expect(t.row("in_1")).toMatchObject({ currency: "eur", amount_cents: 1400 })
    expect(unrecorded()).toEqual([])
  })

  it("doesn't count a sale it couldn't pay as the customer's first", async () => {
    setTerms("cadence", { ...FIXED, months: undefined, payments: 1 })
    expect(await recordSale(t.env, sub("in_1", T0, { currency: "eur" }))).toBe("no_amount")
    expect(await recordSale(t.env, sub("in_2", at(T0, 30)))).toBe("recorded")
  })

  it("pays a partner's own amount in its currency, and not their own rate", async () => {
    setTerms("cadence", FIXED)
    own("partner_amounts", "(?, 'cadence', 'usd', 2500, @), (?, 'harbor', 'jpy', 1, @)")
    own("partner_rates", "(?, 'cadence', 5000, @)")
    await recordSale(t.env, sub("in_1", T0))
    await recordSale(t.env, sub("in_2", at(T0, 30), { currency: "jpy" }))
    expect(t.row("in_1")).toMatchObject({ rate_bps: 0, fixed_cents: 2500, amount_cents: 2500 })
    expect(t.row("in_2")).toMatchObject({ fixed_cents: 2000, amount_cents: 2000 })
  })

  it("pays only that partner their own amount", async () => {
    setTerms("cadence", FIXED)
    t.db.raw
      .exec(`INSERT INTO partners (id, name, email, status, created_at) VALUES (9, 'Dan', 'd@example.com', 'active', 'x');
      INSERT INTO partner_amounts VALUES (9, 'cadence', 'usd', 2500, 'x')`)
    await recordSale(t.env, sub("in_1", T0))
    expect(t.row("in_1").amount_cents).toBe(1500)
  })

  it("ignores a partner's own amount once the product pays a rate again", async () => {
    own("partner_amounts", "(?, 'cadence', 'usd', 2500, @)")
    await recordSale(t.env, sub("in_1", T0))
    expect(t.row("in_1")).toMatchObject({ rate_bps: 2000, fixed_cents: null, amount_cents: 200 })
  })

  it("records a sale that earns an amount of 0", async () => {
    setTerms("cadence", { amounts: { usd: 0 }, months: null, holdDays: 60 })
    expect(await recordSale(t.env, sub("in_1", T0))).toBe("recorded")
    expect(t.row("in_1")).toMatchObject({ fixed_cents: 0, amount_cents: 0, state: "held" })
  })

  it("earns nothing on an invoice that only charges for a change within a period, which a rate pays its share of", async () => {
    setTerms("cadence", FIXED)
    await recordSale(t.env, sub("in_1", T0))
    const seat = sub("in_seat", at(T0, 3), { basisCents: 60, betweenPeriods: true })
    expect(await recordSale(t.env, seat)).toBe("between_periods")
    expect(allRows(t.db).map((r) => r.id)).toEqual(["in_1"])
    expect(unrecorded()).toEqual([])
    setTerms("cadence", { rateBps: 2000, months: 12, holdDays: 60 })
    expect(await recordSale(t.env, seat)).toBe("recorded")
    expect(t.row("in_seat")).toMatchObject({ amount_cents: 12, fixed_cents: null })
  })

  it("doesn't let such an invoice be the first payment under a rate either", async () => {
    setTerms("cadence", { rateBps: 2000, payments: 1, holdDays: 60 })
    expect(await recordSale(t.env, sub("in_seat", T0, { basisCents: 60, betweenPeriods: true }))).toBe(
      "between_periods",
    )
    expect(await recordSale(t.env, sub("in_1", at(T0, 14)))).toBe("recorded")
    expect(await recordSale(t.env, sub("in_seat2", at(T0, 20), { betweenPeriods: true }))).toBe("outside_window")
    expect(allRows(t.db).map((r) => r.id)).toEqual(["in_1"])
  })

  it("doesn't let such an invoice be the first payment", async () => {
    setTerms("cadence", { amounts: { usd: 1500 }, payments: 1, holdDays: 60 })
    expect(await recordSale(t.env, sub("in_seat", T0, { betweenPeriods: true }))).toBe("between_periods")
    expect(await recordSale(t.env, sub("in_1", at(T0, 14)))).toBe("recorded")
  })

  it("stops after the months, as a rate does", async () => {
    setTerms("cadence", FIXED)
    await recordSale(t.env, sub("in_1", T0))
    expect(await recordSale(t.env, sub("in_12", "2027-01-08T10:00:00.000Z"))).toBe("recorded")
    expect(await recordSale(t.env, sub("in_13", "2027-01-15T10:00:00.000Z"))).toBe("outside_window")
  })

  it("pays every sale of a one-time product", async () => {
    setTerms("harbor", { amounts: { usd: 4000 }, months: null, holdDays: 60 })
    await recordSale(t.env, sale({ id: "pi_1" }))
    await recordSale(t.env, sale({ id: "pi_2", paymentIntent: "pi_2", basisCents: 100 }))
    expect(allRows(t.db).map((r) => [r.id, r.amount_cents, r.window_payments])).toEqual([
      ["pi_1", 4000, null],
      ["pi_2", 4000, null],
    ])
  })

  it("flags a buyer who is the partner, as with a rate", async () => {
    setTerms("cadence", FIXED)
    expect(await recordSale(t.env, sub("in_1", T0, { customerEmail: "Sarah@Example.com" }))).toBe("self_referral")
    expect(t.row("in_1")).toMatchObject({ state: "reversed", reversed_reason: "self_referral", earned_cents: 1500 })
  })

  describe("when the payment is refunded", () => {
    const refund = (amount: number, of = 1000) =>
      updateCharge(t.env, { id: "ch_1", paymentIntent: "pi_in_1", refunded: { of, amount, at: 1 } })

    it("takes back the same share of the amount as of the payment", async () => {
      setTerms("cadence", FIXED)
      await recordSale(t.env, sub("in_1", T0))
      await refund(250)
      expect(state("in_1")).toEqual(held(1125))
      await refund(1000)
      expect(state("in_1")).toEqual({ state: "reversed", reversed_reason: "refund", amount_cents: 0 })
      expect(t.row("in_1")).toMatchObject({ earned_cents: 1500, fixed_cents: 1500 })
    })

    it("takes back a share of an amount larger than the payment", async () => {
      setTerms("cadence", FIXED)
      await recordSale(t.env, sub("in_1", T0, { basisCents: 100 }))
      await refund(25, 100)
      expect(state("in_1")).toEqual(held(1125))
    })

    it("works in a currency with no cents", async () => {
      setTerms("cadence", FIXED)
      await recordSale(t.env, sub("in_1", T0, { currency: "jpy", basisCents: 500 }))
      await refund(125, 500)
      expect(state("in_1")).toEqual(held(1500))
      // A third of ¥2000 doesn't divide: it is rounded to a whole yen.
      await refund(167, 501)
      expect(state("in_1")).toEqual(held(1333))
    })

    it("arrives before the sale", async () => {
      setTerms("cadence", FIXED)
      await refund(500)
      await recordSale(t.env, sub("in_1", T0))
      expect(state("in_1")).toEqual(held(750))
    })

    it("takes it back with an adjustment once it was paid out", async () => {
      setTerms("cadence", FIXED)
      await recordSale(t.env, sub("in_1", T0))
      expect(await payOut()).toMatchObject({ ok: true, amountCents: 1500 })
      await refund(500)
      expect(state("in_1")).toEqual({ state: "paid", reversed_reason: null, amount_cents: 1500 })
      expect(adjustments()).toEqual([["in_1:adj:1", "Refund", -750, "payable"]])
      expect(t.row("in_1:adj:1").fixed_cents).toBeNull()
    })
  })

  describe("on an invoice settled by several payments", () => {
    const parts = (...amounts: number[]): (() => Promise<Payment[]>) => {
      return async () => amounts.map((amount, i) => ({ paymentIntent: `pi_part_${i + 1}`, chargeId: null, amount }))
    }
    const inParts = (id: string, windowAt: string, ...amounts: number[]) =>
      sub(id, windowAt, { paymentIntent: null, findPayments: parts(...amounts) })

    it("earns the amount once, divided by what each paid", async () => {
      setTerms("cadence", FIXED)
      await recordSale(t.env, inParts("in_1", T0, 300, 700))
      expect(allRows(t.db).map((r) => [r.id, r.fixed_cents, r.earned_cents, r.basis_cents])).toEqual([
        ["in_1", 1500, 450, 300],
        ["in_1:pay:2", 1500, 1050, 700],
      ])
    })

    it("gives each share exactly, when the amount doesn't divide", async () => {
      setTerms("cadence", { amounts: { usd: 1000 }, months: null, holdDays: 60 })
      await recordSale(t.env, inParts("in_1", T0, 1, 1, 1))
      expect(allRows(t.db).map((r) => r.earned_cents)).toEqual([333, 334, 333])
    })

    it("takes back only a refunded payment's share", async () => {
      setTerms("cadence", FIXED)
      await recordSale(t.env, inParts("in_1", T0, 300, 700))
      await updateCharge(t.env, { id: "ch_p2", paymentIntent: "pi_part_2", refunded: { of: 700, amount: 700, at: 1 } })
      expect(state("in_1")).toEqual(held(450))
      expect(state("in_1:pay:2")).toEqual({ state: "reversed", reversed_reason: "refund", amount_cents: 0 })
    })

    it("counts as one payment under first payment only, whichever order they come in", async () => {
      setTerms("cadence", FIRST_ONLY)
      expect(await recordSale(t.env, inParts("in_2", at(T0, 30), 400, 600))).toBe("recorded")
      expect(await recordSale(t.env, inParts("in_1", T0, 300, 700))).toBe("recorded")
      expect(allRows(t.db).map((r) => [r.id, r.state, r.reversed_reason])).toEqual([
        ["in_2", "reversed", "outside_window"],
        ["in_2:pay:2", "reversed", "outside_window"],
        ["in_1", "held", null],
        ["in_1:pay:2", "held", null],
      ])
      expect(await recordSale(t.env, inParts("in_3", at(T0, 60), 1000))).toBe("outside_window")
    })
  })
})

describe("a product that pays on the first payment only", () => {
  const second = (over = {}) => sub("in_2", at(T0, 30), { chargeId: "ch_2", ...over })
  const third = () => sub("in_3", at(T0, 60))

  it("records the first under that rule, and no later one", async () => {
    setTerms("cadence", FIRST_ONLY)
    expect(await recordSale(t.env, sub("in_1", T0))).toBe("recorded")
    expect(await recordSale(t.env, second())).toBe("outside_window")
    expect(await recordSale(t.env, third())).toBe("outside_window")
    expect(allRows(t.db)).toHaveLength(1)
    expect(t.row("in_1")).toMatchObject({ window_payments: 1, window_months: null, amount_cents: 200, state: "held" })
    expect(unrecorded()).toEqual([])
  })

  it("refuses a payment an hour after the first, which a month's window would take", async () => {
    setTerms("cadence", FIRST_ONLY)
    await recordSale(t.env, sub("in_1", T0))
    expect(await recordSale(t.env, sub("in_2", "2026-01-15T11:00:00.000Z"))).toBe("outside_window")
    setTerms("cadence", { rateBps: 2000, months: 1, holdDays: 60 })
    expect(await recordSale(t.env, sub("in_2", "2026-01-15T11:00:00.000Z"))).toBe("recorded")
  })

  it("counts for each customer and each product", async () => {
    setTerms("cadence", FIRST_ONLY)
    await recordSale(t.env, sub("in_1", T0))
    expect(await recordSale(t.env, sub("in_b", at(T0, 30), { customerRef: "cus_2" }))).toBe("recorded")
    expect(await recordSale(t.env, sale({ id: "pi_h", windowAt: at(T0, 30) }))).toBe("recorded")
    expect(await recordSale(t.env, sale({ id: "pi_h2", paymentIntent: "pi_h2", windowAt: at(T0, 40) }))).toBe(
      "recorded",
    )
  })

  it("doesn't start again for a customer who comes back, or through another partner", async () => {
    setTerms("cadence", FIRST_ONLY)
    await recordSale(t.env, sub("in_1", T0))
    t.db.raw
      .exec(`INSERT INTO partners (id, name, email, status, created_at) VALUES (9, 'Dan', 'd@example.com', 'active', 'x');
      INSERT INTO codes (code, partner_id, created_at) VALUES ('dan1', 9, 'x')`)
    expect(await recordSale(t.env, sub("in_back", "2028-06-01T00:00:00.000Z"))).toBe("outside_window")
    expect(await recordSale(t.env, sub("in_dan", "2028-06-01T00:00:00.000Z", { code: "dan1" }))).toBe("outside_window")
  })

  it("records every sale of a customer Stripe didn't name, as months does", async () => {
    setTerms("cadence", FIRST_ONLY)
    await recordSale(t.env, sub("in_1", T0, { customerRef: null }))
    expect(await recordSale(t.env, second({ customerRef: null }))).toBe("recorded")
  })

  it("doesn't let the second take the place of a first that was refunded", async () => {
    setTerms("cadence", FIRST_ONLY)
    await recordSale(t.env, sub("in_1", T0, { chargeId: "ch_1" }))
    await updateCharge(t.env, { id: "ch_1", paymentIntent: null, refunded: { of: 1000, amount: 1000, at: 1 } })
    expect(state("in_1")).toEqual({ state: "reversed", reversed_reason: "refund", amount_cents: 0 })
    expect(await recordSale(t.env, second())).toBe("outside_window")
  })

  it("doesn't let the second take the place of a first the partner bought themselves", async () => {
    setTerms("cadence", FIRST_ONLY)
    expect(await recordSale(t.env, sub("in_1", T0, { customerEmail: "sarah@example.com" }))).toBe("self_referral")
    expect(await recordSale(t.env, second())).toBe("outside_window")
  })

  it("pays a fixed amount once", async () => {
    setTerms("cadence", { amounts: { usd: 1500 }, payments: 1, holdDays: 60 })
    await recordSale(t.env, sub("in_1", T0))
    expect(await recordSale(t.env, second())).toBe("outside_window")
    expect(t.row("in_1")).toMatchObject({ fixed_cents: 1500, amount_cents: 1500, window_payments: 1 })
  })

  describe("when payments arrive out of order", () => {
    it("reverses a later payment once the first arrives", async () => {
      setTerms("cadence", FIRST_ONLY)
      expect(await recordSale(t.env, second())).toBe("recorded")
      expect(state("in_2")).toEqual(held(200))
      expect(await recordSale(t.env, sub("in_1", T0))).toBe("recorded")
      expect(state("in_2")).toEqual(outside(200))
      expect(state("in_1")).toEqual(held(200))
      expect(adjustments()).toEqual([])
    })

    it("ends with only the first standing, in every order", async () => {
      const sales = { 1: () => sub("in_1", T0), 2: second, 3: third }
      for (const order of ["123", "132", "213", "231", "312", "321"]) {
        t.db.raw.exec("DELETE FROM commissions")
        setTerms("cadence", FIRST_ONLY)
        for (const n of order) await recordSale(t.env, sales[n as "1"]())
        const standing = allRows(t.db)
          .filter((r) => r.state !== "reversed")
          .map((r) => r.id)
        expect(standing, order).toEqual(["in_1"])
        expect(
          allRows(t.db).every((r) => r.id === "in_1" || r.reversed_reason === "outside_window"),
          order,
        ).toBe(true)
      }
    })

    it("stays as it is however often each is sent again", async () => {
      setTerms("cadence", FIRST_ONLY)
      await recordSale(t.env, second())
      await recordSale(t.env, sub("in_1", T0))
      const before = allRows(t.db)
      expect(await recordSale(t.env, second())).toBe("duplicate")
      expect(await recordSale(t.env, sub("in_1", T0))).toBe("duplicate")
      expect(await recordSale(t.env, second())).toBe("duplicate")
      expect(allRows(t.db)).toEqual(before)
    })

    it("takes a later payment back with an adjustment if it was paid out in between", async () => {
      setTerms("cadence", FIRST_ONLY)
      await recordSale(t.env, second())
      expect(await payOut()).toMatchObject({ ok: true, amountCents: 200 })
      await recordSale(t.env, sub("in_1", T0))
      expect(state("in_2")).toEqual({ state: "paid", reversed_reason: "outside_window", amount_cents: 200 })
      expect(adjustments()).toEqual([["in_2:adj:1", "Outside window", -200, "payable"]])
      await recordSale(t.env, second())
      await recordSale(t.env, sub("in_1", T0))
      expect(adjustments()).toHaveLength(1)
    })

    it("takes back only what a paid-out later payment had left after a refund", async () => {
      setTerms("cadence", FIRST_ONLY)
      await recordSale(t.env, second())
      await payOut()
      await updateCharge(t.env, { id: "ch_2", paymentIntent: null, refunded: { of: 1000, amount: 500, at: 1 } })
      await recordSale(t.env, sub("in_1", T0))
      expect(adjustments()).toEqual([
        ["in_2:adj:1", "Refund", -100, "payable"],
        ["in_2:adj:2", "Outside window", -100, "payable"],
      ])
    })

    it("leaves a reversed later payment reversed when it is refunded afterwards", async () => {
      setTerms("cadence", FIRST_ONLY)
      await recordSale(t.env, second())
      await recordSale(t.env, sub("in_1", T0))
      await updateCharge(t.env, { id: "ch_2", paymentIntent: null, refunded: { of: 1000, amount: 500, at: 1 } })
      expect(state("in_2")).toEqual(outside(200))
    })

    it("breaks a tie between two payments for the same period by their ids, whichever comes first", async () => {
      for (const order of [
        ["in_a", "in_b"],
        ["in_b", "in_a"],
      ]) {
        t.db.raw.exec("DELETE FROM commissions")
        setTerms("cadence", FIRST_ONLY)
        const outcomes = []
        for (const id of order) outcomes.push(await recordSale(t.env, sub(id, T0)))
        expect(outcomes).toEqual(order[0] === "in_a" ? ["recorded", "outside_window"] : ["recorded", "recorded"])
        expect(
          allRows(t.db)
            .filter((r) => r.state === "held")
            .map((r) => r.id),
        ).toEqual(["in_a"])
      }
    })

    it("takes the one paid first as the first, when two are for the same period, whatever their ids", async () => {
      // A renewal can carry the first period's start: its first line is that period's usage.
      const signup = () => sub("in_9z", T0)
      const renewal = () => sub("in_1a", T0, { paidAt: at(T0, 30) })
      for (const order of [
        [signup, renewal],
        [renewal, signup],
      ]) {
        t.db.raw.exec("DELETE FROM commissions")
        setTerms("cadence", FIRST_ONLY)
        const outcomes = []
        for (const make of order) outcomes.push(await recordSale(t.env, make()))
        expect(outcomes).toEqual(order[0] === signup ? ["recorded", "outside_window"] : ["recorded", "recorded"])
        expect(
          allRows(t.db)
            .filter((r) => r.state === "held")
            .map((r) => r.id),
        ).toEqual(["in_9z"])
      }
    })

    it("goes by the period before the day it was paid", async () => {
      setTerms("cadence", FIRST_ONLY)
      // The first period's invoice was paid late, after the second's.
      await recordSale(t.env, sub("in_2", at(T0, 30), { paidAt: at(T0, 30) }))
      await recordSale(t.env, sub("in_1", T0, { paidAt: at(T0, 40) }))
      expect(state("in_1")).toEqual(held(200))
      expect(state("in_2")).toEqual(outside(200))
    })

    it("orders an id that another begins with before it", async () => {
      setTerms("cadence", FIRST_ONLY)
      await recordSale(t.env, sub("in_10", T0))
      expect(await recordSale(t.env, sub("in_1", T0))).toBe("recorded")
      expect(state("in_10")).toEqual(outside(200))
      expect(state("in_1")).toEqual(held(200))
    })
  })

  describe("when a running program's terms change", () => {
    const MONTHS = { rateBps: 2000, months: 12, holdDays: 60 }

    it("stops paying a running subscription at its next payment, and keeps what it earned", async () => {
      await recordSale(t.env, sub("in_1", T0))
      await recordSale(t.env, second())
      setTerms("cadence", FIRST_ONLY)
      expect(await recordSale(t.env, third())).toBe("outside_window")
      expect(await recordSale(t.env, second())).toBe("duplicate")
      expect(state("in_1")).toEqual(held(200))
      expect(state("in_2")).toEqual(held(200))
      expect(t.row("in_2")).toMatchObject({ window_months: 12, window_payments: null })
    })

    it("pays later payments again once it goes back to months", async () => {
      setTerms("cadence", FIRST_ONLY)
      await recordSale(t.env, sub("in_1", T0))
      expect(await recordSale(t.env, second())).toBe("outside_window")
      setTerms("cadence", MONTHS)
      expect(await recordSale(t.env, second())).toBe("recorded")
      expect(state("in_1")).toEqual(held(200))
      expect(state("in_2")).toEqual(held(200))
      expect(t.row("in_2")).toMatchObject({ window_months: 12, window_payments: null })
      expect(await recordSale(t.env, sub("in_13", "2027-01-15T10:00:00.000Z"))).toBe("outside_window")
    })

    it("reverses a later payment recorded under first payment only, not one recorded under months", async () => {
      setTerms("cadence", FIRST_ONLY)
      await recordSale(t.env, third())
      setTerms("cadence", MONTHS)
      await recordSale(t.env, second())
      await recordSale(t.env, sub("in_1", T0))
      expect(state("in_3")).toEqual(outside(200))
      expect(state("in_2")).toEqual(held(200))
      expect(state("in_1")).toEqual(held(200))
    })
  })
})
