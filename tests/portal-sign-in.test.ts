import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { sweep } from "../src/commissions"
import worker from "../src/service"
import { sha256Hex } from "../src/tokens"
import { ORIGIN, count, harness, location, type Harness } from "./helpers/portal-harness"
import { raceBefore, useTwiceAtOnce } from "./helpers/portal-race"

let h: Harness
beforeEach(() => {
  h = harness()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const nav = (html: string) => /<nav>.*?<\/nav>/s.exec(html)![0]
const BARE_NAV = "<nav><strong>Example Works Partners</strong></nav>"

describe("asking for a link", () => {
  it("shows the sign-in form with the banner from its own redirect", async () => {
    const res = await h.call("/portal/login?err=Bad%20thing", { headers: { "Sec-Fetch-Site": "same-origin" } })
    const html = await res.text()
    expect(html).toContain('<p class="msg err">Bad thing</p>')
    expect(html).toContain('<form class="stack" method="post" action="/portal/login">')
    expect(html).toContain("<title>Sign in · Example Works Partners</title>")
  })

  it("bounces an invalid email back to the form with an error", async () => {
    const res = await h.post("/portal/login", { email: "not an email" })
    expect(res.status).toBe(303)
    expect(location(res)).toBe("/portal/login?err=That doesn't look like an email address.")
    expect(h.email.sent).toHaveLength(0)
  })

  it("says where the link was sent", async () => {
    h.addPartner()
    const res = await h.post("/portal/login", { email: "Sarah@Example.com" })
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain("<title>Check your inbox · Example Works Partners</title>")
    expect(html).toContain("If sarah@example.com belongs to a partner account")
    expect(nav(html)).toBe(BARE_NAV)
  })

  it("answers an unknown or pending email like a known one, sending nothing", async () => {
    h.addPartner({ email: "pending@example.com", status: "pending", code: "pend" })
    for (const address of ["nobody@example.com", "pending@example.com"]) {
      expect(await (await h.post("/portal/login", { email: address })).text()).toContain("Check your inbox")
    }
    expect(h.email.sent).toHaveLength(0)
  })

  it("makes no link and logs nothing for an address with no active partner", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    h.addPartner({ status: "disabled" })
    expect((await h.post("/portal/login", { email: "sarah@example.com" })).status).toBe(200)
    expect((await h.post("/portal/login", { email: "nobody@example.com" })).status).toBe(200)
    expect(h.email.sent).toHaveLength(0)
    expect(count(h, "SELECT COUNT(*) AS n FROM login_links")).toBe(0)
    expect(errors).not.toHaveBeenCalled()
  })

  it("answers before the lookup and email, so timing reveals nothing", async () => {
    h.addPartner()
    const held: Promise<unknown>[] = []
    const res = await worker.fetch(
      new Request(`${ORIGIN}/portal/login`, {
        method: "POST",
        body: "email=sarah%40example.com",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN },
      }),
      h.env,
      { waitUntil: (p) => void held.push(p) },
    )
    expect(await res.text()).toContain("Check your inbox")
    expect(h.email.sent).toHaveLength(0)
    await Promise.all(held)
    expect(h.email.sent).toHaveLength(1)
  })

  it("mails the partner a sign-in link that lasts 15 minutes", async () => {
    h.addPartner()
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-06-01T00:00:00.000Z") })
    await h.post("/portal/login", { email: "sarah@example.com" })
    expect(h.db.raw.prepare("SELECT created_at, expires_at, purpose, new_email FROM login_links").get()).toEqual({
      created_at: "2026-06-01T00:00:00.000Z",
      expires_at: "2026-06-01T00:15:00.000Z",
      purpose: "sign_in",
      new_email: null,
    })
    expect(h.email.sent[0].to).toBe("sarah@example.com")
    const link = new URL(h.email.links()[0]).pathname
    // At expiry the link is refused; a millisecond earlier it works.
    vi.setSystemTime(Date.parse("2026-06-01T00:15:00.000Z"))
    expect((await h.post(link)).status).toBe(400)
    vi.setSystemTime(Date.parse("2026-06-01T00:14:59.999Z"))
    expect((await h.post(link)).status).toBe(303)
  })

  it("sends one email for repeated requests while the link is unused", async () => {
    h.addPartner()
    for (let i = 0; i < 4; i++) {
      const res = await h.post("/portal/login", { email: "sarah@example.com" })
      expect(await res.text()).toContain("Check your inbox")
    }
    expect(h.email.sent).toHaveLength(1)
    // The link that was sent still signs in. Once it is used, the next request is mailed.
    expect((await h.post(new URL(h.email.links()[0]).pathname)).status).toBe(303)
    await h.post("/portal/login", { email: "sarah@example.com" })
    expect(h.email.sent).toHaveLength(2)
  })

  it("mails a new link once the unused one is five minutes old", async () => {
    h.addPartner()
    const t0 = Date.parse("2026-06-01T00:00:00.000Z")
    vi.useFakeTimers({ toFake: ["Date"], now: t0 })
    await h.post("/portal/login", { email: "sarah@example.com" })
    vi.setSystemTime(t0 + 5 * 60_000 - 1)
    await h.post("/portal/login", { email: "sarah@example.com" })
    expect(h.email.sent).toHaveLength(1)
    vi.setSystemTime(t0 + 5 * 60_000)
    await h.post("/portal/login", { email: "sarah@example.com" })
    expect(h.email.sent).toHaveLength(2)
    // Both links work: the first is still inside its 15 minutes.
    for (const link of h.email.links()) expect((await h.post(new URL(link).pathname)).status).toBe(303)
  })

  it("drops a link whose email failed, so the next request isn't held off", async () => {
    h.addPartner()
    h.env.EMAIL = {
      send: async () => {
        throw new Error("down")
      },
    }
    await h.post("/portal/login", { email: "sarah@example.com" })
    expect(h.db.raw.prepare("SELECT COUNT(*) AS n FROM login_links").get()).toEqual({ n: 0 })
  })

  // An account recovery changes the email and voids every link in one
  // transaction. A request that looked the partner up just before must not
  // then mail a working link to the old address.
  it("makes no link if the sign-in email changes after the lookup", async () => {
    h.addPartner()
    const raced = raceBefore(h, "INSERT INTO login_links", () => {
      h.db.raw.exec("UPDATE partners SET email = 'recovered@example.com'; DELETE FROM login_links")
    })
    await h.post("/portal/login", { email: "sarah@example.com" })
    expect(count(h, "SELECT COUNT(*) AS n FROM login_links")).toBe(0)
    expect(h.email.sent).toHaveLength(0)
    expect(raced()).toBe(true)
  })

  it("makes no link if the partner is disabled after the lookup", async () => {
    h.addPartner()
    const raced = raceBefore(h, "INSERT INTO login_links", () => {
      h.db.raw.exec("UPDATE partners SET status = 'disabled'")
    })
    await h.post("/portal/login", { email: "sarah@example.com" })
    expect(count(h, "SELECT COUNT(*) AS n FROM login_links")).toBe(0)
    expect(h.email.sent).toHaveLength(0)
    expect(raced()).toBe(true)
  })

  it("rate-limits by the caller's IP", async () => {
    const keys: string[] = []
    h.env.LOGIN_LIMITER = { limit: async ({ key }) => (keys.push(key), { success: false }) }
    h.addPartner()
    const res = await h.post("/portal/login", { email: "sarah@example.com" }, {})
    expect(res.status).toBe(429)
    const page = await res.text()
    expect(page).toContain("Too many sign-in requests")
    expect(page).toContain("<title>Sign in · Example Works Partners</title>")
    expect(nav(page)).toBe(BARE_NAV)
    await h.call("/portal/login", {
      method: "POST",
      body: "email=sarah%40example.com",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: ORIGIN,
        "CF-Connecting-IP": "203.0.113.9",
      },
    })
    expect(keys).toEqual(["ip:unknown", "ip:203.0.113.9"])
    expect(h.email.sent).toHaveLength(0)
  })

  it("sends no email when rate-limited", async () => {
    h.addPartner()
    h.env.LOGIN_LIMITER = { limit: async () => ({ success: false }) }
    expect((await h.post("/portal/login", { email: "sarah@example.com" })).status).toBe(429)
    expect(h.email.sent).toHaveLength(0)
  })
})

describe("using a link", () => {
  it("shows a button posting to the same link, without the portal navigation", async () => {
    h.addPartner()
    await h.post("/portal/login", { email: "sarah@example.com" })
    const path = new URL(h.email.links()[0]).pathname
    const html = await (await h.call(path)).text()
    expect(html).toContain(`<form class="stack" method="post" action="${path}">`)
    expect(html).toContain("<title>Sign in · Example Works Partners</title>")
    expect(nav(html)).toBe(BARE_NAV)
    expect(count(h, "SELECT COUNT(*) AS n FROM login_links WHERE used_at IS NOT NULL")).toBe(0)
  })

  it("signs in once, on the button press and not on opening the link", async () => {
    h.addPartner()
    const res = await h.post("/portal/login", { email: "Sarah@Example.com" })
    expect(await res.text()).toContain("Check your inbox")
    const [link] = h.email.links()
    expect(link).toMatch(new RegExp(`^${ORIGIN}/portal/login/`))

    // Opening the link, as a mail scanner might, only shows a button.
    const opened = await h.call(new URL(link).pathname)
    expect(opened.headers.get("Set-Cookie")).toBeNull()
    expect(await opened.text()).toContain("<form")

    const used = await h.post(new URL(link).pathname)
    const cookie = used.headers.get("Set-Cookie")!
    expect(cookie).toMatch(
      /^__Host-partner_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/,
    )
    expect(await (await h.call("/portal", { cookie: cookie.split(";")[0] })).text()).toContain("Hi, Sarah")

    expect((await h.post(new URL(link).pathname)).status).toBe(400)
  })

  it("signs in to the overview, spending the link", async () => {
    h.addPartner()
    await h.post("/portal/login", { email: "sarah@example.com" })
    const res = await h.post(new URL(h.email.links()[0]).pathname)
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe("/portal")
    const row = h.db.raw.prepare("SELECT used_at, spent_by FROM login_links").get() as Record<string, string>
    expect(row.used_at).not.toBeNull()
    expect(row.spent_by).toBe(await sha256Hex(res.headers.get("Set-Cookie")!.split(";")[0].split("=")[1]))
  })

  it("stores only hashes of links and sessions", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    const token = cookie.split("=")[1]
    const linkToken = h.email.links()[0].split("/").at(-1)!
    const stored =
      JSON.stringify(h.db.raw.prepare("SELECT * FROM login_links").all()) +
      JSON.stringify(h.db.raw.prepare("SELECT * FROM sessions").all())
    expect(stored).not.toContain(token)
    expect(stored).not.toContain(linkToken)
  })

  it("explains a spent, expired or unknown link, with a way to get a new one", async () => {
    const res = await h.post(`/portal/login/${"B".repeat(43)}`)
    expect(res.status).toBe(400)
    expect(res.headers.get("Set-Cookie")).toBeNull()
    const html = await res.text()
    expect(html).toContain("That sign-in link has expired or was already used.")
    expect(html).toContain('<a href="/portal/login">Get a new sign-in link</a>')
    expect(html).toContain("<title>Sign in · Example Works Partners</title>")
  })

  it("refuses an expired link", async () => {
    h.addPartner()
    await h.post("/portal/login", { email: "sarah@example.com" })
    h.db.raw.prepare("UPDATE login_links SET expires_at = '2000-01-01T00:00:00.000Z'").run()
    expect((await h.post(new URL(h.email.links()[0]).pathname)).status).toBe(400)
  })

  it("refuses a link for a partner disabled since it was sent", async () => {
    const id = h.addPartner()
    await h.post("/portal/login", { email: "sarah@example.com" })
    h.db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE id = ?").run(id)
    expect((await h.post(new URL(h.email.links()[0]).pathname)).status).toBe(400)
    expect(count(h, "SELECT COUNT(*) AS n FROM sessions")).toBe(0)
  })

  it("treats a path that isn't a token as not found", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    expect((await h.call(`/portal/login/${"C".repeat(42)}`, { cookie })).status).toBe(404)
    expect((await h.call(`/portal/login/${"C".repeat(44)}`, { cookie })).status).toBe(404)
  })

  it("starts one session when a link is used twice at the same instant", async () => {
    h.addPartner()
    await h.post("/portal/login", { email: "sarah@example.com" })
    const results = await useTwiceAtOnce(h, new URL(h.email.links().at(-1)!).pathname)
    expect(results.map((r) => r.status).sort()).toEqual([303, 400])
    expect(h.db.raw.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 1 })
  })

  it("surfaces a database failure instead of reporting a taken address", async () => {
    h.addPartner()
    await h.post("/portal/login", { email: "sarah@example.com" })
    const path = new URL(h.email.links()[0]).pathname
    const real = h.env.DB!
    h.env = {
      ...h.env,
      DB: {
        prepare: (sql) => real.prepare(sql),
        batch: async () => {
          throw new Error("D1 is down")
        },
      },
    }
    await expect(
      worker.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { Origin: ORIGIN } }), h.env, {
        waitUntil() {},
      }),
    ).rejects.toThrow("D1 is down")
  })

  it("lets the daily sweep clear expired links and sessions", async () => {
    h.addPartner()
    await h.signIn()
    await sweep(h.env, "2100-01-01T00:00:00.000Z")
    expect(
      h.db.raw.prepare("SELECT (SELECT COUNT(*) FROM login_links) + (SELECT COUNT(*) FROM sessions) AS n").get(),
    ).toEqual({ n: 0 })
  })
})
