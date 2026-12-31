import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type CampaignStat, campaignStats, recordVisit } from "../src/campaigns"
import { recordPayout, recordRefundFailure, recordSale, updateCharge } from "../src/commissions"
import { configure, program } from "../src/config"
import type { Env } from "../src/env"
import { PartnerLookup } from "../src/index"
import { summaryFor } from "../src/partner-data"
import { startTest } from "../src/test-referral"
import { sale, sub } from "./helpers/commissions-harness"
import { createD1 } from "./helpers/d1"
import { insertCommission, refundCharge } from "./helpers/fixtures"
import { addPartner } from "./helpers/ledger"

const EXAMPLE = program()
const counting = (...products: string[]) =>
  configure({
    ...EXAMPLE,
    products: Object.fromEntries(
      Object.entries(EXAMPLE.products).map(([id, p]) => [id, { ...p, countClicks: products.includes(id) }]),
    ),
  })

let db: ReturnType<typeof createD1>
let env: Env
let sarah: number
beforeEach(() => {
  db = createD1()
  env = { DB: db }
  sarah = addPartner(db, "sarah")
  campaign("sarah-spring", "Spring")
})
afterEach(() => {
  configure(EXAMPLE)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function campaign(code: string, name: string, partner = sarah, archived = false) {
  db.raw
    .prepare("INSERT INTO codes (code, partner_id, created_at, campaign, disabled_at) VALUES (?, ?, 'a', ?, ?)")
    .run(code, partner, name, archived ? "b" : null)
}
const clicks = (day: string, code: string, product: string, n: number) =>
  db.raw.prepare("INSERT INTO clicks (day, code, product, n) VALUES (?, ?, ?, ?)").run(day, code, product, n)
/** Each stat as "campaign product: clicks", and "currency referrals sales earned" for each currency. */
const lines = (stats: CampaignStat[]) =>
  stats.map((s) =>
    [
      `${s.campaign ?? "-"} ${s.product}: ${s.clicks}`,
      ...s.totals.map((t) => `${t.currency} ${t.referrals} ${t.sales} ${t.earned}`),
    ].join(", "),
  )

describe("results by campaign", () => {
  it("counts the partner's main codes, live and retired, as one: no campaign", async () => {
    db.raw.prepare("UPDATE codes SET disabled_at = 'x' WHERE code = 'sarah'").run()
    db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah2', ?, 'y')").run(sarah)
    insertCommission(db, { id: "pi_1", partner_id: sarah, code: "sarah", customer_ref: "cus_1" })
    insertCommission(db, { id: "pi_2", partner_id: sarah, code: "sarah2", customer_ref: "cus_2" })
    expect(await campaignStats(env)).toEqual([
      {
        partner_id: sarah,
        code: null,
        campaign: null,
        archived: false,
        product: "harbor",
        clicks: null,
        converted: 0,
        totals: [{ currency: "usd", referrals: 2, sales: 2, revenue: 20000, earned: 6000 }],
      },
    ])
  })

  it("names a campaign's code and whether it is archived", async () => {
    campaign("sarah-old", "Autumn", sarah, true)
    insertCommission(db, { id: "pi_1", partner_id: sarah, code: "sarah-spring" })
    insertCommission(db, { id: "pi_2", partner_id: sarah, code: "sarah-old" })
    expect((await campaignStats(env)).map((s) => [s.code, s.campaign, s.archived])).toEqual([
      ["sarah-old", "Autumn", true],
      ["sarah-spring", "Spring", false],
    ])
  })

  it("puts no campaign first, then campaigns by name, each by product and currency", async () => {
    campaign("sarah-a", "autumn")
    campaign("sarah-z", "Zebra")
    const rows: [string, string, string, string][] = [
      ["pi_1", "sarah-z", "harbor", "usd"],
      ["pi_2", "sarah-a", "harbor", "usd"],
      ["pi_3", "sarah-a", "harbor", "eur"],
      ["pi_4", "sarah-a", "cadence", "usd"],
      ["pi_5", "sarah-spring", "harbor", "usd"],
      ["pi_6", "sarah", "harbor", "usd"],
    ]
    for (const [id, code, product, currency] of rows)
      insertCommission(db, { id, partner_id: sarah, code, product, currency })
    expect(lines(await campaignStats(env))).toEqual([
      "- harbor: null, usd 1 1 3000",
      "autumn cadence: null, usd 1 1 3000",
      "autumn harbor: null, eur 1 1 3000, usd 1 1 3000",
      "Spring harbor: null, usd 1 1 3000",
      "Zebra harbor: null, usd 1 1 3000",
    ])
  })

  it("counts a new customer for the campaign their first sale came by, and renewals where they were paid", async () => {
    // The same customer, first by the campaign and later by the plain link.
    await recordSale(env, sub("in_1", "2026-01-15T00:00:00.000Z", { code: "sarah-spring", customerRef: "cus_1" }))
    await recordSale(env, sub("in_2", "2026-02-15T00:00:00.000Z", { code: "sarah-spring", customerRef: "cus_1" }))
    await recordSale(env, sub("in_3", "2026-03-15T00:00:00.000Z", { code: "sarah", customerRef: "cus_1" }))
    expect(lines(await campaignStats(env))).toEqual([
      "- cadence: null, usd 0 1 200",
      "Spring cadence: null, usd 1 2 400",
    ])
  })

  it("settles which of two sales in the same second came first by the sale's id, however they are stored", async () => {
    counting("harbor")
    campaign("sarah-video", "Video")
    clicks("2026-01-01", "sarah-spring", "harbor", 1)
    clicks("2026-01-01", "sarah-video", "harbor", 1)
    const sales = [
      ["pi_a", "sarah-video"],
      ["pi_b", "sarah-spring"],
    ]
    for (const order of [sales, [...sales].reverse()]) {
      db.raw.exec("DELETE FROM commissions")
      for (const [id, code] of order)
        insertCommission(db, {
          id,
          partner_id: sarah,
          code,
          customer_ref: "cus_1",
          paid_at: "2026-03-05T00:00:00.000Z",
        })
      for (const index of ["", "CREATE INDEX by_code ON commissions (partner_id, code)", "DROP INDEX by_code"]) {
        db.raw.exec(index)
        const from = "2026-03-05T00:00:00.000Z"
        for (const q of [{}, { from }, { partnerId: sarah }])
          expect((await campaignStats(env, q)).map((s) => [s.campaign, s.totals[0].referrals, s.converted])).toEqual([
            ["Spring", 0, 0],
            ["Video", 1, 1],
          ])
        expect((await campaignStats(env, { to: from })).flatMap((s) => s.totals)).toEqual([])
      }
    }
  })

  it("counts a customer with no id by the sale itself", async () => {
    insertCommission(db, { id: "pi_1", partner_id: sarah, code: "sarah-spring", customer_ref: null })
    insertCommission(db, { id: "pi_2", partner_id: sarah, code: "sarah-spring", customer_ref: null })
    expect(lines(await campaignStats(env))).toEqual(["Spring harbor: null, usd 2 2 6000"])
  })

  it("counts an invoice paid in several payments as one sale", async () => {
    insertCommission(db, { id: "in_1", partner_id: sarah, code: "sarah-spring", customer_ref: "cus_1" })
    insertCommission(db, { id: "in_1:pay:2", partner_id: sarah, code: "sarah-spring", customer_ref: "cus_1" })
    expect(lines(await campaignStats(env))).toEqual(["Spring harbor: null, usd 1 1 6000"])
  })

  it("takes a refund off the campaign the sale came by, before the payout and after it", async () => {
    await recordSale(env, sale({ id: "pi_1", code: "sarah-spring", customerRef: "cus_1" }))
    await recordSale(env, sale({ id: "pi_2", code: "sarah-spring", customerRef: "cus_2", paymentIntent: "pi_2" }))
    const refund = (id: string) =>
      updateCharge(env, { id: `ch_${id}`, paymentIntent: id, refunded: { of: 10000, amount: 10000, at: 1 } })
    // Reversed before it was paid out.
    await refund("pi_1")
    expect(lines(await campaignStats(env))).toEqual(["Spring harbor: null, usd 1 1 3000"])
    // Refunded in full after it was paid out: a row of its own takes it back.
    db.raw.prepare("UPDATE commissions SET state = 'payable' WHERE id = 'pi_2'").run()
    await recordPayout(env, sarah, "usd", "PP-1", "admin@works.example")
    await refund("pi_2")
    expect(lines(await campaignStats(env))).toEqual(["Spring harbor: null, usd 0 0 0"])
  })

  it("dates a refund made after the payout by the day it was taken back, as the partner's totals do", async () => {
    const at = (paid_at: string) => ({ partner_id: sarah, code: "sarah-spring", customer_ref: "cus_1", paid_at })
    insertCommission(db, { ...at("2026-03-05T00:00:00.000Z"), id: "pi_1" })
    insertCommission(db, {
      ...at("2026-04-05T00:00:00.000Z"),
      id: "pi_1:adj:1",
      parent_id: "pi_1",
      basis_cents: 0,
      earned_cents: -3000,
      amount_cents: -3000,
    })
    refundCharge(db, "pi_1")
    const april = "2026-04-01T00:00:00.000Z"
    expect(lines(await campaignStats(env, { to: april }))).toEqual(["Spring harbor: null, usd 0 0 3000"])
    expect(lines(await campaignStats(env, { from: april }))).toEqual(["Spring harbor: null, usd 0 0 -3000"])
    const [totals] = await summaryFor(env, sarah, april)
    expect([totals.month.paid_sales, totals.month.earned]).toEqual([0, -3000])
  })

  it("leaves out a sale outside the window, and a purchase by the partner themselves", async () => {
    insertCommission(db, {
      id: "pi_1",
      partner_id: sarah,
      code: "sarah-spring",
      amount_cents: 0,
      state: "reversed",
      reversed_reason: "outside_window",
    })
    insertCommission(db, {
      id: "pi_2",
      partner_id: sarah,
      code: "sarah-spring",
      amount_cents: 0,
      state: "reversed",
      reversed_reason: "self_referral",
    })
    expect(lines(await campaignStats(env))).toEqual(["Spring harbor: null, usd 0 0 0"])
    db.raw.prepare("DELETE FROM commissions WHERE id = 'pi_1'").run()
    expect(await campaignStats(env)).toEqual([])
  })

  it("counts a sale that earned nothing at a rate of 0%", async () => {
    insertCommission(db, { id: "pi_1", partner_id: sarah, code: "sarah-spring", earned_cents: 0, amount_cents: 0 })
    expect(lines(await campaignStats(env))).toEqual(["Spring harbor: null, usd 1 1 0"])
  })

  it("keeps to the dates: sales paid in them, and customers whose first sale was", async () => {
    const paid = (id: string, at: string, customer: string) =>
      insertCommission(db, { id, partner_id: sarah, code: "sarah-spring", customer_ref: customer, paid_at: at })
    paid("pi_1", "2026-02-28T23:59:59.999Z", "cus_1")
    paid("pi_2", "2026-03-01T00:00:00.000Z", "cus_1")
    paid("pi_3", "2026-03-31T23:59:59.999Z", "cus_2")
    paid("pi_4", "2026-04-01T00:00:00.000Z", "cus_3")
    const march = { from: "2026-03-01T00:00:00.000Z", to: "2026-04-01T00:00:00.000Z" }
    expect(lines(await campaignStats(env, march))).toEqual(["Spring harbor: null, usd 1 2 6000"])
    expect(lines(await campaignStats(env, { from: march.from }))).toEqual(["Spring harbor: null, usd 2 3 9000"])
    expect(lines(await campaignStats(env, { to: march.from }))).toEqual(["Spring harbor: null, usd 1 1 3000"])
    expect(await campaignStats(env, { from: "2027-01-01T00:00:00.000Z" })).toEqual([])
  })

  it("gives one partner's results, or everyone's in partner order", async () => {
    const jane = addPartner(db, "jane", "jane@example.com")
    campaign("jane-spring", "Spring", jane)
    insertCommission(db, { id: "pi_1", partner_id: jane, code: "jane-spring" })
    insertCommission(db, { id: "pi_2", partner_id: sarah, code: "sarah-spring" })
    clicks("2026-01-01", "jane-spring", "harbor", 4)
    counting("harbor")
    expect((await campaignStats(env)).map((s) => [s.partner_id, s.code, s.clicks])).toEqual([
      [sarah, "sarah-spring", 0],
      [jane, "jane-spring", 4],
    ])
    expect((await campaignStats(env, { partnerId: sarah })).map((s) => s.code)).toEqual(["sarah-spring"])
    expect((await campaignStats(env, { partnerId: jane })).map((s) => [s.code, s.campaign])).toEqual([
      ["jane-spring", "Spring"],
    ])
  })

  it("treats a sale whose code is no longer on record as the plain link's", async () => {
    insertCommission(db, { id: "pi_1", partner_id: sarah, code: "gone" })
    expect(lines(await campaignStats(env))).toEqual(["- harbor: null, usd 1 1 3000"])
  })
})

describe("clicks in the results", () => {
  it("are 0 for a product that counts them, and null for one that doesn't", async () => {
    counting("harbor")
    insertCommission(db, { id: "pi_1", partner_id: sarah, code: "sarah-spring" })
    insertCommission(db, { id: "in_1", partner_id: sarah, code: "sarah-spring", product: "cadence" })
    expect(lines(await campaignStats(env))).toEqual([
      "Spring cadence: null, usd 1 1 3000",
      "Spring harbor: 0, usd 1 1 3000",
    ])
  })

  it("aren't shown once counting is turned off, and are kept for when it is on again", async () => {
    clicks("2026-01-01", "sarah", "harbor", 3)
    clicks("2026-01-01", "sarah-spring", "harbor", 3)
    insertCommission(db, { id: "pi_1", partner_id: sarah, code: "sarah-spring" })
    expect(lines(await campaignStats(env))).toEqual(["Spring harbor: null, usd 1 1 3000"])
    counting("harbor")
    expect(lines(await campaignStats(env))).toEqual(["- harbor: 3", "Spring harbor: 3, usd 1 1 3000"])
  })

  it("aren't shown for a product no longer in the config, whose sales still are", async () => {
    clicks("2026-01-01", "sarah", "retired", 3)
    insertCommission(db, { id: "pi_1", partner_id: sarah, code: "sarah-spring", product: "retired" })
    expect(lines(await campaignStats(env))).toEqual(["Spring retired: null, usd 1 1 3000"])
  })

  it("are added over the days, for each code and product, with main codes together", async () => {
    counting("harbor", "cadence")
    db.raw
      .prepare("INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES ('sarah0', ?, 'a', 'b')")
      .run(sarah)
    clicks("2026-01-01", "sarah", "harbor", 1)
    clicks("2026-01-02", "sarah", "harbor", 2)
    clicks("2026-01-02", "sarah0", "harbor", 4)
    clicks("2026-01-02", "sarah-spring", "harbor", 8)
    clicks("2026-01-02", "sarah-spring", "cadence", 16)
    insertCommission(db, { id: "pi_1", partner_id: sarah, code: "sarah" })
    insertCommission(db, { id: "pi_2", partner_id: sarah, code: "sarah", currency: "eur" })
    expect(lines(await campaignStats(env))).toEqual([
      "- harbor: 7, eur 1 1 3000, usd 1 1 3000",
      // No sale yet, so no currency.
      "Spring cadence: 16",
      "Spring harbor: 8",
    ])
  })

  it("keep to the dates, by the day in UTC", async () => {
    counting("harbor")
    clicks("2026-02-28", "sarah-spring", "harbor", 1)
    clicks("2026-03-01", "sarah-spring", "harbor", 2)
    clicks("2026-03-31", "sarah-spring", "harbor", 4)
    clicks("2026-04-01", "sarah-spring", "harbor", 8)
    const total = async (q: { from?: string; to?: string }) => (await campaignStats(env, q))[0]?.clicks
    expect(await total({})).toBe(15)
    expect(await total({ from: "2026-03-01T00:00:00.000Z", to: "2026-04-01T00:00:00.000Z" })).toBe(6)
    expect(await total({ from: "2026-03-02T00:00:00.000Z" })).toBe(12)
    expect(await total({ to: "2026-03-01T00:00:00.000Z" })).toBe(1)
    expect(await total({ from: "2026-05-01T00:00:00.000Z" })).toBeUndefined()
  })
})

describe("customers to set against clicks", () => {
  const paid = (id: string, at: string, over: Record<string, string> = {}) =>
    insertCommission(db, { id, partner_id: sarah, code: "sarah-spring", customer_ref: id, paid_at: at, ...over })
  const converted = async (q = {}) =>
    (await campaignStats(env, q)).map((s) => [s.product, s.totals.reduce((n, t) => n + t.referrals, 0), s.converted])

  it("are those since the product's first counted day, whoever's link that was by", async () => {
    clicks("2026-03-02", "sarah", "harbor", 1)
    clicks("2026-03-09", "sarah-spring", "harbor", 1)
    paid("pi_1", "2026-03-01T23:59:59.999Z")
    paid("pi_2", "2026-03-02T00:00:00.000Z")
    paid("pi_3", "2026-03-05T00:00:00.000Z")
    // Another product, which has counted none.
    paid("in_1", "2026-03-05T00:00:00.000Z", { product: "cadence" })
    expect((await converted()).filter(([, referrals]) => referrals)).toEqual([
      ["cadence", 1, 0],
      ["harbor", 3, 2],
    ])
  })

  it("can't be known once one of them typed a promotion code", async () => {
    clicks("2026-03-02", "sarah", "harbor", 1)
    // Before counting began, so it doesn't matter. Nor does a code typed on a later purchase.
    paid("pi_0", "2026-03-01T00:00:00.000Z", { code: "sarah", promotion_code: "SARAH" })
    paid("pi_2", "2026-03-03T00:00:00.000Z", { code: "sarah" })
    // By the first sale: this one came by the link, and typed the code later.
    paid("pi_3", "2026-03-04T00:00:00.000Z", { code: "sarah", customer_ref: "pi_2", promotion_code: "SARAH" })
    paid("pi_4", "2026-03-03T00:00:00.000Z", { promotion_code: "SARAH" })
    expect((await campaignStats(env)).map((s) => [s.campaign, s.totals[0].referrals, s.converted])).toEqual([
      [null, 2, 1],
      ["Spring", 1, null],
    ])
    paid("pi_1", "2026-03-03T00:00:00.000Z", { code: "sarah", promotion_code: "SARAH" })
    expect((await campaignStats(env)).map((s) => [s.campaign, s.totals[0].referrals, s.converted])).toEqual([
      [null, 3, null],
      ["Spring", 1, null],
    ])
  })

  it("count one who bought in two currencies once, for the campaign they came by first", async () => {
    campaign("sarah-video", "Video")
    clicks("2026-03-02", "sarah-spring", "harbor", 1)
    clicks("2026-03-02", "sarah-video", "harbor", 1)
    paid("pi_1", "2026-03-03T00:00:00.000Z", { customer_ref: "cus_1" })
    paid("pi_2", "2026-03-04T00:00:00.000Z", { customer_ref: "cus_1", currency: "eur" })
    paid("pi_3", "2026-03-05T00:00:00.000Z", { customer_ref: "cus_1", currency: "gbp", code: "sarah-video" })
    expect((await campaignStats(env)).map((s) => [s.campaign, s.converted, s.totals.length])).toEqual([
      ["Spring", 1, 2],
      ["Video", 0, 1],
    ])
  })

  it("keep to the dates as well", async () => {
    clicks("2026-03-02", "sarah-spring", "harbor", 1)
    paid("pi_1", "2026-03-03T00:00:00.000Z")
    paid("pi_2", "2026-03-10T00:00:00.000Z")
    expect(await converted({ from: "2026-03-09T00:00:00.000Z" })).toEqual([["harbor", 1, 1]])
  })
})

describe("a sale too small for its commission to survive a partial refund", () => {
  // 3 cents at 30% earns 1 cent, and with 2 cents refunded, nothing.
  const refunded = (amount: number, at: number) =>
    updateCharge(env, { id: "ch_1", paymentIntent: "pi_1", refunded: { of: 3, amount, at } })
  /** New customers, sales, sales value and commissions, once the partner's own totals are seen to agree. */
  async function counted() {
    const [stat] = await campaignStats(env)
    const { referrals, sales, revenue, earned } = stat!.totals[0]!
    const [own] = await summaryFor(env, sarah, "2000-01-01T00:00:00.000Z")
    expect(own!.lifetime).toMatchObject({ referrals, paid_sales: sales, earned })
    return [referrals, sales, revenue, earned]
  }

  it.each(["before", "after"])("counts until all of it is refunded, %s the payout", async (when) => {
    await recordSale(env, sale({ basisCents: 3, chargedCents: 3 }))
    if (when === "after") db.raw.exec("UPDATE commissions SET state = 'paid'")
    expect(await counted()).toEqual([1, 1, 3, 1])
    await refunded(2, 10)
    expect(await counted()).toEqual([1, 1, 3, 0])
    await refunded(3, 20)
    expect(await counted()).toEqual([0, 0, 0, 0])
    // The last refund fails.
    await recordRefundFailure(env, { id: "re_1", chargeId: "ch_1", amount: 1, created: 15, failedAt: 30 })
    expect(await counted()).toEqual([1, 1, 3, 0])
    // What was left is disputed.
    await updateCharge(env, {
      id: "ch_1",
      paymentIntent: "pi_1",
      dispute: { id: "dp_1", amount: 1, status: "lost", at: 40 },
    })
    expect(await counted()).toEqual([0, 0, 0, 0])
  })

  it("is still the customer's first, so the next is a renewal", async () => {
    await recordSale(
      env,
      sale({ basisCents: 3, chargedCents: 3, customerRef: "cus_1", paidAt: "2026-03-05T00:00:00.000Z" }),
    )
    const next = { id: "pi_2", paymentIntent: "pi_2", customerRef: "cus_1", paidAt: "2026-04-05T00:00:00.000Z" }
    await recordSale(env, sale(next))
    await refunded(2, 10)
    const [own] = await summaryFor(env, sarah, "2026-04-01T00:00:00.000Z")
    expect(own!.month).toMatchObject({ referrals: 0, earned: 3000 })
    expect(own!.renewals.month).toBe(3000)
  })
})

describe("a dispute on a payment whose amount isn't known", () => {
  // Recorded before charged_cents was, and only the dispute has named the charge.
  const dispute = (status: string, at: number) =>
    updateCharge(env, { id: "ch_1", paymentIntent: "pi_1", dispute: { id: "dp_1", amount: 10000, status, at } })
  async function counted() {
    const [stat] = await campaignStats(env)
    const { referrals, sales, revenue, earned } = stat!.totals[0]!
    const [own] = await summaryFor(env, sarah, "2000-01-01T00:00:00.000Z")
    expect(own!.lifetime).toMatchObject({ referrals, paid_sales: sales, earned })
    return [referrals, sales, revenue, earned]
  }

  describe.each(["held", "paid"])("with the commission %s", (state) => {
    beforeEach(async () => {
      await recordSale(env, sale())
      db.raw.prepare("UPDATE commissions SET charged_cents = NULL, state = ?").run(state)
    })

    it("leaves the sale out while it is open, and brings it back when it is won", async () => {
      await dispute("needs_response", 1)
      expect(await counted()).toEqual([0, 0, 0, 0])
      await dispute("won", 2)
      expect(await counted()).toEqual([1, 1, 10000, 3000])
    })

    it("leaves the sale out when it is lost", async () => {
      await dispute("lost", 1)
      expect(await counted()).toEqual([0, 0, 0, 0])
    })

    it.each(["warning_needs_response", "warning_closed", "prevented"])(
      "keeps the sale when it is %s",
      async (status) => {
        await dispute(status, 1)
        expect(await counted()).toEqual([1, 1, 10000, 3000])
      },
    )
  })
})

describe("how much is read", () => {
  it("is one partner's rows for one partner, never the whole program's", async () => {
    const asked: string[] = []
    const prepare = db.prepare.bind(db)
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => (asked.push(sql), prepare(sql)))
    await campaignStats(env, { partnerId: sarah })
    expect(asked).toHaveLength(3)
    for (const sql of asked) {
      const plan = (db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail)
      // Results already worked out are scanned; tables aren't.
      expect(
        plan.filter((d) => /^SCAN (c|k|x|a|p|d|codes|clicks|commissions|charges|disputes|refund_failures)\b/.test(d)),
      ).toEqual([])
    }
  })
})

describe("counting a visit", () => {
  const counted = () => db.raw.prepare("SELECT day, code, product, n FROM clicks ORDER BY day, code, product").all()
  beforeEach(() => {
    counting("harbor")
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-05T23:59:00.000Z") })
  })

  it("adds one to the day's number for the code and product", async () => {
    await recordVisit(env, "Sarah-Spring", "harbor")
    await recordVisit(env, "sarah-spring", "harbor")
    await recordVisit(env, "sarah", "harbor")
    vi.setSystemTime(new Date("2026-03-06T00:00:00.000Z"))
    await recordVisit(env, "sarah-spring", "harbor")
    expect(counted()).toEqual([
      { day: "2026-03-05", code: "sarah", product: "harbor", n: 1 },
      { day: "2026-03-05", code: "sarah-spring", product: "harbor", n: 2 },
      { day: "2026-03-06", code: "sarah-spring", product: "harbor", n: 1 },
    ])
  })

  it("is what the lookup binding's visit does", async () => {
    await new PartnerLookup({}, env).visit("sarah", "harbor")
    expect(counted()).toEqual([{ day: "2026-03-05", code: "sarah", product: "harbor", n: 1 }])
  })

  it("counts an archived campaign and a retired code, which still credit the partner", async () => {
    db.raw.prepare("UPDATE codes SET disabled_at = 'x'").run()
    await recordVisit(env, "sarah-spring", "harbor")
    await recordVisit(env, "sarah", "harbor")
    expect(counted()).toHaveLength(2)
  })

  it("counts nothing for a product without countClicks, or one the program doesn't have", async () => {
    await recordVisit(env, "sarah", "cadence")
    await recordVisit(env, "sarah", "nothing")
    await recordVisit(env, "sarah", undefined)
    await recordVisit(env, "sarah", 7)
    expect(counted()).toEqual([])
  })

  it("counts nothing for a code nobody has, a test referral's, or a partner who isn't active", async () => {
    const test = await startTest(env, "harbor")
    const pending = addPartner(db, "pat1", "pat@example.com")
    db.raw.prepare("UPDATE partners SET status = 'pending' WHERE id = ?").run(pending)
    const gone = addPartner(db, "gail", "gail@example.com")
    db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE id = ?").run(gone)
    for (const code of ["nobody", test, "pat1", "gail", "no", "sarah'--", null, 42])
      await recordVisit(env, code, "harbor")
    expect(counted()).toEqual([])
  })

  it("does nothing without a database", async () => {
    await expect(recordVisit({}, "sarah", "harbor")).resolves.toBeUndefined()
  })

  it("logs a failure and never throws, so the site's page still loads", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    db.raw.exec("DROP TABLE clicks")
    await expect(recordVisit(env, "sarah", "harbor")).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledWith("[clicks] counting a visit failed:", expect.stringContaining("clicks"))
  })
})
