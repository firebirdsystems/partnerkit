/** Accepting the program's own terms: the config, applications, the portal and the admin. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { checkProgram, configure, program } from "../src/config"
import { ACME, FORM, programPageHarness } from "./helpers/program-page-harness"
import { setupAdmin, textRowsAfter } from "./helpers/admin-harness"
import { type Harness, harness, location } from "./helpers/portal-harness"

const EXAMPLE = program()
const V1 = { url: "https://works.example/partners/terms", version: "2027-01-15" }
const V2 = { url: "https://works.example/partners/terms-2", version: "2027-06-01" }
afterEach(() => {
  configure(EXAMPLE)
  vi.restoreAllMocks()
})

describe("the agreement setting", () => {
  it("takes an https address and a version", () => {
    expect(() => checkProgram({ ...EXAMPLE, agreement: V1 })).not.toThrow()
  })
  it.each([
    [{ ...V1, url: "http://works.example/terms" }, "agreement.url"],
    [{ ...V1, version: "" }, "agreement.version"],
    [{ ...V1, version: "two words" }, "agreement.version"],
    [{ ...V1, version: "1".repeat(41) }, "agreement.version"],
    [{ ...V1, date: "x" }, "agreement.date is not a setting"],
    ["https://works.example/terms", "agreement must be an object"],
  ])("refuses %j", (agreement, message) => {
    expect(() => checkProgram({ ...EXAMPLE, agreement: agreement as never })).toThrow(message)
  })
})

describe("an application", () => {
  let h: ReturnType<typeof programPageHarness>
  const rows = () => h.db.raw.prepare("SELECT * FROM agreements").all()
  const applied = () => (h.db.raw.prepare("SELECT COUNT(*) AS n FROM partners").get() as { n: number }).n
  beforeEach(() => {
    h = programPageHarness()
    configure({ ...ACME, agreement: V1 })
  })

  it("has a required checkbox on the built-in page, only with an agreement", async () => {
    const html = await (await h.call("/program")).text()
    expect(html).toContain(`<input type="checkbox" name="agreement" value="2027-01-15" required>`)
    expect(html).toContain(`href="${V1.url}"`)
    configure(ACME)
    expect(await (await h.call("/program")).text()).not.toContain("agreement")
  })

  it("records the version, address, email and time", async () => {
    expect((await h.apply({ ...FORM, agreement: V1.version })).status).toBe(303)
    expect(rows()).toEqual([
      {
        partner_id: 1,
        version: V1.version,
        url: V1.url,
        email: FORM.email,
        accepted_at: expect.stringMatching(/^\d{4}-/),
        accepted_in: "application",
      },
    ])
  })

  it.each([undefined, "on", "2026-01-01"])("is refused with the checkbox sending %s", async (agreement) => {
    const res = await h.apply({ ...FORM, ...(agreement && { agreement }) })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("Please agree to the partner terms")
    expect(applied()).toBe(0)
  })

  it("can't accept for a partner already on file", async () => {
    configure(ACME)
    await h.apply(FORM)
    h.db.raw.prepare("UPDATE partners SET created_at = '2026-01-01T00:00:00.000Z'").run()
    configure({ ...ACME, agreement: V1 })
    expect((await h.apply({ ...FORM, agreement: V1.version })).status).toBe(303)
    expect(applied()).toBe(1)
    expect(rows()).toEqual([])
  })

  it("needs and records nothing without an agreement", async () => {
    configure(ACME)
    expect((await h.apply({ ...FORM, agreement: "x" })).status).toBe(303)
    expect(rows()).toEqual([])
  })
})

describe("the portal", () => {
  let h: Harness
  let cookie: string
  const text = async (path: string) => (await h.call(path, { cookie })).text()
  const accept = (form: Record<string, string> = { version: V1.version, agree: "1" }, as = cookie) =>
    h.post("/portal/agreement", form, { cookie: as })
  const versions = () => h.db.raw.prepare("SELECT version, accepted_in, email FROM agreements ORDER BY version").all()
  beforeEach(async () => {
    h = harness()
    h.addPartner()
    cookie = await h.signIn()
    configure({ ...EXAMPLE, agreement: V1 })
  })

  it("asks until the partner accepts, and still shows everything", async () => {
    for (const path of ["/portal", "/portal/links", "/portal/campaigns", "/portal/account"])
      expect(await text(path), path).toContain('action="/portal/agreement"')
    expect(await text("/portal")).toContain("Lifetime")
    expect(await text("/portal/referrals.csv")).not.toContain("agreement")
    expect(await text("/portal/account")).toContain("not accepted yet")
    expect(location(await accept())).toContain("recorded that you accept")
    expect(versions()).toEqual([{ version: V1.version, accepted_in: "portal", email: "sarah@example.com" }])
    expect(await text("/portal")).not.toContain('action="/portal/agreement"')
    expect(await text("/portal/account")).toContain("you accepted them on")
  })

  it("asks again for a new version and keeps the old record", async () => {
    await accept()
    configure({ ...EXAMPLE, agreement: V2 })
    expect(await text("/portal")).toContain("Our partner terms have changed.")
    await accept({ version: V2.version, agree: "1" })
    expect(versions()).toHaveLength(2)
    expect(await text("/portal")).not.toContain('action="/portal/agreement"')
  })

  it("refuses an old version, an unticked box and another site's form", async () => {
    expect(location(await accept({ version: "old", agree: "1" }))).toContain("changed after that page loaded")
    expect(location(await accept({ version: V1.version }))).toContain("Tick the box")
    const cross = await h.post(
      "/portal/agreement",
      { version: V1.version, agree: "1" },
      { cookie, origin: "https://evil.example" },
    )
    expect(cross.status).toBe(403)
    expect((await accept(undefined, "")).status).toBe(403)
    expect(versions()).toEqual([])
  })

  it("keeps the first record when accepted twice", async () => {
    await accept()
    h.db.raw.prepare("UPDATE agreements SET accepted_at = 'first'").run()
    expect((await accept()).status).toBe(303)
    expect(h.db.raw.prepare("SELECT accepted_at FROM agreements").all()).toEqual([{ accepted_at: "first" }])
  })

  it("says when the acceptance came with the application", async () => {
    await accept()
    h.db.raw.prepare("UPDATE agreements SET accepted_in = 'application'").run()
    expect(await text("/portal/account")).toContain("you accepted them when you applied, on")
  })

  it("asks nothing without an agreement", async () => {
    configure(EXAMPLE)
    expect(await text("/portal/account")).not.toContain("artner terms")
    expect(location(await accept())).toContain("no terms to accept")
  })
})

describe("the admin", () => {
  const t = setupAdmin()

  it("shows who has accepted the current version, and each acceptance", async () => {
    configure({ ...EXAMPLE, agreement: V2 })
    const a = t.partner()
    const b = t.partner({ name: "Ben", email: "ben@example.com" })
    const add = t.db.raw.prepare("INSERT INTO agreements VALUES (?, ?, ?, 'then@example.com', ?, 'portal')")
    add.run(a, V2.version, V2.url, "2027-06-02T00:00:00.000Z")
    add.run(b, V1.version, V1.url, "2027-01-16T00:00:00.000Z")
    const rows = textRowsAfter((await t.get("/admin")).html, "<h2>Partners</h2>")
    expect(rows.map((r) => [r[0], r[6]])).toEqual([
      ["Ben", "not accepted"],
      ["Sarah", "accepted"],
    ])
    const ben = (await t.get(`/admin/partners/${b}`)).html
    expect(ben).toContain("They haven't accepted the current version, 2027-06-01")
    expect(textRowsAfter(ben, "<h2>Partner terms</h2>")).toEqual([
      [V1.version, "2027-01-16T00:00:00.000Z", "the portal", "then@example.com", V1.url],
    ])
    expect((await t.get(`/admin/partners/${a}`)).html).not.toContain("They haven't accepted")
  })
})
