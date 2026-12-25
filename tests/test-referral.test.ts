/** What a test referral notes of webhooks and lookups, and that it leaves the ledger alone. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { configure, program } from "../src/config"
import { lookupPartner } from "../src/lookup"
import {
  TEST_DAYS,
  endTest,
  isOpen,
  latestTest,
  maybeTestCode,
  testSale,
  startTest,
  untested,
  type SaleSeen,
} from "../src/test-referral"
import { allRows, postRaw } from "./helpers/ledger"
import { CLUB, WIDGET, acme } from "./helpers/products-program"
import { T0 } from "./helpers/stripe-clock"
import { SECRETS, cbInvoice, db, env, evt, hvSession, send, useWebhookHandler } from "./helpers/stripe-handler"

useWebhookHandler()

let sub: string
let one: string
beforeEach(async () => {
  sub = await startTest(env, "cadence")
  one = await startTest(env, "harbor")
})

const stamped = (code: string | null) => ({
  parent: { subscription_details: { subscription: "sub_1", metadata: code ? { referral_code: code } : {} } },
})
const invoice = (id: string, code: string | null, over: Record<string, unknown> = {}) =>
  evt("invoice.paid", cbInvoice(id, { billing_reason: "subscription_create", ...stamped(code), ...over }))
const session = (code: string | null, over: Record<string, unknown> = {}) =>
  evt("checkout.session.completed", hvSession({ client_reference_id: code, ...over }))
const free = { amount_total: 0, payment_intent: null }

const seen = async (product: string) => {
  const { events } = (await latestTest(env, product))!
  return events.map((e) => [e.step, e.ref, e.detail])
}
const noted = async (product: string, step: string) => (await seen(product)).filter(([s]) => s === step)
const sale = async (product: string) => testSale((await latestTest(env, product))!.events)
const state = async (product: string) => (await sale(product))?.seen.state ?? null
const worked = async (product: string) => ((await sale(product))!.seen as Extract<SaleSeen, { state: "worked" }>).worked
const uncoded = async (product: string) => (await noted(product, "uncoded")).map(([, ref, had]) => [ref, had]).sort()

/** Nothing a partner's balance, a list or a total is read from. */
const untouched = () => {
  for (const table of ["commissions", "unrecorded", "promotion_credits", "payouts"])
    expect(allRows(db, table)).toEqual([])
  expect(allRows(db, "partners")).toHaveLength(1)
  expect(allRows(db, "codes")).toHaveLength(1)
}

describe("a sale with the test's code", () => {
  it("works out a subscription's commission and records nothing", async () => {
    expect((await send("cadence", invoice("in_1", sub))).body).toEqual({ received: true, outcome: "test referral" })
    expect(await worked("cadence")).toMatchObject({
      plan: "Cadence Family, monthly",
      currency: "usd",
      rate_bps: 2000,
      window_months: 12,
      basis_cents: 1000,
      earned_cents: 200,
      payments: 1,
      first: { basis_cents: 1000, earned_cents: 200 },
    })
    expect((await sale("cadence"))!.id).toBe("in_1")
    expect(await state("cadence")).toBe("worked")
    expect(await noted("harbor", "event")).toEqual([])
    untouched()
  })

  it("works out a one-time sale's, from metadata or client_reference_id", async () => {
    await send("harbor", session(one.toUpperCase()))
    expect(await worked("harbor")).toMatchObject({ rate_bps: 3000, basis_cents: 4000, earned_cents: 1200 })
    await send("harbor", session("cs-own-id", { payment_intent: "pi_2", metadata: { referral_code: one } }))
    expect((await noted("harbor", "sale")).map(([, ref]) => ref).sort()).toEqual(["pi_2", "pi_hv"])
    untouched()
  })

  it("earns what a partner's sale of the same amount does", async () => {
    await send("cadence", invoice("in_real", "sarah", { amount_paid: 999, total: 1500, total_excluding_tax: 1371 }))
    await send("cadence", invoice("in_test", sub, { amount_paid: 999, total: 1500, total_excluding_tax: 1371 }))
    const [real] = allRows(db)
    const { basis_cents, earned_cents, payable_at } = await worked("cadence")
    expect({ basis_cents, earned_cents }).toEqual({ basis_cents: real.basis_cents, earned_cents: real.earned_cents })
    expect(payable_at).toBe(real.payable_at)
    expect(allRows(db)).toHaveLength(1)
  })

  it("shows tracking works when nothing was paid", async () => {
    await send(
      "cadence",
      invoice("in_1", sub, { amount_paid: 0, total: 0, total_excluding_tax: 0, payment_intent: null }),
    )
    await send("harbor", session(one, free))
    for (const product of ["cadence", "harbor"]) expect(await state(product)).toBe("free")
    expect((await sale("harbor"))!.id).toBe("cs_1")
    untouched()
  })

  it("takes a session that needed no payment as one for nothing", async () => {
    await send("harbor", session(one, { ...free, payment_status: "no_payment_required" }))
    expect(await state("harbor")).toBe("free")
  })

  it("isn't seen in a session that only saves a card, or an invoice that doesn't say what was paid", async () => {
    await send("harbor", session(one, { ...free, mode: "setup", payment_status: "no_payment_required" }))
    await send("harbor", session(null, { ...free, mode: "setup", payment_status: "no_payment_required" }))
    expect(await state("harbor")).toBeNull()
    expect(await uncoded("harbor")).toEqual([])
    expect((await send("cadence", invoice("in_1", sub, { amount_paid: null }))).body.outcome).toBe("ignored")
    expect(await state("cadence")).toBeNull()
  })

  it("answers Stripe for a renewal after the test has ended, even one it couldn't work out", async () => {
    await endTest(env, "cadence")
    const broken = invoice("in_9", sub, { total_excluding_tax: null })
    expect(await send("cadence", broken)).toEqual({ status: 200, body: { received: true, outcome: "test referral" } })
  })

  it("goes by the newest sale, except that one for nothing doesn't undo a pass", () => {
    const states: Record<string, SaleSeen> = {
      worked: { state: "worked", worked: {} as never },
      free: { state: "free" },
      promotion: { state: "promotion", promotionCode: "X" },
      failed: { state: "failed", reason: "x" },
    }
    const pick = (newestFirst: string[], taken: number[] = []) =>
      testSale([
        ...newestFirst.map((s, i) => ({
          step: "sale" as const,
          ref: String(i),
          detail: JSON.stringify({ at: 1, ...states[s] }),
          seen_at: "",
        })),
        ...taken.map((i) => ({ step: "taken" as const, ref: `gadget:${i}`, detail: String(i), seen_at: "" })),
      ])?.id
    expect(pick([])).toBeUndefined()
    expect(pick(["failed", "worked"])).toBe("0")
    expect(pick(["worked", "failed"])).toBe("0")
    expect(pick(["free", "worked"])).toBe("1")
    expect(pick(["free", "free", "worked"])).toBe("2")
    expect(pick(["promotion", "worked"])).toBe("1")
    expect(pick(["promotion", "free"])).toBe("0")
    expect(pick(["free", "failed", "worked"])).toBe("0")
    expect(pick(["free", "worked"], [0])).toBe("0")
    expect(pick(["free", "worked"], [1])).toBe("0")
  })

  it("keeps a pass when a free sale follows a paid one", async () => {
    await send("harbor", session(one))
    await send("harbor", session(one, free))
    expect(await state("harbor")).toBe("worked")
  })

  it("isn't settled by a session still unpaid, or one that starts a subscription", async () => {
    await send("harbor", session(one, { payment_status: "unpaid" }))
    await send("harbor", session(one, { ...free, mode: "subscription" }))
    expect(await noted("harbor", "sale")).toEqual([])
    expect(await state("harbor")).toBeNull()
  })

  it("can be resent: the event isn't marked as handled", async () => {
    const e = session(one)
    await send("harbor", e)
    expect((await send("harbor", e)).body.outcome).toBe("test referral")
  })

  it("leaves the ledger alone when its payment is refunded", async () => {
    await send("harbor", session(one))
    await send(
      "harbor",
      evt("charge.refunded", { id: "ch_1", payment_intent: "pi_hv", amount: 4320, amount_refunded: 4320 }),
    )
    untouched()
  })
})

describe("what goes wrong", () => {
  it("notes new customers' sales with no code, free ones too, and not renewals or coded ones", async () => {
    await send("cadence", invoice("in_none", null))
    await send("cadence", invoice("in_free", null, { amount_paid: 0 }))
    await send("cadence", invoice("in_renewal", null, { billing_reason: "subscription_cycle" }))
    await send("cadence", invoice("in_sarah", "sarah"))
    await send("harbor", session(null))
    await send("harbor", session(null, { id: "cs_sub", mode: "subscription" }))
    await send("harbor", session(null, { id: "cs_later", payment_status: "unpaid" }))
    await send("harbor", evt("checkout.session.expired", hvSession({ id: "cs_gone", client_reference_id: null })))
    expect(await uncoded("cadence")).toEqual([
      ["in_free", "none"],
      ["in_none", "none"],
    ])
    expect(await uncoded("harbor")).toEqual([["cs_1", "none"]])
  })

  it("notes a sale with something that is nobody's code, but not a partner's, disabled or not, or another test's", async () => {
    await send("harbor", session("user_12345"))
    await send("harbor", session("user_12345", { ...free, id: "cs_free" }))
    await send("harbor", session("sarah", { ...free, id: "cs_sarah" }))
    await send("harbor", session(sub, { id: "cs_test" }))
    db.raw.exec("UPDATE partners SET status = 'disabled'")
    await send("harbor", session("sarah", { id: "cs_disabled", payment_intent: "pi_2" }))
    expect(await uncoded("harbor")).toEqual([
      ["cs_1", "other"],
      ["cs_free", "other"],
    ])
  })

  it("doesn't note a sale a promotion code credited, a free first month included", async () => {
    const example = program()
    const { cadence } = example.products
    configure({ ...example, products: { ...example.products, cadence: { ...cadence, promotionCodes: true } } })
    try {
      const promotion = { promotion_code: { code: "SARAH", metadata: { referral_code: "sarah" } } }
      const first = (id: string, subscription: string, over = {}) =>
        invoice(id, null, {
          parent: { subscription_details: { subscription, metadata: {} } },
          discounts: [promotion],
          ...over,
        })
      expect((await send("cadence", first("in_free", "sub_a", { amount_paid: 0 }))).body.outcome).toBe("ignored")
      expect(allRows(db, "promotion_credits")).toHaveLength(1)
      expect((await send("cadence", first("in_paid", "sub_b"))).body.outcome).toBe("recorded")
      expect(await uncoded("cadence")).toEqual([])
      await send("cadence", first("in_none", "sub_c", { discounts: [], amount_paid: 0 }))
      expect(await uncoded("cadence")).toEqual([["in_none", "none"]])
    } finally {
      configure(example)
    }
  })

  describe("with a promotion code, where they credit partners", () => {
    const example = program()
    const { cadence, harbor } = example.products
    const on = { promotionCodes: true }
    beforeEach(() =>
      configure({ ...example, products: { cadence: { ...cadence, ...on }, harbor: { ...harbor, ...on } } }),
    )
    afterEach(() => configure(example))

    const partners = { promotion_code: { code: "SAVE10", metadata: { referral_code: "sarah" } } }
    const companys = { promotion_code: { code: "XMAS", metadata: {} } }
    const byPromotion = { state: "promotion", promotionCode: "SAVE10" }

    it("doesn't pass a sale that a partner's would be credited with, or that subscription's later ones", async () => {
      await send("cadence", invoice("in_1", sub, { discounts: [partners] }))
      expect((await sale("cadence"))!.seen).toEqual(byPromotion)
      const later = { ...invoice("in_2", sub, { billing_reason: "subscription_cycle" }), created: T0 + 60 }
      await send("cadence", later)
      expect(await sale("cadence")).toMatchObject({ id: "in_2", seen: byPromotion })
      await send("harbor", session(one, { discounts: [partners] }))
      expect((await sale("harbor"))!.seen).toEqual(byPromotion)
      expect(await untested(env, ["cadence", "harbor"])).toEqual(["cadence", "harbor"])
      untouched()
    })

    it("lets the link count again once promotion codes are switched off, as a real sale does", async () => {
      await send("cadence", invoice("in_1", sub, { discounts: [partners] }))
      configure(example)
      const later = { ...invoice("in_2", sub, { billing_reason: "subscription_cycle" }), created: T0 + 60 }
      await send("cadence", later)
      expect(await sale("cadence")).toMatchObject({ id: "in_2", seen: { state: "worked" } })
    })

    describe("when the first invoice is sent again after a renewal", () => {
      const first = (discount: object) => invoice("in_1", sub, { discounts: [discount] })
      const renewal = (n: number) => ({
        ...invoice(`in_${n}`, sub, { billing_reason: "subscription_cycle" }),
        created: T0 + n * 60,
      })
      beforeEach(async () => {
        await send("cadence", first(partners))
        await send("cadence", renewal(2))
        expect(await sale("cadence")).toMatchObject({ id: "in_2", seen: byPromotion })
      })

      it("goes by the link again once the promotion is corrected", async () => {
        await send("cadence", first({ promotion_code: { code: "SAVE10", metadata: {} } }))
        await send("cadence", renewal(3))
        expect(await sale("cadence")).toMatchObject({ id: "in_3", seen: { state: "worked" } })
        await send("cadence", renewal(2))
        await send("cadence", renewal(4))
        expect(await sale("cadence")).toMatchObject({ id: "in_4", seen: { state: "worked" } })
      })

      it("keeps the promotion when it couldn't be read that time, as a real sale's credit is", async () => {
        expect((await send("cadence", first({ promotion_code: "promo_1" }))).status).toBe(500)
        await send("cadence", renewal(3))
        expect(await sale("cadence")).toMatchObject({ id: "in_3", seen: byPromotion })
      })

      it("keeps it when its partner has since been disabled, as a real sale's credit is", async () => {
        db.raw.exec("UPDATE partners SET status = 'disabled'")
        await send("cadence", first(partners))
        await send("cadence", renewal(3))
        expect(await sale("cadence")).toMatchObject({ id: "in_3", seen: byPromotion })
      })
    })

    it("agrees with what a real sale does", async () => {
      await send("cadence", invoice("in_real", "tom-1", { discounts: [partners] }))
      await send("harbor", session("tom-1", { discounts: [partners] }))
      expect(allRows(db).map((r) => [r.code, r.promotion_code])).toEqual([
        ["sarah", "SAVE10"],
        ["sarah", "SAVE10"],
      ])
    })

    it("doesn't pass a free first month with a partner's, or the first payment after it", async () => {
      await send("cadence", invoice("in_1", sub, { discounts: [partners], amount_paid: 0 }))
      expect((await sale("cadence"))!.seen).toMatchObject(byPromotion)
      await send("cadence", {
        ...invoice("in_2", sub, { billing_reason: "subscription_cycle" }),
        created: T0 + 60,
      })
      expect(await sale("cadence")).toMatchObject({ id: "in_2", seen: byPromotion })
    })

    it("passes with the company's own, or with another subscription", async () => {
      await send("cadence", invoice("in_1", sub, { discounts: [companys] }))
      await send("harbor", session(one, { discounts: [companys] }))
      expect([await state("cadence"), await state("harbor")]).toEqual(["worked", "worked"])
      await send("cadence", invoice("in_1", sub, { discounts: [partners] }))
      const parent = { subscription_details: { subscription: "sub_2", metadata: { referral_code: sub } } }
      await send("cadence", {
        ...invoice("in_2", sub, { parent, billing_reason: "subscription_cycle" }),
        created: T0 + 60,
      })
      expect(await sale("cadence")).toMatchObject({ id: "in_2", seen: { state: "worked" } })
    })

    it("shows tracking works with a free one-time sale, and reads nothing", async () => {
      const read = vi.spyOn(globalThis, "fetch")
      await send("harbor", session(one, { ...free, discounts: [{ promotion_code: "promo_1" }] }))
      expect(await state("harbor")).toBe("free")
      expect(read).not.toHaveBeenCalled()
    })

    it("fails, to be sent again, when the code can't be read", async () => {
      expect((await send("harbor", session(one, { discounts: [{ promotion_code: "promo_1" }] }))).status).toBe(500)
      expect(await state("harbor")).toBe("failed")
    })
  })

  it("notes a sale that has an earlier test's code", async () => {
    await startTest(env, "harbor")
    expect((await send("harbor", session(one))).body.outcome).toBe("test referral")
    expect(await uncoded("harbor")).toEqual([["cs_1", "ended"]])
  })

  it("takes a sale back once the code in it is a partner's", async () => {
    await send("harbor", session("tom-1"))
    expect(await uncoded("harbor")).toEqual([["cs_1", "other"]])
    db.raw.exec("UPDATE codes SET disabled_at = created_at")
    db.raw.exec("INSERT INTO codes (code, partner_id, created_at) SELECT 'tom-1', id, created_at FROM partners")
    await send("harbor", session("tom-1"))
    expect(await uncoded("harbor")).toEqual([])
  })

  it("notes a signature that doesn't match, but not a request with none", async () => {
    const body = JSON.stringify(session(one))
    for (const header of [null, "x", "t=1,v1=zz", `x,t=1,v1=${"a".repeat(64)}`, `t=1,v1=${"a".repeat(64)},x`])
      expect((await postRaw(env, "harbor", body, { header })).status).toBe(400)
    expect(await noted("harbor", "signature")).toEqual([])
    expect((await postRaw(env, "harbor", body, { secret: "whsec_other" })).status).toBe(400)
    expect(await noted("harbor", "signature")).toHaveLength(1)
    expect(await noted("cadence", "signature")).toEqual([])
    await send("harbor", evt("customer.created", {}))
    expect(await noted("harbor", "signature")).toEqual([])
  })

  it("notes a test-mode event this deployment ignores", async () => {
    await postRaw(env, "harbor", "{}", { secret: "whsec_other" })
    await send("harbor", evt("checkout.session.completed", hvSession(), T0, { livemode: false }))
    expect(await noted("harbor", "signature")).toEqual([])
    expect(await noted("harbor", "test_mode")).toHaveLength(1)
    expect(await noted("harbor", "event")).toEqual([])
  })

  it("shows the code arrived when the payment can't be looked up, and clears the error once it can", async () => {
    const e = invoice("in_1", sub, { payment_intent: null })
    expect((await send("cadence", e)).status).toBe(500)
    expect(await sale("cadence")).toMatchObject({
      id: "in_1",
      seen: { state: "failed", reason: expect.stringContaining("STRIPE_KEY_CADENCE is not set") },
    })
    expect(await noted("cadence", "event")).toEqual([["event", "sale", "invoice.paid"]])

    env.STRIPE_KEY_CADENCE = "rk_1"
    const payments = [500, 580].map((amount_paid, i) => ({ amount_paid, payment: { payment_intent: `pi_${i}` } }))
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: payments }))
    expect((await send("cadence", e)).status).toBe(200)
    expect(await worked("cadence")).toMatchObject({
      basis_cents: 1000,
      earned_cents: 200,
      payments: 2,
      first: { basis_cents: 463, earned_cents: 93 },
    })
    untouched()
  })

  it("answers Stripe the same when nothing can be noted", async () => {
    const e = session("sarah")
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    db.raw.exec("DROP TABLE test_events; DROP TABLE test_runs")
    expect(await send("harbor", e)).toEqual({ status: 200, body: { received: true, outcome: "recorded" } })
    expect((await postRaw(env, "harbor", "{}", { secret: "whsec_other" })).status).toBe(400)
    expect(log).toHaveBeenCalledWith("[test referral] not noted:", expect.stringContaining("test_"))
    log.mockClear()
    expect(await untested(env, ["harbor"])).toEqual([])
    expect(log).toHaveBeenCalledWith(expect.stringContaining("can't be read:"), expect.stringContaining("test_runs"))
  })

  it("keeps the newest sales without the code, and hears the sale's event among many others", async () => {
    let at = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => (at += 1000))
    for (let i = 0; i < 25; i++) {
      await send("harbor", evt(`other.${i}`, {}))
      await send("harbor", session(null, { id: `cs_${i}` }))
    }
    const kept = await uncoded("harbor")
    expect(kept).toHaveLength(20)
    expect(kept.map(([ref]) => ref)).toContain("cs_24")
    expect(kept.map(([ref]) => ref)).not.toContain("cs_4")
    expect((await noted("harbor", "event")).sort()).toEqual([
      ["event", "other", "other.24"],
      ["event", "sale", "checkout.session.completed"],
    ])
  })

  it("isn't undone when Stripe sends an older purchase again", async () => {
    let at = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => (at += 1000))
    const older = { ...invoice("in_1", sub, { payment_intent: null }), created: T0 }
    const newer = { ...invoice("in_2", sub), created: T0 + 60 }
    await send("cadence", older)
    expect(await state("cadence")).toBe("failed")
    await send("cadence", newer)
    await send("cadence", older)
    expect(await sale("cadence")).toMatchObject({ id: "in_2", at: T0 + 60, seen: { state: "worked" } })
  })

  it("isn't touched by another sale that fails", async () => {
    await send("cadence", invoice("in_1", sub))
    expect((await send("cadence", invoice("in_2", "sarah", { payment_intent: null }))).status).toBe(500)
    expect((await send("cadence", invoice("in_3", null, { total_excluding_tax: null }))).status).toBe(200)
    expect(await state("cadence")).toBe("worked")
    expect(await uncoded("cadence")).toEqual([["in_3", "none"]])
  })
})

describe("products on one Stripe account", () => {
  const example = program()
  const use = async (products: Parameters<typeof acme>[0]) => {
    configure(acme(products))
    for (const id of Object.keys(products)) env[`STRIPE_WEBHOOK_SECRET_${id.toUpperCase()}`] = "whsec_x"
    return startTest(env, "widget")
  }
  const buy = (product: string, code: string | null, over = {}) =>
    postRaw(env, product, JSON.stringify(session(code, over)), { secret: "whsec_x" })
  beforeEach(() => () => void configure(example))

  it("says why a sale that names no product would be refused, then forgets it once fixed", async () => {
    const main = { stripeAccount: "main" }
    const code = await use({ widget: { ...WIDGET, ...main }, gadget: { ...WIDGET, ...main } })
    env.STRIPE_KEY_WIDGET = env.STRIPE_KEY_GADGET = "rk_1"
    const stripe = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ metadata: {} }))
    await buy("gadget", code)
    expect(await seen("widget")).toEqual([])
    await buy("widget", code)
    expect(await sale("widget")).toMatchObject({
      id: "pi_hv",
      seen: { state: "refused", reason: "it has no metadata.referral_product" },
      takers: [],
    })

    stripe.mockImplementation(async () => Response.json({ metadata: { referral_product: "widget" } }))
    await buy("widget", code)
    expect(await state("widget")).toBe("worked")
    untouched()
  })

  it("says so when the checkout names the other product", async () => {
    const main = { stripeAccount: "main" }
    const code = await use({ widget: { ...WIDGET, ...main }, gadget: { ...WIDGET, ...main } })
    await buy("widget", code, { metadata: { referral_product: "gadget" } })
    expect((await sale("widget"))!.seen).toEqual({ state: "refused", reason: 'it is for product "gadget"' })
  })

  it.each([
    ["first", ["gadget", "widget"]],
    ["last", ["widget", "gadget"]],
  ])("doesn't pass when another endpoint takes the sale too, heard %s", async (_when, order) => {
    const code = await use({ widget: WIDGET, gadget: WIDGET, club: CLUB })
    for (const product of order) await buy(product, code)
    await buy("club", code)
    expect((await sale("widget"))!.takers).toEqual(["gadget"])
    expect(await untested(env, ["widget"])).toEqual(["widget"])

    // The README's fix: the same stripeAccount for both, then the event again.
    const main = { stripeAccount: "main" }
    configure(acme({ widget: { ...WIDGET, ...main }, gadget: { ...WIDGET, ...main }, club: CLUB }))
    for (const product of order) await buy(product, code, { metadata: { referral_product: "widget" } })
    expect(await sale("widget")).toMatchObject({ seen: { state: "worked" }, takers: [] })
    expect(await untested(env, ["widget"])).toEqual([])
  })

  it("goes by a sale that worked, not by another bought with the same code elsewhere", async () => {
    const code = await use({ widget: WIDGET, gadget: WIDGET })
    await buy("gadget", code, { payment_intent: "pi_other" })
    expect(await sale("widget")).toBeNull()
    expect(await noted("widget", "taken")).toEqual([["taken", "gadget:pi_other", "pi_other"]])
    await buy("widget", code)
    expect(await sale("widget")).toMatchObject({ id: "pi_hv", takers: [] })
  })

  it("doesn't hold another product's sale against this one's checkout", async () => {
    const main = { stripeAccount: "main" }
    await use({ widget: { ...WIDGET, ...main }, gadget: { ...WIDGET, ...main } })
    await buy("widget", null, { metadata: { referral_product: "gadget" } })
    expect(await uncoded("widget")).toEqual([])
    await buy("widget", null, { metadata: { referral_product: "widget" } })
    expect(await uncoded("widget")).toEqual([["cs_1", "none"]])
    env.STRIPE_KEY_WIDGET = "rk_1"
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ metadata: {} }))
    const own = await buy("widget", "user_12345")
    expect(own.body.outcome).toBe("other product")
    expect(await uncoded("widget")).toEqual([["cs_1", "other"]])
  })
})

describe("the code", () => {
  it("is answered to a site like a partner's while the test is open", async () => {
    expect(one).toMatch(/^test-[a-z0-9]{10}$/)
    expect(await lookupPartner(env, one.toUpperCase())).toEqual({ code: one, name: "Test referral" })
    expect(await noted("harbor", "asked")).toHaveLength(1)
    expect(await noted("cadence", "asked")).toEqual([])
    await endTest(env, "harbor")
    expect(await lookupPartner(env, one)).toBeNull()
  })

  it("can still be a partner's, if it only looks like a test's", async () => {
    db.raw.exec("UPDATE codes SET code = 'test-abcdefghjk'")
    expect(await lookupPartner(env, "test-abcdefghjk")).toEqual({ code: "test-abcdefghjk", name: "Sarah" })
    expect((await send("harbor", session("test-abcdefghjk"))).body.outcome).toBe("recorded")
  })

  it("earns nothing and lists nothing after the test ends, by hand or by date", async () => {
    await endTest(env, "cadence")
    db.raw.exec("UPDATE test_runs SET expires_at = '2020-01-01T00:00:00.000Z' WHERE product = 'harbor'")
    expect((await send("cadence", invoice("in_2", sub))).body.outcome).toBe("test referral")
    expect((await send("harbor", session(one))).body.outcome).toBe("test referral")
    expect(await seen("cadence")).toEqual([])
    expect(await seen("harbor")).toEqual([])
    untouched()
  })

  it("is only the exact shape", () => {
    expect(maybeTestCode("test-abcdefghjk")).toBe(true)
    for (const code of ["my-test-abcdefghjk", "test-abcdefghjkm", "test-abc"]) expect(maybeTestCode(code)).toBe(false)
  })

  it("draws its letters evenly, passing over bytes that would favour some", async () => {
    vi.spyOn(crypto, "getRandomValues").mockImplementationOnce((array) => {
      const bytes = array as unknown as Uint8Array
      bytes.set([255, 248, 247, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
      return array
    })
    expect(await startTest(env, "harbor")).toBe("test-9abcdefghj")
  })

  it("passes over a code a partner has from before the shape was kept for tests", async () => {
    const draw = (bytes: number[]) => (array: unknown) => {
      ;(array as Uint8Array).set(bytes)
      return array as never
    }
    const first = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
    db.raw.exec("UPDATE codes SET code = 'test-abcdefghjk'")
    vi.spyOn(crypto, "getRandomValues")
      .mockImplementationOnce(draw(first))
      .mockImplementationOnce(draw(first.map((b) => b + 1)))
    expect(await startTest(env, "harbor")).toBe("test-bcdefghjkm")
    // The partner's sales are still the partner's.
    expect(allRows(db, "test_runs").filter((r) => r.code === "test-abcdefghjk")).toEqual([])
  })

  it("is open until its time is up", async () => {
    const { run } = (await latestTest(env, "harbor"))!
    expect(isOpen(run, run.started_at)).toBe(true)
    expect(isOpen(run, run.expires_at)).toBe(false)
    expect(isOpen({ ...run, closed_at: run.started_at }, run.started_at)).toBe(false)
  })

  it("is new for each test, and starting one ends the last", async () => {
    const next = await startTest(env, "harbor")
    expect(next).not.toBe(one)
    const rows = allRows(db, "test_runs").filter((r) => r.product === "harbor")
    expect(rows.map((r) => r.closed_at === null)).toEqual([false, true])
    const { run } = (await latestTest(env, "harbor"))!
    expect(run.code).toBe(next)
    expect(Date.parse(run.expires_at) - Date.parse(run.started_at)).toBe(TEST_DAYS * 86_400_000)
  })
})

describe("products not tested", () => {
  it("are those with no recorded sale and no test that worked", async () => {
    expect(await untested(env, ["cadence", "harbor"])).toEqual(["cadence", "harbor"])
    await send("harbor", session(one, free))
    expect(await untested(env, ["cadence", "harbor"])).toEqual(["cadence"])
    await send("cadence", invoice("in_1", "sarah"))
    expect(await untested(env, ["cadence", "harbor"])).toEqual([])
  })
})

it("notes nothing with no test open", async () => {
  await endTest(env, "harbor")
  await send("harbor", session(null))
  await postRaw(env, "harbor", "{}", { secret: SECRETS.cadence })
  expect(allRows(db, "test_events")).toEqual([])
})

describe("noting a sale that credited nobody", () => {
  it("includes one whose payment came later, by bank transfer say", async () => {
    await send("harbor", evt("checkout.session.async_payment_succeeded", hvSession({ client_reference_id: null })))
    expect(await uncoded("harbor")).toEqual([["cs_1", "none"]])
  })

  it("leaves out one that was credited by a promotion code, whatever its link field held", async () => {
    const EXAMPLE = program()
    configure(acme({ cadence: CLUB, harbor: { ...WIDGET, promotionCodes: true } }))
    try {
      const discounts = [{ promotion_code: { code: "SARAH", metadata: {} } }]
      const r = await send("harbor", session("cs-own-id", { discounts }))
      expect(r.body.outcome).toBe("recorded")
      expect(await uncoded("harbor")).toEqual([])
    } finally {
      configure(EXAMPLE)
    }
  })

  it("changes nothing in the answer to Stripe when it fails", async () => {
    db.raw.exec("DROP TABLE promotion_credits")
    expect((await send("cadence", invoice("in_1", null))).body).toEqual({ received: true, outcome: "no code" })
    expect(console.error).toHaveBeenCalledWith(
      "[test referral] not noted:",
      expect.stringContaining("promotion_credits"),
    )
  })
})
