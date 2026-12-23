import { beforeEach, describe, expect, it, vi } from "vitest"
import { allRows } from "./helpers/ledger"
import {
  completed,
  db,
  env,
  invoice,
  paidInvoice,
  session,
  stripeHas,
  useSharedAccount,
  warnings,
} from "./helpers/products-program"

useSharedAccount()

// A resent event is the copy Stripe made at the time, so a stamp added to the
// subscription or session afterwards is only in Stripe.
describe("a sale whose event names no product", () => {
  const sub = (id: string, over: Record<string, unknown> = {}) =>
    invoice(id, null, {
      parent: { subscription_details: { subscription: "sub/1", metadata: { referral_code: "sarah" } } },
      ...over,
    })
  /** The same invoice with the event itself naming `product`. */
  const stamped = (id: string, product: string) =>
    sub(id, {
      parent: {
        subscription_details: {
          subscription: "sub_1",
          metadata: { referral_code: "sarah", referral_product: product },
        },
      },
    })

  it("goes to the product its subscription names in Stripe now", async () => {
    stripeHas({ referral_product: "Gym" })
    expect((await paidInvoice("club", sub("in_1"))).body.outcome).toBe("other product")
    expect((await paidInvoice("gym", sub("in_1"))).body.outcome).toBe("recorded")
    expect(allRows(db)).toMatchObject([{ id: "in_1", product: "gym" }])
    expect(warnings()).toEqual([])
  })

  it("reads the subscription with each endpoint's own API key", async () => {
    const f = stripeHas({ referral_product: "Gym" })
    await paidInvoice("club", sub("in_1"))
    await paidInvoice("gym", sub("in_1"))
    expect(
      f.mock.calls.map(([url, init]) => [url, ((init as RequestInit).headers as Record<string, string>).Authorization]),
    ).toEqual([
      ["https://api.stripe.com/v1/subscriptions/sub%2F1", "Bearer rk_club"],
      ["https://api.stripe.com/v1/subscriptions/sub%2F1", "Bearer rk_gym"],
    ])
    expect((f.mock.calls[0]![1] as RequestInit).signal).toBeInstanceOf(AbortSignal)
  })

  it("finds the subscription id where pre-2025-03-31 API versions put it", async () => {
    const f = stripeHas({ referral_product: "gym" })
    const legacy = { parent: undefined, subscription_details: { metadata: { referral_code: "sarah" } } }
    expect((await paidInvoice("gym", invoice("in_1", null, { ...legacy, subscription: "sub_old" }))).body.outcome).toBe(
      "recorded",
    )
    expect(
      (await paidInvoice("gym", invoice("in_2", null, { ...legacy, subscription: { id: "sub_exp" } }))).body.outcome,
    ).toBe("recorded")
    expect(f.mock.calls.map((c) => c[0])).toEqual([
      "https://api.stripe.com/v1/subscriptions/sub_old",
      "https://api.stripe.com/v1/subscriptions/sub_exp",
    ])
  })

  it("goes to the product its checkout session names in Stripe now", async () => {
    const f = stripeHas({ referral_product: "gadget" })
    expect((await completed("widget", session(null, { id: "cs/1" }))).body.outcome).toBe("other product")
    expect((await completed("gadget", session(null, { id: "cs/1" }))).body.outcome).toBe("recorded")
    expect(allRows(db)).toMatchObject([{ product: "gadget" }])
    expect(f.mock.calls[1]![0]).toBe("https://api.stripe.com/v1/checkout/sessions/cs%2F1")
    expect(((f.mock.calls[1]![1] as RequestInit).headers as Record<string, string>).Authorization).toBe(
      "Bearer rk_gadget",
    )
  })

  it("is left with a warning when Stripe has no name either", async () => {
    for (const [i, metadata] of [{}, null, { referral_product: " " }].entries()) {
      stripeHas(metadata)
      expect((await paidInvoice("gym", sub(`in_${i}`))).body.outcome).toBe("other product")
    }
    expect(allRows(db)).toHaveLength(0)
    expect(warnings()).toEqual(
      [0, 1, 2].map((i) => `[stripe:gym] invoice in_${i} was not recorded: it has no metadata.referral_product`),
    )
  })

  it("is recorded on a resend after the name is set in Stripe", async () => {
    stripeHas({})
    expect((await paidInvoice("gym", sub("in_1"))).body.outcome).toBe("other product")
    expect(allRows(db, "events")).toHaveLength(0)
    stripeHas({ referral_product: "gym" })
    expect((await paidInvoice("gym", sub("in_1"))).body.outcome).toBe("recorded")
  })

  it("is recorded on a resend after a wrong name is corrected in Stripe", async () => {
    const wrong = stamped("in_1", "gyms")
    stripeHas({ referral_product: "gyms" })
    expect((await paidInvoice("gym", wrong)).body.outcome).toBe("other product")
    expect(warnings()).toEqual([
      '[stripe:gym] invoice in_1 was not recorded: it is for product "gyms", which is not a subscription product on Stripe account "main"',
    ])
    const f = stripeHas({ referral_product: "gym" })
    expect((await paidInvoice("gym", wrong)).body.outcome).toBe("recorded")
    expect(f).toHaveBeenCalledTimes(1)
    expect(warnings()).toHaveLength(1)
  })

  it("is left without a warning when the corrected name is another product's", async () => {
    stripeHas({ referral_product: "club" })
    expect((await paidInvoice("gym", stamped("in_2", "gyms"))).body.outcome).toBe("other product")
    expect(warnings()).toEqual([])
  })

  it("500s for a retry when Stripe refuses the lookup", async () => {
    stripeHas({}, 503)
    expect((await paidInvoice("gym", sub("in_1"))).status).toBe(500)
    expect(vi.mocked(console.error).mock.calls.map((c) => c[1])).toEqual([
      "Stripe returned 503 for subscriptions/sub%2F1",
    ])
    expect(allRows(db)).toHaveLength(0)
    expect(allRows(db, "events")).toHaveLength(0)
  })

  it("500s for a retry when the API key isn't set", async () => {
    stripeHas({}, 503)
    delete env.STRIPE_KEY_GYM
    expect((await paidInvoice("gym", sub("in_1"))).status).toBe(500)
    expect(vi.mocked(console.error).mock.calls.map((c) => c[1])).toEqual([
      "STRIPE_KEY_GYM is not set, so subscriptions/sub%2F1 can't be read to find the sale's product",
    ])
    expect(allRows(db)).toHaveLength(0)
    expect(allRows(db, "events")).toHaveLength(0)
  })

  describe("asks Stripe nothing", () => {
    let f: ReturnType<typeof stripeHas>
    beforeEach(() => {
      f = stripeHas({ referral_product: "club" })
    })

    it("when the event names another product on the account", async () => {
      expect((await paidInvoice("club", stamped("in_0", "gym"))).body.outcome).toBe("other product")
      expect(f).not.toHaveBeenCalled()
    })

    it("when the event names this product", async () => {
      expect((await paidInvoice("gym", stamped("in_1", "gym"))).body.outcome).toBe("recorded")
      expect(f).not.toHaveBeenCalled()
    })

    it("when there is no subscription or session id to ask by", async () => {
      expect((await paidInvoice("gym", invoice("in_2", null))).body.outcome).toBe("other product")
      expect((await completed("gadget", session(null, { id: undefined }))).body.outcome).toBe("other product")
      expect(f).not.toHaveBeenCalled()
    })

    it("when the sale has no code", async () => {
      const uncoded = sub("in_3", { parent: { subscription_details: { subscription: "sub_1", metadata: {} } } })
      expect((await paidInvoice("gym", uncoded)).body.outcome).toBe("no code")
      expect(f).not.toHaveBeenCalled()
    })
  })
})
