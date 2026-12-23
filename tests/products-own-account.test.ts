import { beforeEach, describe, expect, it } from "vitest"
import { configure } from "../src/config"
import { allRows } from "./helpers/ledger"
import {
  acme,
  CLUB,
  completed,
  db,
  env,
  GYM,
  invoice,
  paidInvoice,
  session,
  SHARED_CLUB,
  stripeHas,
  useSharedAccount,
  warnings,
  WIDGET,
} from "./helpers/products-program"

useSharedAccount()

// club and widget name no Stripe account; gym and pool share "main".
describe("a product alone on its Stripe account", () => {
  beforeEach(() => void configure(acme({ club: CLUB, gym: GYM, pool: GYM, widget: WIDGET })))

  it("records every sale its endpoint is sent, named or not", async () => {
    const names = [null, "club", "widget", "nope", " "]
    for (const [i, name] of names.entries()) {
      expect((await paidInvoice("club", invoice(`in_${i}`, name))).body.outcome, String(name)).toBe("recorded")
      expect((await completed("widget", session(name, { payment_intent: `pi_${i}` }))).body.outcome, String(name)).toBe(
        "recorded",
      )
    }
    expect(
      allRows(db)
        .map((r) => r.product)
        .sort(),
    ).toEqual([...names.map(() => "club"), ...names.map(() => "widget")])
    expect(warnings()).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
  })

  it("still leaves a removed product's sales when it alone names the account", async () => {
    // gym is out of the config, but its subscriptions still renew stamped "gym".
    configure(acme({ club: SHARED_CLUB, widget: WIDGET }))
    expect((await paidInvoice("club", invoice("in_1", "gym"))).body.outcome).toBe("other product")
    expect((await paidInvoice("club", invoice("in_2", "club"))).body.outcome).toBe("recorded")
    expect(allRows(db)).toMatchObject([{ id: "in_2", product: "club" }])
    expect(warnings()).toEqual([
      '[stripe:club] invoice in_1 was not recorded: it is for product "gym", which is not a subscription product on Stripe account "main"',
    ])
  })

  it("records a sale named for another product that has its own account", async () => {
    // With each product on its own Stripe account, a stamp copied from the other's site is harmless.
    configure(acme({ club: CLUB, lodge: CLUB, gym: GYM }))
    expect((await paidInvoice("club", invoice("in_1", "lodge"))).body.outcome).toBe("recorded")
    expect(allRows(db)).toMatchObject([{ id: "in_1", product: "club" }])
    expect(warnings()).toEqual([])
  })

  it("leaves a sale named for a same-kind product that shares an account", async () => {
    // club is probably on "main" too and missing its stripeAccount, so the warning says that.
    expect((await paidInvoice("club", invoice("in_1", "gym"))).body.outcome).toBe("other product")
    expect((await paidInvoice("gym", invoice("in_1", "gym"))).body.outcome).toBe("recorded")
    expect(allRows(db)).toMatchObject([{ id: "in_1", product: "gym", rate_bps: 2500 }])
    expect(warnings()).toEqual([
      '[stripe:club] invoice in_1 was not recorded: it is for product "gym", which has stripeAccount "main", but this product has no stripeAccount',
    ])
    expect(allRows(db, "events").map((e) => e.account)).toEqual(["gym"])
  })

  it("records a sale named for a sharing product of the other sale kind", async () => {
    expect((await completed("widget", session("gym"))).body.outcome).toBe("recorded")
    expect(fetch).not.toHaveBeenCalled()
  })

  describe("when the event names a same-kind product that shares an account", () => {
    const inv = invoice("in_1", "gym", {
      parent: {
        subscription_details: {
          subscription: "sub_1",
          metadata: { referral_code: "sarah", referral_product: "gym" },
        },
      },
    })

    it("asks Stripe for the current name before leaving the sale", async () => {
      const f = stripeHas({ referral_product: "club" })
      expect((await paidInvoice("club", inv)).body.outcome).toBe("recorded")
      expect(f.mock.calls.map((c) => c[0])).toEqual(["https://api.stripe.com/v1/subscriptions/sub_1"])
      expect(warnings()).toEqual([])
    })

    it("leaves the sale without asking when it has no API key", async () => {
      const f = stripeHas({ referral_product: "club" })
      delete env.STRIPE_KEY_CLUB
      expect((await paidInvoice("club", { ...inv, id: "in_2" })).body.outcome).toBe("other product")
      expect(f).not.toHaveBeenCalled()
    })
  })

  it("is not credited for a sale that arrives on a shared account's endpoint", async () => {
    expect((await paidInvoice("gym", invoice("in_1", "club"))).body.outcome).toBe("other product")
    expect(warnings()).toEqual([
      '[stripe:gym] invoice in_1 was not recorded: it is for product "club", which is not a subscription product on Stripe account "main"',
    ])
  })

  it("logs nothing when a sharing product leaves a sale to another sharing product", async () => {
    env.STRIPE_WEBHOOK_SECRET_POOL = "whsec_pool"
    expect((await paidInvoice("gym", invoice("in_2", "pool"))).body.outcome).toBe("other product")
    expect(warnings()).toEqual([])
  })
})
