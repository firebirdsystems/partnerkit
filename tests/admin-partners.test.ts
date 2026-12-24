import { describe, expect, it, vi } from "vitest"
import { beforeFirstBatch, location, setupAdmin } from "./helpers/admin-harness"

const t = setupAdmin()

const one = (sql: string, ...params: (string | number | null)[]) => t.db.raw.prepare(sql).get(...params)
const all = (sql: string, ...params: (string | number | null)[]) => t.db.raw.prepare(sql).all(...params)
const count = (table: string) => (one(`SELECT COUNT(*) AS n FROM ${table}`) as { n: number }).n
const pending = (row: Record<string, string | number | null> = {}) =>
  t.partner({ name: "Pat", email: "pat@example.com", status: "pending", approved_at: null, ...row })
const addSession = (partnerId: number, hash = "s") =>
  t.db.raw
    .prepare(
      "INSERT INTO sessions (token_hash, partner_id, created_at, expires_at) VALUES (?, ?, '2026-01-01', '2099-01-01')",
    )
    .run(hash, partnerId)

const CODE_HELP = "Codes are 4–64 letters, digits, - or _."
const FIELDS_HELP = "A name (one line, up to 200 characters) and a valid email are required."

describe("adding a partner", () => {
  it("adds the partner active and approved, with emails lowercased", async () => {
    const before = Date.now()
    const res = await t.post("/admin/partners", {
      name: "Sarah",
      email: " Sarah@Example.com ",
      paypal_email: "PP@Example.com",
      code: "Sarah-1",
    })
    expect(location(res)).toEqual({
      path: "/admin",
      msg: "Added Sarah with code SARAH-1. Welcome email sent.",
      err: null,
    })
    const p = one("SELECT * FROM partners") as Record<string, string>
    expect(p).toMatchObject({
      name: "Sarah",
      email: "sarah@example.com",
      paypal_email: "pp@example.com",
      status: "active",
    })
    expect(p.approved_at).toBe(p.created_at)
    expect(Date.parse(p.created_at)).toBeGreaterThanOrEqual(before - 1)
    expect(all("SELECT code, partner_id, disabled_at FROM codes")).toEqual([
      { code: "sarah-1", partner_id: 1, disabled_at: null },
    ])
  })

  it("stores no PayPal email when none is given", async () => {
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    expect(one("SELECT paypal_email FROM partners")).toEqual({ paypal_email: null })
  })

  it("adds nothing when a field or the code is invalid", async () => {
    const cases: [Record<string, string>, string][] = [
      [{ name: "", email: "s@example.com", code: "sarah" }, FIELDS_HELP],
      [{ name: "S", email: "nope", code: "sarah" }, FIELDS_HELP],
      [{ name: "S", email: "s@example.com", paypal_email: "nope", code: "sarah" }, FIELDS_HELP],
      [{ name: "S", email: "s@example.com", code: "abc" }, CODE_HELP],
      [{ name: "S", email: "s@example.com", code: "sa rah" }, CODE_HELP],
      [{ name: "S", email: "s@example.com" }, CODE_HELP],
    ]
    for (const [form, help] of cases) {
      expect(location(await t.post("/admin/partners", form)), JSON.stringify(form)).toEqual({
        path: "/admin",
        msg: null,
        err: help,
      })
    }
    expect(count("partners")).toBe(0)
    expect(t.email.sent).toHaveLength(0)
  })

  it("refuses an email that is already taken", async () => {
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    const res = await t.post("/admin/partners", { name: "Imposter", email: "SARAH@example.com", code: "other" })
    expect(location(res)).toEqual({ path: "/admin", msg: null, err: "That email or code is already taken." })
    expect(all("SELECT code FROM codes")).toEqual([{ code: "sarah" }])
    expect(t.email.sent).toHaveLength(1)
  })

  it("throws on a database error other than a taken email or code", async () => {
    t.db.raw.exec("DROP TABLE codes")
    await expect(
      t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" }),
    ).rejects.toThrow(/codes/)
  })

  it("still adds the partner when the welcome email fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    delete t.env.EMAIL_FROM
    const res = await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    expect(location(res)).toEqual({
      path: "/admin",
      msg: null,
      err: "Added Sarah with code SARAH. The welcome email failed; use Resend welcome on their page.",
    })
    expect(count("partners")).toBe(1)
    expect(count("login_links")).toBe(0)
  })

  it("adds a partner with a code", async () => {
    const res = await t.post("/admin/partners", { name: "Sarah", email: "Sarah@Example.com", code: "SARAH" })
    expect(res.status).toBe(303)
    expect(one("SELECT p.email, p.status, c.code FROM partners p JOIN codes c ON c.partner_id = p.id")).toEqual({
      email: "sarah@example.com",
      status: "active",
      code: "sarah",
    })
  })

  it("refuses a code that is already taken", async () => {
    await t.post("/admin/partners", { name: "Sarah", email: "Sarah@Example.com", code: "SARAH" })
    const dup = await t.post("/admin/partners", { name: "Other", email: "other@example.com", code: "sarah" })
    expect(dup.headers.get("Location")).toContain("err=")
    expect(count("partners")).toBe(1)
  })
})

describe("editing", () => {
  it("saves the name, emails and notes", async () => {
    const id = t.partner({ notes: "old" })
    const res = await t.post(`/admin/partners/${id}/edit`, {
      name: "Sarah S",
      email: "SARAH@example.com",
      paypal_email: "PP@x.com",
      notes: " vip ",
    })
    expect(location(res)).toEqual({ path: `/admin/partners/${id}`, msg: "Saved.", err: null })
    expect(one("SELECT name, email, paypal_email, notes FROM partners")).toEqual({
      name: "Sarah S",
      email: "sarah@example.com",
      paypal_email: "pp@x.com",
      notes: "vip",
    })
  })

  it("keeps the partner signed in when the email stays the same", async () => {
    const id = t.partner()
    addSession(id)
    await t.post(`/admin/partners/${id}/edit`, { name: "Sarah S", email: "SARAH@example.com" })
    expect(count("sessions")).toBe(1)
  })

  it("stores blank notes and PayPal email as null", async () => {
    const id = t.partner({ notes: "old", paypal_email: "pp@x.com" })
    await t.post(`/admin/partners/${id}/edit`, {
      name: "Sarah",
      email: "sarah@example.com",
      paypal_email: "",
      notes: "",
    })
    expect(one("SELECT paypal_email, notes FROM partners")).toEqual({ paypal_email: null, notes: null })
  })

  it("ends a portal hold when the admin sets a different PayPal email", async () => {
    const id = t.partner({
      paypal_email: "new@x.com",
      paypal_previous_email: "old@x.com",
      paypal_changed_at: new Date().toISOString(),
    })
    await t.post(`/admin/partners/${id}/edit`, {
      name: "Sarah",
      email: "sarah@example.com",
      paypal_email: "third@x.com",
    })
    expect(one("SELECT paypal_email, paypal_changed_at, paypal_previous_email FROM partners")).toEqual({
      paypal_email: "third@x.com",
      paypal_changed_at: null,
      paypal_previous_email: null,
    })
  })

  it("refuses invalid fields, changing nothing", async () => {
    const id = t.partner()
    for (const form of [
      { name: "", email: "sarah@example.com" },
      { name: "S", email: "bad" },
      { name: "S\nX", email: "sarah@example.com" },
    ]) {
      const res = await t.post(`/admin/partners/${id}/edit`, form)
      expect(location(res)).toEqual({ path: `/admin/partners/${id}`, msg: null, err: FIELDS_HELP })
    }
    expect(one("SELECT name, email FROM partners")).toEqual({ name: "Sarah", email: "sarah@example.com" })
  })

  it("refuses another partner's email, revoking nothing", async () => {
    const id = t.partner()
    t.partner({ email: "bob@example.com" })
    addSession(id)
    const res = await t.post(`/admin/partners/${id}/edit`, { name: "Sarah", email: "bob@example.com" })
    expect(location(res)).toEqual({ path: `/admin/partners/${id}`, msg: null, err: "Another partner has that email." })
    expect(one("SELECT email FROM partners WHERE id = ?", id)).toEqual({ email: "sarah@example.com" })
    expect(count("sessions")).toBe(1)
  })

  it("throws on any other database error", async () => {
    const id = t.partner()
    t.db.raw.exec("CREATE TRIGGER no_edit BEFORE UPDATE ON partners BEGIN SELECT RAISE(ABORT, 'locked'); END")
    await expect(t.post(`/admin/partners/${id}/edit`, { name: "S", email: "sarah@example.com" })).rejects.toThrow(
      "locked",
    )
  })

  const liveFeedTokens = () => all("SELECT token_hash FROM feed_tokens WHERE revoked_at IS NULL ORDER BY token_hash")

  /** A partner with two feed tokens, beside another partner with one; returns the first one's id. */
  function withFeedTokens() {
    const id = t.partner()
    const other = t.partner({ email: "other@example.com" })
    t.db.raw
      .prepare(
        "INSERT INTO feed_tokens (token_hash, partner_id, created_at, label) VALUES ('f1', ?1, '2026-01-01', 'a'), ('f2', ?1, '2026-01-01', 'b'), ('o', ?2, '2026-01-01', 'a')",
      )
      .run(id, other)
    return id
  }

  describe("a form older than the partner's own email change", () => {
    const STALE = "Their email or PayPal email changed after this page loaded. Check the details and save again."
    const email = (id: number) => (one("SELECT email FROM partners WHERE id = ?", id) as { email: string }).email

    it("shows both emails in a hidden field of the edit form", async () => {
      const id = t.partner()
      expect((await t.get(`/admin/partners/${id}`)).html).toContain(
        '<input type="hidden" name="shown" value="sarah@example.com">',
      )
    })

    it("is refused, so it can't put the old email back", async () => {
      const id = t.partner({ email: "new@example.com" })
      addSession(id, "s1")
      const res = await t.post(`/admin/partners/${id}/edit`, {
        name: "Sarah",
        email: "sarah@example.com",
        shown: "sarah@example.com",
        notes: "a note",
      })
      expect(location(res).err).toBe(STALE)
      expect(email(id)).toBe("new@example.com")
      expect(all("SELECT token_hash FROM sessions")).toHaveLength(1)
    })

    it("is refused if the email changes between the read and the save", async () => {
      const id = t.partner()
      t.env.DB = beforeFirstBatch(t.db, () => t.db.raw.exec("UPDATE partners SET email = 'new@example.com'"))
      const res = await t.post(`/admin/partners/${id}/edit`, { name: "Sarah S", email: "sarah@example.com" })
      expect(location(res).err).toBe(STALE)
      expect(one("SELECT name, email FROM partners WHERE id = ?", id)).toEqual({
        name: "Sarah",
        email: "new@example.com",
      })
    })

    it("is refused, so it can't put an old PayPal email back or end its hold", async () => {
      const id = t.partner({ paypal_email: "new.pay@example.com", paypal_changed_at: "2026-06-01" })
      const res = await t.post(`/admin/partners/${id}/edit`, {
        name: "Sarah",
        email: "sarah@example.com",
        paypal_email: "",
        shown: "sarah@example.com",
      })
      expect(location(res).err).toBe(STALE)
      expect(one("SELECT paypal_email, paypal_changed_at FROM partners WHERE id = ?", id)).toEqual({
        paypal_email: "new.pay@example.com",
        paypal_changed_at: "2026-06-01",
      })
    })

    it("is refused if the PayPal email changes between the read and the save", async () => {
      const id = t.partner()
      t.env.DB = beforeFirstBatch(t.db, () => t.db.raw.exec("UPDATE partners SET paypal_email = 'new.pay@example.com'"))
      const res = await t.post(`/admin/partners/${id}/edit`, { name: "Sarah S", email: "sarah@example.com" })
      expect(location(res).err).toBe(STALE)
      expect(one("SELECT name FROM partners WHERE id = ?", id)).toEqual({ name: "Sarah" })
    })

    it("shows a PayPal email after the sign-in email, and saves from that form", async () => {
      const id = t.partner({ paypal_email: "pay@example.com" })
      expect((await t.get(`/admin/partners/${id}`)).html).toContain(
        'name="shown" value="sarah@example.com pay@example.com"',
      )
      const res = await t.post(`/admin/partners/${id}/edit`, {
        name: "Sarah S",
        email: "sarah@example.com",
        paypal_email: "pay@example.com",
        shown: "sarah@example.com pay@example.com",
      })
      expect(location(res).msg).toBe("Saved.")
    })

    it("saves when the form shows the current email", async () => {
      const id = t.partner()
      const res = await t.post(`/admin/partners/${id}/edit`, {
        name: "Sarah S",
        email: "sarah@example.com",
        shown: "sarah@example.com",
      })
      expect(location(res).msg).toBe("Saved.")
    })
  })

  it("keeps feed tokens when the email stays the same", async () => {
    const id = withFeedTokens()
    await t.post(`/admin/partners/${id}/edit`, { name: "Sarah S", email: "sarah@example.com" })
    expect(liveFeedTokens()).toHaveLength(3)
  })

  it("revokes only this partner's feed tokens when the email changes", async () => {
    const id = withFeedTokens()
    const res = await t.post(`/admin/partners/${id}/edit`, { name: "Sarah", email: "new@example.com" })
    expect(location(res).msg).toBe(
      "Saved. The new email applies at once; their sessions, sign-in links, feed tokens and connected sites were revoked, so they sign in afresh with it and set those up again.",
    )
    expect(liveFeedTokens()).toEqual([{ token_hash: "o" }])
  })

  it("revokes only this partner's sessions when the email changes", async () => {
    const id = t.partner()
    const other = t.partner({ email: "bob@example.com" })
    addSession(id, "s1")
    addSession(other, "s2")
    await t.post(`/admin/partners/${id}/edit`, { name: "Sarah", email: "new@example.com" })
    expect(all("SELECT token_hash FROM sessions")).toEqual([{ token_hash: "s2" }])
  })

  const sessionsAndLinks = () =>
    one("SELECT (SELECT COUNT(*) FROM sessions) AS s, (SELECT COUNT(*) FROM login_links) AS l")

  /** A partner added through the form, signed in, who has also asked to change their email. */
  async function signedInWithEmailChangePending() {
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    const stamp = new Date().toISOString()
    const later = new Date(Date.now() + 86_400_000).toISOString()
    t.db.raw
      .prepare("INSERT INTO sessions (token_hash, partner_id, created_at, expires_at) VALUES ('s', 1, ?, ?)")
      .run(stamp, later)
    t.db.raw
      .prepare(
        "INSERT INTO login_links (token_hash, partner_id, created_at, expires_at, purpose, new_email) VALUES ('l', 1, ?, ?, 'email_change', 'evil@example.com')",
      )
      .run(stamp, later)
  }

  it("keeps sessions and sign-in links when the email stays the same", async () => {
    await signedInWithEmailChangePending()
    await t.post("/admin/partners/1/edit", { name: "Sarah S", email: "sarah@example.com" })
    // Two links: the welcome from adding the partner, and the pending email change.
    expect(sessionsAndLinks()).toEqual({ s: 1, l: 2 })
  })

  it("revokes sessions and sign-in links when the email changes", async () => {
    await signedInWithEmailChangePending()
    const res = await t.post("/admin/partners/1/edit", { name: "Sarah S", email: "sarah@new.example" })
    expect(decodeURIComponent(res.headers.get("Location")!)).toContain("revoked")
    expect(sessionsAndLinks()).toEqual({ s: 0, l: 0 })
    expect(one("SELECT email FROM partners")).toEqual({ email: "sarah@new.example" })
  })
})

describe("status", () => {
  it("disables one partner, revoking their sessions and feed token", async () => {
    const id = t.partner()
    const other = t.partner({ email: "bob@example.com" })
    for (const pid of [id, other]) {
      addSession(pid, `s${pid}`)
      t.db.raw
        .prepare("INSERT INTO feed_tokens (token_hash, partner_id, created_at) VALUES (?, ?, '2026-01-01')")
        .run(`f${pid}`, pid)
    }
    const before = Date.now()
    const res = await t.post(`/admin/partners/${id}/status`, { status: "disabled" })
    expect(location(res)).toEqual({
      path: `/admin/partners/${id}`,
      err: null,
      msg: "Disabled. Their sessions, feed tokens and connected sites are revoked, and new sales naming their codes are ignored.",
    })
    expect(one("SELECT status FROM partners WHERE id = ?", id)).toEqual({ status: "disabled" })
    expect(one("SELECT status FROM partners WHERE id = ?", other)).toEqual({ status: "active" })
    expect(all("SELECT token_hash FROM sessions")).toEqual([{ token_hash: `s${other}` }])
    const feed = all("SELECT token_hash, revoked_at FROM feed_tokens ORDER BY token_hash") as {
      token_hash: string
      revoked_at: string | null
    }[]
    expect(Date.parse(feed[0].revoked_at!)).toBeGreaterThanOrEqual(before - 1)
    expect(feed[1].revoked_at).toBeNull()
  })

  it("re-enables an approved partner, keeping their newer sessions", async () => {
    const id = t.partner({ status: "disabled" })
    addSession(id)
    const res = await t.post(`/admin/partners/${id}/status`, { status: "active" })
    expect(location(res)).toEqual({
      path: `/admin/partners/${id}`,
      msg: "Re-enabled. They sign in afresh, and set up any feed token or connected site again.",
      err: null,
    })
    expect(one("SELECT status FROM partners")).toEqual({ status: "active" })
    expect(count("sessions")).toBe(1)
  })

  it("refuses to change a pending application's status", async () => {
    const id = pending()
    for (const status of ["active", "disabled"]) {
      expect(location(await t.post(`/admin/partners/${id}/status`, { status })).err).toBe("Not a valid change.")
    }
    expect(one("SELECT status FROM partners")).toEqual({ status: "pending" })
  })

  it("refuses a status other than active or disabled", async () => {
    const id = t.partner()
    for (const status of ["pending", "", "ACTIVE"]) {
      expect(location(await t.post(`/admin/partners/${id}/status`, { status })).err, status).toBe("Not a valid change.")
    }
    expect(one("SELECT status FROM partners")).toEqual({ status: "active" })
  })

  it("lets a declined application be disabled again", async () => {
    const id = t.partner({ status: "disabled", approved_at: null })
    expect(location(await t.post(`/admin/partners/${id}/status`, { status: "disabled" })).msg).toMatch(/^Disabled\./)
  })

  it("re-enabling revives no session, link or feed token revoked on disable", async () => {
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    const stamp = new Date().toISOString()
    const later = new Date(Date.now() + 86_400_000).toISOString()
    t.db.raw
      .prepare("INSERT INTO sessions (token_hash, partner_id, created_at, expires_at) VALUES ('s', 1, ?, ?)")
      .run(stamp, later)
    t.db.raw
      .prepare("INSERT INTO login_links (token_hash, partner_id, created_at, expires_at) VALUES ('l', 1, ?, ?)")
      .run(stamp, later)
    t.db.raw.prepare("INSERT INTO feed_tokens (token_hash, partner_id, created_at) VALUES ('f', 1, ?)").run(stamp)
    await t.post("/admin/partners/1/status", { status: "disabled" })
    await t.post("/admin/partners/1/status", { status: "active" })
    expect(
      t.db.raw
        .prepare(
          "SELECT (SELECT COUNT(*) FROM sessions) AS s, (SELECT COUNT(*) FROM login_links) AS l, (SELECT COUNT(*) FROM feed_tokens WHERE revoked_at IS NULL) AS f",
        )
        .get(),
    ).toEqual({ s: 0, l: 0, f: 0 })
  })
})

it("answers 404 to an action there isn't", async () => {
  const id = t.partner()
  expect((await t.post(`/admin/partners/${id}/promote`, {})).status).toBe(404)
})
