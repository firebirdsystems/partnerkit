import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { count, harness, location, type Harness } from "./helpers/portal-harness"
import { raceBefore } from "./helpers/portal-race"

let h: Harness
let cookie: string
beforeEach(async () => {
  h = harness()
  h.addPartner()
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

const save = (form: Record<string, string>) =>
  h.post(
    "/portal/account",
    { name: "Sarah", email: "sarah@example.com", paypal_email: "pay@example.com", ...form },
    { cookie },
  )
const title = (s: string) => `<title>${s} · Example Works Partners</title>`

describe("account page", () => {
  it("shows the partner's details, with no token yet", async () => {
    const page = await html("/portal/account")
    expect(page).toContain(title("Account"))
    expect(page).toContain('<input name="name" value="Sarah"')
    expect(page).toContain('<input name="email" type="email" value="sarah@example.com"')
    expect(page).toContain('<input name="paypal_email" type="email" value="pay@example.com">')
    expect(page).toContain("No token yet.")
    expect(page).toContain('<input name="label" required maxlength="40" placeholder="My dashboard">')
    expect(page).toContain("Create a token</button>")
    expect(page).not.toContain("/portal/feed-token/revoke")
  })

  it("leaves the PayPal field empty when there's none", async () => {
    h.db.raw.prepare("UPDATE partners SET paypal_email = NULL").run()
    expect(await html("/portal/account")).toContain('<input name="paypal_email" type="email" value="">')
  })
})

describe("saving the account", () => {
  it("saves the name and PayPal email in one request", async () => {
    const res = await save({ name: "Sarah S", paypal_email: "newpay@example.com" })
    expect(location(res)).toContain("msg=Saved.")
    expect(h.db.raw.prepare("SELECT name, email, paypal_email FROM partners").get()).toEqual({
      name: "Sarah S",
      email: "sarah@example.com",
      paypal_email: "newpay@example.com",
    })
  })

  it("saves a name change without email, change request or PayPal hold", async () => {
    const before = h.email.sent.length
    const res = await save({ name: "Sarah Smith" })
    expect(location(res)).toBe("/portal/account?msg=Saved.")
    expect(h.email.sent).toHaveLength(before)
    expect(count(h, "SELECT COUNT(*) AS n FROM email_change_requests")).toBe(0)
    expect(h.db.raw.prepare("SELECT name, paypal_changed_at, paypal_previous_email FROM partners").get()).toEqual({
      name: "Sarah Smith",
      paypal_changed_at: null,
      paypal_previous_email: null,
    })
  })

  it("saves nothing, and emails no one, past the limit on PayPal changes", async () => {
    const keys: string[] = []
    h.env.LOGIN_LIMITER = { limit: async ({ key }) => (keys.push(key), { success: false }) }
    const before = h.email.sent.length
    expect(location(await save({ name: "New", paypal_email: "thief@example.com" }))).toContain("err=Not saved")
    expect(h.db.raw.prepare("SELECT name, paypal_email FROM partners").get()).toEqual({
      name: "Sarah",
      paypal_email: "pay@example.com",
    })
    expect(h.email.sent).toHaveLength(before)
    expect(keys).toEqual([expect.stringMatching(/^paypal:\d+$/)])
    // The limit is on that change only.
    expect(location(await save({ name: "New" }))).toBe("/portal/account?msg=Saved.")
  })

  it("redirects invalid details back to the form without saving", async () => {
    for (const form of [{ email: "nope" }, { name: "" }, { paypal_email: "nope" }] as Record<string, string>[]) {
      const res = await save(form)
      expect(res.status).toBe(303)
      expect(location(res)).toBe(
        "/portal/account?err=A name (one line, up to 200 characters) and a valid email are required.",
      )
    }
    expect(h.db.raw.prepare("SELECT name, paypal_email FROM partners").get()).toEqual({
      name: "Sarah",
      paypal_email: "pay@example.com",
    })
  })

  it("refuses a name with a line break", async () => {
    const res = await h.post(
      "/portal/account",
      { name: "Sarah\r\nBcc: x@example.com", email: "sarah@example.com" },
      { cookie },
    )
    expect(location(res)).toContain("one line")
    expect(h.db.raw.prepare("SELECT name FROM partners").get()).toEqual({ name: "Sarah" })
  })
})

describe("saving again", () => {
  it("announces a PayPal change once, not again when the same form is saved later", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-06-01T00:00:00.000Z") })
    await save({ paypal_email: "new@example.com" })
    const sent = h.email.sent.length
    vi.setSystemTime(Date.parse("2026-06-01T00:00:01.000Z"))
    await save({ paypal_email: "new@example.com" })
    expect(h.email.sent).toHaveLength(sent)
  })

  it("confirms a save that changes nothing", async () => {
    await save({})
    expect(location(await save({}))).toBe("/portal/account?msg=Saved.")
  })
})

describe("losing access mid-request", () => {
  const partner = () => h.db.raw.prepare("SELECT name, paypal_email FROM partners").get()
  let before: unknown
  beforeEach(() => (before = partner()))

  // A stolen session posts a new PayPal address while the owner recovers the
  // account. The request was let in first, so the save checks the session again.
  it("saves nothing if the session ends after the request is let in", async () => {
    const raced = raceBefore(h, "UPDATE partners SET name", () => h.db.raw.exec("DELETE FROM sessions"))
    const sent = h.email.sent.length
    const res = await save({ name: "Thief", paypal_email: "thief@example.com" })
    expect(raced()).toBe(true)
    expect(res.status).toBe(403)
    expect(partner()).toEqual(before)
    expect(h.email.sent).toHaveLength(sent)
  })

  it("saves nothing if the partner is disabled or the session expires meanwhile", async () => {
    for (const change of [
      "UPDATE partners SET status = 'disabled'",
      "UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'",
    ]) {
      const raced = raceBefore(h, "UPDATE partners SET name", () => h.db.raw.exec(change))
      expect((await save({ name: "Thief" })).status).toBe(403)
      expect(raced()).toBe(true)
      h.db.raw.exec(
        "UPDATE partners SET status = 'active'; UPDATE sessions SET expires_at = '2999-01-01T00:00:00.000Z'",
      )
    }
    expect(partner()).toEqual(before)
  })
})

describe("a PayPal email the admin restored mid-request", () => {
  // A stolen session re-posts its address. The request read the row while it
  // still held that address, so by its own reading nothing changed.
  it("is held and announced again when the save puts the new address back", async () => {
    await save({ paypal_email: "thief@example.com" })
    const sent = h.email.sent.length
    const raced = raceBefore(h, "UPDATE partners SET name", () => {
      h.db.raw.exec(
        "UPDATE partners SET paypal_email = 'pay@example.com', paypal_changed_at = NULL, paypal_previous_email = NULL",
      )
    })
    await save({ paypal_email: "thief@example.com" })
    expect(raced()).toBe(true)
    const row = h.db.raw
      .prepare("SELECT paypal_email, paypal_changed_at, paypal_previous_email FROM partners")
      .get() as Record<string, string | null>
    expect(row).toMatchObject({ paypal_email: "thief@example.com", paypal_previous_email: "pay@example.com" })
    expect(row.paypal_changed_at).not.toBeNull()
    expect(h.email.sent.length).toBe(sent + 2)
  })

  it("starts no hold when the admin had already set the address being saved", async () => {
    const sent = h.email.sent.length
    const raced = raceBefore(h, "UPDATE partners SET name", () => {
      h.db.raw.exec("UPDATE partners SET paypal_email = 'new@example.com'")
    })
    await save({ paypal_email: "new@example.com" })
    expect(raced()).toBe(true)
    expect(h.db.raw.prepare("SELECT paypal_changed_at FROM partners").get()).toEqual({ paypal_changed_at: null })
    expect(h.email.sent).toHaveLength(sent)
  })
})

describe("changing the PayPal email", () => {
  it("tells the partner and the admin of the new address", async () => {
    await save({ paypal_email: "newpay@example.com" })
    const notice = h.email.sent.find((m) => m.to === "sarah@example.com" && m.subject.includes("details changed"))!
    expect(notice.text).toContain("PayPal email: now newpay@example.com")
    expect(h.email.sent.find((m) => m.to === "admin@works.example")!.text).toContain("newpay@example.com")
  })

  it("tells the partner and the admin when the address is removed", async () => {
    const before = h.email.sent.length
    await save({ paypal_email: "" })
    expect(h.db.raw.prepare("SELECT paypal_email, paypal_previous_email FROM partners").get()).toEqual({
      paypal_email: null,
      paypal_previous_email: "pay@example.com",
    })
    const sent = h.email.sent.slice(before)
    expect(sent.map((m) => m.to).sort()).toEqual(["admin@works.example", "sarah@example.com"])
    expect(sent.find((m) => m.to === "sarah@example.com")!.text).toContain("PayPal email: removed")
    expect(sent.find((m) => m.to === "admin@works.example")!.text).toContain("sarah@example.com: PayPal email: removed")
  })

  it("tells only the partner when no admin address is configured", async () => {
    delete h.env.ADMIN_EMAIL
    const before = h.email.sent.length
    await save({ paypal_email: "new@pay.example" })
    expect(h.email.sent.slice(before).map((m) => m.to)).toEqual(["sarah@example.com"])
  })

  it("holds payouts to the new address, keeping the old one to restore", async () => {
    await save({ paypal_email: "newpay@example.com" })
    expect(
      h.db.raw.prepare("SELECT paypal_changed_at IS NOT NULL AS held, paypal_previous_email FROM partners").get(),
    ).toEqual({ held: 1, paypal_previous_email: "pay@example.com" })
  })

  it("keeps the address to restore through a second change within the hold", async () => {
    await save({ paypal_email: "newpay@example.com" })
    await save({ paypal_email: "third@example.com" })
    expect(h.db.raw.prepare("SELECT paypal_previous_email FROM partners").get()).toEqual({
      paypal_previous_email: "pay@example.com",
    })
  })

  it("restores to the address in use before the hold, not one set during it", async () => {
    const t0 = Date.parse("2026-06-01T00:00:00.000Z")
    vi.useFakeTimers({ toFake: ["Date"], now: t0 })
    await save({ paypal_email: "second@pay.example" })
    // A week later the hold on the second address has ended, so it is the one to restore.
    vi.setSystemTime(t0 + 7 * 86_400_000)
    await save({ paypal_email: "third@pay.example" })
    expect(
      h.db.raw.prepare("SELECT paypal_email, paypal_previous_email, paypal_changed_at FROM partners").get(),
    ).toEqual({
      paypal_email: "third@pay.example",
      paypal_previous_email: "second@pay.example",
      paypal_changed_at: new Date(t0 + 7 * 86_400_000).toISOString(),
    })
    // A millisecond before the next hold ends, the third address isn't settled, so the second is kept.
    vi.setSystemTime(t0 + 14 * 86_400_000 - 1)
    await save({ paypal_email: "fourth@pay.example" })
    expect(h.db.raw.prepare("SELECT paypal_previous_email FROM partners").get()).toEqual({
      paypal_previous_email: "second@pay.example",
    })
  })
})
