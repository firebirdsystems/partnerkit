import { describe, expect, it, vi } from "vitest"
import { noteUnrecorded } from "../src/commissions"
import { ORIGIN, setupAdmin, textRowsAfter } from "./helpers/admin-harness"

const t = setupAdmin()

let n = 0
const paid = (partner: number, cents: number, at: string, currency = "usd") =>
  t.db.raw
    .prepare(
      "INSERT INTO payouts (id, partner_id, amount_cents, currency, paypal_ref, paid_at, created_by) VALUES (?1, ?2, ?3, ?4, 'PP-' || ?1, ?5, 'a@x')",
    )
    .run(`po_${++n}`, partner, cents, currency, at)

describe("paid by year", () => {
  it("totals each partner's payouts in the year, by currency, by UTC date", async () => {
    const amy = t.partner({ name: "Amy", email: "a@example.com", paypal_email: "amy.pay@example.com" })
    const bob = t.partner({ name: "bob", email: "b@example.com" })
    paid(amy, 5000, "2025-01-01T00:00:00.000Z")
    paid(amy, 2500, "2025-12-31T23:59:59.999Z")
    paid(amy, 900, "2025-06-01T00:00:00.000Z", "eur")
    paid(bob, 7000, "2025-03-01T00:00:00.000Z")
    paid(bob, 1, "2026-01-01T00:00:00.000Z")
    paid(amy, 1, "2024-12-31T23:59:59.999Z")

    const { html } = await t.get("/admin/year?year=2025")
    expect(html).toContain("<h1>Paid in 2025</h1>")
    expect(textRowsAfter(html, "<h1>")).toEqual([
      ["Amy", "a@example.com", "amy.pay@example.com", "1", "€9.00"],
      ["Amy", "a@example.com", "amy.pay@example.com", "2", "$75.00"],
      ["bob", "b@example.com", "", "1", "$70.00"],
    ])
    expect(html).toContain(
      `Other years: <a href="/admin/year?year=2026">2026</a>, <a href="/admin/year?year=2024">2024</a>.`,
    )
    expect(html).toContain(`href="/admin/year.csv?year=2025"`)
  })

  it("opens on the latest year with a payout, and ignores a year that isn't one", async () => {
    const amy = t.partner({ name: "Amy", email: "a@example.com" })
    paid(amy, 5000, "2024-05-01T00:00:00.000Z")
    expect((await t.get("/admin/year")).html).toContain("<h1>Paid in 2024</h1>")
    expect((await t.get("/admin/year?year=%3Cb%3E")).html).toContain("<h1>Paid in 2024</h1>")
  })

  it("shows the current year and no download when nothing has been paid", async () => {
    const { html } = await t.get("/admin/year")
    expect(html).toContain(`<h1>Paid in ${new Date().getUTCFullYear()}</h1>`)
    expect(textRowsAfter(html, "<h1>")).toEqual([])
    expect(html).not.toContain("year.csv")
  })

  it("downloads the year as a file, with amounts as numbers", async () => {
    const amy = t.partner({ name: "Amy, Inc", email: "a@example.com", paypal_email: "amy.pay@example.com" })
    paid(amy, 5000, "2025-01-01T00:00:00.000Z")
    paid(amy, 2550, "2025-02-01T00:00:00.000Z")
    const res = await t.call("/admin/year.csv?year=2025")
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="partners-paid-2025.csv"`)
    expect(await res.text()).toBe(
      `partner,email,paypal_email,year,currency,payouts,paid\r\n"Amy, Inc",a@example.com,amy.pay@example.com,2025,USD,2,75.50\r\n`,
    )
  })

  it("downloads the year asked for, not the latest", async () => {
    const amy = t.partner({ name: "Amy", email: "a@example.com" })
    paid(amy, 5000, "2024-05-01T00:00:00.000Z")
    paid(amy, 9000, "2025-05-01T00:00:00.000Z")
    const res = await t.call("/admin/year.csv?year=2024")
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="partners-paid-2024.csv"`)
    expect(await res.text()).toMatch(/^Amy,.*,2024,USD,1,50\.00\r\n$/m)
    // Four digits and nothing else: the year goes in the file's name.
    for (const bad of ["x2024", "20245", '2024"; x="'])
      expect((await t.call(`/admin/year.csv?year=${encodeURIComponent(bad)}`)).headers.get("Content-Disposition")).toBe(
        `attachment; filename="partners-paid-2025.csv"`,
      )
  })

  it("needs the admin's sign-in", async () => {
    expect((await t.call("/admin/year", { jwt: null })).status).not.toBe(200)
    expect((await t.call("/admin/year.csv", { jwt: null })).status).not.toBe(200)
    expect((await t.call("/admin/unrecorded", { jwt: null })).status).not.toBe(200)
  })
})

describe("sales not recorded", () => {
  it("lists them newest first, escaped", async () => {
    await noteUnrecorded(t.env, "harbor", "pi_1", "no partner has this code", "nob<ody")
    await noteUnrecorded(t.env, "cadence", "in_2", "it names no product")
    t.db.raw.prepare("UPDATE unrecorded SET seen_at = '2026-02-01T00:00:00.000Z' WHERE sale = 'pi_1'").run()
    t.db.raw.prepare("UPDATE unrecorded SET seen_at = '2026-02-03T00:00:00.000Z' WHERE sale = 'in_2'").run()
    const { html } = await t.get("/admin/unrecorded")
    expect(textRowsAfter(html, "<h1>")).toEqual([
      ["2026-02-03", "Cadence Notes", "in_2", "—", "it names no product"],
      ["2026-02-01", "Harbor", "pi_1", "NOB&#60;ODY", "no partner has this code"],
    ])
  })

  it("says None when there are none", async () => {
    expect(textRowsAfter((await t.get("/admin/unrecorded")).html, "<h1>")).toEqual([])
  })
})

describe("the admin's address", () => {
  it("is remembered when a page is opened, for the emails the daily run sends", async () => {
    await t.get("/admin")
    expect(t.db.raw.prepare("SELECT value FROM settings WHERE name = 'origin'").get()).toEqual({ value: ORIGIN })
  })

  it("doesn't stop the page when it can't be stored", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    t.db.raw.exec("DROP TABLE settings")
    expect((await t.get("/admin")).status).toBe(200)
    expect(error).toHaveBeenCalledWith("[summary] the admin's address was not stored:", expect.any(String))
  })
})
