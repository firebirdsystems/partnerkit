import { describe, expect, it } from "vitest"
import { checkoutReferral, formParams, paymentLinkWithReferral } from "../src/site"

describe("checkoutReferral", () => {
  // Stripe copies subscription metadata onto every invoice.
  it("puts a subscription's code in subscription_data.metadata", () => {
    expect(checkoutReferral({ sale: "subscription", code: "SARAH" })).toEqual({
      subscription_data: { metadata: { referral_code: "sarah" } },
    })
  })

  it("puts a one-time sale's code in the session's metadata", () => {
    expect(checkoutReferral({ sale: "one_time", code: "SARAH" })).toEqual({ metadata: { referral_code: "sarah" } })
  })

  // A codeIn: "metadata" product reads the code from metadata, so client_reference_id stays the site's.
  it("leaves client_reference_id as the site set it", () => {
    for (const mine of ["order_812", "", null, undefined]) {
      expect(checkoutReferral({ sale: "one_time", code: "sarah" }, { client_reference_id: mine })).toEqual({
        client_reference_id: mine,
        metadata: { referral_code: "sarah" },
      })
    }
  })

  it("adds referral_product for products that share a Stripe account", () => {
    expect(checkoutReferral({ sale: "subscription", code: "sarah", product: "club" })).toEqual({
      subscription_data: { metadata: { referral_code: "sarah", referral_product: "club" } },
    })
    expect(checkoutReferral({ sale: "one_time", code: "sarah", product: "widget" })).toEqual({
      metadata: { referral_code: "sarah", referral_product: "widget" },
    })
  })

  it("returns the parameters untouched without a valid code or a product", () => {
    const params = { mode: "subscription", subscription_data: { trial_period_days: 30 } }
    for (const code of [null, undefined, "", "a b c d"]) {
      expect(checkoutReferral({ sale: "subscription", code })).toEqual({})
      expect(checkoutReferral({ sale: "one_time", code })).toEqual({})
      expect(checkoutReferral({ sale: "subscription", code }, params)).toBe(params)
      expect(checkoutReferral({ sale: "one_time", code, product: "" }, params)).toBe(params)
    }
  })

  it("names the product without a code, for a sale a promotion code may credit", () => {
    const params = { mode: "subscription", subscription_data: { trial_period_days: 30, metadata: { plan: "team" } } }
    for (const code of [null, undefined, "", "a b c d"]) {
      expect(checkoutReferral({ sale: "subscription", code, product: "club" }, params)).toEqual({
        mode: "subscription",
        subscription_data: { trial_period_days: 30, metadata: { plan: "team", referral_product: "club" } },
      })
      expect(checkoutReferral({ sale: "one_time", code, product: "widget" })).toEqual({
        metadata: { referral_product: "widget" },
      })
    }
    expect(params.subscription_data.metadata).toEqual({ plan: "team" })
  })

  it("keeps a subscription checkout's trial and metadata", () => {
    const params = {
      mode: "subscription",
      subscription_data: { trial_period_days: 30, metadata: { plan: "team", referral_code: "stale" } },
      metadata: { cart: "c1" },
    }
    const before = structuredClone(params)
    expect(checkoutReferral({ sale: "subscription", code: "sarah", product: "club" }, params)).toEqual({
      mode: "subscription",
      subscription_data: {
        trial_period_days: 30,
        metadata: { plan: "team", referral_code: "sarah", referral_product: "club" },
      },
      metadata: { cart: "c1" },
    })
    expect(params).toEqual(before)
  })

  it("keeps a one-time checkout's metadata", () => {
    const once = { mode: "payment", metadata: { cart: "c1", referral_code: "stale" } }
    expect(checkoutReferral({ sale: "one_time", code: "sarah" }, once)).toEqual({
      mode: "payment",
      metadata: { cart: "c1", referral_code: "sarah" },
    })
    expect(checkoutReferral({ sale: "one_time", code: "sarah", product: "widget" }, once)).toEqual({
      mode: "payment",
      metadata: { cart: "c1", referral_code: "sarah", referral_product: "widget" },
    })
    expect(once.metadata.referral_code).toBe("stale")
  })

  it("replaces a subscription_data or metadata that isn't an object", () => {
    expect(checkoutReferral({ sale: "subscription", code: "sarah" }, { subscription_data: null })).toEqual({
      subscription_data: { metadata: { referral_code: "sarah" } },
    })
    expect(checkoutReferral({ sale: "one_time", code: "sarah", product: "w" }, { metadata: ["x"] })).toEqual({
      metadata: { referral_code: "sarah", referral_product: "w" },
    })
  })
})

describe("formParams", () => {
  it("flattens nested fields into form-encoded keys", () => {
    expect(formParams(checkoutReferral({ sale: "subscription", code: "sarah", product: "club" }))).toEqual([
      ["subscription_data[metadata][referral_code]", "sarah"],
      ["subscription_data[metadata][referral_product]", "club"],
    ])
    expect(
      formParams(
        checkoutReferral(
          { sale: "one_time", code: "sarah" },
          { mode: "payment", line_items: [{ price: "price_1", quantity: 1 }] },
        ),
      ),
    ).toEqual([
      ["mode", "payment"],
      ["line_items[0][price]", "price_1"],
      ["line_items[0][quantity]", "1"],
      ["metadata[referral_code]", "sarah"],
    ])
  })

  it("is empty for no parameters", () => {
    expect(formParams({})).toEqual([])
  })

  it("drops undefined and null at any depth but keeps other falsy values", () => {
    expect(
      formParams({
        customer_email: undefined,
        customer: null,
        metadata: { a: undefined, b: "x" },
        quantity: 0,
        allow: false,
        note: "",
      }),
    ).toEqual([
      ["metadata[b]", "x"],
      ["quantity", "0"],
      ["allow", "false"],
      ["note", ""],
    ])
  })
})

describe("paymentLinkWithReferral", () => {
  it("adds the code as client_reference_id, keeping other parameters", () => {
    expect(paymentLinkWithReferral("https://buy.stripe.com/abc?locale=en", "SARAH")).toBe(
      "https://buy.stripe.com/abc?locale=en&client_reference_id=sarah",
    )
  })

  it("replaces a client_reference_id already on the link", () => {
    expect(paymentLinkWithReferral("https://buy.stripe.com/abc?client_reference_id=old", "sarah")).toBe(
      "https://buy.stripe.com/abc?client_reference_id=sarah",
    )
  })

  it("returns the link unchanged without a valid code", () => {
    for (const code of [null, undefined, "bad code"])
      expect(paymentLinkWithReferral("https://buy.stripe.com/abc", code)).toBe("https://buy.stripe.com/abc")
  })
})
