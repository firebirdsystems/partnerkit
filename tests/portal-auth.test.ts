import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { sha256Hex } from "../src/tokens"
import { COOKIE, count, harness, type Harness } from "./helpers/portal-harness"

let h: Harness
beforeEach(() => {
  h = harness()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** Inserts a session row for a token of our choosing. */
async function plantSession(token: string, partnerId = 1, expiresAt = new Date(Date.now() + 86_400_000).toISOString()) {
  h.db.raw
    .prepare("INSERT INTO sessions (token_hash, partner_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .run(await sha256Hex(token), partnerId, new Date().toISOString(), expiresAt)
}

const TOKEN_A = "A".repeat(43)
const nav = (html: string) => /<nav>.*?<\/nav>/s.exec(html)![0]
const BARE_NAV = "<nav><strong>Example Works Partners</strong></nav>"

describe("routing", () => {
  it("503s without a database", async () => {
    delete h.env.DB
    const res = await h.call("/portal/login")
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: "Not configured." })
  })

  it("serves the copy-button script publicly, with cache headers", async () => {
    const res = await h.call("/portal/app.js")
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8")
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600")
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff")
    const js = await res.text()
    expect(js).toContain("button[data-copy]")
    expect(js).toContain("navigator.clipboard.writeText")
  })

  it("doesn't serve the script to a POST", async () => {
    const res = await h.post("/portal/app.js")
    expect(res.status).toBe(403)
    expect(await res.text()).toBe("Forbidden")
  })

  it("refuses methods other than GET and POST", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      const res = await h.call("/portal", { method, cookie })
      expect(res.status).toBe(405)
      expect(await res.text()).toBe("Method not allowed")
    }
  })

  it("redirects a signed-out GET to sign in", async () => {
    const res = await h.call("/portal/account")
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe("/portal/login")
  })

  it("refuses a signed-out POST", async () => {
    const account = await h.post("/portal/account", { name: "X", email: "x@example.com" })
    expect(account.status).toBe(403)
    expect(await account.text()).toBe("Forbidden")
    expect((await h.post("/portal/feed-token", { label: "x" })).status).toBe(403)
    expect((await h.post("/portal/feed-token/revoke", { ref: "0123456789abcdef" })).status).toBe(403)
    expect(count(h, "SELECT COUNT(*) AS n FROM feed_tokens")).toBe(0)
  })

  it("refuses a post from another origin, or with none", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    expect(
      (
        await h.post(
          "/portal/account",
          { name: "X", email: "x@example.com" },
          { cookie, origin: "https://evil.example" },
        )
      ).status,
    ).toBe(403)
    expect((await h.post("/portal/login", { email: "sarah@example.com" }, { origin: null })).status).toBe(403)
  })

  it("404s an unknown page or action for a signed-in partner", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    for (const res of [await h.call("/portal/nope", { cookie }), await h.post("/portal/nope", {}, { cookie })]) {
      expect(res.status).toBe(404)
      expect(await res.text()).toBe("Not found")
    }
    // A POST-only action isn't a page, and a page isn't an action.
    expect((await h.call("/portal/feed-token", { cookie })).status).toBe(404)
    expect((await h.call("/portal/feed-token/revoke", { cookie })).status).toBe(404)
    expect((await h.post("/portal/links", {}, { cookie })).status).toBe(404)
    expect((await h.post("/portal", {}, { cookie })).status).toBe(404)
  })

  it("ignores trailing slashes", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    for (const path of ["/portal/", "/portal//", "/portal/links/"]) {
      const res = await h.call(path, { cookie })
      expect(res.status).toBe(200)
    }
    expect(await (await h.call("/portal//", { cookie })).text()).toContain("Hi, Sarah")
  })

  it("shows no navigation on the sign-in page", async () => {
    const login = await (await h.call("/portal/login")).text()
    expect(login).toMatch(/<label>Email <input name="email"[^>]*><\/label>/)
    expect(nav(login)).toBe(BARE_NAV)
  })

  it("shows the portal's navigation once signed in", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    const html = await (await h.call("/portal", { cookie })).text()
    expect(nav(html)).toBe(
      '<nav><strong>Example Works Partners</strong><a href="/portal">Overview</a><a href="/portal/links">Your links</a><a href="/portal/campaigns">Campaigns</a>' +
        '<a href="/portal/referrals">Referrals</a><a href="/portal/payouts">Payouts</a><a href="/portal/account">Account</a></nav>',
    )
    expect(html).toContain("<title>Overview · Example Works Partners</title>")
  })

  it("links to the configured company site", async () => {
    h.env.SITE_ORIGIN = "https://staging.example/"
    h.addPartner()
    expect(await (await h.call("/portal/login")).text()).toContain('href="https://staging.example/partners"')
    const cookie = await h.signIn()
    expect(await (await h.call("/portal/account", { cookie })).text()).toContain(
      'href="https://staging.example/partners#feed"',
    )
  })
})

describe("the session cookie", () => {
  it("is found among other cookies", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    expect((await h.call("/portal", { cookie: `theme=dark; ${cookie}; lang=en` })).status).toBe(200)
    expect((await h.call("/portal", { cookie: `${cookie};other=1` })).status).toBe(200)
  })

  it("is read by its exact name only", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    const value = cookie.split("=")[1]
    expect((await h.call("/portal", { cookie: `partner_session=${value}` })).status).toBe(303)
    expect((await h.call("/portal", { cookie: `x${COOKIE}=${value}` })).status).toBe(303)
  })

  it("signs nobody in unless its value is exactly a token", async () => {
    h.addPartner()
    // A session stored under a value that isn't a token must never be looked up.
    await plantSession("short")
    expect((await h.call("/portal", { cookie: `${COOKIE}=short` })).status).toBe(303)
    // A value with an '=' in it is the whole value, not a token with the rest dropped.
    await plantSession(TOKEN_A)
    expect((await h.call("/portal", { cookie: `${COOKIE}=${TOKEN_A.slice(0, 42)}=${TOKEN_A.slice(42)}` })).status).toBe(
      303,
    )
    // The planted token is a live session, so the refusals above were about the value.
    expect((await h.call("/portal", { cookie: `${COOKIE}=${TOKEN_A}` })).status).toBe(200)
  })

  it("stops working at the session's expiry", async () => {
    h.addPartner()
    await plantSession(TOKEN_A, 1, new Date(Date.now() - 1).toISOString())
    expect((await h.call("/portal", { cookie: `${COOKIE}=${TOKEN_A}` })).status).toBe(303)
  })

  it("lasts 30 days, matching the session row", async () => {
    h.addPartner()
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-06-01T00:00:00.000Z") })
    const cookie = await h.signIn()
    const row = h.db.raw.prepare("SELECT created_at, expires_at, token_hash FROM sessions").get() as Record<
      string,
      string
    >
    expect(row).toMatchObject({ created_at: "2026-06-01T00:00:00.000Z", expires_at: "2026-07-01T00:00:00.000Z" })
    expect(row.token_hash).toBe(await sha256Hex(cookie.split("=")[1]))
    // A moment before expiry it still works; at expiry it doesn't.
    vi.setSystemTime(Date.parse("2026-07-01T00:00:00.000Z") - 1)
    expect((await h.call("/portal", { cookie })).status).toBe(200)
    vi.setSystemTime(Date.parse("2026-07-01T00:00:00.000Z"))
    expect((await h.call("/portal", { cookie })).status).toBe(303)
  })

  it("stops working once the partner is disabled", async () => {
    const id = h.addPartner()
    const cookie = await h.signIn()
    h.db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE id = ?").run(id)
    const res = await h.call("/portal", { cookie })
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe("/portal/login")
  })
})

describe("signing out", () => {
  it("ends only this session, clearing the cookie", async () => {
    h.addPartner()
    const other = await h.signIn()
    const cookie = await h.signIn()
    const res = await h.post("/portal/logout", {}, { cookie })
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe("/portal/login")
    expect(res.headers.get("Set-Cookie")).toBe(`${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`)
    expect(count(h, "SELECT COUNT(*) AS n FROM sessions")).toBe(1)
    expect((await h.call("/portal", { cookie: other })).status).toBe(200)
  })

  it("shuts the signed-out session out of the portal", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    const res = await h.post("/portal/logout", {}, { cookie })
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0")
    expect((await h.call("/portal", { cookie })).status).toBe(303)
  })

  it("clears the cookie even without a session", async () => {
    const res = await h.post("/portal/logout")
    expect(res.status).toBe(303)
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0")
  })

  it("refuses a cross-site sign-out", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    expect((await h.post("/portal/logout", {}, { cookie, origin: "https://evil.example" })).status).toBe(403)
    expect((await h.call("/portal", { cookie })).status).toBe(200)
  })

  it("doesn't sign out on a GET", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    // GET /portal/logout is an unknown page, so the session stays live.
    expect((await h.call("/portal/logout", { cookie })).status).toBe(404)
    expect((await h.call("/portal", { cookie })).status).toBe(200)
  })
})
