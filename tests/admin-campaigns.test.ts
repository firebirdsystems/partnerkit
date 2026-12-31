import { afterEach, describe, expect, it } from "vitest"
import { configure, program } from "../src/config"
import { location, setupAdmin, textRowsAfter } from "./helpers/admin-harness"
import { insertCommission } from "./helpers/fixtures"

const t = setupAdmin()
const EXAMPLE = program()
afterEach(() => void configure(EXAMPLE))
const countHarborClicks = () =>
  configure({
    ...EXAMPLE,
    products: { ...EXAMPLE.products, harbor: { ...EXAMPLE.products.harbor!, countClicks: true } },
  })

const code = (id: number, value: string, campaign: string | null = null, disabled: string | null = null) =>
  t.db.raw
    .prepare("INSERT INTO codes (code, partner_id, created_at, campaign, disabled_at) VALUES (?, ?, ?, ?, ?)")
    .run(value, id, "2026-01-02T00:00:00.000Z", campaign, disabled)
/** Sarah, with her main code, a live campaign and an archived one. */
function sarah() {
  const id = t.partner()
  code(id, "sarah")
  code(id, "sarah-spring", "Spring <news>")
  code(id, "sarah-old", "Autumn", "2026-02-03T00:00:00.000Z")
  return id
}

describe("a partner's campaigns in the admin", () => {
  it("leaves the partner list showing the main code", async () => {
    sarah()
    expect(textRowsAfter((await t.get("/admin")).html, "<h2>Partners</h2>").map((r) => r[1])).toEqual(["SARAH"])
  })

  it("lists them apart from the partner's codes, with their names", async () => {
    const id = sarah()
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(textRowsAfter(html, "<h2>Codes</h2>")).toEqual([["SARAH", "2026-01-02", "live"]])
    expect(textRowsAfter(html, "<h2>Campaigns</h2>")).toEqual([
      ["Spring &#60;news&#62;", "SARAH-SPRING", "2026-01-02", "live"],
      ["Autumn", "SARAH-OLD", "2026-01-02", "archived 2026-02-03"],
    ])
    expect(html).toContain(`<a href="/admin/campaigns?partner=${id}&amp;by=campaign">Results</a>`)
  })

  it("says None for a partner who has made none", async () => {
    const id = t.partner()
    code(id, "sarah")
    expect(textRowsAfter((await t.get(`/admin/partners/${id}`)).html, "<h2>Campaigns</h2>")).toEqual([])
  })

  it("leaves them as they are when the partner is given a new code", async () => {
    const id = sarah()
    const res = await t.post(`/admin/partners/${id}/code`, { code: "sarah2" })
    expect(location(res).msg).toBe("New code SARAH2; the old one still credits sales that name it.")
    const rows = t.db.raw
      .prepare("SELECT code, disabled_at IS NULL AS live, campaign FROM codes ORDER BY code")
      .all() as { code: string; live: number; campaign: string | null }[]
    expect(rows.map((r) => [r.code, r.live])).toEqual([
      ["sarah", 0],
      ["sarah-old", 0],
      ["sarah-spring", 1],
      ["sarah2", 1],
    ])
    expect(t.db.raw.prepare("SELECT disabled_at FROM codes WHERE code = 'sarah-old'").get()).toEqual({
      disabled_at: "2026-02-03T00:00:00.000Z",
    })
  })

  it("can't give another partner a code a campaign has", async () => {
    sarah()
    const res = await t.post("/admin/partners", { name: "Jane", email: "jane@example.com", code: "Sarah-Spring" })
    expect(location(res).err).toBe("That email or code is already taken.")
  })

  it("resends the welcome with the main code, not a campaign's", async () => {
    const id = sarah()
    await t.post(`/admin/partners/${id}/invite`, {})
    expect(t.email.sent.at(-1)!.text).toMatch(/\bSARAH\b/)
    expect(t.email.sent.at(-1)!.text).not.toMatch(/SARAH-/i)
  })
})

describe("the admin's results by campaign", () => {
  function sales() {
    const id = sarah()
    const jane = t.partner({ name: "Jane <J>", email: "jane@example.com" })
    code(jane, "jane")
    insertCommission(t.db, { id: "pi_1", partner_id: id, customer_ref: "c1", paid_at: "2026-03-05T00:00:00.000Z" })
    insertCommission(t.db, {
      id: "pi_2",
      partner_id: id,
      code: "sarah-spring",
      customer_ref: "c2",
      basis_cents: 5000,
      earned_cents: 1500,
      amount_cents: 1500,
      paid_at: "2026-04-05T00:00:00.000Z",
    })
    insertCommission(t.db, { id: "pi_3", partner_id: jane, code: "jane", customer_ref: "c3", currency: "eur" })
    return { id, jane }
  }

  it("shows every partner's results by link, with the value of the sales", async () => {
    const { id, jane } = sales()
    const { html } = await t.get("/admin/campaigns?by=campaign")
    expect(html).toContain("<title>Results · Partners admin</title>")
    expect(html).toMatch(
      /<th>Partner<\/th><th>Campaign<\/th><th>Product<\/th><th class="num">New customers<\/th><th class="num">Sales<\/th><th class="num">Sales value<\/th><th class="num">Commissions<\/th>/,
    )
    expect(textRowsAfter(html, "<h2>By campaign</h2>")).toEqual([
      ["Sarah sarah@example.com", "No campaign", "Harbor", "1", "1", "$100.00", "$30.00"],
      ["Sarah sarah@example.com", "Spring &#60;news&#62; sarah-spring", "Harbor", "1", "1", "$50.00", "$15.00"],
      ["Jane &#60;J&#62; jane@example.com", "No campaign", "Harbor", "1", "1", "€100.00", "€30.00"],
    ])
    expect(html).toContain(`<a href="/admin/partners/${id}">Sarah</a>`)
    expect(html).toContain(`<a href="/admin/partners/${jane}">Jane &#60;J&#62;</a>`)
    expect(html).toContain(`<p><a href="/admin/campaigns.csv?by=campaign">Download as a file</a></p>`)
    expect(html).not.toContain("All partners")
  })

  it("narrows to one partner and to dates, and keeps both in the form and the file's link", async () => {
    const { id } = sales()
    const { html } = await t.get(`/admin/campaigns?by=campaign&partner=${id}&from=2026-04-01&to=2026-04-30`)
    expect(html).toContain(`<h1>Results <span class="muted">of Sarah</span></h1>`)
    expect(textRowsAfter(html, "<h2>By campaign</h2>")).toEqual([
      ["Sarah sarah@example.com", "Spring &#60;news&#62; sarah-spring", "Harbor", "1", "1", "$50.00", "$15.00"],
    ])
    expect(html).toContain(`<form class="inline" method="get" action="/admin/campaigns">`)
    expect(html).toContain(`<input type="hidden" name="partner" value="${id}">`)
    expect(html).toContain(`<input type="date" name="from" value="2026-04-01">`)
    expect(html).toContain(
      ` <a href="/admin/campaigns?by=campaign&#38;from=2026-04-01&#38;to=2026-04-30">All partners</a>`,
    )
    expect(html).toContain(
      `<a href="/admin/campaigns.csv?partner=${id}&#38;by=campaign&#38;from=2026-04-01&#38;to=2026-04-30">Download as a file</a>`,
    )
  })

  it("ignores a partner that isn't a number, and shows nothing for one that doesn't exist", async () => {
    sales()
    for (const partner of ["abc", "999abc", "abc999", ""])
      expect(
        textRowsAfter((await t.get(`/admin/campaigns?by=campaign&partner=${partner}`)).html, "<h2>By campaign</h2>"),
      ).toHaveLength(3)
    const none = await t.get("/admin/campaigns?by=campaign&partner=999")
    expect(none.html).toContain("<h1>Results</h1>")
    expect(textRowsAfter(none.html, "<h2>By campaign</h2>")).toEqual([])
    expect(none.html).not.toContain("Download as a file")
  })

  it("shows clicks and conversion once a product counts them", async () => {
    const { id } = sales()
    countHarborClicks()
    t.db.raw.exec("INSERT INTO clicks (day, code, product, n) VALUES ('2026-04-02', 'sarah-spring', 'harbor', 8)")
    const { html } = await t.get(`/admin/campaigns?by=campaign&partner=${id}`)
    expect(textRowsAfter(html, "<h2>By campaign</h2>")).toEqual([
      ["Sarah sarah@example.com", "No campaign", "Harbor", "0", "1", "—", "1", "$100.00", "$30.00"],
      [
        "Sarah sarah@example.com",
        "Spring &#60;news&#62; sarah-spring",
        "Harbor",
        "8",
        "1",
        "12.5%",
        "1",
        "$50.00",
        "$15.00",
      ],
    ])
  })

  it("shows no conversion where a customer typed the partner's promotion code", async () => {
    const { id } = sales()
    countHarborClicks()
    t.db.raw.exec(`UPDATE commissions SET promotion_code = 'SARAH' WHERE id = 'pi_1';
      INSERT INTO clicks (day, code, product, n) VALUES ('2026-03-01', 'sarah', 'harbor', 5)`)
    const { html } = await t.get(`/admin/campaigns?by=campaign&partner=${id}`)
    expect(textRowsAfter(html, "<h2>By campaign</h2>")[0]).toEqual([
      "Sarah sarah@example.com",
      "No campaign",
      "Harbor",
      "5",
      "1",
      "—",
      "1",
      "$100.00",
      "$30.00",
    ])
  })

  it("gives a campaign's clicks once when it sold in two currencies, on the page and in the file", async () => {
    const { id } = sales()
    countHarborClicks()
    const over = { partner_id: id, code: "sarah-spring", paid_at: "2026-04-06T00:00:00.000Z" }
    insertCommission(t.db, { ...over, id: "pi_4", customer_ref: "c4", currency: "eur" })
    t.db.raw.exec(`INSERT INTO clicks (day, code, product, n) VALUES
      ('2026-04-02', 'sarah-spring', 'harbor', 8), ('2026-04-02', 'sarah-old', 'harbor', 3)`)
    const { html } = await t.get(`/admin/campaigns?by=campaign&partner=${id}`)
    expect(textRowsAfter(html, "<h2>By campaign</h2>").map((r) => r.slice(1))).toEqual([
      ["No campaign", "Harbor", "0", "1", "—", "1", "$100.00", "$30.00"],
      ["Autumn sarah-old (archived)", "Harbor", "3", "0", "0%", "0", "—", "—"],
      ["Spring &#60;news&#62; sarah-spring", "Harbor", "8", "1", "25%", "1", "€100.00", "€30.00"],
      ["Spring &#60;news&#62; sarah-spring", "Harbor", "", "1", "", "1", "$50.00", "$15.00"],
    ])
    const file = await (await t.call(`/admin/campaigns.csv?partner=${id}`)).text()
    expect(file.trim().split("\r\n").slice(1)).toEqual([
      "Sarah,,,harbor,USD,0,1,1,100.00,30.00",
      "Sarah,Autumn,sarah-old,harbor,,3,0,0,,",
      "Sarah,Spring <news>,sarah-spring,harbor,EUR,8,1,1,100.00,30.00",
      "Sarah,Spring <news>,sarah-spring,harbor,USD,,1,1,50.00,15.00",
    ])
  })

  it("downloads the same as a file", async () => {
    const { id } = sales()
    countHarborClicks()
    t.db.raw.exec("INSERT INTO clicks (day, code, product, n) VALUES ('2026-04-02', 'sarah-spring', 'harbor', 8)")
    const res = await t.call("/admin/campaigns.csv")
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="campaigns.csv"`)
    expect((await res.text()).trim().split("\r\n")).toEqual([
      "partner,campaign,code,product,currency,clicks,new_customers,sales,sales_value,earned",
      "Sarah,,,harbor,USD,0,1,1,100.00,30.00",
      "Sarah,Spring <news>,sarah-spring,harbor,USD,8,1,1,50.00,15.00",
      "Jane <J>,,,harbor,EUR,0,1,1,100.00,30.00",
    ])
    const one = await t.call(`/admin/campaigns.csv?partner=${id}&from=2026-04-01`)
    expect((await one.text()).trim().split("\r\n")).toHaveLength(2)
  })

  it("needs the admin", async () => {
    expect((await t.call("/admin/campaigns", { jwt: null })).status).toBe(403)
    expect((await t.call("/admin/campaigns.csv", { jwt: null })).status).toBe(403)
  })
})
