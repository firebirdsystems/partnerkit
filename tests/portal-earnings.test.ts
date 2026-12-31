import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { recordPayout, recordSale } from "../src/commissions"
import { configure, program } from "../src/config"
import { summaryFor } from "../src/partner-data"
import { insertCommission, refundCharge } from "./helpers/fixtures"
import { harness, type Harness } from "./helpers/portal-harness"
import { setTerms } from "./helpers/terms"

let h: Harness
let id: number
let cookie: string
beforeEach(async () => {
  h = harness()
  id = h.addPartner()
  cookie = await h.signIn()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const get = async (path: string) => {
  const res = await h.call(path, { cookie })
  expect(res.status).toBe(200)
  return res
}
const html = async (path: string) => (await get(path)).text()
const title = (s: string) => `<title>${s} · Example Works Partners</title>`

describe("overview", () => {
  it("shows this month by name beside lifetime", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-03-15T12:00:00.000Z") })
    insertCommission(h.db, { id: "pi_1", partner_id: id, customer_ref: "cus_1", state: "payable" })
    const recorded = await recordPayout(h.env, id, "usd", "PP-1", "admin@x")
    expect(recorded.ok).toBe(true)
    const page = await html("/portal")
    expect(page).toContain(title("Overview"))
    expect(page).toContain('<th></th><th class="num">March 2026</th><th class="num">Lifetime</th>')
    expect(page).toMatch(/<td>Paid sales<\/td><td class="num">1<\/td><td class="num">1</)
    expect(page).toMatch(/<td>Paid out<\/td><td class="num">\$30\.00<\/td><td class="num">\$30\.00</)
    // Cards sit side by side, with nothing between them.
    expect(page).toMatch(/<\/div><div class="card"><h2>/)
  })

  it("shows one table per currency within a product", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, customer_ref: "cus_1", currency: "usd" })
    insertCommission(h.db, { id: "pi_2", partner_id: id, customer_ref: "cus_2", currency: "eur" })
    const page = await html("/portal")
    expect(page).toMatch(/Payable: [^<]*<\/p><div class="table" tabindex="0">/)
  })

  it("shows a status banner from its own redirect", async () => {
    const res = await h.call("/portal?msg=Hello%20there", { cookie, headers: { "Sec-Fetch-Site": "same-origin" } })
    expect(await res.text()).toContain('<p class="msg">Hello there</p>')
  })

  it("totals this month and lifetime without self-referrals or full refunds", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, customer_ref: "cus_1" })
    insertCommission(h.db, {
      id: "pi_4",
      partner_id: id,
      customer_ref: "cus_4",
      state: "reversed",
      reversed_reason: "refund",
    })
    refundCharge(h.db, "pi_4")
    insertCommission(h.db, {
      id: "pi_2",
      partner_id: id,
      customer_ref: "cus_2",
      state: "reversed",
      reversed_reason: "self_referral",
    })
    insertCommission(h.db, {
      id: "pi_3",
      partner_id: id,
      customer_ref: "cus_3",
      paid_at: "2025-01-10T00:00:00.000Z",
      state: "payable",
    })
    const html = await (await h.call("/portal", { cookie })).text()
    expect(html).toContain("Held: $30.00 · Payable: $30.00")
    // Lifetime: two referrals, two sales, $60 earned; this month: one, one, $30.
    expect(html).toMatch(/Referrals<\/td><td class="num">1<\/td><td class="num">2</)
    expect(html).toMatch(/Earned<\/td><td class="num">\$30\.00<\/td><td class="num">\$60\.00</)
  })

  it("counts a paid-out sale refunded in part, but not one refunded in full", async () => {
    // Both sales were paid out, then refunded through clawback adjustments on the paid rows.
    insertCommission(h.db, { id: "pi_full", partner_id: id, customer_ref: "cus_1", state: "paid" })
    insertCommission(h.db, {
      id: "pi_full:adj:1",
      parent_id: "pi_full",
      partner_id: id,
      customer_ref: "cus_1",
      plan: "Refund",
      amount_cents: -3000,
      earned_cents: -3000,
      state: "payable",
    })
    refundCharge(h.db, "pi_full")
    insertCommission(h.db, { id: "pi_part", partner_id: id, customer_ref: "cus_2", state: "paid" })
    insertCommission(h.db, {
      id: "pi_part:adj:1",
      parent_id: "pi_part",
      partner_id: id,
      customer_ref: "cus_2",
      plan: "Refund",
      amount_cents: -1000,
      earned_cents: -1000,
      state: "payable",
    })
    const [hv] = await summaryFor(h.env, id, "2000-01-01T00:00:00.000Z")
    expect(hv.lifetime).toMatchObject({ referrals: 1, paid_sales: 1, earned: 2000 })
  })
})

describe("new customers and renewals", () => {
  const sub = (n: number, paidAt: string, over: Record<string, string | number | null> = {}) =>
    insertCommission(h.db, {
      id: `in_${n}`,
      partner_id: id,
      product: "cadence",
      customer_ref: "cus_1",
      rate_bps: 2000,
      earned_cents: 2000,
      amount_cents: 2000,
      paid_at: paidAt,
      ...over,
    })

  it("splits what a subscription earned, this month and in all", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-03-15T12:00:00.000Z") })
    sub(1, "2026-01-10T00:00:00.000Z")
    sub(2, "2026-02-10T00:00:00.000Z")
    sub(3, "2026-03-10T00:00:00.000Z")
    sub(4, "2026-03-11T00:00:00.000Z", { customer_ref: "cus_2", amount_cents: 500, earned_cents: 500 })
    const page = await html("/portal")
    expect(page).toMatch(/<td>Earned<\/td><td class="num">\$25\.00<\/td><td class="num">\$65\.00<\/td>/)
    expect(page).toContain(
      '<td><span class="muted">from new customers</span></td><td class="num">$5.00</td><td class="num">$25.00</td>',
    )
    expect(page).toContain(
      '<td><span class="muted">from renewals</span></td><td class="num">$20.00</td><td class="num">$40.00</td>',
    )
    expect(page).toContain("renewals are a customer's payments after their first")
  })

  it("shows a subscription's split before it has earned, and none for a one-time product", async () => {
    const page = await html("/portal")
    expect(page.match(/from renewals/g)).toHaveLength(1)
    expect(page.indexOf("from renewals")).toBeLessThan(page.indexOf("<h2>Harbor"))
  })

  it("shows it for a one-time product once a customer has bought again", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, customer_ref: "cus_1", paid_at: "2026-01-10T00:00:00.000Z" })
    insertCommission(h.db, { id: "pi_2", partner_id: id, customer_ref: "cus_1", paid_at: "2026-02-10T00:00:00.000Z" })
    expect((await html("/portal")).match(/from renewals/g)).toHaveLength(2)
  })

  it("explains renewals when only one of a product's currencies has any", async () => {
    const example = program()
    configure({ ...example, products: { harbor: example.products.harbor! } })
    try {
      insertCommission(h.db, { id: "pi_1", partner_id: id, customer_ref: "cus_1", paid_at: "2026-01-10T00:00:00.000Z" })
      insertCommission(h.db, { id: "pi_2", partner_id: id, customer_ref: "cus_1", paid_at: "2026-02-10T00:00:00.000Z" })
      insertCommission(h.db, { id: "pi_3", partner_id: id, customer_ref: "cus_2", currency: "eur" })
      const page = await html("/portal")
      expect(page.match(/from renewals/g)).toHaveLength(1)
      expect(page).toContain("renewals are a customer's payments after their first")
    } finally {
      configure(example)
    }
  })

  it("says nothing of renewals in a program with no subscription", async () => {
    const example = program()
    configure({ ...example, products: { harbor: example.products.harbor! } })
    try {
      const page = await html("/portal")
      expect(page).not.toContain("renewals")
      expect(page).toContain("Earned is after refunds. Held commissions")
    } finally {
      configure(example)
    }
  })
})

describe("one commission", () => {
  const publicId = (rowId: string) =>
    `c_${(h.db.raw.prepare("SELECT public_id FROM commissions WHERE id = ?").get(rowId) as { public_id: string }).public_id}`
  const detail = (rowId: string) => html(`/portal/referrals/${publicId(rowId)}`)
  const line = (label: string, amount: string) => `<td>${label}</td><td class="num">${amount}</td>`

  it("is linked from each row of the list", async () => {
    insertCommission(h.db, { partner_id: id })
    expect(await html("/portal/referrals")).toContain(
      `<td><a href="/portal/referrals/${publicId("pi_1")}">Details</a></td>`,
    )
  })

  it("shows the amount, the rate and the commission of a held sale", async () => {
    insertCommission(h.db, {
      partner_id: id,
      paid_at: "2026-01-10T00:00:00.000Z",
      payable_at: "2099-03-11T00:00:00.000Z",
      charged_cents: 12345,
    })
    const page = await detail("pi_1")
    expect(page).toContain(title("Commission"))
    expect(page).toContain('<h1>Commission <span class="muted">of 2026-01-10</span></h1>')
    expect(page).toContain("<p>Harbor · License</p>")
    expect(page).toContain(line("The customer paid, after any discount and before tax", "$100.00"))
    expect(page).toContain(line("Your rate when it was recorded", "30%"))
    expect(page).toContain(line("Commission", "$30.00"))
    expect(page).toContain(line("<strong>It earns you</strong>", "<strong>$30.00</strong>"))
    expect(page).toContain("<p>Held until 2099-03-11, so that a refund or chargeback can settle first.")
    // The tax-included amount would say where the customer is.
    expect(page).not.toContain("123.45")
    // Nothing has changed it.
    expect(page).not.toContain("Changed by a refund")
    expect(page).not.toContain("Recorded under terms")
  })

  it("doesn't promise a date that has passed for a sale still held", async () => {
    insertCommission(h.db, { partner_id: id, payable_at: "2026-01-11T00:00:00.000Z" })
    const page = await detail("pi_1")
    expect(page).toContain("<p>Its hold ended on 2026-01-11. It becomes payable at the next daily update,")
    expect(page).not.toContain("Held until")
  })

  it("shows what a part refund took from a sale not yet paid out", async () => {
    insertCommission(h.db, { partner_id: id, amount_cents: 1800, state: "payable" })
    const page = await detail("pi_1")
    expect(page).toContain(line("Changed by a refund or dispute of part of the payment", "-$12.00"))
    expect(page).toContain(line("<strong>It earns you</strong>", "<strong>$18.00</strong>"))
    expect(page).toContain("<p>Payable: it goes out with your next payout")
  })

  it.each([
    ["refund", 0, "The customer's payment was refunded, in full or all but an amount too small to earn anything."],
    ["dispute", 0, "The customer disputed the payment with their bank and the money was taken back"],
    ["self_referral", 3000, "The purchase was made with your own email address"],
  ])("shows a sale reversed for a %s as earning nothing", async (reason, amount, sentence) => {
    insertCommission(h.db, { partner_id: id, state: "reversed", reversed_reason: reason, amount_cents: amount })
    const page = await detail("pi_1")
    expect(page).toContain(line(`Reversed (${reason.replace("_", " ")})`, "-$30.00"))
    expect(page).toContain(line("<strong>It earns you</strong>", "<strong>$0.00</strong>"))
    expect(page).toContain(`<p>${sentence}`)
  })

  it("shows a paid sale's payout, and the rows that adjusted it since", async () => {
    insertCommission(h.db, { partner_id: id, customer_ref: "cus_1", state: "payable" })
    const paid = await recordPayout(h.env, id, "usd", "PP-1", "admin@x")
    if (!paid.ok) throw new Error(paid.error)
    insertCommission(h.db, {
      id: "pi_1:adj:1",
      parent_id: "pi_1",
      partner_id: id,
      plan: "Refund",
      amount_cents: -1000,
      paid_at: "2026-02-01T00:00:00.000Z",
      state: "payable",
    })
    const page = await detail("pi_1")
    const today = new Date().toISOString().slice(0, 10)
    expect(page).toContain(
      `<p>Paid out on ${today}, in <a href="/portal/referrals?payout=${paid.id}">payout ${paid.id}</a>.</p>`,
    )
    expect(page).toContain(
      line(
        '2026-02-01: Refund <span class="muted">(refunded after this was paid out)</span> · <span class="state-payable">payable</span>',
        "-$10.00",
      ),
    )
    expect(page).toContain(line("<strong>It earns you</strong>", "<strong>$20.00</strong>"))
    // The adjustment's own link leads to the same page.
    expect(await detail("pi_1:adj:1")).toBe(page)
  })

  it.each([
    ["Dispute", "disputed after this was paid out"],
    ["Reinstated", "a refund or dispute was undone"],
    ["Outside window", "outside the window, after this was paid out"],
    ["Payout difference", "the payout sent differed from your balance; its two rows cancel out"],
  ])("says why it was adjusted: %s", async (plan, note) => {
    insertCommission(h.db, { partner_id: id, state: "paid" })
    insertCommission(h.db, { id: "pi_1:adj:1", parent_id: "pi_1", partner_id: id, plan, amount_cents: -100 })
    expect(await detail("pi_1")).toContain(`: ${plan} <span class="muted">(${note})</span>`)
  })

  it("puts a window of one month in words", async () => {
    const month = { partner_id: id, product: "cadence", window_months: 1 }
    insertCommission(h.db, { ...month, id: "in_1", state: "reversed", reversed_reason: "outside_window" })
    const page = await detail("in_1")
    expect(page).toContain("<p>This payment came more than a month after the customer's first")
    expect(page).toContain("pay on a customer's payments for a month from their first.")
  })

  it("says which window a subscription payment was recorded under, and when it fell outside", async () => {
    insertCommission(h.db, { partner_id: id, product: "cadence", window_months: 12 })
    insertCommission(h.db, {
      id: "in_2",
      partner_id: id,
      product: "cadence",
      window_months: 12,
      state: "reversed",
      reversed_reason: "outside_window",
    })
    expect(await detail("pi_1")).toContain("pay on a customer's payments for 12 months from their first.")
    const late = await detail("in_2")
    expect(late).toContain("<p>This payment came more than 12 months after the customer's first commissioned payment")
    expect(late).toContain(line("Reversed (outside window)", "-$30.00"))
  })

  /** A subscription invoice as Stripe's event would have it recorded. */
  const invoice = (saleId: string, paidAt: string, over: Partial<Parameters<typeof recordSale>[1]> = {}) =>
    recordSale(h.env, {
      id: saleId,
      product: "cadence",
      code: "sarah",
      plan: "Monthly",
      customerRef: "cus_1",
      customerEmail: null,
      chargeId: `ch_${saleId}`,
      paymentIntent: null,
      chargedCents: 10000,
      basisCents: 10000,
      currency: "usd",
      paidAt,
      windowAt: paidAt,
      ...over,
    })

  it("keeps the link to the payout when the customer's first payment is reported after it", async () => {
    expect(await invoice("in_13", "2026-02-01T00:00:00.000Z", { chargedCents: 20000, basisCents: 20000 })).toBe(
      "recorded",
    )
    h.db.raw.exec("UPDATE commissions SET state = 'payable'")
    const paid = await recordPayout(h.env, id, "usd", "PP-1", "admin@x")
    if (!paid.ok) throw new Error(paid.error)
    // The payment that started the 12 months, delivered last.
    expect(await invoice("in_1", "2025-01-01T00:00:00.000Z")).toBe("recorded")

    const page = await detail("in_13")
    expect(page).toContain(
      `in <a href="/portal/referrals?payout=${paid.id}">payout ${paid.id}</a>. This payment came more than`,
    )
    expect(page).toContain("so the payout stands and an adjustment takes the commission back.")
    expect(page).toMatch(/Outside window <span class="muted">.*?-\$40\.00/)
    expect(page).toContain(line("<strong>It earns you</strong>", "<strong>$0.00</strong>"))
    // The clawback's own Details link leads to the same payout.
    expect(await detail("in_13:adj:1")).toBe(page)
  })

  it("explains a split invoice, whose share can be a cent off the rate on that payment alone", async () => {
    h.db.raw
      .prepare(
        "INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (?, 'cadence', 1000, '2026-01-01')",
      )
      .run(id)
    const payment = (n: number) => ({ paymentIntent: `pi_${n}`, chargeId: `ch_${n}`, amount: 5005 })
    await invoice("in_1", "2026-02-01T00:00:00.000Z", {
      chargeId: null,
      chargedCents: 10010,
      basisCents: 10010,
      findPayments: async () => [payment(1), payment(2)],
    })
    const [first, second] = [await detail("in_1"), await detail("in_1:pay:2")]
    for (const page of [first, second]) {
      expect(page).toContain(
        line("The customer's whole invoice, paid in 2 payments, after any discount and before tax", "$100.10"),
      )
      expect(page).toContain(line("Commission on the whole invoice", "$10.01"))
      expect(page).toContain(line("This payment's part of the invoice", "$50.05"))
      expect(page).toContain("worked out and rounded once, on the whole invoice")
    }
    // 10% of $50.05 rounds to $5.01, but the two shares must add up to $10.01.
    expect(first).toContain(line("This payment's share of the commission", "$5.01"))
    expect(second).toContain(line("This payment's share of the commission", "$5.00"))
    expect(second).toContain(line("<strong>It earns you</strong>", "<strong>$5.00</strong>"))
  })

  it("doesn't speak of a whole invoice for a sale with one payment, whatever adjusted it", async () => {
    insertCommission(h.db, { partner_id: id, state: "paid" })
    insertCommission(h.db, { id: "pi_1:adj:1", parent_id: "pi_1", partner_id: id, plan: "Refund", amount_cents: -100 })
    insertCommission(h.db, { id: "pi_2", partner_id: id })
    expect(await detail("pi_1")).not.toContain("whole invoice")
  })

  it("never shows a customer or Stripe id", async () => {
    insertCommission(h.db, {
      id: "pi_secret_123",
      partner_id: id,
      customer_ref: "cus_secret_456",
      charge_id: "ch_secret_789",
    })
    expect(await detail("pi_secret_123")).not.toMatch(/secret/)
  })

  it("is not found for another partner's sale, an unknown id or a malformed one", async () => {
    const other = h.addPartner({ email: "other@example.com", code: "other" })
    insertCommission(h.db, { id: "pi_other", partner_id: other })
    for (const path of [publicId("pi_other"), "c_0000000000000000", "pi_other", "c_XYZ"]) {
      expect((await h.call(`/portal/referrals/${path}`, { cookie })).status).toBe(404)
    }
  })

  it("needs a session", async () => {
    insertCommission(h.db, { partner_id: id })
    const res = await h.call(`/portal/referrals/${publicId("pi_1")}`)
    expect(res.headers.get("Location")).toBe("/portal/login")
  })
})

describe("referrals", () => {
  it("shows the latest 500 under column headings", async () => {
    for (let i = 0; i < 501; i++) {
      insertCommission(h.db, {
        id: `pi_${i}`,
        partner_id: id,
        paid_at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
      })
    }
    const page = await html("/portal/referrals")
    expect(page).toContain(title("Referrals"))
    expect(page).toContain('<th>Date</th><th>Product</th><th>Plan</th><th class="num">Amount</th><th>State</th>')
    expect(page.match(/<tr>/g)!.length - 1).toBe(500)
    expect(page).toContain('<td class="num">$30.00</td>')
    expect(page).toContain("newest first (the latest 500; the CSV has them all)")
    expect(page).toContain('<form class="inline" method="get" action="/portal/referrals.csv">')
    expect(page).toContain("<h1>Referrals</h1>")
  })

  it("shows a held commission's amount and release date", async () => {
    insertCommission(h.db, { partner_id: id })
    const page = await html("/portal/referrals")
    expect(page).toContain("$30.00")
    expect(page).toMatch(/held until \d+ \w{3}/)
  })

  it("never shows a customer or Stripe id, on a page or in the CSV", async () => {
    insertCommission(h.db, {
      id: "pi_secret_123",
      partner_id: id,
      customer_ref: "cus_secret_456",
      charge_id: "ch_secret_789",
    })
    for (const path of ["/portal", "/portal/referrals", "/portal/referrals.csv"]) {
      const text = await (await h.call(path, { cookie })).text()
      expect(text).not.toMatch(/secret/)
    }
  })

  it("shows only the signed-in partner's own rows", async () => {
    const other = h.addPartner({ email: "other@example.com", code: "other" })
    insertCommission(h.db, { id: "pi_other", partner_id: other, amount_cents: 7777, earned_cents: 7777 })
    expect(await (await h.call("/portal/referrals", { cookie })).text()).not.toContain("$77.77")
    expect(await (await h.call("/portal", { cookie })).text()).not.toContain("$77.77")
  })

  it("shows only one payout's commissions when given a payout", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, state: "payable" })
    const recorded = (await recordPayout(h.env, id, "usd", "PP-1", "admin@x")) as { id: string }
    insertCommission(h.db, { id: "pi_2", partner_id: id, amount_cents: 1234, earned_cents: 1234 })
    const page = await html(`/portal/referrals?payout=${recorded.id}`)
    expect(page).toContain(`<h1>Referrals <span class="muted">in payout ${recorded.id}</span></h1>`)
    expect(page).toContain("$30.00")
    expect(page).not.toContain("$12.34")
    expect(page).not.toContain("latest 500")
    expect(page).toContain("named your code.")
  })

  it("shows all of a payout's commissions, past the usual 500", async () => {
    h.db.raw
      .prepare(
        "INSERT INTO payouts (id, partner_id, amount_cents, currency, paypal_ref, paid_at, created_by) VALUES ('po_1', ?, 1, 'usd', 'PP', ?, 'a')",
      )
      .run(id, new Date().toISOString())
    for (let i = 0; i < 501; i++)
      insertCommission(h.db, { id: `pi_${i}`, partner_id: id, state: "paid", payout_id: "po_1" })
    const html = await (await h.call("/portal/referrals?payout=po_1", { cookie })).text()
    expect(html.match(/<tr>/g)!.length - 1).toBe(501)
  })
})

describe("payouts", () => {
  it("lists each payout with its commission count and PayPal address", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, state: "payable" })
    insertCommission(h.db, { id: "pi_2", partner_id: id, state: "payable" })
    await recordPayout(h.env, id, "usd", "PP-2", "admin@x")
    const page = await html("/portal/payouts")
    expect(page).toContain(title("Payouts"))
    expect(page).toContain('<th>Date</th><th class="num">Amount</th><th>PayPal reference</th><th>Covers</th>')
    expect(page).toContain('<td class="num">$60.00</td>')
    expect(page).toContain("2 commissions</a>")
    expect(page).toContain("Sent through PayPal to pay@example.com.")
    expect(page).toContain('<form class="inline" method="get" action="/portal/payouts.csv">')
  })

  it("omits the PayPal address when the partner has none", async () => {
    h.db.raw.prepare("UPDATE partners SET paypal_email = NULL").run()
    expect(await html("/portal/payouts")).toContain("Sent through PayPal. The PayPal reference")
  })

  it("links each payout to the commissions it covered", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, state: "payable" })
    const result = await recordPayout(h.env, id, "usd", "PP-9", "admin@x")
    expect(result.ok).toBe(true)
    const page = await html("/portal/payouts")
    expect(page).toContain("PP-9")
    expect(page).toContain("1 commission<")
    const poId = (result as { id: string }).id
    expect(await html(`/portal/referrals?payout=${poId}`)).toContain("$30.00")
  })
})

describe("a product that pays a fixed amount", () => {
  const FIXED = { amounts: { usd: 1500, eur: 1400 }, payments: 1 as const, holdDays: 60 }

  it("heads its card with the amounts, the partner's own where they have one", async () => {
    setTerms("cadence", FIXED)
    expect(await html("/portal")).toContain('<h2>Cadence Notes <span class="muted">· $15.00 or €14.00</span></h2>')
    h.db.raw.prepare("INSERT INTO partner_amounts VALUES (?, 'cadence', 'usd', 2500, 'x')").run(id)
    const page = await html("/portal")
    expect(page).toContain('<h2>Cadence Notes <span class="muted">· $25.00 or €14.00</span></h2>')
    expect(page).toContain('<h2>Harbor <span class="muted">· 30%</span></h2>')
  })

  it("says so in the terms on the links page", async () => {
    setTerms("cadence", FIXED)
    h.db.raw.prepare("INSERT INTO partner_amounts VALUES (?, 'cadence', 'usd', 2500, 'x')").run(id)
    expect(await html("/portal/links")).toContain(
      "<li>Cadence Notes: $25.00 or €14.00, on the first subscription payment of each customer you refer, and on none after.",
    )
  })

  it("shows how a commission was worked out, from the ledger", async () => {
    setTerms("cadence", FIXED)
    await recordSale(h.env, {
      id: "in_1",
      product: "cadence",
      code: "sarah",
      plan: "Family",
      customerRef: "cus_1",
      chargeId: null,
      paymentIntent: "pi_1",
      chargedCents: 1080,
      basisCents: 1000,
      currency: "usd",
      paidAt: "2026-01-15T10:00:00.000Z",
      windowAt: "2026-01-15T10:00:00.000Z",
      customerEmail: null,
    })
    const { public_id } = h.db.raw.prepare("SELECT public_id FROM commissions").get() as { public_id: string }
    const page = await html(`/portal/referrals/c_${public_id}`)
    expect(page).toContain('<td>Your fixed amount for a payment, when it was recorded</td><td class="num">$15.00</td>')
    expect(page).toContain('<td><strong>It earns you</strong></td><td class="num"><strong>$15.00</strong></td>')
    expect(page).toContain("Recorded under terms that pay on the customer's first payment only.")
  })
})
