import { describe, expect, it, vi } from "vitest"
import { beforeFirstBatch, beforeStatement, location, ORIGIN, setupAdmin } from "./helpers/admin-harness"

const t = setupAdmin()

const one = (sql: string, ...params: (string | number | null)[]) => t.db.raw.prepare(sql).get(...params)
const all = (sql: string, ...params: (string | number | null)[]) => t.db.raw.prepare(sql).all(...params)
const count = (table: string) => (one(`SELECT COUNT(*) AS n FROM ${table}`) as { n: number }).n
const pending = (row: Record<string, string | number | null> = {}) =>
  t.partner({ name: "Pat", email: "pat@example.com", status: "pending", approved_at: null, ...row })

const CODE_HELP = "Codes are 4–64 letters, digits, - or _."

describe("approving", () => {
  it("approves with the code given", async () => {
    const id = pending()
    const res = await t.post(`/admin/partners/${id}/approve`, { code: "Pat-Pod" })
    expect(location(res)).toEqual({
      path: "/admin",
      msg: "Approved Pat with code PAT-POD. Welcome email sent.",
      err: null,
    })
    const p = one("SELECT status, approved_at FROM partners") as Record<string, string>
    expect(p.status).toBe("active")
    expect(one("SELECT created_at FROM codes")).toEqual({ created_at: p.approved_at })
  })

  it("still approves when the welcome email fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    delete t.env.EMAIL
    const id = pending()
    const res = await t.post(`/admin/partners/${id}/approve`, { code: "patpod" })
    expect(location(res)).toEqual({
      path: "/admin",
      msg: null,
      err: "Approved Pat with code PATPOD. The welcome email failed; use Resend welcome on their page.",
    })
    expect(one("SELECT status FROM partners")).toEqual({ status: "active" })
  })

  it("approves only a pending or declined application", async () => {
    for (const status of ["active", "disabled"]) {
      const id = t.partner({ email: `${status}@example.com`, status })
      const res = await t.post(`/admin/partners/${id}/approve`, { code: `c-${status}` })
      expect(location(res)).toEqual({
        path: `/admin/partners/${id}`,
        msg: null,
        err: "Only a pending or declined application can be approved.",
      })
    }
    expect(count("codes")).toBe(0)
  })

  it("refuses a bad code, leaving the application pending", async () => {
    const id = pending()
    const res = await t.post(`/admin/partners/${id}/approve`, { code: "x" })
    expect(location(res)).toEqual({ path: `/admin/partners/${id}`, msg: null, err: CODE_HELP })
    expect(one("SELECT status, approved_at FROM partners")).toEqual({ status: "pending", approved_at: null })
  })

  it("refuses a taken code, leaving the application pending", async () => {
    const other = t.partner()
    t.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('taken', ?, '2026-01-01')").run(other)
    const id = pending()
    const res = await t.post(`/admin/partners/${id}/approve`, { code: "TAKEN" })
    expect(location(res)).toEqual({ path: `/admin/partners/${id}`, msg: null, err: "The code TAKEN is taken." })
    expect(one("SELECT status, approved_at FROM partners WHERE id = ?", id)).toEqual({
      status: "pending",
      approved_at: null,
    })
    expect(t.email.sent).toHaveLength(0)
  })

  it("throws on any other database error", async () => {
    const id = pending()
    t.db.raw.exec("DROP TABLE codes")
    await expect(t.post(`/admin/partners/${id}/approve`, { code: "patpod" })).rejects.toThrow(/codes/)
  })

  it("leaves alone an approval another request made first", async () => {
    const id = pending()
    t.env.DB = beforeFirstBatch(t.db, () => {
      t.db.raw.prepare("UPDATE partners SET status = 'active', approved_at = '2026-01-01T00:00:00Z'").run()
      t.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('theirs', ?, '2026-01-01')").run(id)
    })
    const res = await t.post(`/admin/partners/${id}/approve`, { code: "mine" })
    expect(location(res)).toEqual({
      path: `/admin/partners/${id}`,
      msg: null,
      err: "Already approved by another request; check the code shown here.",
    })
    expect(all("SELECT code FROM codes")).toEqual([{ code: "theirs" }])
    expect(t.email.sent).toHaveLength(0)
  })

  it("approves an application with a code", async () => {
    pending()
    const res = await t.post("/admin/partners/1/approve", { code: "PAT-POD" })
    expect(res.headers.get("Location")).toContain("msg=")
    expect(one("SELECT status FROM partners WHERE id = 1")).toEqual({ status: "active" })
    expect(one("SELECT code FROM codes WHERE partner_id = 1")).toEqual({ code: "pat-pod" })
  })

  it("emails the welcome with a week-long sign-in link", async () => {
    pending()
    await t.post("/admin/partners/1/approve", { code: "PAT-POD" })
    expect(t.email.sent).toHaveLength(1)
    expect(t.email.sent[0]).toMatchObject({ to: "pat@example.com" })
    expect(t.email.sent[0].text).toContain("PAT-POD")
    expect(t.email.links()[0]).toMatch(new RegExp(`^${ORIGIN}/portal/login/`))
    // An ordinary sign-in link lasts 15 minutes.
    const { expires_at } = one("SELECT expires_at FROM login_links") as { expires_at: string }
    expect(Date.parse(expires_at) - Date.now()).toBeGreaterThan(6 * 86_400_000)
  })

  it("still approves when the welcome link can't be made", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    pending()
    t.db.raw.exec("DROP TABLE login_links")
    const res = await t.post("/admin/partners/1/approve", { code: "pat-pod" })
    expect(res.status).toBe(303)
    expect(decodeURIComponent(res.headers.get("Location")!)).toContain("welcome email failed")
    expect(t.db.raw.prepare("SELECT status FROM partners WHERE id = 1").get()).toEqual({ status: "active" })
  })

  it("doesn't report a taken code on a double-submitted approve", async () => {
    pending()
    await t.post("/admin/partners/1/approve", { code: "pat-pod" })
    const second = await t.post("/admin/partners/1/approve", { code: "pat-pod" })
    expect(decodeURIComponent(second.headers.get("Location")!)).not.toContain("taken")
    expect(t.db.raw.prepare("SELECT COUNT(*) AS n FROM codes").get()).toEqual({ n: 1 })
  })
})

describe("declining", () => {
  it("disables the application, adding the date after its notes", async () => {
    const id = pending({ notes: "Runs a podcast." })
    const res = await t.post(`/admin/partners/${id}/decline`, {})
    expect(location(res)).toEqual({ path: "/admin", msg: "Declined Pat.", err: null })
    const today = new Date().toISOString().slice(0, 10)
    expect(one("SELECT status, notes, approved_at FROM partners")).toEqual({
      status: "disabled",
      notes: `Runs a podcast.\nDeclined ${today}.`,
      approved_at: null,
    })
  })

  it("notes the decline alone on an application without notes", async () => {
    const id = pending()
    await t.post(`/admin/partners/${id}/decline`, {})
    // No leading newline: SQLite's trim() strips only spaces, so the SQL trims char(10) as well.
    const { notes } = one("SELECT notes FROM partners") as { notes: string }
    expect(notes).toBe(`Declined ${new Date().toISOString().slice(0, 10)}.`)
  })

  it("declines only a pending application", async () => {
    const id = t.partner()
    const res = await t.post(`/admin/partners/${id}/decline`, {})
    expect(location(res)).toEqual({
      path: `/admin/partners/${id}`,
      msg: null,
      err: "Only a pending application can be declined.",
    })
    expect(one("SELECT status FROM partners")).toEqual({ status: "active" })
  })

  it("reports an application another request handled first", async () => {
    const id = pending()
    t.env.DB = beforeStatement(t.db, /^UPDATE partners SET status = 'disabled'/, () => {
      t.db.raw.prepare("UPDATE partners SET status = 'active', approved_at = '2026-01-01'").run()
    })
    const res = await t.post(`/admin/partners/${id}/decline`, {})
    expect(location(res)).toEqual({
      path: `/admin/partners/${id}`,
      msg: null,
      err: "Already handled by another request.",
    })
    expect(one("SELECT status, notes FROM partners")).toEqual({ status: "active", notes: null })
  })

  it("can be undone by approving, with a code and the welcome email", async () => {
    const id = pending()
    await t.post(`/admin/partners/${id}/decline`, {})
    expect(location(await t.post(`/admin/partners/${id}/approve`, { code: "pat-pod" })).msg).toMatch(/^Approved Pat /)
    expect(one("SELECT status, approved_at IS NOT NULL AS approved FROM partners")).toEqual({
      status: "active",
      approved: 1,
    })
    expect(one("SELECT code, partner_id FROM codes")).toEqual({ code: "pat-pod", partner_id: id })
    expect(t.email.sent).toHaveLength(1)
  })

  it("isn't how a partner disabled after approval comes back", async () => {
    const id = t.partner({ status: "disabled" })
    expect(location(await t.post(`/admin/partners/${id}/approve`, { code: "pat-pod" })).err).toBe(
      "Only a pending or declined application can be approved.",
    )
    expect(one("SELECT status FROM partners")).toEqual({ status: "disabled" })
  })

  it("won't re-enable an application after declining it", async () => {
    pending()
    await t.post("/admin/partners/1/decline", {})
    const res = await t.post("/admin/partners/1/status", { status: "active" })
    expect(res.headers.get("Location")).toContain("err=")
    expect(t.db.raw.prepare("SELECT status FROM partners WHERE id = 1").get()).toEqual({ status: "disabled" })
  })

  it("never re-enables a declined application", async () => {
    t.db.raw
      .prepare(
        "INSERT INTO partners (name, email, status, created_at) VALUES ('Pat', 'pat@example.com', 'disabled', ?)",
      )
      .run(new Date().toISOString())
    expect(await (await t.call("/admin/partners/1")).text()).not.toContain("Re-enable")
    const res = await t.post("/admin/partners/1/status", { status: "active" })
    expect(decodeURIComponent(res.headers.get("Location")!)).toContain("declined")
    expect(t.db.raw.prepare("SELECT status FROM partners").get()).toEqual({ status: "disabled" })
  })
})
