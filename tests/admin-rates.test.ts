import { afterEach, describe, expect, it } from "vitest"
import { configure, program } from "../src/config"
import { location, setupAdmin } from "./helpers/admin-harness"
import { setTerms } from "./helpers/terms"

const t = setupAdmin()

/** The program the suite runs under, put back after the tests that change it. */
const EXAMPLE = program()
afterEach(() => configure(EXAMPLE))

const all = (sql: string, ...params: (string | number | null)[]) => t.db.raw.prepare(sql).all(...params)

describe("rates", () => {
  const rates = () => all("SELECT product, rate_bps FROM partner_rates ORDER BY product")

  it("takes whole and decimal percentages up to two places, from 0 to 100", async () => {
    const id = t.partner()
    const res = await t.post(`/admin/partners/${id}/rates`, { cadence: "22.55", harbor: "100" })
    expect(location(res)).toEqual({
      path: `/admin/partners/${id}`,
      msg: "Rates saved. They apply to payments recorded from now on.",
      err: null,
    })
    expect(rates()).toEqual([
      { product: "cadence", rate_bps: 2255 },
      { product: "harbor", rate_bps: 10000 },
    ])
    await t.post(`/admin/partners/${id}/rates`, { cadence: "0", harbor: "7.5" })
    expect(rates()).toEqual([
      { product: "cadence", rate_bps: 0 },
      { product: "harbor", rate_bps: 750 },
    ])
  })

  it("leaves alone what a form loaded under other terms didn't show", async () => {
    const id = t.partner()
    await t.post(`/admin/partners/${id}/rates`, { cadence: "25", harbor: "30" })
    // The page was loaded while cadence paid fixed amounts, and the config has gone back since.
    const res = await t.post(`/admin/partners/${id}/rates`, { "cadence.usd": "12", harbor: "" })
    expect(location(res).msg).toBe("Rates saved. They apply to payments recorded from now on.")
    expect(rates()).toEqual([{ product: "cadence", rate_bps: 2500 }])
    const none = await t.post(`/admin/partners/${id}/rates`, { "cadence.usd": "12" })
    expect(location(none).err).toBe(
      "The products' terms changed after this page loaded, so nothing was saved. Try again.",
    )
    expect(rates()).toEqual([{ product: "cadence", rate_bps: 2500 }])
    setTerms("cadence", { amounts: { usd: 1500, eur: 1400 }, months: 12, holdDays: 60 })
    await t.post(`/admin/partners/${id}/rates`, { "cadence.usd": "12", "cadence.eur": "11" })
    // A form from before eur was added clears nothing it didn't show.
    await t.post(`/admin/partners/${id}/rates`, { "cadence.usd": "" })
    expect(all("SELECT currency, cents FROM partner_amounts")).toEqual([{ currency: "eur", cents: 1100 }])
  })

  it("refuses other values, saving none", async () => {
    const id = t.partner()
    for (const bad of ["100.01", "101", "1000", "-5", "abc", "22.555", ".5", "5.", "x25", "25x", "2 5", "1e2"]) {
      const res = await t.post(`/admin/partners/${id}/rates`, { cadence: "10", harbor: bad })
      expect(location(res).err, bad).toBe("A rate is a percentage from 0 to 100, like 25 or 22.5, or blank.")
    }
    expect(rates()).toEqual([])
  })

  it("updates set_at only for a rate that changed", async () => {
    const id = t.partner()
    t.db.raw
      .prepare(
        "INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (?, 'cadence', 2500, '2025-01-01'), (?, 'harbor', 2500, '2025-01-01')",
      )
      .run(id, id)
    await t.post(`/admin/partners/${id}/rates`, { cadence: "25", harbor: "26" })
    const rows = all("SELECT product, rate_bps, set_at FROM partner_rates ORDER BY product") as Record<
      string,
      string | number
    >[]
    expect(rows[0]).toEqual({ product: "cadence", rate_bps: 2500, set_at: "2025-01-01" })
    expect(rows[1]).toMatchObject({ product: "harbor", rate_bps: 2600 })
    expect(rows[1].set_at).not.toBe("2025-01-01")
  })

  it("clears only this partner's rate", async () => {
    const id = t.partner()
    const other = t.partner({ email: "bob@example.com" })
    t.db.raw
      .prepare(
        "INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (?, 'cadence', 2500, '2025-01-01'), (?, 'cadence', 1500, '2025-01-01')",
      )
      .run(id, other)
    await t.post(`/admin/partners/${id}/rates`, { cadence: "", harbor: "" })
    expect(all("SELECT partner_id, rate_bps FROM partner_rates")).toEqual([{ partner_id: other, rate_bps: 1500 }])
  })

  it("sets a partner's own rate on one product", async () => {
    const id = t.partner()
    await t.post(`/admin/partners/${id}/rates`, { cadence: "25", harbor: "" })
    expect(rates()).toEqual([{ product: "cadence", rate_bps: 2500 }])
  })

  it("refuses a rate over 100", async () => {
    const id = t.partner()
    const res = await t.post(`/admin/partners/${id}/rates`, { cadence: "150", harbor: "" })
    expect(res.headers.get("Location")).toContain("err=")
  })

  it("clears a rate when its field is left blank", async () => {
    const id = t.partner()
    await t.post(`/admin/partners/${id}/rates`, { cadence: "25", harbor: "" })
    await t.post(`/admin/partners/${id}/rates`, { cadence: "", harbor: "" })
    expect(rates()).toEqual([])
  })

  const widget = {
    name: "Widget <1>",
    url: "https://widget.example/",
    blurb: "",
    sale: "one_time" as const,
    terms: { rateBps: 1250, months: null, holdDays: 14 },
  }

  it("keeps the rate of a product the form didn't show", async () => {
    const id = t.partner()
    await t.post(`/admin/partners/${id}/rates`, { cadence: "22", harbor: "25" })
    // An unlisted product still earns, so it keeps its field. A product the config dropped has none.
    configure({ ...EXAMPLE, products: { cadence: { ...EXAMPLE.products.cadence!, unlisted: true }, widget } })
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toContain('name="cadence" value="22"')
    expect(html).not.toContain('name="harbor"')
    await t.post(`/admin/partners/${id}/rates`, { cadence: "25" })
    expect(rates()).toEqual([
      { product: "cadence", rate_bps: 2500 },
      { product: "harbor", rate_bps: 2500 },
    ])
  })

  it("offers a rate field for each configured product, in the config's order", async () => {
    const id = t.partner()
    configure({ ...EXAMPLE, products: { widget, ...EXAMPLE.products } })
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toContain('<label>Widget &#60;1&#62;\n    <input name="widget" value="" placeholder="12.5"')
    expect(html).toContain("program 12.5%</span>")
    expect(html.indexOf('name="widget"')).toBeLessThan(html.indexOf('name="cadence"'))
  })

  it("saves a rate for a product the config adds", async () => {
    const id = t.partner()
    configure({ ...EXAMPLE, products: { widget, ...EXAMPLE.products } })
    await t.post(`/admin/partners/${id}/rates`, { widget: "15" })
    expect(rates()).toEqual([{ product: "widget", rate_bps: 1500 }])
    expect((await t.get(`/admin/partners/${id}`)).html).toMatch(
      /name="widget" value="15"[^]*?program 12\.5%; own rate since /,
    )
  })
})

describe("amounts", () => {
  const FIXED = { amounts: { usd: 1500, jpy: 2000 }, payments: 1 as const, holdDays: 60 }
  const amounts = () => all("SELECT product, currency, cents FROM partner_amounts ORDER BY product, currency")
  const saved = {
    path: expect.any(String),
    msg: "Rates saved. They apply to payments recorded from now on.",
    err: null,
  }

  it("offers an amount for each currency of a product that pays amounts, and a rate for the others", async () => {
    setTerms("cadence", FIXED)
    const id = t.partner()
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toContain(
      '<label>Cadence Notes, a payment in USD\n    <input name="cadence.usd" value="" placeholder="15.00" size="8" inputmode="decimal">\n    <span class="muted">program $15.00</span></label>',
    )
    expect(html).toContain('<input name="cadence.jpy" value="" placeholder="2000"')
    expect(html).toContain("program ¥2,000</span>")
    expect(html).not.toContain('name="cadence"')
    expect(html).toContain('name="harbor" value="" placeholder="30"')
    expect(html).not.toContain("Set aside")
  })

  it("saves an own amount in the currency's units, and shows it", async () => {
    setTerms("cadence", FIXED)
    const id = t.partner()
    expect(
      location(
        await t.post(`/admin/partners/${id}/rates`, { "cadence.usd": "25", "cadence.jpy": "3000", harbor: "40" }),
      ),
    ).toEqual(saved)
    expect(amounts()).toEqual([
      { product: "cadence", currency: "jpy", cents: 3000 },
      { product: "cadence", currency: "usd", cents: 2500 },
    ])
    expect(all("SELECT product, rate_bps FROM partner_rates")).toEqual([{ product: "harbor", rate_bps: 4000 }])
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toMatch(/name="cadence\.usd" value="25\.00"[^]*?program \$15\.00; own amount since \d{4}-/)
    expect(html).toContain('name="cadence.jpy" value="3000"')
    await t.post(`/admin/partners/${id}/rates`, { "cadence.usd": "12.5", "cadence.jpy": "0", harbor: "" })
    expect(amounts().map((a) => a.cents)).toEqual([0, 1250])
  })

  it("clears an amount left blank, and only this partner's", async () => {
    setTerms("cadence", FIXED)
    const id = t.partner()
    const other = t.partner({ email: "bob@example.com" })
    t.db.raw
      .prepare(
        "INSERT INTO partner_amounts VALUES (?, 'cadence', 'usd', 2500, 'x'), (?, 'cadence', 'jpy', 9, 'x'), (?, 'cadence', 'usd', 900, 'x')",
      )
      .run(id, id, other)
    await t.post(`/admin/partners/${id}/rates`, { "cadence.usd": "", "cadence.jpy": "9", harbor: "" })
    expect(all("SELECT partner_id, currency, cents, set_at FROM partner_amounts ORDER BY cents")).toEqual([
      // Unchanged, so it keeps the day it was set.
      { partner_id: id, currency: "jpy", cents: 9, set_at: "x" },
      { partner_id: other, currency: "usd", cents: 900, set_at: "x" },
    ])
  })

  it("refuses an amount the currency can't hold, saving nothing", async () => {
    setTerms("cadence", FIXED)
    const id = t.partner()
    for (const [field, bad, example] of [
      ["cadence.usd", "12.345", "12.50 for USD"],
      ["cadence.usd", "-5", "12.50 for USD"],
      ["cadence.usd", "$15", "12.50 for USD"],
      ["cadence.usd", "1e3", "12.50 for USD"],
      ["cadence.jpy", "2000.5", "1250 for JPY"],
      ["cadence.jpy", "99999999999999999999", "1250 for JPY"],
    ]) {
      const res = await t.post(`/admin/partners/${id}/rates`, {
        "cadence.usd": "20",
        "cadence.jpy": "1",
        harbor: "40",
        [field]: bad,
      })
      expect(location(res).err, bad).toBe(`An amount is a plain number in its currency, like ${example}, or blank.`)
    }
    expect(amounts()).toEqual([])
    expect(all("SELECT * FROM partner_rates")).toEqual([])
  })

  it("saves no amount when a rate is wrong", async () => {
    setTerms("cadence", FIXED)
    const id = t.partner()
    const res = await t.post(`/admin/partners/${id}/rates`, { "cadence.usd": "20", harbor: "150" })
    expect(location(res).err).toContain("A rate is a percentage")
    expect(amounts()).toEqual([])
  })

  it("keeps an own rate the product no longer pays by, lists it as set aside, and uses it again later", async () => {
    const id = t.partner()
    await t.post(`/admin/partners/${id}/rates`, { cadence: "25", harbor: "" })
    setTerms("cadence", FIXED)
    await t.post(`/admin/partners/${id}/rates`, { "cadence.usd": "20", "cadence.jpy": "", harbor: "" })
    expect(all("SELECT product, rate_bps FROM partner_rates")).toEqual([{ product: "cadence", rate_bps: 2500 }])
    const page = (await t.get(`/admin/partners/${id}`)).html
    expect(page).toMatch(
      /Set aside, because the product's terms in the config no longer pay that way: Cadence Notes 25%, since \d{4}-\d\d-\d\d\. It counts again if the terms go back/,
    )
    configure(EXAMPLE)
    const back = (await t.get(`/admin/partners/${id}`)).html
    expect(back).toContain('name="cadence" value="25"')
    expect(back).toMatch(/Set aside[^<]*: Cadence Notes \$20\.00, since /)
  })

  it("sets aside an own amount in a currency the product stopped paying in", async () => {
    setTerms("cadence", FIXED)
    const id = t.partner()
    await t.post(`/admin/partners/${id}/rates`, { "cadence.usd": "20", "cadence.jpy": "3000", harbor: "" })
    setTerms("cadence", { ...FIXED, amounts: { usd: 1500 } })
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toMatch(/Set aside[^<]*: Cadence Notes ¥3,000, since /)
    expect(html).not.toContain("cadence.jpy")
    expect(html).toContain('name="cadence.usd" value="20.00"')
  })

  it("doesn't list what belongs to a product the config dropped", async () => {
    const id = t.partner()
    t.db.raw.prepare("INSERT INTO partner_amounts VALUES (?, 'gone', 'usd', 2500, 'x')").run(id)
    t.db.raw.prepare("INSERT INTO partner_rates VALUES (?, 'gone', 2500, 'x')").run(id)
    expect((await t.get(`/admin/partners/${id}`)).html).not.toContain("Set aside")
  })
})
