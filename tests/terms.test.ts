import { describe, expect, it } from "vitest"
import { checkProgram, type ProgramConfig, type TermsConfig } from "../src/config"
import { productTerms, type ReferralDetail, type Terms } from "../src/partner-data"
import { referralView } from "../src/referral-view"
import { exactTerms, isPlain, payLabel, summaryTerms, termsText } from "../src/terms"
import EXAMPLE from "../program.config"
import { loadSchema, problems } from "./helpers/schema"
import { setTerms } from "./helpers/terms"

const { cadence, harbor } = EXAMPLE.products
const sub = (terms: TermsConfig) => productTerms("cadence", { ...cadence!, termsNote: undefined, terms })
const once = (terms: TermsConfig) => productTerms("harbor", { ...harbor!, terms })
const HOLD = "Each commission is held 60 days before it can be paid out."

describe("a product's terms as a partner has them", () => {
  it("are a rate for some months, or with no limit", () => {
    expect(sub({ rateBps: 2000, months: 12, holdDays: 60 })).toEqual({
      product: "cadence",
      rate_bps: 2000,
      amounts: null,
      months: 12,
      payments: null,
      hold_days: 60,
    })
    expect(once({ rateBps: 3000, months: null, holdDays: 14 })).toMatchObject({ months: null, payments: null })
  })

  it("are amounts, with a rate of 0", () => {
    expect(sub({ amounts: { usd: 1500, eur: 1400 }, payments: 1, holdDays: 30 })).toEqual({
      product: "cadence",
      rate_bps: 0,
      amounts: { usd: 1500, eur: 1400 },
      months: null,
      payments: 1,
      hold_days: 30,
    })
  })
})

describe("payLabel", () => {
  it("is the rate, or each amount", () => {
    expect(payLabel({ rate_bps: 2250, amounts: null })).toBe("22.5%")
    expect(payLabel({ rate_bps: 0, amounts: { usd: 1500 } })).toBe("$15.00")
    expect(payLabel({ rate_bps: 0, amounts: { usd: 1500, eur: 1400 } })).toBe("$15.00 or €14.00")
    expect(payLabel({ rate_bps: 0, amounts: { usd: 1500, eur: 1400, jpy: 2000 } })).toBe("$15.00, €14.00 or ¥2,000")
  })
})

describe("termsText", () => {
  it("keeps the wording of a rate for some months", () => {
    setTerms("cadence", cadence!.terms)
    expect(termsText(sub({ rateBps: 2000, months: 12, holdDays: 60 }))).toBe(
      `Cadence Notes: 20% of what the customer pays, before tax, on every subscription payment in the 12 months from that customer's first commissioned payment. A customer who cancels and comes back does not start a new 12 months. ${HOLD} ${cadence!.termsNote}`,
    )
    expect(termsText(once({ rateBps: 3000, months: null, holdDays: 60 }))).toBe(
      `Harbor: 30% of what the customer pays, before tax, once, on each license sold. ${HOLD}`,
    )
  })

  it("says a rate on the first payment only", () => {
    expect(termsText(sub({ rateBps: 2000, payments: 1, holdDays: 60 }))).toContain(
      "Cadence Notes: 20% of what the customer pays, before tax, on the first subscription payment of each customer you refer, and on none after. A customer who cancels and comes back does not count again. A charge between renewals, such as for an added seat or a change of plan, isn't a payment here. Each commission is held 60 days",
    )
  })

  it("says a fixed amount in one currency, and that no other earns", () => {
    expect(termsText(sub({ amounts: { usd: 1500 }, payments: 1, holdDays: 60 }))).toContain(
      "Cadence Notes: $15.00, on the first subscription payment of each customer you refer, and on none after. A customer who cancels and comes back does not count again. A charge between renewals, such as for an added seat or a change of plan, isn't a payment here. The amount is the same whatever the customer pays. Only a payment in USD earns it. Each commission is held 60 days",
    )
  })

  it("says a fixed amount in several currencies", () => {
    expect(termsText(sub({ amounts: { usd: 500, eur: 450 }, months: 12, holdDays: 60 }))).toContain(
      "Cadence Notes: $5.00 or €4.50, on every subscription payment in the 12 months from that customer's first commissioned payment. A customer who cancels and comes back does not start a new 12 months. A charge between renewals, such as for an added seat or a change of plan, isn't a payment here. The amount is the same whatever the customer pays, and goes by the currency they pay in. A payment in another currency earns nothing. Each commission",
    )
    expect(termsText(sub({ amounts: { usd: 500 }, months: null, holdDays: 60 }))).toContain(
      "$5.00, on every subscription payment for as long as each subscription you refer lasts. A charge between renewals, such as for an added seat or a change of plan, isn't a payment here. The amount is the same",
    )
  })

  it("says a fixed amount for a one-time sale", () => {
    expect(termsText(once({ amounts: { usd: 4000 }, months: null, holdDays: 60 }))).toBe(
      `Harbor: $40.00, once, on each license sold. The amount is the same whatever the customer pays. Only a payment in USD earns it. ${HOLD}`,
    )
  })

  it("words a product missing from the config as a subscription if it counted payments", () => {
    const gone: Terms = { product: "gone", rate_bps: 1500, amounts: null, months: null, payments: 1, hold_days: 30 }
    expect(termsText(gone)).toContain("gone: 15% of what the customer pays, before tax, on the first subscription")
    expect(termsText({ ...gone, payments: 3 })).toContain("on the first 3 subscription payments of each customer")
  })
})

describe("terms for other software", () => {
  const plain = sub({ rateBps: 2000, months: 12, holdDays: 60 })
  const fixed = sub({ amounts: { usd: 1500 }, months: null, holdDays: 60 })
  const first = sub({ rateBps: 2000, payments: 1, holdDays: 60 })

  it("are plain only as a rate that goes by months", () => {
    expect([plain, fixed, first].map(isPlain)).toEqual([true, false, false])
    expect(isPlain(once({ rateBps: 0, months: null, holdDays: 0 }))).toBe(true)
  })

  it("are given in full with one way of saying how much and one of how long", () => {
    expect(exactTerms(plain)).toEqual({ rate_bps: 2000, months: 12, hold_days: 60 })
    expect(Object.keys(exactTerms(plain))).toEqual(["rate_bps", "months", "hold_days"])
    expect(exactTerms(fixed)).toEqual({ amounts: { usd: 1500 }, months: null, hold_days: 60 })
    expect(exactTerms(first)).toEqual({ rate_bps: 2000, payments: 1, hold_days: 60 })
  })

  it("keep the v1 summary's fields: a fixed amount as a rate of 0, first payment only as a month", () => {
    expect(summaryTerms(plain)).toEqual({ rate_bps: 2000, months: 12, hold_days: 60 })
    expect(summaryTerms(fixed)).toEqual({ rate_bps: 0, months: null, hold_days: 60 })
    expect(summaryTerms(first)).toEqual({ rate_bps: 2000, months: 1, hold_days: 60 })
  })

  describe("against the description's schema", () => {
    const schema = loadSchema("partner-program")
    const item = (schema.properties as any).products.items.properties.terms as Record<string, unknown>
    const wrong = (terms: object) => problems(item, terms).length > 0

    it("fit, each way", () => {
      for (const t of [plain, fixed, first, sub({ amounts: { usd: 0, jpy: 5 }, payments: 1, holdDays: 0 })])
        expect(problems(item, exactTerms(t))).toEqual([])
    })

    it("don't fit with both of a pair, neither, or something else", () => {
      expect(wrong({ rate_bps: 2000, amounts: { usd: 1 }, months: 12, hold_days: 60 })).toBe(true)
      expect(wrong({ months: 12, hold_days: 60 })).toBe(true)
      expect(wrong({ rate_bps: 2000, months: 12, payments: 1, hold_days: 60 })).toBe(true)
      expect(wrong({ rate_bps: 2000, hold_days: 60 })).toBe(true)
      expect(wrong({ rate_bps: 2000, months: 12 })).toBe(true)
      expect(wrong({ rate_bps: 2000, months: 12, hold_days: 60, bonus: 1 })).toBe(true)
    })

    it("don't fit with amounts that are empty, misnamed or not whole", () => {
      for (const amounts of [{}, { USD: 1500 }, { dollars: 1500 }, { usd: 15.5 }, { usd: -1 }, { usd: "1500" }])
        expect(wrong({ amounts, months: null, hold_days: 60 }), JSON.stringify(amounts)).toBe(true)
      expect(wrong({ rate_bps: 2000, payments: 0, hold_days: 60 })).toBe(true)
    })
  })
})

describe("checkProgram, on terms", () => {
  const withTerms = (product: "cadence" | "harbor", terms: unknown): ProgramConfig =>
    ({ ...EXAMPLE, products: { ...EXAMPLE.products, [product]: { ...EXAMPLE.products[product]!, terms } } }) as never
  const refuses = (product: "cadence" | "harbor", terms: unknown, message: string) =>
    expect(() => checkProgram(withTerms(product, terms)), JSON.stringify(terms)).toThrow(
      `program.config: products.${product}.terms${message}`,
    )

  it("accepts each way of saying how much and how long", () => {
    for (const terms of [
      { rateBps: 2000, months: 12, holdDays: 60 },
      { rateBps: 2000, months: null, holdDays: 60 },
      { rateBps: 2000, payments: 1, holdDays: 60 },
      { amounts: { usd: 1500, eur: 1400 }, payments: 1, holdDays: 60 },
      { amounts: { usd: 500 }, months: 12, holdDays: 60 },
      { amounts: { usd: 0, jpy: 1 }, months: null, holdDays: 0 },
    ])
      expect(() => checkProgram(withTerms("cadence", terms)), JSON.stringify(terms)).not.toThrow()
    expect(() =>
      checkProgram(withTerms("harbor", { amounts: { usd: 4000 }, months: null, holdDays: 60 })),
    ).not.toThrow()
  })

  it("wants a rate or amounts, and not both", () => {
    refuses("cadence", { months: 12, holdDays: 60 }, " must have rateBps or amounts, and not both")
    refuses(
      "cadence",
      { rateBps: 2000, amounts: { usd: 1 }, months: 12, holdDays: 60 },
      " must have rateBps or amounts, and not both",
    )
  })

  it("wants months or payments, and not both", () => {
    const message = " must have months or payments, and not both. months: null pays with no limit"
    refuses("cadence", { rateBps: 2000, holdDays: 60 }, message)
    refuses("cadence", { rateBps: 2000, months: 12, payments: 1, holdDays: 60 }, message)
    refuses("cadence", { rateBps: 2000, months: null, payments: 1, holdDays: 60 }, message)
  })

  it("refuses amounts that aren't an amount for each of some currencies", () => {
    const at = (amounts: unknown) => ({ amounts, months: 12, holdDays: 60 })
    const none = ".amounts must give an amount for at least one currency, like { usd: 1500 }"
    for (const amounts of [{}, [], [1500], null, 1500, "usd"]) refuses("cadence", at(amounts), none)
    for (const name of ["USD", "us", "usdx", "$", "u1d"])
      refuses(
        "cadence",
        at({ [name]: 1500 }),
        `.amounts.${name} must be named by a currency's three lower case letters, like usd`,
      )
    for (const cents of [-1, 15.5, "1500", null, NaN, Infinity, 2 ** 53])
      refuses("cadence", at({ usd: 1500, eur: cents }), ".amounts.eur must be a whole number, 0 or more")
  })

  it("refuses a count of payments other than 1", () => {
    for (const payments of [0, 2, 1.5, "1", null, true])
      refuses(
        "cadence",
        { rateBps: 2000, payments, holdDays: 60 },
        ".payments can only be 1, for the first payment only",
      )
  })

  it("refuses payments on a one-time product", () => {
    refuses("harbor", { rateBps: 3000, payments: 1, holdDays: 60 }, ".months must be null for a one_time product")
  })

  it("refuses terms that aren't an object", () => {
    for (const terms of [null, undefined, "20%", 2000]) refuses("cadence", terms, " is required")
  })

  it("still checks the rate, the months and the hold", () => {
    refuses("cadence", { rateBps: 10001, months: 12, holdDays: 60 }, ".rateBps must be a whole number from 0 to 10000")
    refuses("cadence", { rateBps: 2000, months: 0, holdDays: 60 }, ".months must be null or a whole number, 1 or more")
    refuses("cadence", { amounts: { usd: 1 }, payments: 1 }, ".holdDays must be a whole number of days, 0 or more")
  })
})

describe("a commission's page", () => {
  const detail = (over: Partial<ReferralDetail>): ReferralDetail => ({
    id: "c_1",
    product: "cadence",
    plan: "Family",
    paid_at: "2026-01-15T10:00:00.000Z",
    payable_at: "2099-01-01T00:00:00.000Z",
    amount_cents: 1500,
    currency: "usd",
    state: "held",
    reversed_reason: null,
    payout_id: null,
    updated_at: "2026-01-15T10:00:00.000Z",
    basis_cents: 1000,
    rate_bps: 0,
    fixed_cents: 1500,
    earned_cents: 1500,
    invoice: null,
    window_months: null,
    window_payments: 1,
    campaign: null,
    payout_at: null,
    adjustments: [],
    ...over,
  })
  const line = (label: string, amount: string) => `<td>${label}</td><td class="num">${amount}</td>`

  it("shows a fixed amount in place of a rate", () => {
    const html = referralView(detail({}))
    expect(html).toContain(line("The customer paid, after any discount and before tax", "$10.00"))
    expect(html).toContain(line("Your fixed amount for a payment, when it was recorded", "$15.00"))
    expect(html).toContain(line("Commission", "$15.00"))
    expect(html).not.toContain("Your rate")
    expect(html).toContain("Recorded under terms that pay on the customer's first payment only.")
  })

  it("still shows a rate, and the months it was recorded under", () => {
    const html = referralView(
      detail({
        rate_bps: 2000,
        fixed_cents: null,
        earned_cents: 200,
        amount_cents: 200,
        window_months: 12,
        window_payments: null,
      }),
    )
    expect(html).toContain(line("Your rate when it was recorded", "20%"))
    expect(html).toContain("pay on a customer's payments for 12 months from their first.")
    expect(html).not.toContain("fixed amount")
  })

  it("says how a fixed amount was divided between an invoice's payments", () => {
    const html = referralView(
      detail({
        basis_cents: 300,
        earned_cents: 450,
        amount_cents: 450,
        invoice: { payments: 2, basis_cents: 1000, earned_cents: 1500 },
      }),
    )
    expect(html).toContain(line("Commission on the whole invoice", "$15.00"))
    expect(html).toContain(line("This payment's share of the commission", "$4.50"))
    expect(html).toContain("The fixed amount is for the whole invoice.")
    expect(html).not.toContain("rounded once")
  })

  it("says why a payment after the first earned nothing", () => {
    const late = detail({ state: "reversed", reversed_reason: "outside_window", fixed_cents: null, rate_bps: 2000 })
    expect(referralView(late)).toContain(
      "<p>This came after the customer's first payment, and the terms it was recorded under pay on no later one, so it earns nothing.</p>",
    )
    expect(referralView({ ...late, window_payments: 3 })).toContain("This came after the customer's first 3 payments,")
    expect(referralView({ ...late, state: "paid", payout_id: "po_1", payout_at: "2026-03-01T00:00:00.000Z" })).toMatch(
      /Paid out on 2026-03-01.* This came after the customer's first payment.* We found that out after paying you/,
    )
    expect(referralView({ ...late, window_payments: null, window_months: 12 })).toContain(
      "This payment came more than 12 months after the customer's first commissioned payment",
    )
  })
})
