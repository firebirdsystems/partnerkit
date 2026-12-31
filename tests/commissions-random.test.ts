/**
 * Random histories of one sale, checked against plain arithmetic. Every event is delivered twice, in
 * a random order, with sweeps and payouts in between: the ledger must come out the same.
 */
import { expect, it } from "vitest"
import { recordPayout, recordPayouts, recordRefundFailure, recordSale, sweep, updateCharge } from "../src/commissions"
import type { Env } from "../src/env"
import { stood } from "../src/partner-data"
import { insertCommission } from "./helpers/fixtures"
import { sale, setupLedger, sub, at, T0 } from "./helpers/commissions-harness"
import { createD1 } from "./helpers/d1"
import { addPartner, allRows } from "./helpers/ledger"
import { setTerms } from "./helpers/terms"

setupLedger()

/** The same numbers on every run, so a failure can be repeated. */
function random(seed: number) {
  const below = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return (seed >> 8) % n
  }
  const shuffle = <T>(list: T[]): T[] => {
    for (let i = list.length - 1; i > 0; i--) {
      const j = below(i + 1)
      ;[list[i], list[j]] = [list[j]!, list[i]!]
    }
    return list
  }
  return { below, shuffle }
}

const net = (db: ReturnType<typeof createD1>) =>
  (
    db.raw.prepare("SELECT coalesce(sum(amount_cents), 0) AS n FROM commissions WHERE state <> 'reversed'").get() as {
      n: number
    }
  ).n

it("nets the exact share of what a customer paid and kept, whatever order events come in", async () => {
  const { below, shuffle } = random(7)
  for (let run = 0; run < 250; run++) {
    const db = createD1()
    const env: Env = { DB: db }
    const partner = addPartner(db, "sarah")
    // Some so small that what is left of the commission rounds to nothing.
    const total = 1 + below(run % 4 ? 20_000 : 9)
    const charge = { id: "ch_1", paymentIntent: "pi_1" }
    const events: (() => Promise<unknown>)[] = [() => recordSale(env, sale({ basisCents: total, chargedCents: total }))]
    let time = 1_760_000_000
    let refunded = 0
    for (let i = 0; i < 1 + below(3); i++) {
      const amount = 1 + below(total)
      if (refunded + amount > total) continue
      refunded += amount
      const report = { of: total, amount: refunded, at: (time += 10) }
      events.push(() => updateCharge(env, { ...charge, refunded: report }))
      if (below(3) > 0) continue
      refunded -= amount
      const failure = { id: `re_${i}`, chargeId: "ch_1", amount, created: report.at, failedAt: (time += 10) }
      events.push(() => recordRefundFailure(env, failure))
    }
    let disputed = 0
    if (below(2)) {
      const amount = 1 + below(total)
      const statuses = ["needs_response", "under_review", below(2) ? "won" : "lost"].slice(0, 1 + below(3))
      for (const status of statuses) {
        const dispute = { id: "dp_1", amount, status, at: (time += 10) }
        events.push(() => updateCharge(env, { ...charge, dispute }))
      }
      if (statuses.at(-1) !== "won") disputed = amount
    }
    for (const event of shuffle([...events, ...events])) {
      await event()
      if (below(4) > 0) continue
      await sweep(env, "2027-01-01T00:00:00.000Z")
      await recordPayout(env, partner, "usd", `ref-${below(1e9)}`, "admin")
    }
    const earned = Math.round((total * 3000) / 10_000)
    const kept = Math.max(0, total - refunded - disputed)
    // Whole numbers throughout, rounding a half up.
    const expected = Math.floor((2 * earned * kept + total) / (2 * total))
    expect(net(db), JSON.stringify({ run, total, refunded, disputed, rows: allRows(db) })).toBe(expected)
    const counts = db.raw.prepare(`SELECT ${stood("c")} AS yes FROM commissions c WHERE c.parent_id IS NULL`).get()
    expect(counts, JSON.stringify({ run, total, refunded, disputed })).toEqual({ yes: kept > 0 ? 1 : 0 })
    db.raw.close()
  }
}, 30_000)

it.each([
  ["two months", { rateBps: 2000, months: 2, holdDays: 1 }, 6000],
  ["the first payment", { rateBps: 2000, payments: 1 as const, holdDays: 1 }, 2000],
])(
  "pays for %s of a subscription, whatever order its payments come in",
  async (_, terms, expected) => {
    const { below, shuffle } = random(11)
    setTerms("cadence", terms)
    for (let run = 0; run < 60; run++) {
      const db = createD1()
      const env: Env = { DB: db }
      const partner = addPartner(db, "sarah")
      const events = [0, 1, 2, 3, 4].map(
        (i) => (): Promise<unknown> =>
          recordSale(env, sub(`in_${i}`, at(T0, i * 31), { basisCents: 20_000, chargedCents: 20_000 })),
      )
      // Half of the first is refunded, and part of one outside the terms.
      for (const [i, amount] of [
        [0, 10_000],
        [3, 5000],
      ] as const)
        events.push(() =>
          updateCharge(env, { id: `ch_${i}`, paymentIntent: `pi_in_${i}`, refunded: { of: 20_000, amount, at: 5 } }),
        )
      for (const event of shuffle([...events, ...events])) {
        await event()
        if (below(3) > 0) continue
        await sweep(env, "2028-01-01T00:00:00.000Z")
        await recordPayout(env, partner, "usd", `ref-${below(1e9)}`, "admin")
      }
      expect(net(db), `run ${run}`).toBe(expected)
      db.raw.close()
    }
  },
  30_000,
)

it("shares invoices out over the payments that paid them, in currencies of any size", async () => {
  const { below, shuffle } = random(13)
  /** a / b, rounding a half up, in whole numbers. */
  const share = (a: number, b: number, of: number) => Math.floor((2 * a * b + of) / (2 * of))
  setTerms("cadence", { rateBps: 2345, months: null, holdDays: 1 })
  for (let run = 0; run < 150; run++) {
    const db = createD1()
    const env: Env = { DB: db }
    const partner = addPartner(db, "sarah")
    const currency = ["usd", "jpy", "kwd"][below(3)]!
    const payments = 1 + below(3)
    // What each invoice took from each payment.
    const invoices = Array.from({ length: 1 + below(3) }, () => {
      const parts = Array.from({ length: payments }, () => (below(2) ? 1 + below(9000) : 0))
      if (!parts.some(Boolean)) parts[below(payments)] = 1 + below(9000)
      return parts
    })
    const events: (() => Promise<unknown>)[] = invoices.map((parts, i) => () => {
      const paid = parts.reduce((a, b) => a + b)
      return recordSale(
        env,
        sub(`in_${i}`, at(T0, i * 31), {
          currency,
          basisCents: paid,
          chargedCents: paid,
          paymentIntent: null,
          findPayments: async () =>
            parts.flatMap((amount, p) => (amount ? [{ paymentIntent: `pi_${p}`, chargeId: null, amount }] : [])),
        }),
      )
    })
    const charges = Array.from({ length: payments }, (_, p) => {
      const total = invoices.reduce((sum, parts) => sum + parts[p]!, 0)
      if (!total) return { total: 1, kept: 1 }
      const amount = below(2) ? below(total + 1) : 0
      const refunded = { of: total, amount, at: 1_760_000_000 }
      events.push(() => updateCharge(env, { id: `ch_${p}`, paymentIntent: `pi_${p}`, refunded }))
      return { total, kept: total - amount }
    })
    for (const event of shuffle([...events, ...events])) {
      await event()
      if (below(4) > 0) continue
      await sweep(env, "2036-01-01T00:00:00.000Z")
      await recordPayout(env, partner, currency, `ref-${below(1e9)}`, "admin")
    }
    let expected = 0
    for (const parts of invoices) {
      const paid = parts.reduce((a, b) => a + b)
      const earned = share(paid, 2345, 10_000)
      // Each part is what the running total has earned beyond the parts before it, so they add up.
      let sofar = 0
      let given = 0
      parts.forEach((part, p) => {
        if (!part) return
        sofar += part
        const upTo = share(earned, sofar, paid)
        expected += share(upTo - given, charges[p]!.kept, charges[p]!.total)
        given = upTo
      })
    }
    expect(net(db), JSON.stringify({ run, currency, invoices, charges, rows: allRows(db) })).toBe(expected)
    db.raw.close()
  }
}, 30_000)

it("records payments together as it would one at a time", async () => {
  const { below } = random(17)
  for (let run = 0; run < 80; run++) {
    const sent = !!below(2)
    const together = createD1()
    const single = createD1()
    const payments: { partnerId: number; cents: number; ref: string }[] = []
    for (let p = 0; p < 1 + below(5); p++) {
      let balance = 0
      for (const db of [together, single]) addPartner(db, `code${p}`, `p${p}@example.com`)
      const ids = Array.from({ length: 1 + below(4) }, (_, i) => `pi_${p}_${i}`)
      for (const [i, id] of ids.entries()) {
        const row = {
          id,
          partner_id: p + 1,
          amount_cents: 2500 + below(9000),
          state: below(4) ? "payable" : "held",
          currency: below(5) ? "usd" : "eur",
          paid_at: at(T0, below(3)),
          created_at: T0,
        }
        if (i === 0) Object.assign(row, { state: "payable", currency: "usd" })
        if (row.state === "payable" && row.currency === "usd") balance += row.amount_cents
        for (const db of [together, single]) insertCommission(db, row)
      }
      payments.push({ partnerId: p + 1, cents: balance + (sent ? below(3) * 700 - 700 : 0), ref: `R${p}` })
    }
    const made = await recordPayouts({ DB: together }, payments, { currency: "usd", createdBy: "a@x", sent })
    expect(made).toHaveLength(payments.length)
    for (const p of payments)
      expect(await recordPayout({ DB: single }, p.partnerId, "usd", p.ref, "a@x", p.cents, sent)).toMatchObject({
        ok: true,
      })
    const rows = (db: typeof single) =>
      db.raw
        .prepare(
          `SELECT c.id, c.parent_id, c.partner_id, c.plan, c.currency, c.amount_cents, c.earned_cents, c.state, p.paypal_ref, p.amount_cents AS paid
           FROM commissions c LEFT JOIN payouts p ON p.id = c.payout_id ORDER BY c.id`,
        )
        .all()
    expect(rows(together), `run ${run}`).toEqual(rows(single))
    // Each payout's rows add up to it.
    expect(
      together.raw
        .prepare(
          `SELECT p.id FROM payouts p WHERE amount_cents <> (SELECT SUM(amount_cents) FROM commissions WHERE payout_id = p.id)`,
        )
        .all(),
    ).toEqual([])
    for (const db of [together, single]) db.raw.close()
  }
}, 30_000)
