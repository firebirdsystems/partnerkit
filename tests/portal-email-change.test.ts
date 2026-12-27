import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { sweep } from "../src/commissions"
import { count, harness, location, type Harness } from "./helpers/portal-harness"
import { raceBefore, useTwiceAtOnce } from "./helpers/portal-race"

let h: Harness
let id: number
let cookie: string
beforeEach(async () => {
  h = harness()
  id = h.addPartner()
  cookie = await h.signIn()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const save = (form: Record<string, string>) =>
  h.post(
    "/portal/account",
    { name: "Sarah", email: "sarah@example.com", paypal_email: "pay@example.com", ...form },
    { cookie },
  )

const useLatestLink = () => h.post(new URL(h.email.links().at(-1)!).pathname)

describe("asking for a new sign-in email", () => {
  it("sends the change link to the new address, valid for a day", async () => {
    const t0 = Date.parse("2026-06-01T00:00:00.000Z")
    vi.useFakeTimers({ toFake: ["Date"], now: t0 })
    const res = await save({ email: "new@example.com" })
    expect(location(res)).toBe(
      "/portal/account?msg=Saved. To make new@example.com your sign-in email, open the link we just sent there (within 24 hours).",
    )
    expect(
      h.db.raw.prepare("SELECT expires_at, new_email FROM login_links WHERE purpose = 'email_change'").get(),
    ).toEqual({ expires_at: "2026-06-02T00:00:00.000Z", new_email: "new@example.com" })
    expect(h.email.sent.at(-1)!.to).toBe("new@example.com")
  })

  it("changes the sign-in email only when the emailed link is used", async () => {
    const res = await save({ email: "New@Example.com" })
    expect(location(res)).toContain("open the link we just sent")
    expect(h.db.raw.prepare("SELECT email FROM partners").get()).toEqual({ email: "sarah@example.com" })
    expect(h.email.sent.at(-1)!.to).toBe("new@example.com")

    const used = await h.post(new URL(h.email.links().at(-1)!).pathname)
    expect(used.status).toBe(303)
    expect(used.headers.get("Set-Cookie")).toContain("__Host-partner_session=")
    expect(h.db.raw.prepare("SELECT email FROM partners").get()).toEqual({ email: "new@example.com" })
    const notice = h.email.sent.at(-1)!
    expect(notice.to).toBe("sarah@example.com")
    expect(notice.text).toContain("Sign-in email: now new@example.com")
  })

  it("doesn't reveal or email an address another account uses", async () => {
    h.addPartner({ email: "other@example.com", code: "other" })
    const before = h.email.sent.length
    const res = await save({ email: "other@example.com" })
    const saved = location(res)
    expect(saved).toContain("open the link we just sent")
    expect(saved).not.toContain("Another partner")
    expect(h.email.sent).toHaveLength(before)
    expect(h.db.raw.prepare("SELECT COUNT(*) AS n FROM login_links WHERE purpose = 'email_change'").get()).toEqual({
      n: 0,
    })
  })

  it("answers a taken address with the same message as a free one", async () => {
    h.addPartner({ email: "other@example.com", code: "other" })
    const res = await save({ email: "other@example.com" })
    expect(location(res)).toBe(
      "/portal/account?msg=Saved. To make other@example.com your sign-in email, open the link we just sent there (within 24 hours).",
    )
  })

  it("drops the change link when its email fails to send", async () => {
    h.env.EMAIL = {
      send: async () => {
        throw new Error("down")
      },
    }
    await save({ email: "new@example.com" })
    expect(h.db.raw.prepare("SELECT COUNT(*) AS n FROM login_links WHERE purpose = 'email_change'").get()).toEqual({
      n: 0,
    })
  })

  // A stolen session asks for a change while the owner recovers the account,
  // which ends every session. The request was let in first, so the link must
  // check the session again.
  it("makes no change link if the session ends after the request is let in", async () => {
    const raced = raceBefore(h, "INSERT INTO login_links", () => {
      h.db.raw.exec("DELETE FROM sessions; DELETE FROM login_links")
    })
    const sent = h.email.sent.length
    await save({ email: "thief@example.com" })
    expect(count(h, "SELECT COUNT(*) AS n FROM login_links")).toBe(0)
    expect(h.email.sent).toHaveLength(sent)
    expect(raced()).toBe(true)
  })

  it("makes no change link if the sign-in email changes after the request is let in", async () => {
    const raced = raceBefore(h, "INSERT INTO login_links", () => {
      h.db.raw.exec("UPDATE partners SET email = 'recovered@example.com'")
    })
    const sent = h.email.sent.length
    await save({ email: "thief@example.com" })
    expect(count(h, "SELECT COUNT(*) AS n FROM login_links WHERE purpose = 'email_change'")).toBe(0)
    expect(h.email.sent).toHaveLength(sent)
    expect(raced()).toBe(true)
  })

  it("rate-limits sign-in email changes per partner", async () => {
    const keys: string[] = []
    h.env.LOGIN_LIMITER = { limit: async ({ key }) => (keys.push(key), { success: true }) }
    await save({ email: "new@example.com" })
    expect(keys).toEqual([`partner:${id}`])
  })

  it("doesn't count rate-limited requests against the daily cap", async () => {
    h.env.LOGIN_LIMITER = { limit: async () => ({ success: false }) }
    for (let i = 1; i <= 5; i++) {
      const refused = await save({ email: `new${i}@example.com` })
      expect(location(refused)).toContain("too many sign-in email changes")
    }
    expect(h.db.raw.prepare("SELECT COUNT(*) AS n FROM email_change_requests").get()).toEqual({ n: 0 })
    h.env.LOGIN_LIMITER = undefined
    const ok = await save({ email: "new6@example.com" })
    expect(location(ok)).toContain("open the link")
  })

  it("caps sign-in email changes per day", async () => {
    for (let i = 1; i <= 5; i++) {
      const ok = await save({ email: `new${i}@example.com` })
      expect(location(ok)).toContain("open the link")
    }
    // Confirming one (which voids the other links) doesn't reset the count.
    const used = await h.post(new URL(h.email.links().at(-1)!).pathname)
    const fresh = used.headers.get("Set-Cookie")!.split(";")[0]
    const sent = h.email.sent.length
    const capped = await h.post(
      "/portal/account",
      { name: "Sarah", email: "new6@example.com", paypal_email: "pay@example.com" },
      { cookie: fresh },
    )
    expect(location(capped)).toContain("too many sign-in email changes")
    expect(h.email.sent).toHaveLength(sent)
    expect(count(h, "SELECT COUNT(*) AS n FROM login_links WHERE purpose = 'email_change' AND used_at IS NULL")).toBe(0)
    // A day later the sweep clears the count.
    await sweep(h.env, new Date(Date.now() + 86_400_000 + 1000).toISOString())
    expect(h.db.raw.prepare("SELECT COUNT(*) AS n FROM email_change_requests").get()).toEqual({ n: 0 })
  })

  it("counts only the last 24 hours toward the cap", async () => {
    const t0 = Date.parse("2026-06-01T00:00:00.000Z")
    vi.useFakeTimers({ toFake: ["Date"], now: t0 })
    for (let i = 1; i <= 5; i++) await save({ email: `new${i}@example.com` })
    vi.setSystemTime(t0 + 86_400_000 - 1)
    const capped = await save({ email: "new6@example.com" })
    expect(location(capped)).toBe(
      "/portal/account?err=Saved, but that's too many sign-in email changes for now. Try the email again tomorrow.",
    )
    vi.setSystemTime(t0 + 86_400_000)
    expect(location(await save({ email: "new7@example.com" }))).toContain("msg=Saved. To make new7@example.com")
  })
})

describe("confirming the change", () => {
  it("redirects to the account page with a confirmation", async () => {
    await save({ email: "new@example.com" })
    const res = await useLatestLink()
    expect(res.status).toBe(303)
    expect(location(res)).toBe(
      "/portal/account?msg=Your sign-in email is now new@example.com. Other devices were signed out, any feed tokens revoked and any connected sites disconnected.",
    )
  })

  it("notifies the old address, with the admin as reply-to", async () => {
    await save({ email: "new@example.com" })
    await useLatestLink()
    const notice = h.email.sent.at(-1)!
    expect(notice).toMatchObject({ to: "sarah@example.com", replyTo: "admin@works.example" })
    expect(notice.text).toContain(
      "Sign-in email: now new@example.com (other devices were signed out, feed tokens revoked and connected sites disconnected)",
    )
  })

  it("signs out every other session", async () => {
    const other = await h.signIn()
    await save({ email: "second@example.com" })
    const used = await useLatestLink()
    expect(used.status).toBe(303)
    const fresh = used.headers.get("Set-Cookie")!.split(";")[0]

    expect(h.db.raw.prepare("SELECT email FROM partners").get()).toEqual({ email: "second@example.com" })
    for (const c of [other, cookie])
      expect((await h.call("/portal", { cookie: c })).headers.get("Location")).toBe("/portal/login")
    expect((await h.call("/portal", { cookie: fresh })).status).toBe(200)
  })

  it("voids every other unused link", async () => {
    // A sign-in link to the old address, and an earlier change that was never confirmed.
    await h.post("/portal/login", { email: "sarah@example.com" })
    const oldLink = h.email.links().at(-1)!
    await save({ email: "first@example.com" })
    const firstChange = h.email.links().at(-1)!
    await save({ email: "second@example.com" })
    expect((await useLatestLink()).status).toBe(303)

    expect((await h.post(new URL(oldLink).pathname)).status).toBe(400)
    // The earlier change can't switch the email back.
    expect((await h.post(new URL(firstChange).pathname)).status).toBe(400)
    expect(h.db.raw.prepare("SELECT email FROM partners").get()).toEqual({ email: "second@example.com" })
  })

  it("revokes the partner's own feed tokens, and not before confirmation", async () => {
    h.addPartner({ email: "other@example.com", code: "other" })
    await h.post("/portal/feed-token", { label: "Script" }, { cookie })
    await h.post("/portal/feed-token", { label: "Dashboard" }, { cookie })
    await h.post("/portal/feed-token", { label: "Script" }, { cookie: await h.signIn("other@example.com") })
    const live = () => count(h, "SELECT COUNT(*) AS n FROM feed_tokens WHERE revoked_at IS NULL")
    await h.signIn()
    expect(live()).toBe(3)
    await save({ email: "new@example.com" })
    expect(live()).toBe(3)
    await h.post(new URL(h.email.links().at(-1)!).pathname)
    expect(
      h.db.raw
        .prepare("SELECT p.email FROM feed_tokens t JOIN partners p ON p.id = t.partner_id WHERE t.revoked_at IS NULL")
        .all(),
    ).toEqual([{ email: "other@example.com" }])
  })

  it("keeps other sessions when the email is already the sign-in email", async () => {
    const other = await h.signIn()
    await save({ email: "new@example.com" })
    const link = h.email.links().at(-1)!
    // Meanwhile an admin sets the email to new@example.com.
    h.db.raw.prepare("UPDATE partners SET email = 'new@example.com'").run()
    const used = await h.post(new URL(link).pathname)
    expect(used.headers.get("Location")).toBe("/portal")
    expect((await h.call("/portal", { cookie: other })).status).toBe(200)
  })

  it("refuses the change if the address was taken before confirming", async () => {
    await save({ email: "new@example.com" })
    h.addPartner({ email: "new@example.com", code: "other" })
    const used = await h.post(new URL(h.email.links().at(-1)!).pathname)
    expect(used.status).toBe(409)
    expect(h.db.raw.prepare("SELECT email FROM partners WHERE id = 1").get()).toEqual({ email: "sarah@example.com" })
  })

  it("explains the refusal for an address taken meanwhile", async () => {
    await save({ email: "new@example.com" })
    h.addPartner({ email: "new@example.com", code: "other" })
    const res = await h.post(new URL(h.email.links().at(-1)!).pathname)
    expect(res.status).toBe(409)
    expect(res.headers.get("Set-Cookie")).toBeNull()
    const html = await res.text()
    expect(html).toContain("Another partner account already uses this email, so your sign-in email wasn&#39;t changed.")
    expect(html).toContain('<a href="/portal/login">')
    // The link is left unspent.
    expect(count(h, "SELECT COUNT(*) AS n FROM login_links WHERE purpose = 'email_change' AND used_at IS NULL")).toBe(1)
  })

  it("keeps the winner's session when an email-change link is used twice at once", async () => {
    await save({ email: "new@example.com" })
    const results = await useTwiceAtOnce(h, new URL(h.email.links().at(-1)!).pathname)
    const winner = results.find((r) => r.status === 303)!
    expect(results.map((r) => r.status).sort()).toEqual([303, 400])
    expect((await h.call("/portal", { cookie: winner.headers.get("Set-Cookie")!.split(";")[0] })).status).toBe(200)
  })
})

describe("withdrawing a new sign-in email", () => {
  const CANCEL = "/portal/account/cancel-email"
  const offered = async () => (await (await h.call("/portal/account", { cookie })).text()).includes(CANCEL)

  it("is offered only while a change may be waiting", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-06-01T00:00:00.000Z") })
    cookie = await h.signIn()
    expect(await offered()).toBe(false)
    await save({ email: "new@example.com" })
    expect(await offered()).toBe(true)
    vi.setSystemTime(Date.parse("2026-06-02T00:00:00.000Z"))
    expect(await offered()).toBe(false)
  })

  it("stops the link that was sent, and leaves the session and the email alone", async () => {
    await save({ email: "typo@example.com" })
    const link = new URL(h.email.links().at(-1)!).pathname
    expect(location(await h.post(CANCEL, {}, { cookie }))).toContain("msg=Cancelled")
    expect((await h.post(link)).status).toBe(400)
    expect(h.db.raw.prepare("SELECT email FROM partners").get()).toEqual({ email: "sarah@example.com" })
    expect((await h.call("/portal/account", { cookie })).status).toBe(200)
  })

  it("stops a link whose email hasn't gone out yet", async () => {
    // The email goes out after the answer, so the partner can cancel first.
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    const real = h.env.EMAIL!
    h.env = { ...h.env, EMAIL: { send: async (m) => (await held, real.send(m)) } }
    const before = h.email.sent.length
    const saving = save({ email: "typo@example.com" })
    await vi.waitFor(() => expect(count(h, "SELECT COUNT(*) AS n FROM email_change_requests")).toBe(1))
    expect(location(await h.post(CANCEL, {}, { cookie }))).toContain("msg=Cancelled")
    release()
    await saving
    expect(h.email.sent).toHaveLength(before + 1)
    expect((await useLatestLink()).status).toBe(400)
    expect(h.db.raw.prepare("SELECT email FROM partners").get()).toEqual({ email: "sarah@example.com" })
  })

  it("never has a request on record without its link", async () => {
    const seen: number[][] = []
    const real = h.env.DB!
    const look = () =>
      seen.push([
        count(h, "SELECT COUNT(*) AS n FROM email_change_requests"),
        count(h, "SELECT COUNT(*) AS n FROM login_links WHERE purpose = 'email_change'"),
      ])
    h.env = {
      ...h.env,
      DB: { prepare: (sql) => (look(), real.prepare(sql)), batch: (st) => real.batch(st).finally(look) } as typeof real,
    }
    await save({ email: "new@example.com" })
    expect(seen).toContainEqual([1, 1])
    expect(seen.filter(([asked, links]) => asked !== links)).toEqual([])
  })

  it("isn't offered once the change is made", async () => {
    await save({ email: "new@example.com" })
    const used = await useLatestLink()
    cookie = used.headers.get("Set-Cookie")!.split(";")[0]!
    expect(await offered()).toBe(false)
  })

  it("looks the same for an address another partner uses, which gets no link", async () => {
    h.addPartner({ email: "other@example.com", code: "other" })
    await save({ email: "other@example.com" })
    expect(await offered()).toBe(true)
  })

  it("leaves a sign-in link that is waiting, and the record of used ones", async () => {
    await save({ email: "new@example.com" })
    await h.post("/portal/login", { email: "sarah@example.com" })
    const signIn = new URL(h.email.links().at(-1)!).pathname
    h.db.raw.exec("UPDATE login_links SET used_at = '2020' WHERE purpose = 'email_change'")
    await h.post(CANCEL, {}, { cookie })
    expect(count(h, "SELECT COUNT(*) AS n FROM login_links WHERE purpose = 'email_change'")).toBe(1)
    expect((await h.post(signIn)).status).toBe(303)
  })

  it("needs a session, and touches no one else's link", async () => {
    await save({ email: "new@example.com" })
    expect((await h.post(CANCEL)).status).toBe(403)
    h.addPartner({ email: "other@example.com", code: "other" })
    await h.post(CANCEL, {}, { cookie: await h.signIn("other@example.com") })
    expect(count(h, "SELECT COUNT(*) AS n FROM login_links WHERE purpose = 'email_change'")).toBe(1)
  })
})
