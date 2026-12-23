import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { AUD, setupAdmin, TEAM } from "./helpers/admin-harness"

const t = setupAdmin()

describe("Access", () => {
  // These tests sign their own tokens, so they serve their own key as the team's.
  let keys: CryptoKeyPair

  const rsaKeyPair = async () =>
    (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair

  const b64url = (bytes: Uint8Array | string) =>
    Buffer.from(typeof bytes === "string" ? bytes : bytes)
      .toString("base64")
      .replace(/=+$/, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")

  async function token(claims: Record<string, unknown> = {}, key = keys.privateKey) {
    const header = b64url(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }))
    const payload = b64url(
      JSON.stringify({
        aud: [AUD],
        iss: `https://${TEAM}`,
        email: "admin@works.example",
        exp: Math.floor(Date.now() / 1000) + 600,
        ...claims,
      }),
    )
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${payload}`))
    return `${header}.${payload}.${b64url(new Uint8Array(sig))}`
  }

  beforeAll(async () => {
    keys = await rsaKeyPair()
  })

  beforeEach(async () => {
    const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey)
    vi.mocked(globalThis.fetch).mockImplementation(async (url) => {
      expect(String(url)).toBe(`https://${TEAM}/cdn-cgi/access/certs`)
      return new Response(JSON.stringify({ keys: [{ ...jwk, kid: "k1" }] }))
    })
  })

  it("lets a valid Access token in", async () => {
    const res = await t.call("/admin", { jwt: await token() })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain("Applications")
  })

  it("refuses a request without a token", async () => {
    expect((await t.call("/admin", { jwt: null })).status).toBe(403)
  })

  it.each<[string, () => Promise<string>]>([
    ["a wrong audience", () => token({ aud: ["other"] })],
    ["an expired token", () => token({ exp: 1 })],
    ["a token signed by another key", async () => token({}, (await rsaKeyPair()).privateKey)],
    ["a token from another team", () => token({ iss: "https://evil.cloudflareaccess.com" })],
  ])("refuses %s", async (_, make) => {
    expect((await t.call("/admin", { jwt: await make() })).status).toBe(403)
  })
})

describe("requests", () => {
  it("answers 503 without a database or an Access team domain", async () => {
    delete t.env.DB
    const res = await t.call("/admin")
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: "Not configured." })
    t.env.DB = t.db
    delete t.env.ACCESS_TEAM_DOMAIN
    expect((await t.call("/admin")).status).toBe(503)
  })

  it("refuses the request when the Access check throws", async () => {
    vi.mocked(globalThis.fetch).mockRejectedValue(new Error("certs down"))
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const res = await t.call("/admin")
    expect(res.status).toBe(403)
    expect(await res.text()).toBe("Forbidden")
    expect(log).toHaveBeenCalledWith("[admin] Access check failed:", "certs down")
  })

  it("ignores trailing slashes", async () => {
    const overview = await t.get("/admin/")
    expect(overview.status).toBe(200)
    expect(overview.html).toContain("<h1>Partners</h1>")
    expect((await t.get("/admin/payouts/")).html).toContain("<h1>Payable balances</h1>")
    expect((await t.get("/admin/reversed//")).html).toContain("<h1>Reversed and adjusted</h1>")
  })

  it("404s an unknown page or a missing partner", async () => {
    const id = t.partner()
    for (const path of [
      "/admin/nope",
      "/admin/partners",
      "/admin/partners/abc",
      `/admin/partners/${id}/x`,
      "/admin/partners/999",
    ]) {
      const res = await t.call(path)
      expect(res.status, path).toBe(404)
      expect(await res.text()).toBe("Not found")
    }
  })

  it("404s a post to an unknown action or a missing partner", async () => {
    const id = t.partner()
    for (const path of [
      "/admin",
      "/admin/nope",
      `/admin/partners/${id}/delete`,
      "/admin/partners/abc/approve",
      "/admin/partners/999/approve",
    ]) {
      const res = await t.post(path, { code: "abcd" })
      expect(res.status, path).toBe(404)
      expect(await res.text(), path).toBe("Not found")
    }
  })

  it("matches partner paths whole, with ids of any length", async () => {
    for (let i = 0; i < 11; i++) t.partner({ email: `p${i}@example.com`, name: `P${i}` })
    expect((await t.get("/admin/partners/11")).html).toContain("<h1>P10 ")
    for (const path of ["/admin/x/admin/partners/1", "/admin/partners/1/extra"]) {
      expect((await t.call(path)).status, path).toBe(404)
    }
    const res = await t.post("/admin/partners/11/status", { status: "disabled" })
    expect(res.headers.get("Location")).toMatch(/^\/admin\/partners\/11\?msg=/)
    for (const path of ["/admin/x/admin/partners/1/status", "/admin/partners/1/status/extra"]) {
      const res = await t.post(path, { status: "disabled" })
      expect(res.status, path).toBe(404)
      expect(await res.text()).toBe("Not found")
    }
    expect(t.db.raw.prepare("SELECT status FROM partners WHERE id = 1").get()).toEqual({ status: "active" })
  })

  it("answers 405 to other methods", async () => {
    const res = await t.call("/admin", { method: "PUT" })
    expect(res.status).toBe(405)
    expect(await res.text()).toBe("Method not allowed")
  })

  it("refuses an oversized form before acting on it", async () => {
    const res = await t.post("/admin/partners", {
      name: "X",
      email: "x@example.com",
      code: "xxxx",
      notes: "a".repeat(33_000),
    })
    expect(res.status).toBe(413)
    expect(t.db.raw.prepare("SELECT COUNT(*) AS n FROM partners").get()).toEqual({ n: 0 })
  })

  it("shows the banner on every page after its own redirect", async () => {
    const id = t.partner()
    for (const path of ["/admin", "/admin/payouts", "/admin/reversed", `/admin/partners/${id}`]) {
      const { html } = await t.get(`${path}?msg=All%20good&err=Not%20that`)
      expect(html, path).toContain(`<p class="msg">All good</p>`)
      expect(html, path).toContain(`<p class="msg err">Not that</p>`)
    }
  })

  it("titles each page", async () => {
    const id = t.partner({ name: "Sarah & Co" })
    expect((await t.get(`/admin/partners/${id}`)).html).toContain("<title>Sarah &#38; Co · Partners admin</title>")
    expect((await t.get("/admin")).html).toContain("<title>Partners · Partners admin</title>")
    expect((await t.get("/admin/payouts")).html).toContain("<title>Payouts · Partners admin</title>")
    expect((await t.get("/admin/reversed")).html).toContain("<title>Reversed · Partners admin</title>")
  })

  it("links to every section from the navigation", async () => {
    const { html } = await t.get(`/admin/partners/${t.partner()}`)
    expect(html).toContain(`<a href="/admin/payouts">Payouts</a>`)
    expect(html).toContain(`<a href="/admin/reversed">Reversed</a>`)
    expect(html).toContain(`<a href="/admin">Partners</a>`)
    expect(html).toContain("<strong>Partners admin</strong>")
  })

  it("answers 503 when Access isn't configured", async () => {
    delete t.env.ACCESS_AUD
    expect((await t.call("/admin")).status).toBe(503)
  })

  it("serves pages with a referrer policy that keeps Origin on same-site form posts", async () => {
    expect((await t.call("/admin")).headers.get("Referrer-Policy")).toBe("same-origin")
  })

  it("shows status banners only after its own redirect", async () => {
    const own = await t.call("/admin?msg=Saved.", { headers: { "Sec-Fetch-Site": "same-origin" } })
    expect(await own.text()).toContain("Saved.")
    const crafted = await t.call("/admin?msg=Recorded%20%2450.00", { headers: { "Sec-Fetch-Site": "cross-site" } })
    expect(await crafted.text()).not.toContain("Recorded $50.00")
  })

  it("refuses a form post from another origin or with none", async () => {
    expect(
      (await t.post("/admin/partners", { name: "X", email: "x@x.com", code: "xxxx" }, "https://evil.example")).status,
    ).toBe(403)
    expect((await t.post("/admin/partners", { name: "X", email: "x@x.com", code: "xxxx" }, null)).status).toBe(403)
  })
})
