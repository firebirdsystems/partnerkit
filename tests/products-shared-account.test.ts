import { beforeEach, describe, expect, it } from "vitest"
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
  stripeHas,
  useSharedAccount,
  warnings,
} from "./helpers/products-program"
import { deliver, event } from "./helpers/stripe"
import { DAY, T0 } from "./helpers/stripe-clock"

useSharedAccount()

describe("two subscription products on one Stripe account", () => {
  it("records an invoice once, under the product it names", async () => {
    const inv = invoice("in_1", "gym")
    expect((await paidInvoice("club", inv)).body).toEqual({ received: true, outcome: "other product" })
    expect((await paidInvoice("gym", inv)).body).toEqual({ received: true, outcome: "recorded" })
    expect(allRows(db)).toMatchObject([{ id: "in_1", product: "gym", rate_bps: 2500, earned_cents: 500 }])
    expect(warnings()).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
  })

  it("records it once whichever endpoint hears first", async () => {
    const inv = invoice("in_1", "club")
    expect((await paidInvoice("club", inv)).body.outcome).toBe("recorded")
    expect((await paidInvoice("gym", inv)).body.outcome).toBe("other product")
    expect(allRows(db)).toMatchObject([{ product: "club", rate_bps: 1500 }])
  })

  it("reads a padded, mixed-case name from the pre-2025-03-31 metadata location", async () => {
    const legacy = invoice("in_1", null, {
      parent: undefined,
      subscription_details: { metadata: { referral_code: "sarah", referral_product: " Gym " } },
    })
    expect((await paidInvoice("club", legacy)).body.outcome).toBe("other product")
    expect((await paidInvoice("gym", legacy)).body.outcome).toBe("recorded")
  })

  it("warns about an invoice that names no product, without recording it", async () => {
    const unnamed = [
      ["in_1", { referral_code: "sarah" }],
      ["in_2", { referral_code: "sarah", referral_product: " " }],
      ["in_3", { referral_code: "sarah", referral_product: 7 }],
    ] as const
    for (const [id, metadata] of unnamed) {
      expect(
        (await paidInvoice("gym", invoice(id, null, { parent: { subscription_details: { metadata } } }))).body.outcome,
        id,
      ).toBe("other product")
    }
    expect(allRows(db)).toHaveLength(0)
    expect(warnings()).toEqual(
      unnamed.map(([id]) => `[stripe:gym] invoice ${id} was not recorded: it has no metadata.referral_product`),
    )
    // Kept for the admin's "Not recorded" page and the weekly summary.
    expect(allRows(db, "unrecorded")).toMatchObject(
      unnamed.map(([id]) => ({
        product: "gym",
        sale: id,
        reason: "it has no metadata.referral_product",
        code: null,
      })),
    )
  })

  it("doesn't record an invoice whose product isn't a subscription on the account", async () => {
    configure(acme({ club: SHARED_CLUB, gym: GYM, widget: SHARED_WIDGET, gadget: GADGET, alone: CLUB }))
    for (const name of ["nope", "widget", "alone", "__proto__", "x".repeat(60)]) {
      expect((await paidInvoice("gym", invoice(`in_${name.length}`, name))).body.outcome, name).toBe("other product")
    }
    expect(allRows(db)).toHaveLength(0)
    const tail = 'which is not a subscription product on Stripe account "main"'
    expect(warnings()).toEqual([
      `[stripe:gym] invoice in_4 was not recorded: it is for product "nope", ${tail}`,
      `[stripe:gym] invoice in_6 was not recorded: it is for product "widget", ${tail}`,
      `[stripe:gym] invoice in_5 was not recorded: it is for product "alone", ${tail}`,
      `[stripe:gym] invoice in_9 was not recorded: it is for product "__proto__", ${tail}`,
      `[stripe:gym] invoice in_60 was not recorded: it is for product "${"x".repeat(40)}", ${tail}`,
    ])
  })

  it("skips the product check for an invoice with no code", async () => {
    const uncoded = invoice("in_1", null, {
      parent: { subscription_details: { metadata: { referral_product: "nope" } } },
    })
    expect((await paidInvoice("gym", uncoded)).body.outcome).toBe("no code")
    expect(warnings()).toEqual([])
  })

  it("records a resent invoice once the config has the product it names", async () => {
    const inv = invoice("in_1", "pool")
    expect((await paidInvoice("gym", inv)).body.outcome).toBe("other product")
    expect(allRows(db, "events")).toHaveLength(0)
    configure(acme({ club: SHARED_CLUB, gym: GYM, pool: GYM }))
    env.STRIPE_WEBHOOK_SECRET_POOL = "whsec_pool"
    expect((await paidInvoice("pool", inv)).body.outcome).toBe("recorded")
  })

  it("warns when the named product's endpoint has no webhook secret", async () => {
    delete env.STRIPE_WEBHOOK_SECRET_CLUB
    expect((await paidInvoice("gym", invoice("in_1", "club"))).body.outcome).toBe("other product")
    expect(warnings()).toEqual([
      '[stripe:gym] invoice in_1 was not recorded: it is for product "club", whose endpoint has no STRIPE_WEBHOOK_SECRET_CLUB',
    ])
  })

  it("applies a refund from either endpoint", async () => {
    await paidInvoice("gym", invoice("in_1", "gym"))
    const refund = event(
      "charge.refunded",
      { id: "ch_1", payment_intent: "pi_in_1", amount: 2000, amount_refunded: 2000 },
      T0 + DAY,
    )
    expect((await deliver(env, "club", refund, "whsec_club")).body.outcome).toBe("charge updated")
    expect((await deliver(env, "gym", refund, "whsec_gym")).body.outcome).toBe("charge updated")
    expect(allRows(db)).toMatchObject([{ id: "in_1", state: "reversed" }])
  })
})

describe("two one-time products on one Stripe account", () => {
  it("records a session once, under the product it names", async () => {
    expect((await completed("widget", session("gadget"))).body).toEqual({ received: true, outcome: "other product" })
    expect((await completed("gadget", session("gadget"))).body).toEqual({ received: true, outcome: "recorded" })
    expect(allRows(db)).toMatchObject([{ id: "pi_1", product: "gadget", plan: "Gadget" }])
    expect(fetch).not.toHaveBeenCalled()
    expect(warnings()).toEqual([])
  })

  it("warns about a session that names no product, without recording it", async () => {
    stripeHas({})
    expect((await completed("gadget", session(null))).body.outcome).toBe("other product")
    expect((await completed("gadget", session(null, { metadata: null }))).body.outcome).toBe("other product")
    expect(allRows(db)).toHaveLength(0)
    expect(warnings()).toEqual([
      "[stripe:gadget] checkout session cs_1 was not recorded: it has no metadata.referral_product",
      "[stripe:gadget] checkout session cs_1 was not recorded: it has no metadata.referral_product",
    ])
  })

  it("doesn't record a session whose product isn't a one-time product on the account", async () => {
    stripeHas({ referral_product: "club" })
    expect((await completed("gadget", session("club"))).body.outcome).toBe("other product")
    expect((await completed("gadget", session("nope", { id: undefined }))).body.outcome).toBe("other product")
    expect(allRows(db)).toHaveLength(0)
    expect(warnings()).toEqual([
      '[stripe:gadget] checkout session cs_1 was not recorded: it is for product "club", which is not a one_time product on Stripe account "main"',
      '[stripe:gadget] checkout session (no id) was not recorded: it is for product "nope", which is not a one_time product on Stripe account "main"',
    ])
  })

  describe("where the referral code is read from", () => {
    beforeEach(() => void addPartner(db, "dana1", "dana@example.com"))

    const sold = async (id: string, over: Record<string, unknown>) => [
      (await completed("gadget", session("gadget", { id: `cs_${id}`, payment_intent: `pi_${id}`, ...over }))).body
        .outcome,
      db.raw.prepare("SELECT code FROM commissions WHERE id = ?").get(`pi_${id}`),
    ]

    it("takes metadata.referral_code when client_reference_id is the site's own id", async () => {
      expect(
        await sold("a", {
          client_reference_id: "order_812",
          metadata: { referral_product: "gadget", referral_code: "DANA1" },
        }),
      ).toEqual(["recorded", { code: "dana1" }])
    })

    it("prefers metadata.referral_code when both name a partner", async () => {
      expect(
        await sold("b", {
          client_reference_id: "sarah",
          metadata: { referral_product: "gadget", referral_code: "dana1" },
        }),
      ).toEqual(["recorded", { code: "dana1" }])
    })

    it("falls back to client_reference_id when the metadata value can't be a code", async () => {
      expect(
        await sold("c", {
          client_reference_id: "sarah",
          metadata: { referral_product: "gadget", referral_code: "no good" },
        }),
      ).toEqual(["recorded", { code: "sarah" }])
    })

    it('answers "no code" when neither is set', async () => {
      const neither = session("gadget", {
        id: "cs_d",
        payment_intent: "pi_d",
        client_reference_id: null,
        metadata: null,
      })
      expect((await completed("gadget", neither)).body.outcome).toBe("no code")
    })
  })

  describe('a product with codeIn: "metadata"', () => {
    beforeEach(() => {
      configure(acme({ club: SHARED_CLUB, gym: GYM, widget: SHARED_WIDGET, gadget: { ...GADGET, codeIn: "metadata" } }))
    })

    it("ignores client_reference_id, even when it is a partner's code", async () => {
      expect((await completed("gadget", session("gadget", { client_reference_id: "sarah" }))).body.outcome).toBe(
        "no code",
      )
      expect(allRows(db)).toEqual([])
      expect(warnings()).toEqual([])
    })

    it("takes the code from metadata.referral_code", async () => {
      const stamped = session("gadget", {
        client_reference_id: "sarah",
        metadata: { referral_product: "gadget", referral_code: "sarah" },
      })
      expect((await completed("gadget", stamped)).body.outcome).toBe("recorded")
    })

    it("leaves the program's other products reading client_reference_id", async () => {
      expect((await completed("widget", session("widget", { id: "cs_2", payment_intent: "pi_2" }))).body.outcome).toBe(
        "recorded",
      )
    })
  })

  it('rejects codeIn: "metadata" on a subscription product', () => {
    // A subscription's code is never in client_reference_id, so the setting has no meaning there.
    expect(() => configure(acme({ club: { ...SHARED_CLUB, codeIn: "metadata" }, gadget: GADGET }))).toThrow(
      'products.club.codeIn can only be "metadata", and only on a one_time product',
    )
  })

  it("skips the product check for a session with no code or no payment", async () => {
    expect((await completed("gadget", session("nope", { client_reference_id: null }))).body.outcome).toBe("no code")
    expect((await completed("gadget", session("nope", { payment_status: "unpaid" }))).body.outcome).toBe("ignored")
    expect(warnings()).toEqual([])
  })
})

describe("two Stripe accounts, each shared by two products", () => {
  const there = { ...CLUB, stripeAccount: "second" }

  beforeEach(() => {
    configure(acme({ club: SHARED_CLUB, gym: GYM, pool: there, spa: there }))
    env.STRIPE_WEBHOOK_SECRET_POOL = "whsec_pool"
  })

  it("doesn't record a sale stamped for a product on the other account", async () => {
    // As a site config copied from the other account's product would stamp it.
    for (const product of ["club", "gym"])
      expect((await paidInvoice(product, invoice("in_1", "pool"))).body.outcome).toBe("other product")
    expect(warnings()).toEqual(
      ["club", "gym"].map(
        (p) =>
          `[stripe:${p}] invoice in_1 was not recorded: it is for product "pool", which is not a subscription product on Stripe account "main"`,
      ),
    )
  })

  it("records a sale stamped for a product on its own account, without a warning", async () => {
    expect((await paidInvoice("pool", invoice("in_2", "pool"))).body.outcome).toBe("recorded")
    expect(warnings()).toEqual([])
  })
})
