import { describe, expect, it, vi } from "vitest"
import { beforeStatement, location, ORIGIN, setupAdmin } from "./helpers/admin-harness"

const t = setupAdmin()

const one = (sql: string, ...params: (string | number | null)[]) => t.db.raw.prepare(sql).get(...params)
const all = (sql: string, ...params: (string | number | null)[]) => t.db.raw.prepare(sql).all(...params)
const count = (table: string) => (one(`SELECT COUNT(*) AS n FROM ${table}`) as { n: number }).n
const pending = (row: Record<string, string | number | null> = {}) =>
  t.partner({ name: "Pat", email: "pat@example.com", status: "pending", approved_at: null, ...row })

describe("the welcome email", () => {
  it("goes to the partner, with the admin as reply-to", async () => {
    t.env.ADMIN_EMAIL = "boss@works.example"
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    expect(t.email.sent[0]).toMatchObject({ to: "sarah@example.com", replyTo: "boss@works.example" })
  })

  it("carries a week-long welcome link on this origin", async () => {
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    expect(t.email.links()[0].startsWith(`${ORIGIN}/portal/login/`)).toBe(true)
    const link = one("SELECT purpose, created_at, expires_at FROM login_links") as Record<string, string>
    expect(link.purpose).toBe("welcome")
    expect(Date.parse(link.expires_at) - Date.parse(link.created_at)).toBe(7 * 86_400_000)
  })

  it("keeps other partners' welcome links when resending one", async () => {
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    await t.post("/admin/partners", { name: "Bob", email: "bob@example.com", code: "bobby" })
    await t.post("/admin/partners/1/invite", {})
    expect(all("SELECT partner_id FROM login_links ORDER BY partner_id")).toEqual([
      { partner_id: 1 },
      { partner_id: 2 },
    ])
  })

  it("sends no welcome if the partner's email changes before the link is made", async () => {
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const sent = t.email.sent.length
    t.env.DB = beforeStatement(t.db, /^INSERT INTO login_links/, () => {
      t.db.raw.exec("UPDATE partners SET email = 'new@example.com'; DELETE FROM login_links")
    })
    const res = await t.post("/admin/partners/1/invite", {})
    expect(location(res).err).toContain("The welcome email couldn't be sent.")
    expect(count("login_links")).toBe(0)
    expect(t.email.sent).toHaveLength(sent)
    expect(log).toHaveBeenCalledWith("[admin] no welcome link for partner 1: their email or status changed meanwhile")
  })

  it("sends the welcome even when voiding the old links fails", async () => {
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    t.env.DB = beforeStatement(t.db, /^DELETE FROM login_links WHERE partner_id = \? AND purpose = 'welcome'/, () => {
      t.db.raw.exec("CREATE TRIGGER no_delete BEFORE DELETE ON login_links BEGIN SELECT RAISE(ABORT, 'nope'); END")
    })
    const res = await t.post("/admin/partners/1/invite", {})
    expect(location(res).msg).toBe("Welcome email sent to sarah@example.com.")
    expect(log).toHaveBeenCalledWith("[admin] voiding welcome links failed:", "nope")
    expect(count("login_links")).toBe(2)
  })

  it("logs a welcome link that couldn't be made", async () => {
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    t.db.raw.exec("DROP TABLE login_links")
    const res = await t.post("/admin/partners/1/invite", {})
    expect(location(res).err).toBe("The welcome email couldn't be sent. Check EMAIL, EMAIL_FROM and the logs.")
    expect(log).toHaveBeenCalledWith("[admin] welcome link failed:", expect.stringMatching(/login_links/))
  })

  it("sends the welcome to a partner added by hand", async () => {
    const res = await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    expect(decodeURIComponent(res.headers.get("Location")!)).toContain("Welcome email sent")
    expect(t.email.sent).toHaveLength(1)
    expect(t.email.sent[0]).toMatchObject({ to: "sarah@example.com" })
    expect(t.email.sent[0].text).toContain("SARAH")
  })

  it("resends a welcome that failed at approval", async () => {
    delete t.env.EMAIL
    vi.spyOn(console, "error").mockImplementation(() => {})
    pending()
    const res = await t.post("/admin/partners/1/approve", { code: "pat-pod" })
    expect(decodeURIComponent(res.headers.get("Location")!)).toContain("welcome email failed")
    t.env.EMAIL = t.email
    const again = await t.post("/admin/partners/1/invite", {})
    expect(decodeURIComponent(again.headers.get("Location")!)).toContain("Welcome email sent")
    expect(t.email.links()).toHaveLength(1)
  })
})

describe("resending the welcome", () => {
  it("is only for an active partner", async () => {
    for (const status of ["pending", "disabled"]) {
      const id = t.partner({ email: `${status}@example.com`, status })
      t.db.raw
        .prepare("INSERT INTO codes (code, partner_id, created_at) VALUES (?, ?, '2026-01-01')")
        .run(`c-${status}`, id)
      const res = await t.post(`/admin/partners/${id}/invite`, {})
      expect(location(res)).toEqual({
        path: `/admin/partners/${id}`,
        msg: null,
        err: "Only an active partner can sign in.",
      })
    }
    expect(t.email.sent).toHaveLength(0)
  })

  it("needs a live code to send", async () => {
    const id = t.partner()
    t.db.raw
      .prepare(
        "INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES ('old1', ?, '2026-01-01', '2026-01-02')",
      )
      .run(id)
    const res = await t.post(`/admin/partners/${id}/invite`, {})
    expect(location(res)).toEqual({ path: `/admin/partners/${id}`, msg: null, err: "Give them a code first." })
    expect(t.email.sent).toHaveLength(0)
  })

  it("sends the live code", async () => {
    const id = t.partner()
    t.db.raw
      .prepare(
        "INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES ('old1', ?, '2026-01-01', '2026-01-02')",
      )
      .run(id)
    t.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('new1', ?, '2026-01-02')").run(id)
    const res = await t.post(`/admin/partners/${id}/invite`, {})
    expect(location(res)).toEqual({
      path: `/admin/partners/${id}`,
      msg: "Welcome email sent to sarah@example.com.",
      err: null,
    })
    expect(t.email.sent[0].text).toContain("NEW1")
    expect(t.email.sent[0].text).not.toContain("OLD1")
  })

  const linkPurposes = () =>
    (all("SELECT purpose FROM login_links ORDER BY purpose") as { purpose: string }[]).map((r) => r.purpose)

  /** A partner added through the form, who has also asked to change their email. */
  async function addWithEmailChangePending() {
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    t.db.raw
      .prepare(
        "INSERT INTO login_links (token_hash, partner_id, created_at, expires_at, purpose, new_email) VALUES ('change', 1, ?, ?, 'email_change', 'n@example.com')",
      )
      .run(new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString())
  }

  it("keeps every link when the resend fails", async () => {
    await addWithEmailChangePending()
    vi.spyOn(console, "error").mockImplementation(() => {})
    delete t.env.EMAIL
    const failed = await t.post("/admin/partners/1/invite", {})
    expect(decodeURIComponent(failed.headers.get("Location")!)).toContain("couldn't be sent")
    expect(linkPurposes()).toEqual(["email_change", "welcome"])
  })

  it("replaces only the welcome link on a resend", async () => {
    await addWithEmailChangePending()
    await t.post("/admin/partners/1/invite", {})
    expect(linkPurposes()).toEqual(["email_change", "welcome"])
  })

  it("voids the earlier welcome link when resending it", async () => {
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    await t.post("/admin/partners/1/invite", {})
    const [first, second] = t.email.links()
    expect(first).not.toBe(second)
    const hash = async (link: string) =>
      Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(link.split("/").at(-1)!))).toString(
        "hex",
      )
    const live = (t.db.raw.prepare("SELECT token_hash FROM login_links").all() as { token_hash: string }[]).map(
      (r) => r.token_hash,
    )
    expect(live).toEqual([await hash(second)])
  })
})
