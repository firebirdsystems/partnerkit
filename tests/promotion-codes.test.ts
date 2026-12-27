import { beforeEach, describe, expect, it, vi } from "vitest"
import { configure } from "../src/config"
import { addPartner, allRows } from "./helpers/ledger"
import {
  acme,
  CLUB,
  completed,
  db,
  env,
  GADGET,
  GYM,
  invoice,
  paidInvoice,
  session,
  SHARED_CLUB,
  SHARED_WIDGET,
  useSharedAccount,
  warnings,
  WIDGET,
} from "./helpers/products-program"
import { T0 } from "./helpers/stripe-clock"

useSharedAccount()

const MONTH = 30 * 86400
/** What Stripe holds, by the path asked for. A path it lacks answers 404. */
let stripe: Record<string, unknown>
const asked = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url).replace("https://api.stripe.com/v1/", ""))
const promo = (code: string, referral?: string) => ({
  id: "promo_x",
  code,
  active: true,
  metadata: referral === undefined ? {} : { referral_code: referral },
})
const discounted = (...promotionCodes: unknown[]) => promotionCodes.map((p) => ({ coupon: "co_1", promotion_code: p }))
/** An invoice of the subscription `sub`, whose checkout stamped the partner code `link` on it, if any. */
const of = (sub: string, link?: string) => ({
  parent: { subscription_details: { subscription: sub, metadata: link ? { referral_code: link } : {} } },
})
const noLink = of("sub_1")

beforeEach(() => {
  configure(
    acme({
      club: { ...CLUB, promotionCodes: true },
      widget: { ...WIDGET, promotionCodes: true },
      plain: WIDGET,
    }),
  )
  env.STRIPE_WEBHOOK_SECRET_PLAIN = "whsec_plain"
  env.STRIPE_KEY_CLUB = "rk_club"
  env.STRIPE_KEY_WIDGET = "rk_widget"
  addPartner(db, "mike", "mike@example.com", null)
  stripe = { "promotion_codes/promo_1": promo("SARAH") }
  vi.mocked(fetch)
    .mockReset()
    .mockImplementation(async (url) => {
      const path = String(url).replace("https://api.stripe.com/v1/", "")
      return path in stripe ? Response.json(stripe[path]) : Response.json({ error: {} }, { status: 404 })
    })
})

describe("a one-time sale paid with a promotion code", () => {
  it("is credited to the partner whose code the promotion code spells", async () => {
    const r = await completed("widget", session(null, { client_reference_id: null, discounts: discounted("promo_1") }))
    expect(r.body.outcome).toBe("recorded")
    expect(allRows(db)).toMatchObject([{ product: "widget", code: "sarah", promotion_code: "SARAH" }])
    expect(asked()).toEqual(["promotion_codes/promo_1"])
    expect(vi.mocked(fetch).mock.calls[0][1]).toMatchObject({ headers: { Authorization: "Bearer rk_widget" } })
  })

  it("goes by the promotion code's metadata.referral_code ahead of its text", async () => {
    stripe["promotion_codes/promo_1"] = promo("SARAH", "Mike")
    await completed("widget", session(null, { client_reference_id: null, discounts: discounted("promo_1") }))
    expect(allRows(db)).toMatchObject([{ code: "mike", promotion_code: "SARAH" }])

    stripe["promotion_codes/promo_2"] = promo("PODCAST20", "sarah")
    await completed("widget", session(null, { payment_intent: "pi_2", discounts: discounted("promo_2") }))
    expect(allRows(db)[1]).toMatchObject({ code: "sarah", promotion_code: "PODCAST20" })
  })

  it("falls back to the text when the metadata names nobody", async () => {
    stripe["promotion_codes/promo_1"] = promo("SARAH", "nobody")
    await completed("widget", session(null, { client_reference_id: null, discounts: discounted("promo_1") }))
    expect(allRows(db)).toMatchObject([{ code: "sarah" }])
  })

  it("counts ahead of the link the customer followed", async () => {
    await completed("widget", session(null, { client_reference_id: "mike", discounts: discounted("promo_1") }))
    expect(allRows(db)).toMatchObject([{ code: "sarah", promotion_code: "SARAH" }])
  })

  it("leaves the company's own promotion codes to the link, or to nobody", async () => {
    stripe["promotion_codes/promo_1"] = promo("WELCOME10")
    stripe["promotion_codes/promo_3"] = promo("x!")
    const own = discounted("promo_1", "promo_3")
    expect((await completed("widget", session(null, { client_reference_id: "mike", discounts: own }))).body).toEqual({
      received: true,
      outcome: "recorded",
    })
    expect(allRows(db)).toMatchObject([{ code: "mike", promotion_code: null }])
    const none = session(null, { payment_intent: "pi_2", client_reference_id: null, discounts: own })
    expect((await completed("widget", none)).body.outcome).toBe("no code")
  })

  it("takes the first of several promotion codes that is a partner's", async () => {
    stripe["promotion_codes/promo_0"] = promo("WELCOME10")
    stripe["promotion_codes/promo_2"] = promo("MIKE")
    await completed("widget", session(null, { discounts: discounted("promo_0", "promo_1", "promo_2") }))
    expect(allRows(db)).toMatchObject([{ code: "sarah" }])
    expect(asked()).toEqual(["promotion_codes/promo_0", "promotion_codes/promo_1"])
  })

  it("looks at no more than ten promotion codes on one sale", async () => {
    const many = Array.from({ length: 12 }, (_, i) => `promo_n${i}`)
    for (const id of many) stripe[`promotion_codes/${id}`] = promo("WELCOME10")
    stripe["promotion_codes/promo_n10"] = promo("SARAH")
    await completed("widget", session(null, { client_reference_id: "mike", discounts: discounted(...many) }))
    expect(asked()).toEqual(many.slice(0, 10).map((id) => `promotion_codes/${id}`))
    expect(allRows(db)).toMatchObject([{ code: "mike", promotion_code: null }])
  })

  it("passes over a promotion code with no text, and keeps no more than 200 characters of a long one", async () => {
    stripe["promotion_codes/promo_1"] = { id: "promo_1", metadata: { referral_code: "sarah" } }
    const s = (id: string) =>
      session(null, { payment_intent: id, client_reference_id: "mike", discounts: discounted("promo_1") })
    expect((await completed("widget", s("pi_1"))).body.outcome).toBe("recorded")
    stripe["promotion_codes/promo_1"] = promo("X".repeat(250), "sarah")
    await completed("widget", s("pi_2"))
    expect(allRows(db)).toMatchObject([
      { code: "mike", promotion_code: null },
      { code: "sarah", promotion_code: "X".repeat(200) },
    ])
  })

  it("records a sale by its link when Stripe gives no totals to look for a discount in", async () => {
    const s = (id: string, over: Record<string, unknown>) =>
      completed("widget", session(null, { payment_intent: id, ...over }))
    expect((await s("pi_1", { total_details: null })).body.outcome).toBe("recorded")
    expect(asked()).toEqual([])
    stripe["checkout/sessions/cs_1?expand[]=total_details.breakdown"] = { id: "cs_1" }
    const took = { total_details: { amount_tax: 0, amount_discount: 500 } }
    expect((await s("pi_2", took)).body.outcome).toBe("recorded")
    stripe["checkout/sessions/cs_1?expand[]=total_details.breakdown"] = {
      total_details: { breakdown: { discounts: [null, { amount: 500 }] } },
    }
    expect((await s("pi_3", took)).body.outcome).toBe("recorded")
    expect(allRows(db).map((r) => [r.code, r.promotion_code])).toEqual(Array(3).fill(["sarah", null]))
  })

  it("asks Stripe nothing for a coupon with no promotion code, a promotion code sent in full, or no discount", async () => {
    await completed("widget", session(null, { discounts: discounted(null) }))
    await completed("widget", session(null, { payment_intent: "pi_2", discounts: [] }))
    await completed("widget", session(null, { payment_intent: "pi_3", discounts: null }))
    await completed("widget", session(null, { payment_intent: "pi_4" }))
    await completed("widget", session(null, { payment_intent: "pi_5", discounts: discounted(promo("MIKE")) }))
    await completed("widget", session(null, { payment_intent: "pi_6", discounts: ["di_1", 7, null] }))
    expect(asked()).toEqual([])
    expect(allRows(db).map((r) => [r.code, r.promotion_code])).toEqual([
      ["sarah", null],
      ["sarah", null],
      ["sarah", null],
      ["sarah", null],
      ["mike", "MIKE"],
      ["sarah", null],
    ])
  })

  it("is read from the session's breakdown when the event shows a discount and names no promotion code", async () => {
    const path = "checkout/sessions/cs_1?expand[]=total_details.breakdown"
    stripe[path] = {
      id: "cs_1",
      total_details: {
        breakdown: { discounts: [{ amount: 500, discount: { id: "di_1", promotion_code: "promo_1" } }] },
      },
    }
    const old = { client_reference_id: "mike", total_details: { amount_tax: 0, amount_discount: 500 } }
    // An API version before the session listed its discounts, and one that lists none of them.
    await completed("widget", session(null, old))
    await completed("widget", session(null, { ...old, payment_intent: "pi_2", discounts: [] }))
    expect(allRows(db).map((r) => [r.code, r.promotion_code])).toEqual([
      ["sarah", "SARAH"],
      ["sarah", "SARAH"],
    ])
    expect(asked()).toEqual([path, "promotion_codes/promo_1", path, "promotion_codes/promo_1"])
    // A coupon the event lists with no promotion code is taken as that: nothing to read.
    await completed("widget", session(null, { ...old, payment_intent: "pi_0", discounts: discounted(null) }))
    expect(asked()).toHaveLength(4)
    expect(allRows(db)[2]).toMatchObject({ code: "mike", promotion_code: null })

    stripe[path] = {
      total_details: { breakdown: { discounts: [{ amount: 500, discount: { promotion_code: null } }] } },
    }
    await completed("widget", session(null, { ...old, payment_intent: "pi_3" }))
    stripe[path] = { total_details: {} }
    await completed("widget", session(null, { ...old, payment_intent: "pi_4" }))
    expect(allRows(db).slice(3)).toMatchObject([{ code: "mike" }, { code: "mike" }])
    delete stripe[path]
    expect((await completed("widget", session(null, { ...old, payment_intent: "pi_5" }))).status).toBe(500)
  })

  it("is not looked at for a product without promotionCodes", async () => {
    const r = await completed("plain", session(null, { client_reference_id: "mike", discounts: discounted("promo_1") }))
    expect(r.body.outcome).toBe("recorded")
    expect(allRows(db)).toMatchObject([{ product: "plain", code: "mike", promotion_code: null }])
    expect(asked()).toEqual([])
  })

  it("is retried, and nothing recorded, while Stripe can't be asked", async () => {
    const s = session(null, { client_reference_id: "mike", discounts: discounted("promo_1") })
    delete env.STRIPE_KEY_WIDGET
    expect((await completed("widget", s)).status).toBe(500)
    expect(vi.mocked(console.error).mock.calls.at(-1)?.[1]).toMatch(
      /STRIPE_KEY_WIDGET is not set, so the sale's promotion/,
    )
    env.STRIPE_KEY_WIDGET = "rk_widget"
    delete stripe["promotion_codes/promo_1"]
    expect((await completed("widget", s)).status).toBe(500)
    expect(vi.mocked(console.error).mock.calls.at(-1)?.[1]).toMatch(
      /Stripe returned 404 .* needs Promotion Codes read, with Invoices read/,
    )
    expect(allRows(db)).toEqual([])
    stripe["promotion_codes/promo_1"] = promo("SARAH")
    expect((await completed("widget", s)).body.outcome).toBe("recorded")
  })

  it("doesn't go by a code the partner has replaced, unless the promotion code's metadata names it", async () => {
    const sarah = db.raw.prepare("SELECT partner_id AS id FROM codes WHERE code = 'sarah'").get() as { id: number }
    db.raw.prepare("UPDATE codes SET disabled_at = 'x' WHERE code = 'sarah'").run()
    db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah2', ?, 'x')").run(sarah.id)
    await completed("widget", session(null, { client_reference_id: "mike", discounts: discounted("promo_1") }))
    stripe["promotion_codes/promo_2"] = promo("SUMMER", "sarah")
    await completed("widget", session(null, { payment_intent: "pi_2", discounts: discounted("promo_2") }))
    stripe["promotion_codes/promo_3"] = promo("SARAH2")
    await completed("widget", session(null, { payment_intent: "pi_3", discounts: discounted("promo_3") }))
    expect(allRows(db).map((r) => [r.code, r.promotion_code])).toEqual([
      ["mike", null],
      ["sarah", "SUMMER"],
      ["sarah2", "SARAH2"],
    ])
  })

  it("credits the link's partner when the promotion code is a disabled partner's", async () => {
    db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE email = 'sarah@example.com'").run()
    await completed("widget", session(null, { client_reference_id: "mike", discounts: discounted("promo_1") }))
    expect(allRows(db)).toMatchObject([{ code: "mike", promotion_code: null }])
    const alone = session(null, { payment_intent: "pi_2", client_reference_id: null, discounts: discounted("promo_1") })
    expect((await completed("widget", alone)).body.outcome).toBe("no code")
  })
})

describe("a subscription paid with a promotion code", () => {
  const expanded = (id: string) => `invoices/${id}?expand[]=discounts.promotion_code`
  const first = (over: Record<string, unknown> = {}) =>
    invoice("in_1", null, {
      customer: "cus_1",
      billing_reason: "subscription_create",
      discounts: ["di_1"],
      ...noLink,
      ...over,
    })
  const renewal = (n: number, over: Record<string, unknown> = {}) =>
    invoice(`in_${n}`, null, {
      customer: "cus_1",
      billing_reason: "subscription_cycle",
      discounts: [],
      lines: {
        data: [{ amount: 2000, description: "1 × Plan (at $20.00 / month)", period: { start: T0 + (n - 1) * MONTH } }],
      },
      ...noLink,
      ...over,
    })
  beforeEach(() => {
    stripe[expanded("in_1")] = { id: "in_1", discounts: [{ id: "di_1", promotion_code: promo("Sarah") }] }
  })

  it("is credited from the invoice's discounts, read from Stripe", async () => {
    expect((await paidInvoice("club", first())).body.outcome).toBe("recorded")
    expect(allRows(db)).toMatchObject([{ id: "in_1", product: "club", code: "sarah", promotion_code: "Sarah" }])
    expect(asked()).toEqual([expanded("in_1")])
    expect(vi.mocked(fetch).mock.calls[0][1]).toMatchObject({ headers: { Authorization: "Bearer rk_club" } })
  })

  it("keeps later payments with that partner once the discount is gone", async () => {
    await paidInvoice("club", first())
    expect((await paidInvoice("club", renewal(2))).body.outcome).toBe("recorded")
    expect((await paidInvoice("club", renewal(3))).body.outcome).toBe("recorded")
    expect(allRows(db).map((r) => [r.id, r.code, r.promotion_code])).toEqual([
      ["in_1", "sarah", "Sarah"],
      ["in_2", "sarah", "Sarah"],
      ["in_3", "sarah", "Sarah"],
    ])
    expect(asked()).toEqual([expanded("in_1")])
  })

  it("counts ahead of the link, on the first payment and on every later one", async () => {
    const mikes = of("sub_1", "mike")
    await paidInvoice("club", first(mikes))
    await paidInvoice("club", renewal(2, mikes))
    expect(allRows(db).map((r) => r.code)).toEqual(["sarah", "sarah"])
  })

  it("carries nothing to the customer's other subscriptions, or to an invoice of none", async () => {
    await paidInvoice("club", first())
    const later = (n: number, over: Record<string, unknown>) => paidInvoice("club", renewal(n, over))
    expect((await later(2, of("sub_2"))).body.outcome).toBe("no code")
    expect((await later(3, of("sub_2", "mike"))).body.outcome).toBe("recorded")
    expect((await later(4, { parent: null })).body.outcome).toBe("no code")
    expect((await later(5, { parent: null, subscription: "sub_1" })).body.outcome).toBe("recorded")
    expect(allRows(db).map((r) => [r.id, r.code, r.promotion_code])).toEqual([
      ["in_1", "sarah", "Sarah"],
      ["in_3", "mike", null],
      ["in_5", "sarah", "Sarah"],
    ])
  })

  it("remembers the code from a first invoice that is for nothing", async () => {
    const free = first({ amount_paid: 0, total: 0, total_excluding_tax: 0 })
    expect((await paidInvoice("club", free)).body.outcome).toBe("ignored")
    expect(allRows(db)).toEqual([])
    expect((await paidInvoice("club", free)).body.outcome).toBe("ignored")
    expect(allRows(db, "promotion_credits")).toEqual([
      {
        product: "club",
        subscription: "sub_1",
        code: "sarah",
        promotion_code: "Sarah",
      },
    ])
    await paidInvoice("club", renewal(2, of("sub_1", "mike")))
    expect(allRows(db)).toMatchObject([{ id: "in_2", code: "sarah", promotion_code: "Sarah" }])
  })

  it("credits nobody by a promotion code added to a subscription that is already running", async () => {
    stripe[expanded("in_2")] = { discounts: [{ promotion_code: promo("SARAH") }] }
    await paidInvoice("club", first({ discounts: [], ...of("sub_1", "mike") }))
    await paidInvoice("club", renewal(2, { discounts: ["di_2"], ...of("sub_1", "mike") }))
    expect((await paidInvoice("club", renewal(3, { discounts: ["di_2"] }))).body.outcome).toBe("no code")
    const free = renewal(4, { discounts: ["di_2"], amount_paid: 0 })
    expect((await paidInvoice("club", free)).body.outcome).toBe("ignored")
    const unsaid = renewal(5, { discounts: ["di_2"], billing_reason: undefined })
    expect((await paidInvoice("club", unsaid)).body.outcome).toBe("no code")
    expect(allRows(db).map((r) => [r.id, r.code, r.promotion_code])).toEqual([
      ["in_1", "mike", null],
      ["in_2", "mike", null],
    ])
    expect(allRows(db, "promotion_credits")).toEqual([])
    expect(asked()).toEqual([])
  })

  it("drops a kept credit when the first invoice, sent again, no longer carries a partner's code", async () => {
    const free = first({ amount_paid: 0, ...of("sub_1", "mike") })
    await paidInvoice("club", free)
    expect(allRows(db, "promotion_credits")).toHaveLength(1)
    stripe[expanded("in_1")] = { discounts: [{ promotion_code: promo("WELCOME10") }] }
    await paidInvoice("club", free)
    expect(allRows(db, "promotion_credits")).toEqual([])
    await paidInvoice("club", renewal(2, of("sub_1", "mike")))
    expect(allRows(db)).toMatchObject([{ id: "in_2", code: "mike", promotion_code: null }])
  })

  it("drops a kept credit when the promotion code's metadata now names nobody", async () => {
    const free = first({ amount_paid: 0 })
    await paidInvoice("club", free)
    stripe[expanded("in_1")] = { discounts: [{ promotion_code: promo("WELCOME10", "nobody") }] }
    await paidInvoice("club", free)
    expect(allRows(db, "promotion_credits")).toEqual([])
  })

  it("keeps the credit when the first invoice, sent again, lists no discount", async () => {
    const free = first({ amount_paid: 0 })
    await paidInvoice("club", free)
    for (const none of [{ discounts: [] }, { discounts: undefined }, { discounts: undefined, discount: null }])
      await paidInvoice("club", { ...free, ...none })
    expect(allRows(db, "promotion_credits")).toMatchObject([{ subscription: "sub_1", code: "sarah" }])
    expect(asked()).toEqual([expanded("in_1")])
  })

  it("keeps a subscription with a partner who has since changed code, when its first invoice is sent again", async () => {
    const free = first({ amount_paid: 0, ...of("sub_1", "mike") })
    await paidInvoice("club", free)
    const sarah = db.raw.prepare("SELECT partner_id AS id FROM codes WHERE code = 'sarah'").get() as { id: number }
    db.raw.prepare("UPDATE codes SET disabled_at = 'x' WHERE code = 'sarah'").run()
    db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah2', ?, 'x')").run(sarah.id)
    await paidInvoice("club", free)
    await paidInvoice("club", renewal(2, of("sub_1", "mike")))
    expect(allRows(db)).toMatchObject([{ id: "in_2", code: "sarah", promotion_code: "Sarah" }])
    // A new subscription with the old text is nobody's.
    stripe[expanded("in_8")] = stripe[expanded("in_1")]
    await paidInvoice("club", first({ id: "in_8", ...of("sub_8", "mike") }))
    expect(allRows(db)[1]).toMatchObject({ id: "in_8", code: "mike", promotion_code: null })
  })

  it("earns nothing, for anyone, while the partner who brought the subscription is disabled", async () => {
    await paidInvoice("club", first(of("sub_1", "mike")))
    db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE email = 'sarah@example.com'").run()
    const second = renewal(2, of("sub_1", "mike"))
    expect((await paidInvoice("club", second)).body.outcome).toBe("inactive_partner")
    // The first invoice of another of theirs, sent again meanwhile, doesn't lose them that subscription.
    stripe[expanded("in_7")] = stripe[expanded("in_1")]
    const free = first({ id: "in_7", amount_paid: 0, ...of("sub_7", "mike") })
    db.raw.prepare("UPDATE partners SET status = 'active'").run()
    await paidInvoice("club", free)
    db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE email = 'sarah@example.com'").run()
    await paidInvoice("club", free)
    expect(allRows(db, "promotion_credits")).toHaveLength(2)
    db.raw.prepare("UPDATE partners SET status = 'active'").run()
    expect((await paidInvoice("club", second)).body.outcome).toBe("recorded")
    await paidInvoice("club", renewal(3, of("sub_1", "mike")))
    expect(allRows(db).map((r) => [r.id, r.code])).toEqual([
      ["in_1", "sarah"],
      ["in_2", "sarah"],
      ["in_3", "sarah"],
    ])
  })

  it("keeps a disabled partner's subscription when its promotion code now names another code of theirs", async () => {
    stripe[expanded("in_1")] = { discounts: [{ promotion_code: promo("PODCAST", "sarah") }] }
    const free = first({ amount_paid: 0, ...of("sub_1", "mike") })
    await paidInvoice("club", free)
    const sarah = db.raw.prepare("SELECT partner_id AS id FROM codes WHERE code = 'sarah'").get() as { id: number }
    db.raw.prepare("UPDATE codes SET disabled_at = 'x' WHERE code = 'sarah'").run()
    db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah2', ?, 'x')").run(sarah.id)
    db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE id = ?").run(sarah.id)
    stripe[expanded("in_1")] = { discounts: [{ promotion_code: promo("PODCAST", "sarah2") }] }
    await paidInvoice("club", free)
    expect(allRows(db, "promotion_credits")).toMatchObject([{ subscription: "sub_1", code: "sarah2" }])
    // Another partner's code is still another partner's.
    stripe[expanded("in_1")] = { discounts: [{ promotion_code: promo("PODCAST", "mike") }] }
    await paidInvoice("club", free)
    expect(allRows(db, "promotion_credits")).toMatchObject([{ subscription: "sub_1", code: "mike" }])
  })

  it("doesn't keep a credit by text that spells another retired code of the same partner", async () => {
    const sarah = db.raw.prepare("SELECT partner_id AS id FROM codes WHERE code = 'sarah'").get() as { id: number }
    db.raw
      .prepare("INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES ('summer', ?, 'x', 'x')")
      .run(sarah.id)
    stripe[expanded("in_1")] = { discounts: [{ promotion_code: promo("SUMMER", "sarah") }] }
    const free = first({ amount_paid: 0, ...of("sub_1", "mike") })
    await paidInvoice("club", free)
    expect(allRows(db, "promotion_credits")).toMatchObject([{ code: "sarah", promotion_code: "SUMMER" }])
    // The metadata was the mistake. Without it, SUMMER only spells a code sarah no longer uses.
    stripe[expanded("in_1")] = { discounts: [{ promotion_code: promo("SUMMER") }] }
    await paidInvoice("club", free)
    expect(allRows(db, "promotion_credits")).toEqual([])
  })

  it("credits no invoice that belongs to no subscription, whatever its promotion code", async () => {
    const oneOff = invoice("in_1", null, { discounts: ["di_1"], parent: null, billing_reason: "subscription_create" })
    expect((await paidInvoice("club", oneOff)).body.outcome).toBe("no code")
    const free = { ...oneOff, amount_paid: 0 }
    expect((await paidInvoice("club", free)).body.outcome).toBe("ignored")
    expect(asked()).toEqual([])
    expect(allRows(db)).toEqual([])
  })

  it("leaves the company's own promotion to the link", async () => {
    stripe[expanded("in_1")] = { discounts: [{ promotion_code: promo("WELCOME10") }, { promotion_code: null }] }
    await paidInvoice("club", first({ parent: { subscription_details: { metadata: { referral_code: "mike" } } } }))
    expect(allRows(db)).toMatchObject([{ code: "mike", promotion_code: null }])
    stripe[expanded("in_5")] = stripe[expanded("in_1")]
    expect((await paidInvoice("club", first({ id: "in_5" }))).body.outcome).toBe("no code")
  })

  it("reads one discount object, as older API versions send it", async () => {
    await paidInvoice("club", first({ discounts: undefined, discount: { id: "di_1", promotion_code: "promo_1" } }))
    expect(allRows(db)).toMatchObject([{ code: "sarah", promotion_code: "SARAH" }])
    expect(asked()).toEqual(["promotion_codes/promo_1"])
  })

  it("is retried while the invoice can't be read", async () => {
    delete stripe[expanded("in_1")]
    expect((await paidInvoice("club", first())).status).toBe(500)
    expect(vi.mocked(console.error).mock.calls.at(-1)!.join(" ")).toContain(
      "invoice in_1's promotion code can't be read",
    )
    stripe[expanded("in_1")] = { discounts: "?" }
    expect((await paidInvoice("club", first())).body.outcome).toBe("no code")
    expect(allRows(db)).toEqual([])
  })

  it("is not looked at, or carried, without promotionCodes", async () => {
    await paidInvoice("club", first())
    configure(acme({ club: CLUB }))
    expect((await paidInvoice("club", renewal(2))).body.outcome).toBe("no code")
    expect((await paidInvoice("club", first({ id: "in_7" }))).body.outcome).toBe("no code")
    expect(asked()).toEqual([expanded("in_1")])
  })
})

describe("promotion codes on a Stripe account that products share", () => {
  const expanded = (id: string) => `invoices/${id}?expand[]=discounts.promotion_code`
  const opening = { billing_reason: "subscription_create", discounts: ["di_1"] }
  const stamped = (sub: string, product?: string) => ({
    parent: { subscription_details: { subscription: sub, metadata: product ? { referral_product: product } : {} } },
  })
  beforeEach(() => {
    configure(
      acme({
        club: { ...SHARED_CLUB, promotionCodes: true },
        gym: GYM,
        widget: { ...SHARED_WIDGET, promotionCodes: true },
        gadget: GADGET,
      }),
    )
    stripe[expanded("in_1")] = { discounts: [{ promotion_code: promo("SARAH") }] }
  })

  it("credits a sale that names the product and has a promotion code but no link", async () => {
    const inv = invoice("in_1", null, { ...opening, ...stamped("sub_1", "club") })
    expect((await paidInvoice("club", inv)).body.outcome).toBe("recorded")
    const s = session("widget", { client_reference_id: null, discounts: discounted("promo_1") })
    expect((await completed("widget", s)).body.outcome).toBe("recorded")
    expect(allRows(db).map((r) => [r.product, r.code, r.promotion_code])).toEqual([
      ["club", "sarah", "SARAH"],
      ["widget", "sarah", "SARAH"],
    ])
  })

  it("lists a discounted sale that names no product as not recorded only if a link's code named it", async () => {
    stripe["subscriptions/sub_1"] = { metadata: {} }
    stripe["subscriptions/sub_2"] = { metadata: {} }
    stripe["checkout/sessions/cs_1"] = { metadata: {} }
    // Only a discount: it may be the company's own coupon, and nobody's sale.
    expect((await paidInvoice("club", invoice("in_1", null, { ...opening, ...stamped("sub_1") }))).body.outcome).toBe(
      "other product",
    )
    const s = session(null, { client_reference_id: null, discounts: discounted("promo_1") })
    expect((await completed("widget", s)).body.outcome).toBe("other product")
    expect(warnings()).toHaveLength(2)
    expect(allRows(db, "unrecorded")).toEqual([])
    // A link's code as well: a partner is owed it once the product is named.
    const linked = invoice("in_2", null, {
      ...opening,
      parent: { subscription_details: { subscription: "sub_2", metadata: { referral_code: "mike" } } },
    })
    expect((await paidInvoice("club", linked)).body.outcome).toBe("other product")
    expect(allRows(db, "unrecorded")).toMatchObject([{ sale: "in_2", product: "club" }])
    // A free first invoice would record nothing however it was fixed.
    expect((await paidInvoice("club", { ...linked, id: "in_3", amount_paid: 0 })).body.outcome).toBe("other product")
    expect(allRows(db, "unrecorded")).toHaveLength(1)
  })

  it("reads and keeps nothing for another product's sale", async () => {
    delete env.STRIPE_KEY_CLUB
    delete env.STRIPE_KEY_WIDGET
    const inv = invoice("in_1", null, { ...opening, ...stamped("sub_1", "gym") })
    expect((await paidInvoice("club", inv)).body).toEqual({ received: true, outcome: "other product" })
    const free = { ...inv, amount_paid: 0 }
    expect((await paidInvoice("club", free)).body).toEqual({ received: true, outcome: "other product" })
    const s = session("gadget", { client_reference_id: null, discounts: discounted("promo_1") })
    expect((await completed("widget", s)).body).toEqual({ received: true, outcome: "other product" })
    expect(asked()).toEqual([])
    expect(allRows(db, "promotion_credits")).toEqual([])
    expect(warnings()).toEqual([])
  })

  it("stays quiet about a sale with nothing to credit it by", async () => {
    const inv = invoice("in_1", null, { discounts: [], ...stamped("sub_1") })
    expect((await paidInvoice("club", inv)).body.outcome).toBe("no code")
    expect((await completed("widget", session(null, { client_reference_id: null }))).body.outcome).toBe("no code")
    expect(asked()).toEqual([])
    expect(warnings()).toEqual([])
  })
})

// Invoices since Stripe's 2025-03-31 API version don't name their payment.
it("asks Stripe which payment paid a renewal, but not for the code again", async () => {
  vi.mocked(fetch).mockImplementation(async (url) =>
    String(url).includes("invoice_payments")
      ? Response.json({
          data: [
            { id: "inpay", amount_paid: 2000, payment: { payment_intent: `pi_${String(url).match(/in_\d/)![0]}` } },
          ],
        })
      : Response.json({ discounts: [{ promotion_code: { code: "SARAH", metadata: {} } }] }),
  )
  const parent = { subscription_details: { subscription: "sub_1", metadata: {} } }
  const bare = (id: string, more: object) => invoice(id, null, { parent, payment_intent: undefined, ...more })
  await paidInvoice("club", bare("in_1", { billing_reason: "subscription_create", discounts: ["di_1"] }))
  vi.mocked(fetch).mockClear()
  const renewal = await paidInvoice("club", bare("in_2", { billing_reason: "subscription_cycle", discounts: [] }))
  expect(renewal.body.outcome).toBe("recorded")
  const asked = vi.mocked(fetch).mock.calls.map(([url]) => String(url))
  expect(asked).toHaveLength(1)
  expect(asked[0]).toContain("invoice_payments")
})
