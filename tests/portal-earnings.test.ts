import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { recordPayout } from "../src/commissions"
import { summaryFor } from "../src/partner-data"
import { insertCommission } from "./helpers/fixtures"
import { harness, type Harness } from "./helpers/portal-harness"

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
    expect(page).toMatch(/Payable: [^<]*<\/p><div class="table">/)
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
