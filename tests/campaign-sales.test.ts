import { beforeEach, describe, expect, it, vi } from "vitest"
import { configure } from "../src/config"
import { addPartner, allRows } from "./helpers/ledger"
import {
  acme,
  CLUB,
  completed,
  db,
  env,
  invoice,
  paidInvoice,
  session,
  useSharedAccount,
  WIDGET,
} from "./helpers/products-program"
import { deliver, event } from "./helpers/stripe"
import { T0 } from "./helpers/stripe-clock"

useSharedAccount()

const MONTH = 30 * 86400
let stripe: Record<string, unknown>
let sarah: number
const promo = (code: string, referral?: string) => ({
  id: "promo_x",
  code,
  active: true,
  metadata: referral === undefined ? {} : { referral_code: referral },
})
const discounted = (...promotionCodes: unknown[]) => promotionCodes.map((p) => ({ coupon: "co_1", promotion_code: p }))
const subscription = (link?: string) => ({
  parent: { subscription_details: { subscription: "sub_1", metadata: link ? { referral_code: link } : {} } },
})

beforeEach(() => {
  configure(acme({ club: { ...CLUB, promotionCodes: true }, widget: { ...WIDGET, promotionCodes: true } }))
  env.STRIPE_KEY_CLUB = "rk_club"
  env.STRIPE_KEY_WIDGET = "rk_widget"
  sarah = (db.raw.prepare("SELECT partner_id AS id FROM codes WHERE code = 'sarah'").get() as { id: number }).id
  db.raw
    .prepare("INSERT INTO codes (code, partner_id, created_at, campaign) VALUES ('sarah-spring', ?, 'x', 'Spring')")
    .run(sarah)
  addPartner(db, "mike", "mike@example.com", null)
  stripe = {}
  vi.mocked(fetch)
    .mockReset()
    .mockImplementation(async (url) => {
      const path = String(url).replace("https://api.stripe.com/v1/", "")
      return path in stripe ? Response.json(stripe[path]) : Response.json({ error: {} }, { status: 404 })
    })
})

describe("a sale by a campaign's link", () => {
  it("is the partner's, under the campaign's code, from a Payment Link", async () => {
    // A Payment Link can only carry the code as client_reference_id.
    const r = await completed("widget", session(null, { client_reference_id: "SARAH-SPRING" }))
    expect(r.body.outcome).toBe("recorded")
    expect(allRows(db)).toMatchObject([{ partner_id: sarah, code: "sarah-spring", promotion_code: null }])
  })

  it("is the partner's from a checkout that stamps the code in the metadata", async () => {
    await completed("widget", session(null, { client_reference_id: null, metadata: { referral_code: "sarah-spring" } }))
    expect(allRows(db)).toMatchObject([{ partner_id: sarah, code: "sarah-spring" }])
  })

  it("keeps a subscription's renewals with the campaign", async () => {
    const paid = (n: number) =>
      paidInvoice(
        "club",
        invoice(`in_${n}`, null, {
          customer: "cus_1",
          ...subscription("sarah-spring"),
          lines: { data: [{ amount: 2000, description: "Plan", period: { start: T0 + (n - 1) * MONTH } }] },
        }),
      )
    for (const n of [1, 2, 3]) expect((await paid(n)).body.outcome).toBe("recorded")
    expect(allRows(db).map((r) => [r.id, r.partner_id, r.code])).toEqual([
      ["in_1", sarah, "sarah-spring"],
      ["in_2", sarah, "sarah-spring"],
      ["in_3", sarah, "sarah-spring"],
    ])
  })

  it("still counts once the campaign is archived, or the partner's main code has changed", async () => {
    db.raw.prepare("UPDATE codes SET disabled_at = 'y' WHERE partner_id = ?").run(sarah)
    db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah2', ?, 'y')").run(sarah)
    expect((await completed("widget", session(null, { client_reference_id: "sarah-spring" }))).body.outcome).toBe(
      "recorded",
    )
    expect(allRows(db)).toMatchObject([{ partner_id: sarah, code: "sarah-spring" }])
  })

  it("stops with the partner when they are disabled", async () => {
    db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE id = ?").run(sarah)
    expect((await completed("widget", session(null, { client_reference_id: "sarah-spring" }))).body.outcome).toBe(
      "inactive_partner",
    )
    expect(allRows(db)).toEqual([])
  })

  it("credits nobody by a code that isn't spelled as it was made", async () => {
    // Nothing reads a campaign out of a code's spelling: sarah-sprng is not sarah's.
    expect((await completed("widget", session(null, { client_reference_id: "sarah-sprng" }))).body.outcome).toBe(
      "unknown_code",
    )
    expect(allRows(db)).toEqual([])
  })

  it("has its refund taken from the same campaign", async () => {
    await completed("widget", session(null, { client_reference_id: "sarah-spring" }))
    await deliver(
      env,
      "widget",
      event("charge.refunded", {
        id: "ch_1",
        object: "charge",
        payment_intent: "pi_1",
        amount: 5000,
        amount_refunded: 5000,
      }),
      "whsec_widget",
    )
    expect(allRows(db)).toMatchObject([{ code: "sarah-spring", state: "reversed", reversed_reason: "refund" }])
  })
})

describe("a promotion code and a campaign", () => {
  it("credits the campaign its metadata names, on a first one-time sale", async () => {
    stripe["promotion_codes/promo_1"] = promo("SPRING20", "Sarah-Spring")
    const r = await completed(
      "widget",
      session(null, { client_reference_id: "mike", discounts: discounted("promo_1") }),
    )
    expect(r.body.outcome).toBe("recorded")
    expect(allRows(db)).toMatchObject([{ partner_id: sarah, code: "sarah-spring", promotion_code: "SPRING20" }])
  })

  it("credits the campaign its metadata names, on a subscription's first invoice and after", async () => {
    stripe["invoices/in_1?expand[]=discounts.promotion_code"] = {
      id: "in_1",
      discounts: [{ id: "di_1", promotion_code: promo("SPRING20", "sarah-spring") }],
    }
    const first = invoice("in_1", null, {
      customer: "cus_1",
      billing_reason: "subscription_create",
      discounts: ["di_1"],
      ...subscription("mike"),
    })
    expect((await paidInvoice("club", first)).body.outcome).toBe("recorded")
    const renewal = invoice("in_2", null, {
      customer: "cus_1",
      billing_reason: "subscription_cycle",
      discounts: [],
      lines: { data: [{ amount: 2000, description: "Plan", period: { start: T0 + MONTH } }] },
      ...subscription("mike"),
    })
    await paidInvoice("club", renewal)
    expect(allRows(db).map((r) => [r.id, r.partner_id, r.code, r.promotion_code])).toEqual([
      ["in_1", sarah, "sarah-spring", "SPRING20"],
      ["in_2", sarah, "sarah-spring", "SPRING20"],
    ])
  })

  it("credits an archived campaign its metadata names", async () => {
    db.raw.prepare("UPDATE codes SET disabled_at = 'y' WHERE code = 'sarah-spring'").run()
    stripe["promotion_codes/promo_1"] = promo("SPRING20", "sarah-spring")
    await completed("widget", session(null, { client_reference_id: null, discounts: discounted("promo_1") }))
    expect(allRows(db)).toMatchObject([{ code: "sarah-spring", promotion_code: "SPRING20" }])
  })

  it("credits nobody by a promotion code only spelled like a campaign's code", async () => {
    // The company's own SARAH-SPRING promotion mustn't pay a partner by coincidence.
    stripe["promotion_codes/promo_1"] = promo("SARAH-SPRING")
    const alone = session(null, { client_reference_id: null, discounts: discounted("promo_1") })
    expect((await completed("widget", alone)).body.outcome).toBe("no code")
    const linked = session(null, {
      payment_intent: "pi_2",
      client_reference_id: "mike",
      discounts: discounted("promo_1"),
    })
    await completed("widget", linked)
    expect(allRows(db)).toMatchObject([{ code: "mike", promotion_code: null }])
  })

  it("credits nobody by a subscription's promotion code only spelled like a campaign's code", async () => {
    stripe["invoices/in_1?expand[]=discounts.promotion_code"] = {
      id: "in_1",
      discounts: [{ id: "di_1", promotion_code: promo("sarah-spring") }],
    }
    const first = invoice("in_1", null, {
      customer: "cus_1",
      billing_reason: "subscription_create",
      discounts: ["di_1"],
      ...subscription(),
    })
    expect((await paidInvoice("club", first)).body.outcome).not.toBe("recorded")
    expect(allRows(db)).toEqual([])
  })

  describe("that names the partner and no campaign", () => {
    const bought = (link: string | null) =>
      completed("widget", session(null, { client_reference_id: link, discounts: discounted("promo_1") }))

    it("leaves the sale with the campaign whose link was followed", async () => {
      stripe["promotion_codes/promo_1"] = promo("SARAH")
      await bought("sarah-spring")
      expect(allRows(db)).toMatchObject([{ partner_id: sarah, code: "sarah-spring", promotion_code: "SARAH" }])
    })

    it("does so when its metadata names the partner, too", async () => {
      stripe["promotion_codes/promo_1"] = promo("PODCAST", "sarah")
      await bought("sarah-spring")
      expect(allRows(db)).toMatchObject([{ code: "sarah-spring", promotion_code: "PODCAST" }])
    })

    it("still counts ahead of another partner's campaign, their plain link, or no link", async () => {
      const mike = (db.raw.prepare("SELECT partner_id AS id FROM codes WHERE code = 'mike'").get() as { id: number }).id
      db.raw
        .prepare("INSERT INTO codes (code, partner_id, created_at, campaign) VALUES ('mike-spring', ?, 'x', 'Spring')")
        .run(mike)
      stripe["promotion_codes/promo_1"] = promo("SARAH")
      for (const link of ["mike-spring", "mike", "nobody", null]) {
        db.raw.exec("DELETE FROM commissions")
        await bought(link)
        expect(allRows(db), String(link)).toMatchObject([{ partner_id: sarah, code: "sarah", promotion_code: "SARAH" }])
      }
    })

    it("gives way to a campaign the promotion code does name", async () => {
      db.raw
        .prepare("INSERT INTO codes (code, partner_id, created_at, campaign) VALUES ('sarah-video', ?, 'x', 'Video')")
        .run(sarah)
      stripe["promotion_codes/promo_1"] = promo("VIDEO20", "sarah-video")
      await bought("sarah-spring")
      expect(allRows(db)).toMatchObject([{ code: "sarah-video", promotion_code: "VIDEO20" }])
    })

    it("keeps a subscription with the campaign, also when its first invoice is read again under a new main code", async () => {
      stripe["invoices/in_1?expand[]=discounts.promotion_code"] = {
        id: "in_1",
        discounts: [{ id: "di_1", promotion_code: promo("SARAH") }],
      }
      const free = invoice("in_1", null, {
        customer: "cus_1",
        amount_paid: 0,
        billing_reason: "subscription_create",
        discounts: ["di_1"],
        ...subscription("sarah-spring"),
      })
      const credits = () => db.raw.prepare("SELECT code, promotion_code FROM promotion_credits").all()
      await paidInvoice("club", free)
      expect(credits()).toEqual([{ code: "sarah-spring", promotion_code: "SARAH" }])
      db.raw.prepare("UPDATE codes SET disabled_at = 'y' WHERE code = 'sarah'").run()
      db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah2', ?, 'y')").run(sarah)
      await paidInvoice("club", free)
      expect(credits()).toEqual([{ code: "sarah-spring", promotion_code: "SARAH" }])
    })
  })
})
