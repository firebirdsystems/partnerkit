/** The admin's Results page by partner and product. By campaign: admin-campaigns.test.ts. */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { recordSale, updateCharge } from "../src/commissions"
import { configure, program } from "../src/config"
import { setupAdmin, textRowsAfter } from "./helpers/admin-harness"
import { insertCommission } from "./helpers/fixtures"

const t = setupAdmin()
const EXAMPLE = program()
afterEach(() => void configure(EXAMPLE))

const MARCH = "2026-03-05T00:00:00.000Z"
const APRIL = "2026-04-05T00:00:00.000Z"
let sarah: number
let jane: number

const sale = (id: string, partner: number, code: string, cents: number, over: Record<string, string | number> = {}) =>
  insertCommission(t.db, {
    id,
    partner_id: partner,
    code,
    customer_ref: `cus_${id}`,
    payment_intent: id,
    basis_cents: cents,
    charged_cents: cents,
    earned_cents: cents * 0.3,
    amount_cents: cents * 0.3,
    paid_at: MARCH,
    ...over,
  })

/** Sarah sold both products, one of them by a campaign and in two currencies. Jane sold one. */
beforeEach(() => {
  // Added first, so that the order of their ids isn't the order of their names.
  sarah = t.partner({ name: "sarah" })
  jane = t.partner({ name: "Jane <J>", email: "jane@example.com" })
  t.db.raw.exec(`INSERT INTO codes (code, partner_id, created_at, campaign) VALUES
    ('sarah', ${sarah}, 'x', NULL), ('sarah-spring', ${sarah}, 'x', 'Spring'), ('jane', ${jane}, 'x', NULL)`)
  sale("pi_1", sarah, "sarah", 10000)
  sale("pi_2", sarah, "sarah-spring", 5000, { paid_at: APRIL })
  sale("pi_3", sarah, "sarah-spring", 4000, { currency: "eur" })
  sale("in_1", sarah, "sarah", 1000, { product: "cadence", customer_ref: "cus_a" })
  sale("in_2", sarah, "sarah", 1000, { product: "cadence", customer_ref: "cus_a", paid_at: APRIL })
  sale("pi_4", jane, "jane", 20000)
})

const rows = async (query: string, marker: string) =>
  textRowsAfter((await t.get(`/admin/campaigns${query}`)).html, marker)
const file = async (query: string) => {
  const res = await t.call(`/admin/campaigns.csv${query}`)
  return { name: res.headers.get("Content-Disposition"), lines: (await res.text()).trim().split("\r\n") }
}

describe("the admin's Results page", () => {
  it("is in the navigation", async () => {
    expect((await t.get("/admin")).html).toContain(
      `<a href="/admin/campaigns">Results</a><a href="/admin/reversed">Reversed</a>`,
    )
  })

  it("groups by partner and product, by name, adding each partner's campaigns together", async () => {
    const { html } = await t.get("/admin/campaigns")
    expect(html).toContain("<h1>Results</h1>")
    expect(html).toContain(`<option value="both" selected>Partner and product</option>`)
    expect(textRowsAfter(html, "<h2>By partner and product</h2>")).toEqual([
      ["Jane &#60;J&#62; jane@example.com", "Harbor", "1", "1", "$200.00", "$60.00"],
      ["sarah sarah@example.com", "Cadence Notes", "1", "2", "$20.00", "$6.00"],
      ["sarah sarah@example.com", "Harbor", "1", "1", "€40.00", "€12.00"],
      ["sarah sarah@example.com", "Harbor", "2", "2", "$150.00", "$45.00"],
    ])
    expect(html).toContain(`<a href="/admin/partners/${jane}">Jane &#60;J&#62;</a>`)
  })

  it("groups by partner alone", async () => {
    expect(await rows("?by=partner", "<h2>By partner</h2>")).toEqual([
      ["Jane &#60;J&#62; jane@example.com", "1", "1", "$200.00", "$60.00"],
      ["sarah sarah@example.com", "1", "1", "€40.00", "€12.00"],
      ["sarah sarah@example.com", "3", "4", "$170.00", "$51.00"],
    ])
  })

  it("groups by product alone", async () => {
    expect(await rows("?by=product", "<h2>By product</h2>")).toEqual([
      ["Cadence Notes", "1", "2", "$20.00", "$6.00"],
      ["Harbor", "1", "1", "€40.00", "€12.00"],
      ["Harbor", "3", "3", "$350.00", "$105.00"],
    ])
  })

  it("shows the same totals whatever the group, each currency apart", async () => {
    for (const by of ["both", "partner", "product", "campaign"])
      expect(await rows(`?by=${by}`, "<h2>In all</h2>"), by).toEqual([
        ["EUR", "1", "1", "€40.00", "€12.00"],
        ["USD", "4", "5", "$370.00", "$111.00"],
      ])
  })

  it("keeps two partners of one name apart", async () => {
    t.db.raw.exec("UPDATE partners SET name = 'Sam'")
    const both = [
      ["Sam sarah@example.com", "€40.00"],
      ["Sam sarah@example.com", "$170.00"],
      ["Sam jane@example.com", "$200.00"],
    ]
    expect((await rows("?by=partner", "<h2>By partner</h2>")).map((r) => [r[0], r[3]])).toEqual(both)
    expect((await rows("?by=campaign", "<h2>By campaign</h2>")).map((r) => r[0])).toContain("Sam jane@example.com")
  })

  it("narrows to a partner and to dates, and keeps them in the form, the file and the way back", async () => {
    const { html } = await t.get(`/admin/campaigns?by=product&partner=${sarah}&from=2026-04-01&to=2026-04-30`)
    expect(html).toContain(`<h1>Results <span class="muted">of sarah</span></h1>`)
    expect(textRowsAfter(html, "<h2>By product</h2>")).toEqual([
      // A renewal: its customer was new in March.
      ["Cadence Notes", "0", "1", "$10.00", "$3.00"],
      ["Harbor", "1", "1", "$50.00", "$15.00"],
    ])
    expect(html).toContain(`<option value="product" selected>Product</option>`)
    expect(html).toContain(`<input type="hidden" name="partner" value="${sarah}">`)
    expect(html).toContain(`<input type="date" name="to" value="2026-04-30">`)
    expect(html).toContain(
      `href="/admin/campaigns.csv?partner=${sarah}&#38;by=product&#38;from=2026-04-01&#38;to=2026-04-30"`,
    )
    expect(html).toContain(`href="/admin/campaigns?by=product&#38;from=2026-04-01&#38;to=2026-04-30">All partners</a>`)
  })

  it("shows the default for a group it doesn't have, and None when there is nothing", async () => {
    for (const by of ["", "nothing", "toString"])
      expect(await rows(`?by=${by}`, "<h2>By partner and product</h2>"), by).toHaveLength(4)
    const { html } = await t.get("/admin/campaigns?from=2020-01-01&to=2020-01-31")
    expect(textRowsAfter(html, "<h2>By partner and product</h2>")).toEqual([])
    expect(html).not.toContain("In all")
    expect(html).not.toContain("Download as a file")
  })

  it("keeps the sales of a product the config has dropped", async () => {
    const { harbor } = EXAMPLE.products
    configure({ ...EXAMPLE, products: { harbor: harbor! } })
    expect(await rows("?by=product", "<h2>By product</h2>")).toContainEqual(["cadence", "1", "2", "$20.00", "$6.00"])
  })

  it("mentions clicks only by campaign", async () => {
    expect((await t.get("/admin/campaigns")).html).not.toContain("conversion")
    expect((await t.get("/admin/campaigns?by=campaign")).html).toContain("conversion")
  })
})

describe("payments that don't count for a commission", () => {
  it("are left out, and the page says so", async () => {
    const renewal = (id: string, paidAt: string) =>
      recordSale(t.env, {
        id,
        product: "cadence",
        code: "jane",
        promotionCode: null,
        plan: "Team",
        customerRef: "cus_b",
        chargeId: null,
        paymentIntent: `pi_${id}`,
        chargedCents: 1000,
        basisCents: 1000,
        currency: "usd",
        paidAt,
        windowAt: paidAt,
        customerEmail: null,
      })
    expect(await renewal("in_first", "2026-01-05T00:00:00.000Z")).toBe("recorded")
    // Its 12 months are over.
    expect(await renewal("in_late", "2027-01-05T00:00:00.000Z")).toBe("outside_window")
    const { html } = await t.get(`/admin/campaigns?partner=${jane}`)
    expect(textRowsAfter(html, "<h2>By partner and product</h2>")).toContainEqual([
      "Jane &#60;J&#62; jane@example.com",
      "Cadence Notes",
      "1",
      "1",
      "$10.00",
      "$2.00",
    ])
    expect(html).toContain("Only payments that count for a commission are here")
  })
})

describe("refunds in the results", () => {
  const refund = (id: string, of: number, amount: number, date: string) =>
    updateCharge(t.env, { id: `ch_${id}`, paymentIntent: id, refunded: { of, amount, at: Date.parse(date) / 1000 } })
  const janes = () => rows(`?by=partner&partner=${jane}`, "<h2>By partner</h2>")

  it("leaves a sale refunded in full out of everything", async () => {
    await refund("pi_4", 20000, 20000, APRIL)
    expect(await janes()).toEqual([["Jane &#60;J&#62; jane@example.com", "0", "0", "$0.00", "$0.00"]])
  })

  it("takes a partial refund off the commission, and not off the sales value", async () => {
    await refund("pi_4", 20000, 10000, APRIL)
    expect(await janes()).toEqual([["Jane &#60;J&#62; jane@example.com", "1", "1", "$200.00", "$30.00"]])
  })

  it("counts one made after the payout on the day it was taken back", async () => {
    t.db.raw.exec("UPDATE commissions SET state = 'paid' WHERE id = 'pi_4'")
    await refund("pi_4", 20000, 10000, APRIL)
    t.db.raw.prepare("UPDATE commissions SET paid_at = ? WHERE parent_id = 'pi_4'").run(APRIL)
    const month = (from: string, to: string) =>
      rows(`?by=partner&partner=${jane}&from=${from}&to=${to}`, "<h2>By partner</h2>")
    expect(await month("2026-03-01", "2026-03-31")).toEqual([
      ["Jane &#60;J&#62; jane@example.com", "1", "1", "$200.00", "$60.00"],
    ])
    expect(await month("2026-04-01", "2026-04-30")).toEqual([
      ["Jane &#60;J&#62; jane@example.com", "0", "0", "$0.00", "-$30.00"],
    ])
  })

  it("leaves out a self-referral", async () => {
    t.db.raw.exec("UPDATE commissions SET state = 'reversed', reversed_reason = 'self_referral' WHERE id = 'pi_4'")
    expect(await janes()).toEqual([])
  })
})

describe("the results as a file", () => {
  it("has the columns of its group, with plain numbers", async () => {
    expect(await file("?by=both")).toEqual({
      name: `attachment; filename="results-by-partner-and-product.csv"`,
      lines: [
        "partner,email,product,currency,new_customers,sales,sales_value,earned",
        "Jane <J>,jane@example.com,harbor,USD,1,1,200.00,60.00",
        "sarah,sarah@example.com,cadence,USD,1,2,20.00,6.00",
        "sarah,sarah@example.com,harbor,EUR,1,1,40.00,12.00",
        "sarah,sarah@example.com,harbor,USD,2,2,150.00,45.00",
      ],
    })
    expect((await file(`?by=partner&partner=${jane}`)).lines).toEqual([
      "partner,email,currency,new_customers,sales,sales_value,earned",
      "Jane <J>,jane@example.com,USD,1,1,200.00,60.00",
    ])
    expect(await file("?by=product&from=2026-04-01")).toEqual({
      name: `attachment; filename="results-by-product.csv"`,
      lines: [
        "product,currency,new_customers,sales,sales_value,earned",
        "cadence,USD,0,1,10.00,3.00",
        "harbor,USD,1,1,50.00,15.00",
      ],
    })
  })

  it("is by campaign when no group is named, as links made before there were groups expect", async () => {
    const { name, lines } = await file("")
    expect(name).toBe(`attachment; filename="campaigns.csv"`)
    expect(lines[0]).toBe("partner,campaign,code,product,currency,clicks,new_customers,sales,sales_value,earned")
  })
})
