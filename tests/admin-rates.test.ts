import { afterEach, describe, expect, it } from "vitest"
import { configure, program } from "../src/config"
import { location, setupAdmin } from "./helpers/admin-harness"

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
